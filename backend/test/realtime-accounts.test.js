const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const express = require('express');
const bcrypt = require('bcryptjs');
const { createRealtimeAccounts } = require('../src/realtime-accounts');

process.env.JWT_SECRET = 'safezone-realtime-accounts-test-secret';
const authRoutes = require('../src/routes/auth');

test('Firebase sign-in preserves existing hashes and revokes sessions after account changes', async () => {
  let user = {
    id: 1, role: 'admin', username: 'admin', is_active: 1, token_version: 5,
    password_hash: await bcrypt.hash('fixture-password', 4)
  };
  const database = {
    ref(path) {
      assert.equal(path, 'users');
      return {
        child(id) {
          assert.equal(id, '1');
          return {
            get: async () => ({ val: () => user }),
            async transaction(update) {
              const changed = update(user);
              if (!changed) return { committed: false };
              user = changed;
              return { committed: true };
            }
          };
        },
        orderByChild(column) {
          return { equalTo: value => ({
            get: async () => ({ val: () => user[column] === value ? { 1: user } : null })
          }) };
        }
      };
    }
  };
  const app = express();
  app.locals.accounts = createRealtimeAccounts(database);
  app.use(express.json(), authRoutes);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const login = await fetch(base + '/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'admin', password: 'fixture-password', as: 'admin' })
    });
    assert.equal(login.status, 200);
    const { token, user: publicAccount } = await login.json();
    assert.equal(publicAccount.username, 'admin');
    assert.equal(publicAccount.password_hash, undefined);
    assert.ok(user.last_login_at);
    const headers = { Authorization: 'Bearer ' + token };
    assert.equal((await fetch(base + '/me', { headers })).status, 200);
    user.token_version++;
    assert.equal((await fetch(base + '/me', { headers })).status, 401);
  } finally {
    server.close();
  }
});
