// Run beside the hardware dashboard to forward the latest Room 101 reading.
const { setTimeout: delay } = require('node:timers/promises');
// Use the source server's UTC offset when local MySQL timestamps are labeled UTC.
const sourceOffset = Number(process.env.HARDWARE_SOURCE_UTC_OFFSET_MINUTES || 0);
const key = process.env.HARDWARE_FORWARD_KEY;
const endpoint = 'https://safezone-group-11-project-research.onrender.com/api/iot/readings';

function numberOrNull(value) {
  return value == null ? null : Number(value);
}

async function forward() {
  let lastSent;
  while (true) {
    try {
      const local = await fetch('http://127.0.0.1:3000/api/iot/latest', {
        signal: AbortSignal.timeout(5000)
      });
      if (!local.ok) throw new Error(`Local dashboard returned HTTP ${local.status}`);
      const { reading } = await local.json();

      if (reading?.device_id === 'SZ-ROOM101' && reading.id !== lastSent) {
        const payload = {
          device_id: reading.device_id,
          observed_ms: Date.parse(reading.created_at) - sourceOffset * 60000,
          temperature: numberOrNull(reading.temperature),
          humidity: numberOrNull(reading.humidity),
          co2_ppm: numberOrNull(reading.co2_ppm),
          mq135_raw: numberOrNull(reading.mq135_raw)
        };
        if (typeof reading.humidifier_on === 'boolean') payload.humidifier_on = reading.humidifier_on;
        const remote = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Device-Key': key },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(90000)
        });
        if (!remote.ok) {
          const details = await remote.json().catch(() => null);
          const message = typeof details?.error === 'string' ? ': ' + details.error.slice(0, 180) : '';
          throw new Error(`Render returned HTTP ${remote.status}${message}`);
        }
        lastSent = reading.id;
        console.log('Room 101 reading forwarded.', reading.created_at);
      }
    } catch (error) {
      console.error('Hardware forwarding:', error.message);
    }
    await delay(5000);
  }
}

if (!key || key.length < 32) {
  console.error('Set HARDWARE_FORWARD_KEY to the same private value as Render.');
  process.exitCode = 1;
} else if (!Number.isInteger(sourceOffset) || sourceOffset < -720 || sourceOffset > 840) {
  console.error('Set HARDWARE_SOURCE_UTC_OFFSET_MINUTES to a valid UTC offset in minutes.');
  process.exitCode = 1;
} else {
  forward();
}
