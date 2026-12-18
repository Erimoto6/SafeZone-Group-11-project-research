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

async function findRoom101(database = realtimeDatabase()) {
  const rooms = await database.ref('rooms').get();
  return Object.values(rooms.val() || {}).find(room => room.room_no === 101);
}

// Keep high-volume history outside the subtree used by account and room transactions.
function runtimeDatabase(database = realtimeDatabase()) {
  const core = database.ref('core');
  return {
    ref(path) {
      if (!path) return core;
      if (['simulation_history', 'reading_hourly', 'signup_verifications'].includes(path)) return database.ref(path);
      return core.child(path);
    }
  };
}

module.exports = { realtimeDatabase, runtimeDatabase, findRoom101 };
