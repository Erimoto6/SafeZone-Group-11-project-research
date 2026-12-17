// SQL pool for legacy deployments. Realtime Database mode does not open a SQL connection.
require('dotenv').config({ quiet: true });
const fs = require('node:fs');
const mysql = require('mysql2/promise');

async function sqlDisabled() {
  throw new Error('SQL access is disabled while DB_DRIVER=realtime.');
}

const caPath = process.env.DB_SSL_CA_PATH;

const usePostgres = process.env.DB_DRIVER === 'postgres';
const pool = process.env.DB_DRIVER === 'realtime' ? {
  query: sqlDisabled, getConnection: sqlDisabled, end: async () => {}
} : usePostgres ? require('./postgres').createPostgresPool({
  host: process.env.DB_SOCKET || process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 5432,
  user: process.env.DB_USER || 'safezone_app',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'safezone',
  ssl: caPath ? { ca: fs.readFileSync(caPath, 'utf8'), rejectUnauthorized: true } : undefined
}) : mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'safezone_app',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'safezone',
  ssl: caPath ? {
    ca: fs.readFileSync(caPath, 'utf8'),
    rejectUnauthorized: true,
    verifyIdentity: true
  } : undefined,
  socketPath: process.env.DB_SOCKET || undefined,   // only used for local testing
  waitForConnections: true,
  connectionLimit: 10,
  charset: 'utf8mb4',
  decimalNumbers: true          // DECIMAL columns come back as numbers, not text
});

module.exports = { pool };
