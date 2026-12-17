const { realtimeDatabase } = require('./realtime-database');
const { isClassroom } = require('./classrooms');
const { groupDevices } = require('./room-devices');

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
