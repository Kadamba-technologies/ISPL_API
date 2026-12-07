/*
 * The scoring app's own copy of each match (dbo.AppMatchCopy, sql/20): lets a second scoring server pick up a match
 * where the first one left off. Each scoring server sends its copy after every change and takes the other's newer one.
 *
 *   GET /appcopies                -> [{ appMatchId, version, deleted, savedBy, savedAt, size }]   (no data: cheap to poll)
 *   GET /appcopies/:appMatchId    -> { appMatchId, version, deleted, savedBy, savedAt, data }
 *   PUT /appcopies/:appMatchId    { base, data | deleted: true, force?, savedBy? } -> { appMatchId, version }
 *       base: the version this copy was built on (0 or null for a match the API has no copy of yet). If another server
 *       saved since, the save is refused (409) with the current version, and the server takes that copy instead.
 *       force: true saves whatever the version (the app's Reset match: the reset always wins).
 *       deleted: true keeps the match as removed (no data), so the other server removes it too.
 */
const express = require('express');
const { getPool, query, withTransaction } = require('../db');
const { badRequest, notFound, conflict } = require('../errors');

const router = express.Router();
const ID = /^[\w-]{1,60}$/;

function checkId(id) {
  if (!ID.test(id)) throw badRequest('appMatchId must be 1-60 letters, digits, _ or -');
}

const row = (r, withData) => {
  const out = { appMatchId: r.AppMatchId, version: r.Version, deleted: Boolean(r.IsDeleted), savedBy: r.SavedBy, savedAt: r.SavedAt };
  if (withData) out.data = r.Data === null ? null : JSON.parse(r.Data);
  else out.size = r.Size;
  return out;
};

router.get('/appcopies', async (req, res) => {
  const rows = await query(
    await getPool(),
    'SELECT AppMatchId, Version, IsDeleted, SavedBy, SavedAt, DATALENGTH(Data) AS Size FROM dbo.AppMatchCopy ORDER BY AppMatchId'
  );
  res.json(rows.map((r) => row(r, false)));
});

router.get('/appcopies/:appMatchId', async (req, res) => {
  const { appMatchId } = req.params;
  checkId(appMatchId);
  const rows = await query(await getPool(), 'SELECT * FROM dbo.AppMatchCopy WHERE AppMatchId = @appMatchId', { appMatchId });
  if (!rows.length) throw notFound(`No copy of ${appMatchId}`);
  res.json(row(rows[0], true));
});

router.put('/appcopies/:appMatchId', async (req, res) => {
  const { appMatchId } = req.params;
  checkId(appMatchId);
  const b = req.body || {};
  const deleted = b.deleted === true;
  let data = null;
  if (!deleted) {
    if (!b.data || typeof b.data !== 'object' || Array.isArray(b.data)) throw badRequest('data (an object of the app\'s saved values) or deleted: true is required');
    const keys = Object.keys(b.data);
    const bad = keys.filter((k) => !/^(match|actions|live):/.test(k) || k.slice(k.indexOf(':') + 1) !== appMatchId || typeof b.data[k] !== 'string');
    if (!keys.length || bad.length) throw badRequest(`data must hold only match:, actions: and live: values (text) for ${appMatchId}`, bad);
    data = JSON.stringify(b.data);
  }
  const base = b.base === undefined || b.base === null || b.base === '' ? 0 : Number(b.base);
  if (!Number.isInteger(base) || base < 0) throw badRequest('base must be a version number (0 for a new copy)');
  const savedBy = b.savedBy == null ? null : String(b.savedBy).slice(0, 100);

  const result = await withTransaction(async (tx) => {
    const [cur] = await query(tx, 'SELECT Version, IsDeleted FROM dbo.AppMatchCopy WITH (UPDLOCK, HOLDLOCK) WHERE AppMatchId = @appMatchId', { appMatchId });
    const now = cur ? cur.Version : 0;
    if (!b.force && base !== now) throw conflict(`Another server saved ${appMatchId} since (version ${now}, this copy is based on ${base})`, { version: now });
    const version = now + 1;
    const p = { appMatchId, version, data, deleted: deleted ? 1 : 0, savedBy };
    if (cur)
      await query(tx, 'UPDATE dbo.AppMatchCopy SET Version = @version, Data = @data, IsDeleted = @deleted, SavedBy = @savedBy, SavedAt = SYSUTCDATETIME() WHERE AppMatchId = @appMatchId', p);
    else
      await query(tx, 'INSERT INTO dbo.AppMatchCopy (AppMatchId, Version, Data, IsDeleted, SavedBy) VALUES (@appMatchId, @version, @data, @deleted, @savedBy)', p);
    return { appMatchId, version, deleted };
  });
  res.json(result);
});

module.exports = router;
