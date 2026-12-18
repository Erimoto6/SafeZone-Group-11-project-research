const { realtimeDatabase } = require('./realtime-database');
const { KEYS, BASE, level, rank, thresholdAlert, stepRoom } = require('./simulation-step');
const { isClassroom } = require('./classrooms');
const { groupDevices, totals } = require('./room-devices');
const { HttpError } = require('./http');
const { allocateId, mutateRealtime } = require('./realtime-mutations');
const { validateControl } = require('./simulation');
const { hardwareEnabled, freshHardwareSample } = require('./hardware-readings');

const MINUTE = 60000;
const TICK = 2000;
const DAY = 24 * 60 * MINUTE;
const fields = key => `${key}_level`;
const initialState = (id, now) => ({
  room_id: id, ...BASE, fan_on: 0, temp_level: 'normal', hum_level: 'normal',
  co2_level: 'normal', last_step_at: new Date(now).toISOString()
});
const cells = data => Object.values(data.rooms || {})
  .filter(room => isClassroom(room.floor_no, room.room_no)).sort((a,b) => a.id - b.id);
const thresholdsOf = data => Object.fromEntries(Object.values(data.thresholds || {})
  .map(row => [row.metric, { warn: Number(row.warn_value), limit: Number(row.limit_value) }]));
const groupsOf = data => groupDevices(Object.values(data.room_devices || {})
  .filter(device => device.device_type !== 'light').sort((a,b) => a.id-b.id));
const collections = ['rooms','settings','thresholds','simulation_state','electricity_usage','room_devices','hardware_latest','_hardware_alerts'];

function due(state, thresholds, now) {
  const previous = Date.parse(state.last_step_at);
  if (!Number.isFinite(previous) || now - previous < TICK) return false;
  if (state.scenario || state.fan_on || KEYS.some(key =>
    state[fields(key)] !== 'normal' || Math.abs(state[key] - BASE[key]) > 0.01 ||
    state[key] >= thresholds[key].warn)) return true;
  // An idle room needs a history sample once a minute, not 30 identical writes.
  return Math.floor(previous / MINUTE) !== Math.floor(now / MINUTE);
}

function hardwareTransitions(reading, previous, thresholds, now) {
  const sample = freshHardwareSample(reading, now);
  if (!sample) return [];
  const { observed, readings } = sample;
  return Object.entries(readings).flatMap(([metric, value]) => {
    const threshold = thresholds[metric];
    if (!Number.isFinite(threshold?.warn) ||
        !Number.isFinite(threshold?.limit) || threshold.warn >= threshold.limit) return [];
    const current = previous?.[metric];
    const next = level(value, threshold);
    const before = current?.level || 'normal';
    if (next === before || observed <= (current?.observed_ms ?? 0)) return [];
    return [{ metric, observed, next, event: rank[next] > rank[before]
      ? thresholdAlert(metric, value, threshold, next) : null }];
  });
}

function createRealtimeSimulation(database = realtimeDatabase()) {
  const snapshots = new Map();
  const recordedHardware = new Map();
  async function load() {
    return Object.fromEntries(await Promise.all(collections.map(async name => [
      name, snapshots.has(name) ? snapshots.get(name) : (await database.ref(name).get()).val()
    ])));
  }

  async function persistPending(id, pending) {
    const { at, reading, energy, events } = pending;
    const bucket = Math.floor(at / MINUTE) * MINUTE;
    const history = database.ref('simulation_history').child(`${id}_${bucket}`);
    const electricity = database.ref('electricity_usage').child(String(id));
    // Each projection is idempotent. A restart can replay an unfinished step.
    await Promise.all([
      electricity.transaction(row => Number(row?._step_ms) >= at ? row : { ...energy, _step_ms: at }, undefined, false),
      history.transaction(row => {
        if (Number(row?.last_ms) >= at) return row;
        const summary = { room_id: id, bucket_ms: bucket, first_ms: Number(row?.first_ms ?? at),
          last_ms: at, samples: Number(row?.samples || 0) + 1 };
        for (const key of KEYS) {
          const value = reading[key];
          summary[`${key}_sum`] = Number(row?.[`${key}_sum`] || 0) + value;
          summary[`${key}_min`] = Math.min(Number(row?.[`${key}_min`] ?? value), value);
          summary[`${key}_max`] = Math.max(Number(row?.[`${key}_max`] ?? value), value);
        }
        return summary;
      }, undefined, false)
    ]);
    if (events?.length) await mutateRealtime(database, data => {
      if (!data.rooms?.[id]) return true;
      data._simulation_alerts ||= {};
      if (Number(data._simulation_alerts[id]) >= at) return true;
      data.alerts = { ...data.alerts };
      for (const event of events) {
        if (event.metric && hardwareEnabled() && data.hardware_latest?.[id]) continue;
        const alertId = allocateId(data, 'alerts');
        data.alerts[alertId] = {
          id: alertId, room_id: id, title: 'Demo: ' + event.title, body: event.body, type: event.type,
          metric: event.metric ?? null, reading_value: event.value ?? null, sms_sent: 0,
          created_at: new Date(at).toISOString()
        };
      }
      data._simulation_alerts[id] = at;
      return true;
    });
    await database.ref('simulation_state').child(String(id)).transaction(state => {
      if (state?.pending?.at !== at) return state;
      delete state.pending;
      return state;
    }, undefined, false);
  }

  async function recordHardware(room, reading, now) {
    const sample = freshHardwareSample(reading, now);
    const id = room.id;
    if (!sample || sample.observed > now || sample.observed <= (recordedHardware.get(id) || 0)) return;
    const { observed, readings } = sample;
    const values = Object.entries(readings);
    if (!values.length) return;
    const bucket = Math.floor(observed / MINUTE) * MINUTE;
    await database.ref('simulation_history').child(`hardware_${id}_${bucket}`).transaction(row => {
      if (Number(row?.last_ms) >= observed) return;
      const summary = { room_id: id, bucket_ms: bucket, first_ms: observed, ...row, last_ms: observed };
      for (const [metric, value] of values) {
        summary[`${metric}_samples`] = Number(row?.[`${metric}_samples`] || 0) + 1;
        summary[`${metric}_sum`] = Number(row?.[`${metric}_sum`] || 0) + value;
        summary[`${metric}_min`] = Math.min(Number(row?.[`${metric}_min`] ?? value), value);
        summary[`${metric}_max`] = Math.max(Number(row?.[`${metric}_max`] ?? value), value);
        summary[`${metric}_first_ms`] = Number(row?.[`${metric}_first_ms`] ?? observed);
        summary[`${metric}_last_ms`] = observed;
      }
      return summary;
    }, undefined, false);
    recordedHardware.set(id, observed);
  }

  async function advanceHardwareAlerts(data, now) {
    if (!hardwareEnabled()) return;
    const thresholds = thresholdsOf(data);
    if (!cells(data).some(({ id }) => hardwareTransitions(data.hardware_latest?.[id],
        data._hardware_alerts?.[id], thresholds, now).length)) return;

    // Commit the threshold transition and its alert together, including on restart or concurrent workers.
    await mutateRealtime(database, current => {
      const currentThresholds = thresholdsOf(current);
      for (const { id } of cells(current)) {
        const transitions = hardwareTransitions(current.hardware_latest?.[id],
          current._hardware_alerts?.[id], currentThresholds, now);
        if (!transitions.length) continue;
        current._hardware_alerts ||= {};
        const status = current._hardware_alerts[id] ||= {};
        for (const { metric, next, observed, event } of transitions) {
          status[metric] = { level: next, observed_ms: observed };
          if (!event) continue;
          current.alerts ||= {};
          const alertId = allocateId(current, 'alerts');
          current.alerts[alertId] = {
            id: alertId, room_id: id, title: event.title, body: event.body,
            type: event.type, metric, reading_value: event.value, sms_sent: 0,
            created_at: new Date(observed).toISOString()
          };
        }
      }
      return true;
    });
  }

  async function advance(now, startedAt) {
    const data = await load();
    await advanceHardwareAlerts(data, now);
    if (hardwareEnabled()) {
      await Promise.all(cells(data).map(room => recordHardware(room, data.hardware_latest?.[room.id], now)));
    }
    const thresholds = thresholdsOf(data);
    if (KEYS.some(key => !thresholds[key] || thresholds[key].warn >= thresholds[key].limit)) {
      throw new Error('Configure valid thresholds for all three metrics.');
    }
    const roomList = cells(data);
    const groups = groupsOf(data);
    const need = data.settings?.fan_trigger?.setting_value === 'warning' ? 1 : 2;
    const known = data.simulation_state || {};
    if (!roomList.some(room => !known[room.id] || known[room.id].pending ||
        due(known[room.id], thresholds, now))) return;
    const result = await database.ref('simulation_state').transaction(current => {
      let began = false;
      // Merge whole simulation ticks in a small subtree, never transaction the full history.
      const states = { ...current };
      for (const room of roomList) {
        const id = room.id;
        const existing = states[id];
        const state = existing || initialState(id, now - TICK);
        if (state.pending || (existing && !due(state, thresholds, now))) continue;
        if (Number(state.energy?._step_ms) > Number(data.electricity_usage?.[id]?._step_ms || 0)) continue;
        KEYS.forEach(key => { state[key] = Number(state[key]); });
        const { events, fanKwh, elapsedMs } = stepRoom(
          Object.assign(state, { vent_mode: room.vent_mode, fan_watts: Number(room.fan_watts) }),
          thresholds, need, groups.get(id), now, startedAt
        );
        delete state.vent_mode;
        delete state.fan_watts;
        const previous = state.energy || data.electricity_usage?.[id] || {};
        const energy = { room_id: id, lights_kwh: Number(previous.lights_kwh || 0),
          fan_kwh: Number(previous.fan_kwh || 0) + fanKwh, operating_ms: Number(previous.operating_ms || 0) + elapsedMs };
        state.last_step_at = new Date(now).toISOString();
        state.energy = { ...energy, _step_ms: now };
        state.pending = { at: now, energy, events, reading: Object.fromEntries(KEYS.map(key => [key,state[key]])) };
        states[id] = state;
        began = true;
      }
      return began || !current ? states : current;
    }, undefined, false);
    const states = result.snapshot.val() || known;
    await Promise.all(roomList.filter(room => states[room.id]?.pending)
      .map(room => persistPending(room.id, states[room.id].pending)));
  }

  return {
    advance,
    start() {
      // Keep one subscription per collection per backend, instead of repeatedly
      // downloading snapshots for every dashboard polling request.
      const subscriptions = collections.map(name => {
        const ref = database.ref(name);
        const listener = ref.on('value', snapshot => snapshots.set(name, snapshot.val()), error => {
          snapshots.delete(name);
          console.error('Firebase simulation subscription:', error.message);
        });
        return { ref, listener };
      });
      let busy = false;
      let pruned = 0;
      const started = Date.now();
      const timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          const now = Date.now();
          await advance(now, started);
          if (now - pruned >= 60 * MINUTE) {
            const before = Math.floor((now - 8 * DAY) / MINUTE) * MINUTE;
            const expired = await database.ref('simulation_history').orderByChild('bucket_ms').endBefore(before).get();
            const updates = {};
            expired.forEach(row => { updates[row.key] = null; });
            if (Object.keys(updates).length) await database.ref('simulation_history').update(updates);
            pruned = now;
          }
        } catch (error) { console.error('Firebase room monitoring:', error.message); }
        finally { busy = false; }
      }, TICK);
      timer.unref();
      return () => {
        clearInterval(timer);
        for (const { ref, listener } of subscriptions) ref.off('value', listener);
        snapshots.clear();
      };
    },
    async read() {
      const data = await load();
      const groups = groupsOf(data);
      const showHardware = hardwareEnabled();
      return { source: 'simulation', thresholds: thresholdsOf(data),
        fanTrigger: data.settings?.fan_trigger?.setting_value || 'exceeded',
        rooms: cells(data).map(room => {
          const id = room.id;
          const state = data.simulation_state?.[id] || initialState(id, Date.now());
          const energy = state.energy || data.electricity_usage?.[id] || {};
          const devices = groups.get(id) || [];
          return { id, name: 'Room ' + room.room_no, floor: room.floor_no, lights: room.lights,
            wattsPerLight: Number(room.watts_per_light), fanWatts: Number(room.fan_watts),
            devices, lightsOn: groups.has(id) ? totals(devices).lightsOn : Math.round(room.lights * 0.75),
            hardware: showHardware ? data.hardware_latest?.[id] || null : null,
            reading: Object.fromEntries(KEYS.map(key => [key,Number(state[key])])),
            levels: Object.fromEntries(KEYS.map(key => [key,state[fields(key)]])),
            electricity: { lightsKwh:Number(energy.lights_kwh || 0), fanKwh:Number(energy.fan_kwh || 0),
              totalKwh:Number(energy.fan_kwh || 0), operatingMs:Number(energy.operating_ms || 0) },
            fanOn: !!state.fan_on, ventMode: room.vent_mode, scenario: state.scenario ?? null,
            updatedAt: Date.parse(state.last_step_at) };
        }) };
    },
    control(body, now = Date.now()) {
      validateControl(body);
      const { metric, roomIds, allRooms, fanOn } = body;
      const at = new Date(now).toISOString();
      return mutateRealtime(database, data => {
        const roomList = cells(data);
        const ids = allRooms ? roomList.map(room => room.id) : [...new Set(roomIds)];
        if (!ids.length || ids.some(id => !roomList.some(room => room.id === id))) {
          throw new HttpError(400, 'One or more selected rooms no longer exist.');
        }
        data.simulation_state = { ...data.simulation_state };
        for (const id of ids) {
          const state = data.simulation_state[id] ||= initialState(id, now);
          if (metric === 'fan') {
            data.rooms[id].vent_mode = 'manual';
            state.fan_on = Number(fanOn);
          } else if (metric === 'reset') {
            Object.assign(state, initialState(id, now), { scenario: null, start_value: null });
          } else {
            Object.assign(state, { scenario: metric, start_value: state[metric], last_step_at: at });
          }
        }
        return { ok: true, affectedRoomIds: ids };
      });
    }
  };
}

module.exports = { createRealtimeSimulation };
