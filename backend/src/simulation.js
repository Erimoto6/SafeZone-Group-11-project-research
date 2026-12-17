// Shared demo state lives in MySQL. Only the server advances it, even with no phones open.
const { pool } = require('./db');
const { HttpError } = require('./http');
const inventory = require('./room-devices');
const history = require('./simulation-history');
const { KEYS, BASE, stepRoom } = require('./simulation-step');

async function seed(conn) {
  await conn.query('INSERT IGNORE INTO simulation_state (room_id) SELECT id FROM rooms');
  await conn.query('INSERT IGNORE INTO electricity_usage (room_id) SELECT id FROM rooms');
}
async function transaction(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback();
    if (e.code === 'ER_NO_SUCH_TABLE') throw new HttpError(503, 'Install the database migrations 04, 05 and 06 from the database folder first.');
    throw e;
  } finally { conn.release(); }
}
async function read() {
  const hardwareEnabled = process.env.HARDWARE_FORWARD_KEY?.length >= 32;
  let realtimeReadings;
  if (hardwareEnabled && process.env.HARDWARE_DATABASE === 'realtime') {
    const { realtimeDatabase } = require('./realtime-database');
    const snapshot = await realtimeDatabase().ref('hardware_latest').get();
    realtimeReadings = Object.values(snapshot.val() || {});
  }
  return transaction(async conn => {
    await seed(conn);
    const [rows] = await conn.query(`SELECT s.*, r.vent_mode,r.room_no,r.floor_no,r.lights,r.watts_per_light,r.fan_watts,
      e.lights_kwh,e.fan_kwh,e.operating_ms FROM simulation_state s JOIN rooms r ON r.id=s.room_id
      JOIN electricity_usage e ON e.room_id=s.room_id WHERE r.room_no NOT IN (108,205,210,307,309) ORDER BY s.room_id`);
    const [limits] = await conn.query('SELECT metric,warn_value,limit_value FROM thresholds');
    const groups = await inventory.load(conn);
    const [[setting]] = await conn.query("SELECT setting_value FROM settings WHERE setting_key='fan_trigger'");
    const hardware = new Map();
    if (hardwareEnabled) {
      const latest = realtimeReadings ?? (await conn.query('SELECT * FROM hardware_latest'))[0];
      for (const row of latest) hardware.set(row.room_id, row);
    }
    return { source: 'simulation',
      thresholds: Object.fromEntries(limits.map(t => [t.metric, { warn: Number(t.warn_value), limit: Number(t.limit_value) }])),
      fanTrigger: setting?.setting_value || 'exceeded', rooms: rows.map(s => ({
      id: s.room_id, name: 'Room ' + s.room_no, floor: s.floor_no,
      lights: s.lights, wattsPerLight: s.watts_per_light, fanWatts: s.fan_watts,
      devices: groups.get(s.room_id) || [],
      lightsOn: groups.has(s.room_id) ? inventory.totals(groups.get(s.room_id)).lightsOn : Math.round(s.lights*0.75),
      hardware: hardware.get(s.room_id) || null,
      reading: { temp: s.temp, hum: s.hum, co2: s.co2 },
      electricity: { lightsKwh: s.lights_kwh, fanKwh: s.fan_kwh, totalKwh: s.fan_kwh, operatingMs: Number(s.operating_ms) },
      levels: { temp: s.temp_level, hum: s.hum_level, co2: s.co2_level },
      fanOn: !!s.fan_on, ventMode: s.vent_mode, scenario: s.scenario,
      updatedAt: new Date(s.last_step_at).getTime()
    })) };
  });
}
function validateControl({ metric, roomIds, allRooms, fanOn }) {
  if (!['temp', 'hum', 'co2', 'reset', 'fan'].includes(metric)) throw new HttpError(400, 'Choose temperature, humidity, CO₂ or reset.');
  if (allRooms !== undefined && typeof allRooms !== 'boolean') throw new HttpError(400, 'allRooms must be true or false.');
  if (metric === 'fan' && typeof fanOn !== 'boolean') throw new HttpError(400, 'fanOn must be true or false.');
  if (!allRooms && (!Array.isArray(roomIds) || !roomIds.length || roomIds.length > 500 || roomIds.some(id => !Number.isSafeInteger(id) || id < 1))) {
    throw new HttpError(400, 'Select at least one valid room.');
  }
}
async function control(body) {
  validateControl(body);
  const { metric, roomIds, allRooms, fanOn } = body;
  return transaction(async conn => {
    await seed(conn);
    const [rooms] = await conn.query('SELECT id FROM rooms WHERE room_no NOT IN (108,205,210,307,309) ORDER BY id FOR UPDATE');
    const ids = allRooms ? rooms.map(r => r.id) : [...new Set(roomIds)];
    if (!ids.length || ids.some(id => !rooms.some(r => r.id === id))) throw new HttpError(400, 'One or more selected rooms no longer exist.');
    if (metric === 'reset') {
      await conn.query(`UPDATE simulation_state SET temp=?,hum=?,co2=?,scenario=NULL,start_value=NULL,fan_on=0,
        temp_level='normal',hum_level='normal',co2_level='normal',last_step_at=NOW(3) WHERE room_id IN (?)`, [BASE.temp, BASE.hum, BASE.co2, ids]);
    } else if (metric === 'fan') {
      await conn.query('UPDATE rooms SET vent_mode=\'manual\' WHERE id IN (?)', [ids]);
      await conn.query('UPDATE simulation_state SET fan_on=? WHERE room_id IN (?)', [fanOn, ids]);
    } else {
      // metric is validated above; all values remain parameterized.
      await conn.query(`UPDATE simulation_state SET scenario=?,start_value=\`${metric}\`,last_step_at=NOW(3) WHERE room_id IN (?)`, [metric, ids]);
    }
    return { ok: true, affectedRoomIds: ids };
  });
}
async function advance(now = Date.now(), startedAt = now - 2000) {
  return transaction(async conn => {
    await seed(conn);
    const [limits] = await conn.query('SELECT metric,warn_value,limit_value FROM thresholds');
    const thresholds = Object.fromEntries(limits.map(t => [t.metric, { warn: Number(t.warn_value), limit: Number(t.limit_value) }]));
    if (KEYS.some(k => !thresholds[k] || thresholds[k].warn >= thresholds[k].limit)) throw new Error('Configure valid thresholds for all three metrics.');
    const [[setting]] = await conn.query("SELECT setting_value FROM settings WHERE setting_key='fan_trigger'");
    const need = setting?.setting_value === 'warning' ? 1 : 2;
    // Row locks and last_step_at prevent two backend workers advancing the same interval twice.
    const [states] = await conn.query('SELECT s.*,r.vent_mode,r.room_no,r.lights,r.watts_per_light,r.fan_watts FROM simulation_state s JOIN rooms r ON r.id=s.room_id WHERE r.room_no NOT IN (108,205,210,307,309) ORDER BY s.room_id FOR UPDATE');
    const groups = await inventory.load(conn);
    for (const s of states) {
      if (now - new Date(s.last_step_at).getTime() < 2000) continue;
      const { events, fanKwh, elapsedMs } = stepRoom(s, thresholds, need, groups.get(s.room_id), now, startedAt);
      await conn.query('UPDATE electricity_usage SET lights_kwh=lights_kwh+?,fan_kwh=fan_kwh+?,operating_ms=operating_ms+? WHERE room_id=?',
        [0, fanKwh, elapsedMs, s.room_id]);
      for (const e of events) await conn.query(`INSERT INTO alerts (room_id,type,title,body,metric,reading_value,sms_sent) VALUES (?,?,?,?,?,?,0)`,
        [s.room_id,e.type,'Demo: ' + e.title,e.body,e.metric || null,e.value ?? null]);
      await conn.query(`UPDATE simulation_state SET temp=?,hum=?,co2=?,scenario=?,fan_on=?,temp_level=?,hum_level=?,co2_level=?,last_step_at=? WHERE room_id=?`,
        [s.temp,s.hum,s.co2,s.scenario,s.fan_on,s.temp_level,s.hum_level,s.co2_level,new Date(now),s.room_id]);
      await history.record(conn,s,now);
    }
  });
}
function start() {
  let busy = false;
  const startedAt = Date.now();
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await advance(Date.now(), startedAt); } catch (e) { console.error('Shared simulation:', e.message); }
    finally { busy = false; }
  }, 2000);
  timer.unref();
  return () => clearInterval(timer);
}
module.exports = { read, control, advance, start, validateControl };
