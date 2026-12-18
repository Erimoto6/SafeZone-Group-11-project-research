// Calculate one room's readings, energy delta and alerts independently of persistence.
const inventory = require('./room-devices');

const KEYS = ['temp', 'hum', 'co2'];
const BASE = { temp: 27.4, hum: 58, co2: 827 };
const COOLED = { temp: 26, hum: 54, co2: 600 };
const LABELS = { temp: 'Temperature', hum: 'Humidity', co2: 'CO₂' };
const rank = { normal: 0, warning: 1, exceeded: 2 };
const level = (value, t) => value >= t.limit ? 'exceeded' : value >= t.warn ? 'warning' : 'normal';

function thresholdAlert(metric, value, threshold, type) {
  return {
    type, metric, value,
    title: type === 'warning' ? `${LABELS[metric]} Near Limit` : `High ${LABELS[metric]} Level`,
    body: `${LABELS[metric]} reached ${value.toFixed(metric === 'temp' ? 1 : 0)}. Warning: ${threshold.warn}; limit: ${threshold.limit}.`
  };
}

function stepRoom(s, thresholds, need, devices, now, startedAt) {
  const previousWorst = Math.max(...KEYS.map(k => rank[s[k + '_level']]));
  const oldFan = !!s.fan_on;
  // W * milliseconds / 3,600,000,000 = kWh. Never charge for server downtime.
  const elapsedMs = Math.max(0, Math.min(now - new Date(s.last_step_at).getTime(), now - startedAt));
  const rated = devices ? inventory.totals(devices) : {
    activeLightWatts: 0, fanWatts:s.fan_watts
  };
  const fanKwh = (oldFan ? rated.fanWatts : 0) * elapsedMs / 3600000000;
  const events = [];
  for (const k of KEYS) {
    const t = thresholds[k];
    if (s.scenario === k && !s.fan_on) {
      const normal = s[k] < t.warn;
      const step = (normal ? Math.max(t.warn - s.start_value, t.limit - t.warn) : t.limit - t.warn) / 6;
      const ceiling = normal ? t.warn : t.limit;
      const epsilon = Number.EPSILON * Math.max(1, Math.abs(ceiling)) * 16;
      s[k] = ceiling - s[k] <= step + epsilon ? ceiling : s[k] + step;
      // Keep the source active at the limit until ventilation clears it or Reset is used.
    } else {
      const target = s.fan_on ? Math.min(COOLED[k], t.warn - (t.limit - t.warn) / 2) : BASE[k];
      s[k] += (target - s[k]) * 0.18;
    }
    const next = level(s[k], t);
    if (rank[next] > rank[s[k + '_level']]) {
      const alert = thresholdAlert(k, s[k], t, next);
      events.push({ ...alert, body: alert.body + ' No SMS was sent.' });
    }
    s[k + '_level'] = next;
  }
  const worst = Math.max(...KEYS.map(k => rank[s[k + '_level']]));
  if (oldFan && worst === 0) s.scenario = null;
  if (s.vent_mode === 'auto') {
    if (worst >= need) s.fan_on = 1;
    else if (worst === 0) s.fan_on = 0;
  }
  if (!!s.fan_on !== oldFan) events.push({ type: 'ventilation', title: s.fan_on ? 'Ventilation Activated' : 'Ventilation Stopped', body: 'Shared demo fan state changed. No hardware command was sent.' });
  if (worst === 0 && previousWorst > 0) events.push({ type: 'normal', title: 'System Normal', body: 'All shared demo readings are back within the configured limits.' });
  return { events, fanKwh, elapsedMs };
}

module.exports = { KEYS, BASE, level, rank, thresholdAlert, stepRoom };
