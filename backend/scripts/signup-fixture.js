// Used by disposable integration scripts with email delivery disabled.
const assert = require('node:assert/strict');
const { lastCodes } = require('../src/mail');
const { normEmail } = require('../src/validate');

async function signupGrant(post, email) {
  const sent = await post('/auth/register/code', { email });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const code = lastCodes.get(normEmail(email));
  assert.match(code, /^\d{6}$/);
  const verified = await post('/auth/register/verify', { email, code });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return verified.body.verificationToken;
}

module.exports = { signupGrant };
