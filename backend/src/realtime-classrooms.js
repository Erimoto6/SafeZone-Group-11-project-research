const { realtimeDatabase } = require('./realtime-database');
const { isClassroom } = require('./classrooms');
const { groupDevices, totals } = require('./room-devices');
const { HttpError } = require('./http');
const { allocateId, preserveId, mutateRealtime } = require('./realtime-mutations');

const metrics = ['temp', 'hum', 'co2'];
const values = collection => Object.values(collection || {});
const classrooms = records => values(records).filter(room => isClassroom(room.floor_no, room.room_no));

function settingsSummary(data) {
  const thresholds = Object.fromEntries(values(data.thresholds)
    .map(row => [row.metric, { warn: Number(row.warn_value), limit: Number(row.limit_value) }]));
  const rooms = classrooms(data.rooms);
  return {
    thresholds,
    fanTrigger: data.settings?.fan_trigger?.setting_value ?? 'exceeded',
    ventMode: rooms.length && rooms.every(room => room.vent_mode === 'auto') ? 'auto' : 'manual',
    smsEnabledCount: values(data.sms_recipients).filter(row => row.sms_enabled === 1).length
  };
}

function replaceDevices(data, room, devices) {
  data.room_devices = { ...data.room_devices };
  for (const row of values(data.room_devices)) {
    if (row.room_id === room.id && row.device_type !== 'light') {
      preserveId(data, 'room_devices', row.id);
      delete data.room_devices[row.id];
    }
  }
  const created = devices.map(device => {
    const id = allocateId(data, 'room_devices');
    data.room_devices[id] = {
      id, room_id: room.id, device_type: device.type, label: device.label,
      quantity: device.quantity, active_quantity: device.activeQuantity,
      watts_per_device: device.wattsPerDevice, fan_type: device.fanType
    };
    return data.room_devices[id];
  });
  room.lights = 0;
  room.watts_per_light = 18;
  room.fan_watts = totals(devices).fanWatts;
  return groupDevices(created).get(room.id) || [];
}

function ensureUniqueRoom(data, roomNo, id) {
  if (values(data.rooms).some(room => room.id !== id && room.room_no === roomNo)) {
    throw new HttpError(409, `Room ${roomNo} already exists.`);
  }
}

function createRealtimeClassrooms(database = realtimeDatabase()) {
  async function readCollections(names) {
    const entries = await Promise.all(names.map(async name => [name, (await database.ref(name).get()).val()]));
    return Object.fromEntries(entries);
  }

  return {
    async list() {
      const data = await readCollections(['rooms', 'room_devices']);
      const rooms = classrooms(data.rooms).sort((a, b) => a.floor_no - b.floor_no || a.room_no - b.room_no);
      const devices = groupDevices(values(data.room_devices)
        .filter(row => row.device_type !== 'light')
        .sort((a, b) => a.room_id - b.room_id || a.id - b.id));
      return { rooms, devices };
    },
    createRoom(floor, roomNo, devices, statusDevices) {
      const createdAt = new Date().toISOString();
      return mutateRealtime(database, data => {
        ensureUniqueRoom(data, roomNo);
        const id = allocateId(data, 'rooms');
        const room = { id, floor_no: floor, room_no: roomNo, vent_mode: 'auto', created_at: createdAt };
        const groups = replaceDevices(data, room, devices);
        data.rooms = { ...data.rooms, [id]: room };
        data.device_status = { ...data.device_status };
        for (const device of statusDevices) {
          const statusId = allocateId(data, 'device_status');
          data.device_status[statusId] = { id: statusId, room_id: id, device, status: 'offline' };
        }
        return { room, devices: groups };
      });
    },
    updateRoom(id, edits, devices) {
      return mutateRealtime(database, data => {
        const room = data.rooms?.[id];
        if (!room || !isClassroom(room.floor_no, room.room_no)) throw new HttpError(404, 'Room not found.');
        const floor = edits.floor === undefined ? room.floor_no : Number(edits.floor);
        const roomNo = edits.roomNo === undefined ? room.room_no : Number(edits.roomNo);
        if (!isClassroom(floor, roomNo)) throw new HttpError(400, 'Choose a classroom from 01 to 12 on its matching floor, excluding the clinic, offices and library.');
        ensureUniqueRoom(data, roomNo, id);
        Object.assign(room, { floor_no: floor, room_no: roomNo, vent_mode: edits.ventMode ?? room.vent_mode });
        const groups = devices ? replaceDevices(data, room, devices) : groupDevices(values(data.room_devices)
          .filter(row => row.room_id === id && row.device_type !== 'light')
          .sort((a, b) => a.id - b.id)).get(id) || [];
        return { room, devices: groups };
      });
    },
    async deleteRoom(id) {
      await mutateRealtime(database, data => {
        if (classrooms(data.rooms).length <= 1) throw new HttpError(400, 'Keep at least one room.');
        const room = data.rooms?.[id];
        if (!room || !isClassroom(room.floor_no, room.room_no)) throw new HttpError(404, 'Room not found.');
        preserveId(data, 'rooms', id);
        for (const table of ['device_status','electricity_usage','hardware_latest','room_devices','simulation_state']) {
          if (!data[table]) continue;
          data[table] = { ...data[table] };
          for (const [key, row] of Object.entries(data[table])) {
            if (row.room_id !== id) continue;
            if (Number.isSafeInteger(row.id)) preserveId(data, table, row.id);
            delete data[table][key];
          }
        }
        for (const alert of values(data.alerts)) {
          if (alert.room_id === id) delete alert.room_id;
        }
        data.rooms = { ...data.rooms };
        delete data.rooms[id];
        if (data.humidifier_commands?.[id]) delete data.humidifier_commands[id];
        if (data._hardware_alerts?.[id]) delete data._hardware_alerts[id];
        return true;
      });
      for (const name of ['reading_hourly','simulation_history']) {
        try {
          const ref = database.ref(name);
          const rows = await ref.orderByChild('room_id').equalTo(id).get();
          const updates = {};
          rows.forEach(row => { updates[row.key] = null; });
          if (Object.keys(updates).length) await ref.update(updates);
        } catch (error) {
          // The room and its activity are already inaccessible. Retention cleanup still removes simulation history.
          console.error('Could not remove saved room history:', error.message);
        }
      }
      return true;
    },
    async readSettings() {
      return settingsSummary(await readCollections(['thresholds', 'settings', 'rooms', 'sms_recipients']));
    },
    async updateSettings({ thresholds, fanTrigger, ventMode }, userId) {
      const updatedAt = new Date().toISOString();
      // A single transaction keeps threshold, fan and room settings consistent
      // with concurrent changes to rooms or other admin settings.
      const result = await database.ref().transaction(data => {
        if (!data?.rooms) return data;
        if (thresholds != null) {
          data.thresholds ||= {};
          for (const metric of metrics) {
            data.thresholds[metric] = {
              metric, warn_value: Number(thresholds[metric].warn),
              limit_value: Number(thresholds[metric].limit),
              updated_by: userId, updated_at: updatedAt
            };
          }
        }
        if (fanTrigger != null) {
          data.settings ||= {};
          data.settings.fan_trigger = {
            setting_key: 'fan_trigger', setting_value: fanTrigger, updated_at: updatedAt
          };
        }
        if (ventMode != null) {
          for (const room of values(data.rooms)) room.vent_mode = ventMode;
        }
        return data;
      }, undefined, false);
      const data = result.snapshot.val();
      if (!result.committed || !data?.rooms) throw new Error('Firebase classroom settings were not saved.');
      return settingsSummary(data);
    }
  };
}

module.exports = { createRealtimeClassrooms };
