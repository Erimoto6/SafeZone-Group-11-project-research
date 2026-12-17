// Keep the pool and transaction result shape used by the existing API.
const { Pool, types } = require('pg');

const insertIds = new Set(['users', 'rooms', 'alerts', 'sms_recipients', 'password_resets']);
const conflicts = {
  settings: 'setting_key',
  student_profiles: 'user_id',
  simulation_history: 'room_id, bucket_ms'
};

function prepare(sql, args) {
  const table = /^\s*INSERT (?:IGNORE )?INTO (\w+)/i.exec(sql)?.[1];
  if (table === 'hardware_latest') {
    sql = sql.split(/ON DUPLICATE KEY UPDATE/i)[0] + `
      ON CONFLICT (room_id) DO UPDATE SET
        temperature = EXCLUDED.temperature,
        humidity = EXCLUDED.humidity,
        co2_ppm = EXCLUDED.co2_ppm,
        mq135_raw = EXCLUDED.mq135_raw,
        observed_ms = EXCLUDED.observed_ms
      WHERE EXCLUDED.observed_ms > hardware_latest.observed_ms`;
  } else if (conflicts[table]) {
    const parts = sql.split(/ON DUPLICATE KEY UPDATE/i);
    if (parts.length === 2) {
      const update = parts[1].replace(/VALUES\((\w+)\)/gi, 'EXCLUDED.$1');
      const qualifiedUpdate = table === 'simulation_history'
        ? update.replace(/(=\s*(?:(?:LEAST|GREATEST)\()?)(\w+)(?=\s*[+,])/gi, '$1simulation_history.$2')
        : update;
      sql = parts[0] + `ON CONFLICT (${conflicts[table]}) DO UPDATE SET ${qualifiedUpdate}`;
    }
  }
  if (/^\s*INSERT IGNORE/i.test(sql)) {
    sql = sql.replace(/INSERT IGNORE/i, 'INSERT') + ' ON CONFLICT DO NOTHING';
  }
  if (insertIds.has(table)) sql += ' RETURNING id';
  sql = sql
    .replace(/DATE_(ADD|SUB)\((NOW\(\)|CURRENT_TIMESTAMP),\s*INTERVAL (\?|\d+) (MINUTE|DAY)\)/gi,
      (_, op, base, amount, unit) => `(${base} ${op.toUpperCase() === 'ADD' ? '+' : '-'} ${amount} * INTERVAL '1 ${unit}')`)
    .replace(/UNIX_TIMESTAMP\(([^)]+)\)/gi, 'EXTRACT(EPOCH FROM $1)')
    .replace(/NOW\(3\)/gi, 'CURRENT_TIMESTAMP(3)')
    .replace(/LOCK IN SHARE MODE/gi, 'FOR SHARE')
    .replace(/\? IS NULL/gi, 'CAST(? AS bigint) IS NULL')
    .replace(/SUM\(vent_mode = 'auto'\)/gi, "COUNT(*) FILTER (WHERE vent_mode = 'auto')")
    .replace(/\bAS (courseCode|firstAt|lastAt)\b/g, 'AS "$1"')
    .replace(/\x60(\w+)\x60/g, '"$1"');

  const values = [];
  const bind = (value) => {
    // The migrated timestamp columns store UTC without a time zone.
    if (value instanceof Date) value = value.toISOString();
    if (typeof value === 'boolean') value = Number(value);
    values.push(value);
    return `$${values.length}`;
  };
  let index = 0;
  sql = sql.replace(/'[^']*(?:''[^']*)*'|\?/g, (token) => {
    if (token !== '?') return token;
    const value = args[index++];
    if (!Array.isArray(value)) return bind(value);
    return value.length ? value.map(item => Array.isArray(item)
      ? `(${item.map(bind).join(', ')})`
      : bind(item)).join(', ') : 'NULL';
  });
  if (index !== args.length) throw new Error('SQL parameter count mismatch.');
  return { text: sql, values };
}

function createPostgresPool(config) {
  const pool = new Pool({
    ...config,
    max: 10,
    options: '-c timezone=UTC',
    types: {
      getTypeParser(oid, format) {
        if (oid === 20 || oid === 1700) return Number;
        if (oid === 1114) return value => new Date(value.replace(' ', 'T') + 'Z');
        return types.getTypeParser(oid, format);
      }
    }
  });
  pool.on('error', error => console.error('PostgreSQL pool:', error.message));

  async function query(connection, sql, args = []) {
    try {
      const result = await connection.query(prepare(sql, args));
      if (result.command === 'SELECT') return [result.rows];
      return [{ affectedRows: result.rowCount, insertId: result.rows[0]?.id }];
    } catch (error) {
      if (error.code === '23505') {
        error.code = 'ER_DUP_ENTRY';
        error.sqlMessage = error.constraint;
      } else if (error.code === '42P01') {
        error.code = 'ER_NO_SUCH_TABLE';
      }
      throw error;
    }
  }

  return {
    query: (sql, args) => query(pool, sql, args),
    async getConnection() {
      const client = await pool.connect();
      return {
        query: (sql, args) => query(client, sql, args),
        beginTransaction: () => client.query('BEGIN'),
        commit: () => client.query('COMMIT'),
        rollback: () => client.query('ROLLBACK'),
        release: () => client.release()
      };
    },
    end: () => pool.end()
  };
}

module.exports = { createPostgresPool };
