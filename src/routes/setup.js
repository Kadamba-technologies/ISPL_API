/* Season set-up: seasons, teams, venues, players, season squads. All POSTs are upserts and accept one object or an array. */
const express = require('express');
const { query, withTransaction, getPool } = require('../db');
const { badRequest, notFound, conflict } = require('../errors');

const router = express.Router();
const list = (body) => (Array.isArray(body) ? body : [body]);
const need = (obj, fields) => {
  for (const f of fields) if (obj[f] === undefined || obj[f] === null || obj[f] === '') throw badRequest(`${f} is required`, obj);
};

/** Player ID from a number or an ISPL registration ID ("ISPL1364389" -> 1364389). */
function parsePlayerId(v) {
  if (Number.isInteger(v) && v > 0) return v;
  const m = /^(?:ISPL)?(\d{1,10})$/i.exec(String(v ?? '').trim());
  const id = m ? Number(m[1]) : NaN;
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) throw badRequest('playerId must be a positive number or an ISPL ID like ISPL1364389');
  return id;
}

// Profile values: the database codes, or the words used in the squad sheets.
const ROLES = { batter: 'Batter', batsman: 'Batter', 'all-rounder': 'All-Rounder', 'all rounder': 'All-Rounder', allrounder: 'All-Rounder', bowler: 'Bowler', wicketkeeper: 'Wicketkeeper', 'wicket keeper': 'Wicketkeeper' };
const HANDS = { rhb: 'RHB', lhb: 'LHB', 'right handed': 'RHB', 'left handed': 'LHB', right: 'RHB', left: 'LHB' };
const BOWLING = {
  'right arm fast': ['RAP', 'Pace'], 'right arm medium': ['RAP', 'Pace'], rap: ['RAP', 'Pace'],
  'left arm fast': ['LAP', 'Pace'], 'left arm medium': ['LAP', 'Pace'], lap: ['LAP', 'Pace'],
  'right arm spinner': ['RA spin', 'Spin'], 'right arm spin': ['RA spin', 'Spin'], 'ra spin': ['RA spin', 'Spin'],
  'left arm spinner': ['LA spin', 'Spin'], 'left arm spin': ['LA spin', 'Spin'], 'la spin': ['LA spin', 'Spin'],
  ob: ['OB', 'Spin'], slao: ['SLAO', 'Spin'], '-': [null, null],
};
function pick(map, value, field) {
  if (value === undefined || value === null || value === '') return null;
  const hit = map[String(value).trim().toLowerCase()];
  if (hit === undefined) throw badRequest(`${field} "${value}" is not recognised`, { allowed: Object.keys(map) });
  return hit;
}

/** GET /teams  -  all teams with their other names. */
router.get('/teams', async (req, res) => {
  const pool = await getPool();
  const [teams, aliases] = await Promise.all([
    query(pool, 'SELECT TeamId, TeamName, FirstSeasonId FROM dbo.Team ORDER BY TeamName'),
    query(pool, 'SELECT TeamId, AliasName FROM dbo.TeamAlias'),
  ]);
  res.json(teams.map((t) => ({ ...t, aliases: aliases.filter((a) => a.TeamId === t.TeamId).map((a) => a.AliasName) })));
});

/** GET /seasons/:seasonId/squads?teamId=MM  -  the season squad(s) with player details, for picking a matchday XI. */
router.get('/seasons/:seasonId/squads', async (req, res) => {
  res.json(
    await query(
      await getPool(),
      `SELECT s.SeasonId, s.TeamId, t.TeamName, p.PlayerId, p.PlayerName, p.DisplayName, p.PlayingRole, p.BattingHand, p.BowlingStyle, p.PaceOrSpin
       FROM dbo.Squad s JOIN dbo.Player p ON p.PlayerId = s.PlayerId JOIN dbo.Team t ON t.TeamId = s.TeamId
       WHERE s.SeasonId = @seasonId AND (@teamId IS NULL OR s.TeamId = @teamId)
       ORDER BY s.TeamId, p.PlayerName`,
      { seasonId: Number(req.params.seasonId), teamId: req.query.teamId || null }
    )
  );
});

/**
 * POST /seasons/:seasonId/squads/:teamId/players
 * { playerId (or "ISPL1364389"), playerName, displayName?, playingRole?, battingHand?, bowlingStyle?, moveFromOtherTeam? }
 * Adds a player to a team's season squad, creating the player first if the ID is new. For a late signing or a
 * replacement picked at the toss. An existing player keeps their details; only the squad row is added.
 */
router.post('/seasons/:seasonId/squads/:teamId/players', async (req, res) => {
  const seasonId = Number(req.params.seasonId);
  const { teamId } = req.params;
  const b = req.body || {};
  const playerId = parsePlayerId(b.playerId ?? b.isplId);
  const result = await withTransaction(async (tx) => {
    const [season] = await query(tx, 'SELECT SeasonId FROM dbo.Season WHERE SeasonId = @seasonId', { seasonId });
    if (!season) throw notFound(`Season ${seasonId} not found`);
    const [team] = await query(tx, 'SELECT TeamId FROM dbo.Team WHERE TeamId = @teamId', { teamId });
    if (!team) throw notFound(`Team ${teamId} not found`);

    const [existing] = await query(tx, 'SELECT * FROM dbo.Player WITH (UPDLOCK) WHERE PlayerId = @playerId', { playerId });
    let created = false;
    if (!existing) {
      need(b, ['playerName']);
      const name = String(b.playerName).trim().replace(/\s+/g, ' ');
      const bowl = pick(BOWLING, b.bowlingStyle, 'bowlingStyle') || [null, null];
      await query(
        tx,
        `INSERT INTO dbo.Player (PlayerId, PlayerName, DisplayName, PlayingRole, BattingHand, BowlingStyle, PaceOrSpin, InIsplStatsSheet, IdSource)
         VALUES (@playerId, @name, @displayName, @role, @hand, @bowlingStyle, @paceOrSpin, 0, @idSource)`,
        {
          playerId, name, displayName: (b.displayName || name).trim(), role: pick(ROLES, b.playingRole, 'playingRole'),
          hand: pick(HANDS, b.battingHand, 'battingHand'), bowlingStyle: bowl[0], paceOrSpin: bowl[1],
          idSource: `Added via scoring API to S${seasonId} ${teamId} squad`,
        }
      );
      created = true;
    }

    const [squad] = await query(tx, 'SELECT TeamId FROM dbo.Squad WITH (UPDLOCK) WHERE SeasonId = @seasonId AND PlayerId = @playerId', { seasonId, playerId });
    let addedToSquad = false;
    if (!squad) {
      await query(tx, 'INSERT INTO dbo.Squad (SeasonId, PlayerId, TeamId) VALUES (@seasonId, @playerId, @teamId)', { seasonId, playerId, teamId });
      addedToSquad = true;
    } else if (squad.TeamId !== teamId) {
      if (!b.moveFromOtherTeam)
        throw conflict(`Player ${playerId} is in ${squad.TeamId}'s season ${seasonId} squad. Send moveFromOtherTeam: true to move them to ${teamId}.`);
      await query(tx, 'UPDATE dbo.Squad SET TeamId = @teamId WHERE SeasonId = @seasonId AND PlayerId = @playerId', { seasonId, playerId, teamId });
      addedToSquad = true;
    }
    const [player] = await query(tx, 'SELECT PlayerId, PlayerName, DisplayName, PlayingRole, BattingHand, BowlingStyle, PaceOrSpin FROM dbo.Player WHERE PlayerId = @playerId', { playerId });
    return { created, addedToSquad, seasonId, teamId, player, ...(existing && b.playerName && existing.PlayerName !== String(b.playerName).trim() ? { warning: `Player ${playerId} already exists as "${existing.PlayerName}"; the name sent was not used.` } : {}) };
  });
  res.status(result.created || result.addedToSquad ? 201 : 200).json(result);
});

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
