const express = require('express');
const crypto = require('crypto');
const config = require('./config');
const { getPool, query } = require('./db');
const { errorHandler, notFound } = require('./errors');

const app = express();
app.use(express.json({ limit: '1mb' }));

const sameKey = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Health check, no key needed: confirms the API can reach the database. */
app.get('/api/health', async (req, res) => {
  const [row] = await query(await getPool(), 'SELECT DB_NAME() AS DatabaseName, SYSDATETIME() AS ServerTime');
  res.json({ ok: true, ...row });
});

/** Every other route needs the X-API-Key header (skipped only if API_KEY is empty). */
app.use('/api', (req, res, next) => {
  if (!config.apiKey || sameKey(req.get('X-API-Key'), config.apiKey)) return next();
  res.status(401).json({ error: 'Missing or wrong X-API-Key header' });
});

/** Locked matches (dbo.Match.IsLocked, sql/23): writes to them are refused with 423. */
app.use('/api', require('./matchLock').refuseLockedWrites);

app.use('/api', require('./routes/setup'));
app.use('/api', require('./routes/matches'));
app.use('/api', require('./routes/balls'));
app.use('/api', require('./routes/reads'));
app.use('/api', require('./routes/stats'));
app.use('/api', require('./routes/appcopies'));

app.use((req, res, next) => next(notFound(`No route for ${req.method} ${req.path}`)));
app.use(errorHandler);

module.exports = app;
