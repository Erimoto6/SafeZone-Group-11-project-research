const { realtimeDatabase } = require('./realtime-database');

function createRealtimeAccounts(database = realtimeDatabase()) {
  const users = database.ref('users');
  return {
    async findActiveById(id) {
      if (!Number.isSafeInteger(id) || id < 1) return null;
      const user = (await users.child(String(id)).get()).val();
      return user?.is_active === 1 ? user : null;
    },
    async findActiveByIdentifier(column, value) {
      const snapshot = await users.orderByChild(column).equalTo(value).get();
      return Object.values(snapshot.val() || {}).find(user => user.is_active === 1) || null;
    },
    async recordLogin(user) {
      const result = await users.child(String(user.id)).transaction(current => {
        if (current?.is_active !== 1 || current.token_version !== user.token_version) return undefined;
        return { ...current, last_login_at: new Date().toISOString() };
      });
      return result.committed;
    }
  };
}

module.exports = { createRealtimeAccounts };
