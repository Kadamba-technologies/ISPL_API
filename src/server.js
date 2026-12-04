const app = require('./app');
const config = require('./config');
const { close } = require('./db');

if (!config.apiKey) console.warn('WARNING: API_KEY is empty, so anyone who can reach this port can write to the database.');

const server = app.listen(config.port, () => {
  console.log(`ISPL scoring API on http://localhost:${config.port}/api (database ${config.db.database} on ${config.db.server})`);
});

const shutdown = () => server.close(() => close().finally(() => process.exit(0)));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
