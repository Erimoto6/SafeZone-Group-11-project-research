const fs = require('node:fs');
const mysql = require('mysql2/promise');
const { Client } = require('pg');

const tables = [
  'users', 'rooms', 'account_recovery', 'alerts', 'device_status',
  'electricity_usage', 'hardware_latest', 'password_resets', 'reading_hourly',
  'room_devices', 'settings', 'simulation_history', 'simulation_state',
  'sms_recipients', 'student_profiles', 'system_logs', 'thresholds',
  'alert_archives', 'notification_log'
];
const identifier = name => '"' + name.replaceAll('"', '""') + '"';

async function copy() {
  if (!process.env.AIVEN_PASSWORD || !process.env.PGPASSWORD || !process.env.AIVEN_CA_FILE) {
    throw new Error('Set AIVEN_PASSWORD, PGPASSWORD and AIVEN_CA_FILE before running.');
  }

  const source = await mysql.createConnection({
    host: 'mysql-18a7902a-elainegamer865-a882.c.aivencloud.com',
    port: 28915,
    user: 'avnadmin',
    database: 'safezone',
    password: process.env.AIVEN_PASSWORD,
    ssl: {
      ca: fs.readFileSync(process.env.AIVEN_CA_FILE, 'utf8'),
      verifyIdentity: true
    },
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true
  });
  const destination = new Client({
    host: '127.0.0.1',
    port: 9470,
    user: 'safezone_app',
    database: 'safezone',
    password: process.env.PGPASSWORD,
    connectionTimeoutMillis: 10000
  });

  try {
    await destination.connect();
    await source.query("SET SESSION time_zone = '+00:00'");
    await source.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await source.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    await destination.query('BEGIN');
    await destination.query("SET LOCAL TIME ZONE 'UTC'");
    await destination.query('LOCK TABLE ' + tables.map(t => 'public.' + identifier(t)).join(', ') + ' IN EXCLUSIVE MODE');

    for (const table of tables) {
      const target = 'public.' + identifier(table);
      const empty = await destination.query('SELECT 1 FROM ' + target + ' LIMIT 1');
      if (empty.rowCount) throw new Error('Destination table ' + table + ' already contains rows.');
    }

    const { rows: identities } = await destination.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND is_identity = 'YES'"
    );

    for (const table of tables) {
      const target = 'public.' + identifier(table);
      const [rows, fields] = await source.query('SELECT * FROM `' + table + '`');
      const columns = fields.map(field => field.name);
      const fieldList = columns.map(identifier).join(', ');
      for (let start = 0; start < rows.length; start += 200) {
        const values = [];
        const slots = rows.slice(start, start + 200).map(row => {
          return '(' + columns.map(column => {
            values.push(row[column]);
            return '$' + values.length;
          }).join(', ') + ')';
        });
        await destination.query('INSERT INTO ' + target + ' (' + fieldList + ') VALUES ' + slots.join(', '), values);
      }

      for (const identity of identities.filter(row => row.table_name === table)) {
        const column = identifier(identity.column_name);
        const { rows: [result] } = await destination.query('SELECT MAX(' + column + ')::text AS largest FROM ' + target);
        const next = BigInt(result.largest ?? '0') + 1n;
        await destination.query('ALTER TABLE ' + target + ' ALTER COLUMN ' + column + ' RESTART WITH ' + next);
      }
      console.log(table + ': ' + rows.length + ' rows copied');
    }

    await destination.query('COMMIT');
    console.log('Copy complete. PostgreSQL changes committed.');
  } catch (error) {
    await destination.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await Promise.allSettled([destination.end(), source.end()]);
  }
}

copy().catch(error => {
  console.error('Copy failed. PostgreSQL changes were rolled back if the transaction started.');
  console.error(error.code || error.message);
  process.exitCode = 1;
});
