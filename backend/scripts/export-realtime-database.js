// Export a consistent PostgreSQL snapshot with stable keys for Realtime Database.
const { writeFile } = require('node:fs/promises');
const { Client, types } = require('pg');

const primaryKeys = {
  users: ['id'],
  rooms: ['id'],
  settings: ['setting_key'],
  system_logs: ['id'],
  account_recovery: ['user_id'],
  password_resets: ['id'],
  sms_recipients: ['id'],
  student_profiles: ['user_id'],
  thresholds: ['metric'],
  alerts: ['id'],
  device_status: ['id'],
  electricity_usage: ['room_id'],
  hardware_latest: ['room_id'],
  reading_hourly: ['id'],
  room_devices: ['id'],
  simulation_history: ['room_id', 'bucket_ms'],
  simulation_state: ['room_id'],
  alert_archives: ['user_id', 'alert_id'],
  notification_log: ['id']
};

async function main() {
  const output = process.argv[2];
  if (!output) throw new Error('Pass a path for the private snapshot JSON file.');
  const source = new Client({
    options: '-c timezone=UTC',
    types: {
      getTypeParser(oid, format) {
        // PostgreSQL timestamps without a zone in SafeZone represent UTC.
        if (oid === 1114) return value => value.replace(' ', 'T') + 'Z';
        return types.getTypeParser(oid, format);
      }
    }
  });
  const snapshot = Object.create(null);
  const counts = {};
  try {
    await source.connect();
    await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const [table, columns] of Object.entries(primaryKeys)) {
      const { rows } = await source.query(`SELECT * FROM public."${table}"`);
      snapshot[table] = Object.fromEntries(rows.map(row => {
        const key = columns.map(column => row[column]).join('_');
        if (!key || /[.#$/\[\]\x00-\x1f\x7f]/.test(key)) {
          throw new Error(`Invalid Realtime Database key in ${table}.`);
        }
        return [key, row];
      }));
      if (Object.keys(snapshot[table]).length !== rows.length) {
        throw new Error(`Duplicate export key in ${table}.`);
      }
      counts[table] = rows.length;
    }
    await source.query('COMMIT');
  } finally {
    await source.end();
  }
  let document = snapshot;
  if (process.argv.includes('--runtime')) {
    const { simulation_history, reading_hourly, ...core } = snapshot;
    document = { core, simulation_history, reading_hourly };
  }
  await writeFile(output, JSON.stringify(document), { mode: 0o600, flag: 'wx' });
  console.table(counts);
  console.log(`Private snapshot saved to ${output}`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
