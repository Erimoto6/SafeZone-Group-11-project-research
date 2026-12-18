const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const bcrypt = require('bcryptjs');

process.env.DB_DRIVER = 'realtime';
process.env.JWT_SECRET = 'safezone-realtime-integration-fixture-secret';
process.env.HARDWARE_FORWARD_KEY = 'safezone-realtime-integration-fixture-device-key';
process.env.RATE_LIMIT = 'off';

const startTime = Date.now() - 3000;
const state = {
  users: { 1: { id: 1, username: 'admin', role: 'admin', is_active: 1, token_version: 0,
    password_hash: bcrypt.hashSync('fixture-password', 4) } },
  rooms: { 1: { id: 1, room_no: 101, floor_no: 1, vent_mode: 'auto', lights: 0, fan_watts: '40', watts_per_light: '18' } },
  thresholds: Object.fromEntries(Object.entries({ temp: [30,35], hum: [65,75], co2: [1000,1200] })
    .map(([metric,[warn_value,limit_value]]) => [metric, {metric,warn_value,limit_value}])),
  simulation_state: { 1: { room_id: 1, temp: 29, hum: 58, co2: 827, scenario: 'temp',
    start_value: 29, fan_on: 0, temp_level: 'normal', hum_level: 'normal', co2_level: 'normal',
    last_step_at: new Date(startTime).toISOString() } }
};

const snapshot = value => ({ val: () => structuredClone(value ?? null), exists: () => value != null });
function ref(path = '', filters = {}) {
  const keys = path.split('/').filter(Boolean);
  const read = () => keys.reduce((node, key) => node?.[key], state);
  return {
    child: key => ref(`${path}/${key}`),
    limitToFirst: n => ref(path, { ...filters, limit: n }),
    orderByChild: key => ref(path, { ...filters, column: key }),
    equalTo: value => ref(path, { ...filters, equal: value }),
    async get() {
      const value = read();
      if (!filters.limit && !filters.column) return snapshot(value);
      return snapshot(Object.fromEntries(Object.entries(value || {})
        .filter(([, row]) => !filters.column || row[filters.column] === filters.equal)
        .slice(0, filters.limit)));
    },
    async transaction(change) {
      const next = change(structuredClone(read() ?? null));
      if (next !== undefined) {
        if (keys.length) {
          const parent = keys.slice(0,-1).reduce((node,key) => node[key] ||= {}, state);
          parent[keys.at(-1)] = next;
        } else {
          for (const key of Object.keys(state)) delete state[key];
          Object.assign(state, next);
        }
      }
      return { committed: next !== undefined, snapshot: snapshot(read()) };
    }
  };
}

require('../src/realtime-database').runtimeDatabase = () => ({ ref });
const { pool } = require('../src/db');
pool.query = pool.getConnection = () => assert.fail('Realtime mode queried SQL');
const app = require('../src/app');

test('Realtime Database mode signs in, updates simulation and shows a live hardware reading without SQL', async () => {
  const server = app.listen(0,'127.0.0.1');
  try {
    await once(server,'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const send = (path, method, body, headers = {}) => fetch(url + path, {
      method, headers: { 'Content-Type':'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const health = await send('/api/health','GET');
    assert.equal(health.status,200);
    assert.equal((await health.json()).databaseDriver,'realtime');
    const login = await send('/api/auth/login','POST',{ identifier:'admin', password:'fixture-password', as:'admin' });
    assert.equal(login.status,200);
    const { token } = await login.json();
    const auth = { Authorization: 'Bearer ' + token };
    assert.equal((await send('/api/auth/me','GET',undefined,auth)).status,200);
    assert.equal((await send('/api/rooms','GET',undefined,auth)).status,200);
    assert.equal((await send('/api/settings','GET',undefined,auth)).status,200);
    assert.equal((await send('/api/iot/config','GET')).status,401);
    const deviceHeaders = { 'X-Device-Key': process.env.HARDWARE_FORWARD_KEY };
    const config = await send('/api/iot/config','GET',undefined,deviceHeaders);
    assert.equal(config.status,200);
    assert.deepEqual((await config.json()).thresholds.temp,{ warn:30, limit:35 });
    const now = Date.now();
    await app.locals.simulation.advance(now, startTime);
    await app.locals.simulation.advance(now, startTime);
    assert.ok(state.simulation_state[1].temp > 29);
    assert.equal(state.electricity_usage[1]._step_ms, now);
    assert.equal(Object.values(state.simulation_history)[0].samples,1);
    assert.equal(state.simulation_state[1].pending,undefined);
    const hardware = await send('/api/iot/readings','POST',
      { device_id:'SZ-ROOM101', observed_ms:now, temperature:30.5, humidity:69, co2_ppm:556, humidifier_on:false },
      { 'X-Device-Key':process.env.HARDWARE_FORWARD_KEY });
    assert.equal(hardware.status,200);
    const simulation = await (await send('/api/simulation','GET',undefined,auth)).json();
    assert.equal(simulation.rooms[0].hardware.co2_ppm,556);
    assert.equal(simulation.rooms[0].hardware.humidifier_on,false);
    assert.equal((await send('/api/rooms/1/humidifier','PUT',{on:true},auth)).status,409);
    const session = 'abcdef0123456789';
    const sendStatus = (observed_ms, humidifier_on) => send('/api/iot/readings','POST',{
      device_id:'SZ-ROOM101', observed_ms, temperature:30.5, humidifier_on, humidifier_session:session
    },deviceHeaders);
    assert.equal((await sendStatus(now+1,false)).status,200);
    assert.equal((await send('/api/rooms/1/humidifier','PUT',{on:true})).status,401);
    assert.equal((await send('/api/rooms/1/humidifier','PUT',{on:true},auth)).status,202);
    const readCommand = async id => (await (await send('/api/iot/config?humidifier_session='+id,'GET',undefined,deviceHeaders)).json()).humidifier_on;
    assert.equal(await readCommand(session),true);
    assert.equal(await readCommand('abcdef0123456780'),false);
    assert.equal(state.hardware_latest[1].humidifier_on,false);
    assert.equal((await sendStatus(now+2,true)).status,200);
    assert.equal(state.hardware_latest[1].humidifier_on,true);
    assert.equal((await send('/api/rooms/1/humidifier','PUT',{on:false},auth)).status,202);
    assert.equal(await readCommand(session),false);
    assert.equal((await sendStatus(now+3,false)).status,200);
    assert.equal(state.hardware_latest[1].humidifier_on,false);
    assert.equal((await send('/api/simulation','POST',{ metric:'fan', fanOn:true, roomIds:[1] },auth)).status,200);
    assert.equal(state.rooms[1].vent_mode,'manual');
    await app.locals.simulation.advance(now+2500, startTime);
    assert.ok(state.electricity_usage[1].fan_kwh > 0);
    const created = await send('/api/rooms','POST',{
      floor:1, roomNo:102, devices:[{ type:'humidifier', label:'Mist humidifier', quantity:1 }]
    },auth);
    assert.equal(created.status,201);
    const list = await (await send('/api/rooms','GET',undefined,auth)).json();
    assert.equal(list.rooms.find(room => room.roomNo === 102).devices[0].type,'humidifier');
  } finally {
    server.close();
  }
});


test('Firebase signup requires a delivered PUP code and consumes its grant once', async () => {
  const mail = require('../src/mail');
  const sendSignupCode = mail.sendSignupCode;
  const email = 'new-faculty@pup.edu.ph';
  let code;
  mail.sendSignupCode = async (recipient, value) => {
    assert.equal(recipient, email);
    code = value;
  };
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/api/auth/register${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const details = { email, phone: '09123456789', password: 'Password123' };
    assert.equal((await post('', details)).status, 400);
    assert.equal((await post('/code', { email })).status, 200);
    assert.match(code, /^\d{6}$/);
    assert(Object.values(state.users).every(user => user.email !== email));
    assert(!JSON.stringify(state.signup_verifications).includes(`"${code}"`));
    const verified = await post('/verify', { email, code });
    assert.equal(verified.status, 200);
    const { verificationToken } = await verified.json();
    const registrations = await Promise.all([
      post('', { ...details, verificationToken }),
      post('', { ...details, verificationToken })
    ]);
    assert.deepEqual(registrations.map(r => r.status).sort(), [201, 400]);
    assert.equal(Object.values(state.users).filter(user => user.email === email).length, 1);
  } finally {
    mail.sendSignupCode = sendSignupCode;
    await new Promise(resolve => server.close(resolve));
  }
});
