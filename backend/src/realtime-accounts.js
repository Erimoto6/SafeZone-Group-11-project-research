const { realtimeDatabase } = require('./realtime-database');
const { allocateId, preserveId, mutateRealtime } = require('./realtime-mutations');
const { HttpError } = require('./http');

const values = collection => Object.values(collection || {});
const active = (data, id) => data.users?.[id]?.is_active === 1 ? data.users[id] : null;

function assertCurrent(data, account) {
  const current = active(data, account.id);
  if (!current || current.token_version !== account.token_version) {
    throw new HttpError(401, 'Your session has expired. Please log in again.');
  }
  return current;
}

function removeUnusedResets(data, id) {
  for (const reset of values(data.password_resets)) {
    if (reset.user_id !== id || reset.used_at) continue;
    preserveId(data, 'password_resets', reset.id);
    delete data.password_resets[reset.id];
  }
}

function checkUnique(data, id, fields) {
  const messages = {
    email: 'This web mail is already registered.',
    phone: 'This mobile number is already registered.',
    username: 'That username is already taken.'
  };
  for (const [column, value] of Object.entries(fields)) {
    if (value && values(data.users).some(row => row.id !== id && row[column] === value)) {
      throw new HttpError(409, messages[column]);
    }
  }
}

function createRealtimeAccounts(database = realtimeDatabase()) {
  const users = database.ref('users');
  const mutate = change => mutateRealtime(database, change);
  return {
    async list() {
      const [accounts, profiles] = await Promise.all([users.get(), database.ref('student_profiles').get()]);
      return [values(accounts.val()).filter(row => row.is_active === 1 ||
        (row.role === 'viewer' && row.email_kind === 'student')).sort((a,b) => a.id-b.id),
      values(profiles.val())];
    },
    create({role, username, fullName, email, kind, phone, passwordHash, profile}) {
      const now = new Date().toISOString();
      return mutate(data => {
        checkUnique(data, null, {email, phone, username});
        const id = allocateId(data, 'users');
        const user = { id, role, username: username || null, full_name: fullName || null,
          email, email_kind: kind, phone, password_hash: passwordHash, token_version: 0,
          is_active: 1, created_at: now, updated_at: now };
        data.users = { ...data.users, [id]: user };
        if (role === 'viewer' && kind === 'student' && profile) {
          data.student_profiles = { ...data.student_profiles, [id]: {
            user_id: id, course_code: profile.courseCode, section: profile.section
          } };
        }
        const recipient = values(data.sms_recipients).find(row => row.phone === phone);
        if (recipient) {
          recipient.user_id = id;
          if (role === 'admin') recipient.role = 'Admin';
        } else {
          const smsId = allocateId(data, 'sms_recipients');
          data.sms_recipients = { ...data.sms_recipients, [smsId]: {
            id: smsId, user_id: id, name: fullName || 'Unnamed user', phone, sms_enabled: 1,
            role: role === 'admin' ? 'Admin' : kind === 'faculty' ? 'Faculty' : 'Student', created_at: now
          } };
        }
        return user;
      });
    },
    deleteAccount(id, authorize) {
      return mutate(data => {
        authorize(data.users?.[id]);
        preserveId(data, 'users', id);
        delete data.users[id];
        for (const name of ['student_profiles','account_recovery','password_resets','alert_archives','sms_recipients']) {
          for (const [key, row] of Object.entries(data[name] || {})) {
            if (row.user_id !== id) continue;
            if (Number.isSafeInteger(row.id)) preserveId(data, name, row.id);
            delete data[name][key];
          }
        }
        for (const row of values(data.thresholds)) if (row.updated_by === id) delete row.updated_by;
        for (const row of values(data.notification_log)) if (row.user_id === id) delete row.user_id;
        return true;
      });
    },
    async readProfile(id) {
      const profile = (await database.ref('student_profiles').child(String(id)).get()).val();
      return profile ? { courseCode: profile.course_code, section: profile.section } : null;
    },
    saveProfile(account, profile) {
      return mutate(data => {
        const user = assertCurrent(data, account);
        if (user.role !== 'viewer' || user.email_kind !== 'student') throw new HttpError(403, 'Student accounts only.');
        data.student_profiles = { ...data.student_profiles, [user.id]: {
          user_id: user.id, course_code: profile.courseCode, section: profile.section
        } };
        return profile;
      });
    },
    changeEmail(account, email, kind) {
      const now = new Date().toISOString();
      return mutate(data => {
        const user = assertCurrent(data, account);
        checkUnique(data, user.id, { email });
        if (user.email !== email) removeUnusedResets(data, user.id);
        Object.assign(user, { email, email_kind: kind, updated_at: now });
        return user;
      });
    },
    changePassword(account, hash) {
      const now = new Date().toISOString();
      return mutate(data => {
        const user = assertCurrent(data, account);
        Object.assign(user, { password_hash: hash, token_version: user.token_version + 1, updated_at: now });
        removeUnusedResets(data, user.id);
        return user;
      });
    },
    requestReset(identity, codeHash, lifetimeMs, resendMs) {
      const now = Date.now();
      return mutate(data => {
        const user = values(data.users).find(row => row.is_active === 1 && row[identity.column] === identity.value);
        if (!user) return null;
        const pending = values(data.password_resets).filter(row => row.user_id === user.id && !row.used_at);
        // Apply the same cooldown across identifiers and instances for this account.
        if (pending.some(row => now - Date.parse(row.created_at) < resendMs)) return null;
        const id = allocateId(data, 'password_resets');
        removeUnusedResets(data, user.id);
        data.password_resets = { ...data.password_resets, [id]: {
          id, user_id: user.id, attempts: 0, code_hash: codeHash(user.email),
          created_at: new Date(now).toISOString(), expires_at: new Date(now + lifetimeMs).toISOString()
        } };
        return { id: user.id, email: user.email };
      });
    },
    verifyReset(identity, matches, maxAttempts) {
      const now = Date.now();
      return mutate(data => {
        const user = values(data.users).find(row => row.is_active === 1 && row[identity.column] === identity.value);
        if (!user) return null;
        const reset = values(data.password_resets).filter(row => row.user_id === user.id &&
          !row.used_at && !row.verified_at && Date.parse(row.expires_at) > now).sort((a,b) => b.id-a.id)[0];
        if (!reset || reset.attempts >= maxAttempts) return null;
        reset.attempts++;
        if (!matches(user.email, reset.code_hash)) return null;
        reset.verified_at = new Date(now).toISOString();
        return { id: reset.id, user_id: user.id, reset_email: user.email };
      });
    },
    consumeReset(grant, matchesEmail, hash, lifetimeMs) {
      const now = Date.now();
      return mutate(data => {
        const user = active(data, grant.sub);
        const reset = data.password_resets?.[grant.rid];
        const verified = Date.parse(reset?.verified_at);
        if (!user || !matchesEmail(user.email) || !reset || reset.user_id !== user.id || reset.used_at ||
            !(verified > now - lifetimeMs)) return false;
        reset.used_at = new Date(now).toISOString();
        Object.assign(user, { password_hash: hash, token_version: user.token_version + 1, updated_at: reset.used_at });
        removeUnusedResets(data, user.id);
        return true;
      });
    },
    logResetDelivery({ id: userId, email }, status, error) {
      const createdAt = new Date().toISOString();
      return mutate(data => {
        const id = allocateId(data, 'notification_log');
        data.notification_log = { ...data.notification_log, [id]: {
          id, purpose: 'password_reset', channel: 'email', to_address: email, status,
          user_id: data.users?.[userId] ? userId : null, error: error ?? null, created_at: createdAt
        } };
        return true;
      });
    },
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
        if (!current) return current;
        if (current.is_active !== 1 || current.token_version !== user.token_version) return undefined;
        return { ...current, last_login_at: new Date().toISOString() };
      });
      return result.committed && result.snapshot.exists();
    }
  };
}

module.exports = { createRealtimeAccounts };
