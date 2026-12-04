const { db } = require('./config');

// SQL login -> tedious driver (pure JS). No user -> Windows authentication through msnodesqlv8 (ODBC).
const sql = db.windowsAuth ? require('mssql/msnodesqlv8') : require('mssql');

let poolPromise;

function poolConfig() {
  if (db.windowsAuth) {
    const server = db.port ? `${db.server},${db.port}` : db.server;
    return {
      connectionString: `Driver={${db.odbcDriver}};Server=${server};Database=${db.database};Trusted_Connection=yes;`,
      requestTimeout: 60000,
    };
  }
  return {
    server: db.server,
    port: db.port,
    database: db.database,
    user: db.user,
    password: db.password,
    options: { encrypt: db.encrypt, trustServerCertificate: db.trustServerCertificate },
    requestTimeout: 60000, // the first query after a restart compiles the views and can take ~12s
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
  };
}

function getPool() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(poolConfig()).connect().catch((err) => {
      poolPromise = undefined;
      throw err;
    });
  }
  return poolPromise;
}

/** Run a parameterised query. `runner` is a pool or a transaction. Params are @name placeholders. */
async function query(runner, text, params = {}) {
  const request = new sql.Request(runner);
  for (const [name, value] of Object.entries(params)) request.input(name, value === undefined ? null : value);
  const result = await request.query(text);
  return result.recordset || [];
}

/** Run `fn(tx)` in a SERIALIZABLE transaction, so two scorers can't write the same innings at once. */
async function withTransaction(fn) {
  const pool = await getPool();
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    const result = await fn(tx);
    await tx.commit();
    return result;
  } catch (err) {
    try {
      await tx.rollback();
    } catch (_) {
      /* already rolled back */
    }
    throw err;
  }
}

async function close() {
  if (poolPromise) {
    const pool = await poolPromise;
    poolPromise = undefined;
    await pool.close();
  }
}

module.exports = { sql, getPool, query, withTransaction, close };
