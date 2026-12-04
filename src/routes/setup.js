/* Season set-up: seasons, teams, venues, players, season squads. All POSTs are upserts and accept one object or an array. */
const express = require('express');
const { query, withTransaction, getPool } = require('../db');
const { badRequest } = require('../errors');

const router = express.Router();
const list = (body) => (Array.isArray(body) ? body : [body]);
const need = (obj, fields) => {
  for (const f of fields) if (obj[f] === undefined || obj[f] === null || obj[f] === '') throw badRequest(`${f} is required`, obj);
};

/** UPDATE by key, INSERT if nothing was updated. `cols` maps column -> value; `keys` are the key columns. */
async function upsert(tx, table, keys, cols) {
  const names = Object.keys(cols);
  const setList = names.filter((c) => !keys.includes(c)).map((c) => `${c} = @${c}`);
  const where = keys.map((k) => `${k} = @${k}`).join(' AND ');
  const text =
    (setList.length ? `UPDATE dbo.${table} SET ${setList.join(', ')} WHERE ${where};\n` : `IF NOT EXISTS (SELECT 1 FROM dbo.${table} WHERE ${where})\n`) +
    (setList.length ? 'IF @@ROWCOUNT = 0\n' : '') +
    `INSERT INTO dbo.${table} (${names.join(', ')}) VALUES (${names.map((c) => '@' + c).join(', ')});`;
  await query(tx, text, cols);
}

router.get('/seasons', async (req, res) => {
  res.json(await query(await getPool(), 'SELECT * FROM dbo.Season ORDER BY SeasonId'));
});

/** { seasonId, seasonCode, seasonYear, oversPerInnings=10, streetRunValue=9, fiftyFiftyCutoff, notes } */
router.post('/seasons', async (req, res) => {
  const items = list(req.body);
  await withTransaction(async (tx) => {
    for (const s of items) {
      need(s, ['seasonId', 'seasonYear']);
      await upsert(tx, 'Season', ['SeasonId'], {
        SeasonId: s.seasonId,
        SeasonCode: s.seasonCode || `S${s.seasonId}`,
        SeasonYear: s.seasonYear,
        OversPerInnings: s.oversPerInnings ?? 10,
        StreetRunValue: s.streetRunValue ?? 9,
        FiftyFiftyCutoff: s.fiftyFiftyCutoff ?? null,
        Notes: s.notes ?? null,
      });
    }
  });
  res.status(201).json({ saved: items.length });
});

/** { teamId, teamName, firstSeasonId, aliases: [] } */
router.post('/teams', async (req, res) => {
  const items = list(req.body);
  await withTransaction(async (tx) => {
    for (const t of items) {
      need(t, ['teamId', 'teamName']);
      await upsert(tx, 'Team', ['TeamId'], { TeamId: t.teamId, TeamName: t.teamName, FirstSeasonId: t.firstSeasonId ?? null });
      for (const a of t.aliases || []) await upsert(tx, 'TeamAlias', ['AliasName'], { AliasName: a, TeamId: t.teamId });
    }
  });
  res.status(201).json({ saved: items.length });
});

/** { venueName } -> returns venueId */
router.post('/venues', async (req, res) => {
  need(req.body || {}, ['venueName']);
  const rows = await withTransaction(async (tx) => {
    await query(
      tx,
      `IF NOT EXISTS (SELECT 1 FROM dbo.Venue WHERE VenueName = @name) INSERT INTO dbo.Venue (VenueName) VALUES (@name)`,
      { name: req.body.venueName }
    );
    return query(tx, 'SELECT VenueId, VenueName FROM dbo.Venue WHERE VenueName = @name', { name: req.body.venueName });
  });
  res.status(201).json(rows[0]);
});

/** { playerId, playerName, displayName, playingRole, battingHand, bowlingStyle, paceOrSpin, aliases: [] } */
router.post('/players', async (req, res) => {
  const items = list(req.body);
  await withTransaction(async (tx) => {
    for (const p of items) {
      need(p, ['playerId', 'playerName']);
      await upsert(tx, 'Player', ['PlayerId'], {
        PlayerId: p.playerId,
        PlayerName: p.playerName,
        DisplayName: p.displayName || p.playerName,
        PlayingRole: p.playingRole ?? null,
        BattingHand: p.battingHand ?? null,
        BowlingStyle: p.bowlingStyle ?? null,
        PaceOrSpin: p.paceOrSpin ?? null,
        InIsplStatsSheet: p.inIsplStatsSheet ? 1 : 0,
        IdSource: p.idSource ?? 'Scoring API',
      });
      for (const a of p.aliases || []) await upsert(tx, 'PlayerAlias', ['PlayerId', 'AliasName'], { PlayerId: p.playerId, AliasName: a });
    }
  });
  res.status(201).json({ saved: items.length });
});

/** POST /seasons/:seasonId/squads  [{ playerId, teamId }] */
router.post('/seasons/:seasonId/squads', async (req, res) => {
  const seasonId = Number(req.params.seasonId);
  const items = list(req.body);
  await withTransaction(async (tx) => {
    for (const s of items) {
      need(s, ['playerId', 'teamId']);
      await upsert(tx, 'Squad', ['SeasonId', 'PlayerId'], { SeasonId: seasonId, PlayerId: s.playerId, TeamId: s.teamId });
    }
  });
  res.status(201).json({ saved: items.length });
});

module.exports = router;
