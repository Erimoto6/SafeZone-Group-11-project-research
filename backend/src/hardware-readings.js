const { KEYS } = require('./simulation-step');

const HARDWARE_MAX_AGE_MS = 120000;
const fields = { temp: 'temperature', hum: 'humidity', co2: 'co2_ppm' };
const hardwareEnabled = () => process.env.HARDWARE_DIRECT_FIREBASE === 'true' ||
  process.env.HARDWARE_FORWARD_KEY?.length >= 32;

function freshHardwareSample(reading, now) {
  const observed = Number(reading?.observed_ms);
  if (!Number.isSafeInteger(observed) || observed < now - HARDWARE_MAX_AGE_MS || observed > now + 60000) return null;
  const readings = {};
  for (const key of KEYS) {
    const value = reading[fields[key]];
    if (value != null && Number.isFinite(Number(value))) readings[key] = Number(value);
  }
  return { observed, readings };
}

module.exports = { hardwareEnabled, freshHardwareSample };
