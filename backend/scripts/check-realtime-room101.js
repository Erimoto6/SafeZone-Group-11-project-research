// Forward one real local reading through an isolated copy of the hardware API.
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const express = require('express');
const { getApps, deleteApp } = require('firebase-admin/app');

process.env.HARDWARE_DATABASE = 'realtime';
process.env.HARDWARE_FORWARD_KEY = randomBytes(32).toString('hex');

const router = require('../src/routes/iot');
const { realtimeDatabase, findRoom101 } = require('../src/realtime-database');
const fields = ['temperature', 'humidity', 'co2_ppm', 'mq135_raw'];

async function main() {
  const sourceOffset = Number(process.env.HARDWARE_SOURCE_UTC_OFFSET_MINUTES ?? 0);
  if (!Number.isInteger(sourceOffset) || sourceOffset < -720 || sourceOffset > 840) {
    throw new Error('Set HARDWARE_SOURCE_UTC_OFFSET_MINUTES to the forwarder’s configured offset.');
  }
  const local = await fetch('http://127.0.0.1:3000/api/iot/latest', {
    signal: AbortSignal.timeout(5000)
  });
  if (!local.ok) throw new Error(`Local hardware dashboard returned HTTP ${local.status}.`);
  const { reading } = await local.json();
  if (reading?.device_id !== 'SZ-ROOM101') throw new Error('The local dashboard has no Room 101 reading.');

  const payload = {
    device_id: reading.device_id,
    observed_ms: Date.parse(reading.created_at) - sourceOffset * 60000,
    ...Object.fromEntries(fields.map(field => [field, reading[field] == null ? null : Number(reading[field])]))
  };
  const age = Date.now() - payload.observed_ms;
  if (!Number.isFinite(age) || age > 120000 || age < -60000) {
    throw new Error('Wait for a current local reading and check that the timestamp offset matches the forwarder.');
  }

  const room = await findRoom101();
  if (!room) throw new Error('Room 101 is missing from the Firebase rooms data.');
  const latest = realtimeDatabase().ref('hardware_latest').child(String(room.id));
  const previous = (await latest.get()).val();
  if (previous?.observed_ms >= payload.observed_ms) {
    throw new Error('Firebase already has this reading or a newer one. Wait for another reading and retry.');
  }

  const app = express();
  app.use(express.json(), router);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/readings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Key': process.env.HARDWARE_FORWARD_KEY },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000)
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || `Test API returned HTTP ${response.status}.`);
    const saved = (await latest.get()).val();
    if (saved?.observed_ms !== payload.observed_ms ||
        fields.some(field => (saved[field] ?? null) !== payload[field])) {
      throw new Error('Firebase read-back did not match the reading sent through the test API.');
    }
    console.log(`Room 101 API write and Firebase read-back passed (${new Date(saved.observed_ms).toISOString()}).`);
  } finally {
    server.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => Promise.all(getApps().map(deleteApp)));
