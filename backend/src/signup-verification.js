const { createHmac, randomBytes, randomInt, timingSafeEqual } = require('node:crypto');
const { HttpError } = require('./http');

const CODE_MINUTES = 10;
const CODE_LIFETIME = CODE_MINUTES * 60_000;
const RESEND_DELAY = 30_000;
const SEND_WINDOW = 3_600_000;
const MAX_PENDING = 5000;

function createSignupVerification(secret) {
  let local = {};
  const digest = (purpose, value) => createHmac('sha256', secret)
    .update(JSON.stringify(['signup-v1', purpose, value])).digest('hex');
  const equal = (a, b) => typeof a === 'string' && a.length === b.length &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const invalidCode = () => new HttpError(400, 'That code is incorrect or has expired. Request a new code if needed.');

  // Firebase transactions coordinate concurrent requests and survive a Render restart.
  // Local SQL installations keep these short-lived challenges in the server process.
  async function update(database, email, change) {
    const key = digest('email', email);
    const now = Date.now();
    let outcome;
    const apply = current => {
      const entries = current || {};
      for (const [id, row] of Object.entries(entries)) {
        if (Math.max(row.windowStart + SEND_WINDOW, row.expiresAt) <= now) delete entries[id];
      }
      const result = change(entries[key], now, Object.keys(entries).length);
      outcome = result.outcome;
      if (result.row) entries[key] = result.row;
      return entries;
    };
    if (database) await database.ref('signup_verifications').transaction(apply, undefined, false);
    else local = apply(local);
    if (outcome instanceof HttpError) throw outcome;
    return outcome;
  }

  return {
    async send(database, email, deliver) {
      const code = String(randomInt(100000, 1000000));
      const id = randomBytes(16).toString('hex');
      const codeHash = digest('code', [email, id, code]);
      await update(database, email, (row, now, size) => {
        if (row && row.sentAt + RESEND_DELAY > now) {
          return { outcome: new HttpError(429, 'Wait 30 seconds before requesting another code.') };
        }
        const windowStart = row && row.windowStart + SEND_WINDOW > now ? row.windowStart : now;
        const sentCount = windowStart === row?.windowStart ? row.sentCount : 0;
        if (sentCount >= 5 || (!row && size >= MAX_PENDING)) {
          return { outcome: new HttpError(429, 'Too many verification requests. Try again later.') };
        }
        return { row: { id, codeHash, sentAt: now, expiresAt: now + CODE_LIFETIME,
          attempts: 0, windowStart, sentCount: sentCount + 1 } };
      });
      try {
        await deliver(email, code, CODE_MINUTES);
        await update(database, email, row => row?.id === id ? { row: { ...row, delivered: true } } : {});
      } catch (error) {
        await update(database, email, row => row?.id === id
          ? { row: { ...row, expiresAt: 0 } } : {}).catch(() => {});
        throw error;
      }
    },

    async verify(database, email, code) {
      const token = randomBytes(32).toString('hex');
      await update(database, email, (row, now) => {
        if (!row?.delivered || !row.codeHash || row.expiresAt <= now || row.attempts >= 5) {
          return { outcome: invalidCode() };
        }
        if (!equal(row.codeHash, digest('code', [email, row.id, code]))) {
          return { row: { ...row, attempts: row.attempts + 1 }, outcome: invalidCode() };
        }
        const { codeHash, ...rest } = row;
        return { row: { ...rest, grantHash: digest('grant', token), expiresAt: now + CODE_LIFETIME } };
      });
      return token;
    },

    async consume(database, email, token) {
      const bad = () => new HttpError(400, 'Verify your PUP webmail before creating your account.');
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw bad();
      await update(database, email, (row, now) => {
        if (!row || row.expiresAt <= now || !equal(row.grantHash, digest('grant', token))) {
          return { outcome: bad() };
        }
        const { grantHash, ...rest } = row;
        return { row: rest };
      });
    }
  };
}

module.exports = { createSignupVerification };
