/* Read-back endpoints for the app: match list, live state, scorecard, overs, squads, reconciliation. */
const express = require('express');
const { query, getPool } = require('../db');
const { notFound } = require('../errors');

const router = express.Router();
const run = async (text, params) => query(await getPool(), text, params);

/** GET /matches?seasonId=4 */
router.get('/matches', async (req, res) => {
  const seasonId = req.query.seasonId ? Number(req.query.seasonId) : null;
  res.json(
    await run(
      `SELECT m.*, t1.TeamName AS Team1Name, t2.TeamName AS Team2Name, v.VenueName
       FROM dbo.Match m
       JOIN dbo.Team t1 ON t1.TeamId = m.Team1Id
       JOIN dbo.Team t2 ON t2.TeamId = m.Team2Id
       LEFT JOIN dbo.Venue v ON v.VenueId = m.VenueId
       WHERE @seasonId IS NULL OR m.SeasonId = @seasonId
       ORDER BY m.SeasonId, m.MatchDate, m.MatchNo`,
      { seasonId }
    )
  );
});

/** GET /matches/:matchKey  -  the match row plus its innings. */
router.get('/matches/:matchKey', async (req, res) => {
  const { matchKey } = req.params;
  const [match] = await run('SELECT * FROM dbo.Match WHERE MatchKey = @matchKey', { matchKey });
  if (!match) throw notFound(`Match ${matchKey} not found`);
  const innings = await run('SELECT * FROM dbo.vw_InningsSummary WHERE MatchKey = @matchKey ORDER BY InningsNo', { matchKey });
  res.json({ match, innings });
});

/** GET /matches/:matchKey/live  -  live state of every innings (the last one is the current one). */
router.get('/matches/:matchKey/live', async (req, res) => {
  res.json(await run('SELECT * FROM dbo.vw_LiveInningsState WHERE MatchKey = @matchKey ORDER BY InningsNo', { matchKey: req.params.matchKey }));
});

/** GET /matches/:matchKey/scorecard  -  per innings: summary, batting, bowling. */
router.get('/matches/:matchKey/scorecard', async (req, res) => {
  const p = { matchKey: req.params.matchKey };
  const [summary, batting, bowling] = await Promise.all([
    run('SELECT * FROM dbo.vw_InningsSummary WHERE MatchKey = @matchKey ORDER BY InningsNo', p),
    run('SELECT * FROM dbo.vw_BattingScorecard WHERE MatchKey = @matchKey ORDER BY InningsNo, BattingOrder', p),
    run(
      `SELECT b.*, f.FirstSeq FROM dbo.vw_BowlingScorecard b
       JOIN (SELECT InningsNo, BowlerId, MIN(SeqNo) AS FirstSeq FROM dbo.Delivery WHERE MatchKey = @matchKey GROUP BY InningsNo, BowlerId) f
         ON f.InningsNo = b.InningsNo AND f.BowlerId = b.BowlerId
       WHERE b.MatchKey = @matchKey ORDER BY b.InningsNo, f.FirstSeq`,
      p
    ),
  ]);
  res.json(
    summary.map((s) => ({
      ...s,
      batting: batting.filter((r) => r.InningsNo === s.InningsNo),
      bowling: bowling.filter((r) => r.InningsNo === s.InningsNo).map(({ FirstSeq, ...r }) => r),
    }))
  );
});

/** GET /matches/:matchKey/innings/:inningsNo/overs  -  over-by-over strip incl. 50-50 status. */
router.get('/matches/:matchKey/innings/:inningsNo/overs', async (req, res) => {
  res.json(
    await run('SELECT * FROM dbo.vw_OverSummary WHERE MatchKey = @matchKey AND InningsNo = @inningsNo ORDER BY OverNo', {
      matchKey: req.params.matchKey,
      inningsNo: Number(req.params.inningsNo),
    })
  );
});

/** GET /matches/:matchKey/squads  -  both matchday squads with names. */
router.get('/matches/:matchKey/squads', async (req, res) => {
  res.json(
    await run(
      `SELECT ms.*, p.PlayerName, p.DisplayName FROM dbo.MatchSquad ms JOIN dbo.Player p ON p.PlayerId = ms.PlayerId
       WHERE ms.MatchKey = @matchKey ORDER BY ms.TeamId, ms.BattingOrder`,
      { matchKey: req.params.matchKey }
    )
  );
});

/**
 * GET /players/merged  -  every merged player ID (dbo.PlayerOldId, kept by dbo.usp_MergePlayer): the old ID, the ID it now
 * belongs to and that player's current names. Lets a reader that keeps its own copy (the leaderboard) follow merges.
 */
router.get('/players/merged', async (req, res) => {
  res.json(
    await run(
      `SELECT o.OldPlayerId, o.PlayerId, p.PlayerName, p.DisplayName, o.OldPlayerName, o.OldDisplayName, o.MergedOn
       FROM dbo.PlayerOldId o JOIN dbo.Player p ON p.PlayerId = o.PlayerId
       ORDER BY o.MergedOn, o.OldPlayerId`
    )
  );
});

/** GET /matches/:matchKey/reconciliation  -  ball-by-ball totals vs the official result. */
router.get('/matches/:matchKey/reconciliation', async (req, res) => {
  res.json(await run('SELECT * FROM dbo.vw_InningsReconciliation WHERE MatchKey = @matchKey ORDER BY InningsNo', { matchKey: req.params.matchKey }));
});

/**
 * GET /matches/:matchKey/full  -  everything stored for one match, for checking what the app has sent:
 * match row, both squads, and per innings: totals, live state, overs, every ball, batting and bowling cards,
 * and the reconciliation against the official result.
 */
router.get('/matches/:matchKey/full', async (req, res) => {
  const p = { matchKey: req.params.matchKey };
  const [match] = await run('SELECT * FROM dbo.Match WHERE MatchKey = @matchKey', p);
  if (!match) throw notFound(`Match ${p.matchKey} not found`);
  const [squads, innings, summary, live, overs, balls, batting, bowling, recon] = await Promise.all([
    run(
      `SELECT ms.*, pl.PlayerName FROM dbo.MatchSquad ms JOIN dbo.Player pl ON pl.PlayerId = ms.PlayerId
       WHERE ms.MatchKey = @matchKey ORDER BY ms.TeamId, ms.BattingOrder`,
      p
    ),
    run('SELECT * FROM dbo.Innings WHERE MatchKey = @matchKey ORDER BY InningsNo', p),
    run('SELECT * FROM dbo.vw_InningsSummary WHERE MatchKey = @matchKey', p),
    run('SELECT * FROM dbo.vw_LiveInningsState WHERE MatchKey = @matchKey', p),
    run('SELECT * FROM dbo.vw_OverSummary WHERE MatchKey = @matchKey ORDER BY InningsNo, OverNo', p),
    run('SELECT * FROM dbo.vw_DeliveryDetail WHERE MatchKey = @matchKey ORDER BY InningsNo, SeqNo', p),
    run('SELECT * FROM dbo.vw_BattingScorecard WHERE MatchKey = @matchKey ORDER BY InningsNo, BattingOrder', p),
    run('SELECT * FROM dbo.vw_BowlingScorecard WHERE MatchKey = @matchKey ORDER BY InningsNo, BowlerId', p),
    run('SELECT * FROM dbo.vw_InningsReconciliation WHERE MatchKey = @matchKey ORDER BY InningsNo', p),
  ]);
  // Impact Player swaps (dbo.MatchImpactSub, sql/24): none until that script has been run
  const impactSubs = await run(
    `IF OBJECT_ID('dbo.MatchImpactSub', 'U') IS NOT NULL
       EXEC sp_executesql N'SELECT s.*, pin.PlayerName AS PlayerInName, pout.PlayerName AS PlayerOutName
         FROM dbo.MatchImpactSub s JOIN dbo.Player pin ON pin.PlayerId = s.PlayerInId JOIN dbo.Player pout ON pout.PlayerId = s.PlayerOutId
         WHERE s.MatchKey = @matchKey ORDER BY s.InningsNo, s.TeamId', N'@matchKey varchar(20)', @matchKey`,
    p
  );
  // Decision reviews (dbo.MatchReview, sql/26): none until that script has been run
  const reviews = await run(
    `IF OBJECT_ID('dbo.MatchReview', 'U') IS NOT NULL
       EXEC sp_executesql N'SELECT r.*, COALESCE(r.DismissalType, x.Description) AS ReviewType, d.BallLabel, p.PlayerName AS ReviewPlayerName
         FROM dbo.MatchReview r
         LEFT JOIN dbo.ExtraType x ON x.ExtraType = r.ExtraType
         LEFT JOIN dbo.Delivery d ON d.MatchKey = r.MatchKey AND d.InningsNo = r.InningsNo AND d.SeqNo = r.SeqNo
         LEFT JOIN dbo.Player p ON p.PlayerId = r.ReviewPlayerId
         WHERE r.MatchKey = @matchKey ORDER BY r.InningsNo, r.ReviewNo', N'@matchKey varchar(20)', @matchKey`,
    p
  );
  const of = (rows, n) => rows.filter((r) => r.InningsNo === n);
  res.json({
    match,
    squads,
    impactSubs,
    reviews,
    innings: innings.map((i) => ({
      ...i,
      summary: of(summary, i.InningsNo)[0] || null,
      live: of(live, i.InningsNo)[0] || null,
      overs: of(overs, i.InningsNo),
      balls: of(balls, i.InningsNo),
      batting: of(batting, i.InningsNo),
      bowling: of(bowling, i.InningsNo),
    })),
    reconciliation: recon,
  });
});

module.exports = router;
