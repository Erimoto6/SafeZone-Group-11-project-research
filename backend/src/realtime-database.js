const { applicationDefault, initializeApp } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');

let database;

function realtimeDatabase() {
  if (!database) {
    const databaseURL = process.env.FIREBASE_DATABASE_URL;
    if (!databaseURL) throw new Error('Set FIREBASE_DATABASE_URL to use Realtime Database.');

    const app = initializeApp({
      databaseURL,
      projectId: process.env.FIREBASE_PROJECT_ID,
      credential: applicationDefault()
    });
    database = getDatabase(app);
  }
  return database;
}

module.exports = { realtimeDatabase };
