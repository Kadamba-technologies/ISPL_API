require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const env = process.env;
const bool = (v, dflt) => (v === undefined || v === '' ? dflt : /^(1|true|yes)$/i.test(v));

module.exports = {
  port: Number(env.PORT || 3000),
  apiKey: env.API_KEY || '',
  db: {
    server: env.DB_SERVER || 'localhost',
    port: env.DB_PORT ? Number(env.DB_PORT) : undefined,
    database: env.DB_DATABASE || 'ISPL',
    user: env.DB_USER || '',
    password: env.DB_PASSWORD || '',
    encrypt: bool(env.DB_ENCRYPT, false),
    trustServerCertificate: bool(env.DB_TRUST_SERVER_CERT, true),
    odbcDriver: env.DB_ODBC_DRIVER || 'ODBC Driver 11 for SQL Server',
    get windowsAuth() {
      return !this.user;
    },
  },
};
