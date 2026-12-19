const crypto = require('node:crypto');
const router = require('express').Router();
const { pool } = require('../db');
const { HttpError, wrap } = require('../http');

function digest(value) {
  return crypto.createHash('sha256').update(value).digest();
}

function measurement(value, min, max, integer = false) {
  if (value == null) return null;
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new HttpError(400, 'Invalid sensor value.');
  }
  return value;
}

function requireDeviceKey(req, res, next) {
  const key = process.env.HARDWARE_FORWARD_KEY;
  if (!key || key.length < 32) throw new HttpError(503, 'Hardware forwarding is disabled.');
  if (!crypto.timingSafeEqual(digest(req.get('X-Device-Key') || ''), digest(key))) {
    throw new HttpError(401, 'Invalid device key.');
  }
  next();
}

router.get('/config', requireDeviceKey, wrap(async (req, res) => {
  const database = req.app?.locals.realtimeDatabase;
  if (!database) throw new HttpError(503, 'Hardware settings are unavailable.');
  const rows = (await database.ref('thresholds').get()).val() || {};
  const thresholds = Object.fromEntries(['temp', 'hum', 'co2'].map(metric => {
    const row = rows[metric];
    if (row?.warn_value == null || row?.limit_value == null) {
      throw new HttpError(503, 'Hardware thresholds are incomplete.');
    }
    const warn = Number(row.warn_value), limit = Number(row.limit_value);
    if (!Number.isFinite(warn) || !Number.isFinite(limit) || warn >= limit) {
      throw new HttpError(503, 'Hardware thresholds are invalid.');
    }
    return [metric, { warn, limit }];
  }));
  const session = req.query.humidifier_session;
  let humidifierOn = false;
  let humidifierMode = 'manual';
  if (typeof session === 'string' && /^[a-f0-9]{16}$/.test(session)) {
    const { findRoom101 } = require('../realtime-database');
    const room = await findRoom101(database);
    if (room) {
      const command = (await database.ref('humidifier_commands').child(String(room.id)).get()).val();
      humidifierMode = !command || command.mode === 'auto' ? 'auto' : 'manual';
      humidifierOn = humidifierMode === 'manual' && command?.session === session && command.on === true;
    }
  }
  res.set('Cache-Control', 'no-store').json({ thresholds, humidifier_on: humidifierOn, humidifier_mode: humidifierMode });
}));

router.post('/readings', requireDeviceKey, wrap(async (req, res) => {
  const reading = req.body || {};
  if (reading.device_id !== 'SZ-ROOM101') throw new HttpError(400, 'Unknown device.');
  const observedMs = reading.observed_ms;
  if (!Number.isSafeInteger(observedMs) || observedMs <= 0 || observedMs > Date.now() + 60000) {
    throw new HttpError(400, 'Invalid reading timestamp.');
  }
  const humidifierOn = reading.humidifier_on;
  if (humidifierOn != null && typeof humidifierOn !== 'boolean') {
    throw new HttpError(400, 'Invalid mist humidifier status.');
  }
  const humidifierSession = reading.humidifier_session;
  if (humidifierSession != null && (typeof humidifierOn !== 'boolean' ||
      typeof humidifierSession !== 'string' || !/^[a-f0-9]{16}$/.test(humidifierSession))) {
    throw new HttpError(400, 'Invalid mist humidifier controller session.');
  }
  const humidifierMode = reading.humidifier_mode;
  if (humidifierMode != null && (!['auto', 'manual'].includes(humidifierMode) || !humidifierSession)) {
    throw new HttpError(400, 'Invalid mist humidifier mode.');
  }
  const values = [
    measurement(reading.temperature, -40, 100),
    measurement(reading.humidity, 0, 100),
    measurement(reading.co2_ppm, 0, 100000),
    measurement(reading.mq135_raw, 0, 65535, true)
  ];
  if (values.every(value => value === null)) throw new HttpError(400, 'No sensor values.');
  if (req.app?.locals.realtimeDatabase || process.env.HARDWARE_DATABASE === 'realtime') {
    const { realtimeDatabase, findRoom101 } = require('../realtime-database');
    const database = req.app?.locals.realtimeDatabase || realtimeDatabase();
    const room = await findRoom101(database);
    if (!room) throw new HttpError(404, 'Room 101 is missing.');
    const [temperature, humidity, co2_ppm, mq135_raw] = values;
    const latest = {
      room_id: room.id, observed_ms: observedMs, temperature, humidity, co2_ppm, mq135_raw,
      ...(typeof humidifierOn === 'boolean' ? { humidifier_on: humidifierOn } : {}),
      ...(humidifierSession ? { humidifier_session: humidifierSession } : {}),
      ...(humidifierMode ? { humidifier_mode: humidifierMode } : {})
    };
    await database.ref('hardware_latest').child(String(room.id)).transaction(current =>
      current && Number(current.observed_ms) >= observedMs ? undefined : latest
    );
    return res.json({ ok: true });
  }

  const [[room]] = await pool.query('SELECT id FROM rooms WHERE room_no = 101');
  if (!room) throw new HttpError(404, 'Room 101 is missing.');

  await pool.query(
    `INSERT INTO hardware_latest (room_id, observed_ms, temperature, humidity, co2_ppm, mq135_raw)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       temperature = IF(VALUES(observed_ms) > observed_ms, VALUES(temperature), temperature),
       humidity = IF(VALUES(observed_ms) > observed_ms, VALUES(humidity), humidity),
       co2_ppm = IF(VALUES(observed_ms) > observed_ms, VALUES(co2_ppm), co2_ppm),
       mq135_raw = IF(VALUES(observed_ms) > observed_ms, VALUES(mq135_raw), mq135_raw),
       observed_ms = GREATEST(observed_ms, VALUES(observed_ms))`,
    [room.id, observedMs, ...values]
  );
  res.json({ ok: true });
}));

module.exports = router;
