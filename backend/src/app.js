const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { pool } = require('./db');
const { HttpError, wrap } = require('./http');

const app = express();
if (process.env.DB_DRIVER === 'realtime') {
  const database = require('./realtime-database').runtimeDatabase();
  Object.assign(app.locals, {
    realtimeDatabase: database,
    accounts: require('./realtime-accounts').createRealtimeAccounts(database),
    classrooms: require('./realtime-classrooms').createRealtimeClassrooms(database),
    notifications: require('./realtime-notifications').createRealtimeNotifications(database),
    simulation: require('./realtime-simulation').createRealtimeSimulation(database)
  });
}
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);   // set this when the API sits behind a hosting proxy

app.use(helmet({ contentSecurityPolicy: { directives: {
  'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
  'font-src': ["'self'", 'https://fonts.gstatic.com'],
  'script-src': ["'self'", 'https://www.gstatic.com', 'https://www.googletagmanager.com'],
  'connect-src': ["'self'", 'https://firebaseinstallations.googleapis.com',
    'https://firebase.googleapis.com', 'https://*.google-analytics.com', 'https://*.analytics.google.com',
    'https://www.googletagmanager.com'],
  'img-src': ["'self'", 'data:', 'https://*.google-analytics.com', 'https://www.googletagmanager.com'],
  'upgrade-insecure-requests': process.env.NODE_ENV === 'production' ? [] : null
} } }));

// Only these apps may call the API from a browser / WebView.
const allowed = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use((req, res, next) => cors({
  origin: (origin, cb) => (!origin || origin === `${req.protocol}://${req.get('host')}` || allowed.includes(origin)) ? cb(null, true) : cb(new HttpError(403, 'This app is not allowed to use the API.')),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key']
})(req, res, next));

app.use(express.json({ limit: '50kb' }));
if (process.env.RATE_LIMIT !== 'off') app.use(rateLimit({
  windowMs: 60e3, limit: 300, standardHeaders: true, legacyHeaders: false,
  // These routes authenticate first and share a per-account polling limit instead.
  skip: req => req.method === 'GET' && /^\/api\/(simulation|alerts)\/?$/.test(req.path)
}));

// Open this in the browser to check the API and the database are connected.
app.get('/api/health', wrap(async (req, res) => {
  try {
    if (app.locals.realtimeDatabase) {
      const room = await app.locals.realtimeDatabase.ref('rooms').limitToFirst(1).get();
      if (!room.exists()) throw new Error('Import the SafeZone data before using Realtime Database.');
    } else {
      await pool.query('SELECT 1');
    }
    const out = { ok: true, database: 'connected', time: new Date().toISOString(), revision: process.env.RAILWAY_GIT_COMMIT_SHA || null };
    if (app.locals.realtimeDatabase) out.databaseDriver = 'realtime';
    if (process.env.NODE_ENV !== 'production') out.mail = process.env.SMTP_HOST ? 'smtp' : 'test-mode';   // test-mode = codes are printed in the backend terminal
    res.json(out);
  } catch (e) {
    res.status(503).json({ ok: false, database: 'not connected' });
  }
}));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/rooms', require('./routes/rooms'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/sms-recipients', require('./routes/sms'));
app.use('/api/alerts', require('./routes/alerts'));
app.use('/api/iot', require('./routes/iot'));
app.use('/api/simulation', require('./routes/simulation'));

// Serve the web app and API from one address during development and hosting.
app.use(express.static(require('path').join(__dirname, '../../www'), {
  setHeaders(res, filePath) {
    // Revalidate the entry page and frontend code after every deployment.
    if (/\.(html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-store');
  }
}));

app.use((req, res) => res.status(404).json({ error: 'Not found.' }));

// Every error ends here. People see a clear message; details stay in the terminal.
app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'That request was not valid JSON.' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

module.exports = app;
