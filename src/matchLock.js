/*
 * Locked matches (dbo.Match.IsLocked = 1, sql/23): finished and checked, so nothing may change them through the API.
 * Every write under /matches/:matchKey/... is refused with 423 Locked, except PUT /matches/:matchKey/lock (to unlock).
 * Reads are not affected. Until sql/23 has been run (no IsLocked column yet) every match counts as unlocked; the API
 * looks for the column again every minute, so it needs no restart after sql/23.
 */
const { getPool, query } = require('./db');
const { HttpError } = require('./errors');

const MATCH_PATH = /^\/matches\/([^/]+)(?:\/(.*))?$/;
let noColumnUntil = 0; // sql/23 not run yet: ask again after a minute (so running it needs no API restart)

async function isLocked(runner, matchKey) {
  if (Date.now() < noColumnUntil) return false;
  try {
    const rows = await query(runner, 'SELECT IsLocked FROM dbo.Match WHERE MatchKey = @matchKey', { matchKey });
    return Boolean(rows.length && rows[0].IsLocked);
  } catch (e) {
    const n = e.number || (e.originalError && e.originalError.info && e.originalError.info.number);
    if (n === 207) { // invalid column name
      if (!noColumnUntil) console.warn('dbo.Match has no IsLocked column yet (run sql/23): match locks are off.');
      noColumnUntil = Date.now() + 60000;
      return false;
    }
    throw e;
  }
}

const lockedError = (matchKey) =>
  new HttpError(423, `${matchKey} is locked: it was finished and checked, so it can't be changed through the API. Unlock it first (dbo.Match.IsLocked = 0, or PUT /api/matches/${matchKey}/lock { "locked": false }).`, { matchKey, locked: true });

/** Express middleware for /api: refuses writes to a locked match. */
async function refuseLockedWrites(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const m = MATCH_PATH.exec(req.path);
  if (!m || m[2] === 'lock') return next();
  try {
    const matchKey = decodeURIComponent(m[1]);
    if (await isLocked(await getPool(), matchKey)) return next(lockedError(matchKey));
    next();
  } catch (e) {
    next(e);
  }
}

module.exports = { refuseLockedWrites, isLocked };
