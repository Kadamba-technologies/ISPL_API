/* Player statistics (dbo.usp_PlayerSeasonStats, the same figures as dbo.vw_PlayerSeasonStats): per season, or combined. */
const express = require('express');
const { query, getPool } = require('../db');
const { badRequest, notFound } = require('../errors');

const router = express.Router();
const run = async (text, params) => query(await getPool(), text, params);

const COUNTS = ['Matches', 'Innings', 'NotOut', 'Runs', 'BallsFaced', 'Hundreds', 'Fifties', 'Thirties', 'Fours', 'Sixes',
  'BowlerInnings', 'BallsBowled', 'RunsConceded', 'Wickets', 'DotBowled', 'Plus3', 'Plus5', 'Catches'];

/** "45*" -> [45, 1]: more runs first, a not-out wins a tie. */
const scoreKey = (v) => [parseInt(v, 10) || 0, String(v).endsWith('*') ? 1 : 0];
/** "3-20" -> [3, -20]: more wickets first, then fewer runs. */
const figsKey = (v) => {
  const [w, r] = String(v).split('-');
  return r === undefined ? [Number(w) || 0, -Infinity] : [Number(w), -Number(r)];
};
const better = (key) => (a, b) => {
  const [x, y] = [key(a), key(b)];
  return x[0] !== y[0] ? x[0] > y[0] : x[1] > y[1];
};
const betterScore = better(scoreKey);
const betterFigs = better(figsKey);

/** Season list from "3" or "1,2,3" (or an empty value for every season). */
function parseSeasons(v) {
  if (v === undefined || v === '') return null;
  const ids = String(v).split(',').map((s) => Number(s.trim()));
  if (!ids.length || ids.some((n) => !Number.isInteger(n) || n <= 0)) throw badRequest('seasonId must be a season number or a list like 1,2,3');
  return [...new Set(ids)];
}

/** Player ID from a number or an ISPL registration ID ("ISPL1364389"). An old (merged) ID gives the player's current ID. */
async function resolvePlayer(v) {
  if (v === undefined || v === '') return null;
  const m = /^(?:ISPL)?(\d{1,10})$/i.exec(String(v).trim());
  const id = m ? Number(m[1]) : NaN;
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) throw badRequest('playerId must be a positive number or an ISPL ID like ISPL1364389');
  const [row] = await run(
    `SELECT PlayerId FROM dbo.Player WHERE PlayerId = @id
     UNION ALL SELECT PlayerId FROM dbo.PlayerOldId WHERE OldPlayerId = @id`,
    { id }
  );
  if (!row) throw notFound(`Player ${v} not found`);
  return row.PlayerId;
}

/**
 * GET /stats/players?seasonId=3&teamId=MM&playerId=ISPL1364389&overall=true
 *   seasonId  one season or a list (1,2,3); all seasons when left out
 *   teamId    the team the player was in for that season (with overall: the player's current team)
 *   playerId  one player; an old merged ID finds the player under their current ID
 *   overall   true: one row per player with the chosen seasons combined (counts added up, best score and best figures
 *             the best of those seasons)
 * Each row has the season's team (TeamId, TeamName) and the player's latest team (CurrentTeamId, CurrentTeamName).
 * Super overs are not counted. Figures as defined in sql/14_create_vw_PlayerSeasonStats.sql (needs that script on the database).
 */
router.get('/stats/players', async (req, res) => {
  const seasons = parseSeasons(req.query.seasonId);
  const playerId = await resolvePlayer(req.query.playerId);
  const teamId = req.query.teamId ? String(req.query.teamId).trim().toUpperCase() : null;
  const overall = /^(1|true|yes)$/i.test(String(req.query.overall || ''));

  // The procedure has the view's figures in about a second for any filter (reading the view directly can take 20+ s).
  const rows = await run('EXEC dbo.usp_PlayerSeasonStats @SeasonIds = @seasonIds, @PlayerId = @playerId', {
    seasonIds: seasons ? seasons.join(',') : null,
    playerId,
  });

  if (!overall) {
    res.json(teamId ? rows.filter((r) => r.TeamId === teamId) : rows);
    return;
  }

  const byPlayer = new Map();
  for (const r of rows) {
    let o = byPlayer.get(r.PlayerId);
    if (!o) {
      o = { SeasonIds: [], PlayerId: r.PlayerId, PlayerName: r.PlayerName, CurrentTeamId: r.CurrentTeamId, CurrentTeamName: r.CurrentTeamName,
        ...Object.fromEntries(COUNTS.map((c) => [c, 0])), BestScore: '0', BestFigures: '0' };
      byPlayer.set(r.PlayerId, o);
    }
    o.SeasonIds.push(r.SeasonId);
    for (const c of COUNTS) o[c] += r[c] || 0;
    if (betterScore(r.BestScore, o.BestScore)) o.BestScore = r.BestScore;
    if (betterFigs(r.BestFigures, o.BestFigures)) o.BestFigures = r.BestFigures;
  }
  let out = [...byPlayer.values()].sort((a, b) => a.PlayerName.localeCompare(b.PlayerName));
  if (teamId) out = out.filter((o) => o.CurrentTeamId === teamId);
  res.json(out);
});

module.exports = router;
