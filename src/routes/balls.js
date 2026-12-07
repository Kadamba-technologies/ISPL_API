/* Ball by ball: record, correct, undo. Every write returns the saved ball and the innings' live state. */
const express = require('express');
const { query, withTransaction, getPool } = require('../db');
const { notFound, conflict } = require('../errors');
const s = require('../scoring');

const router = express.Router();
const base = '/matches/:matchKey/innings/:inningsNo/balls';

async function ballAndLive(matchKey, inningsNo, seqNo) {
  const pool = await getPool();
  const [ball] = seqNo
    ? await query(pool, 'SELECT * FROM dbo.vw_DeliveryDetail WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND SeqNo = @seqNo', { matchKey, inningsNo, seqNo })
    : [null];
  const [live] = await query(pool, 'SELECT * FROM dbo.vw_LiveInningsState WHERE MatchKey = @matchKey AND InningsNo = @inningsNo', { matchKey, inningsNo });
  return { ball: ball || null, live: live || null };
}

/** If balls change in a 50-50 over whose adjustment was already saved, clear it so it gets re-confirmed. */
async function clearStaleAdjustment(tx, matchKey, inningsNo, overNo) {
  const rows = await query(
    tx,
    `UPDATE dbo.InningsOver SET AdjustmentRuns = NULL OUTPUT deleted.AdjustmentRuns
     WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND OverNo = @overNo AND AdjustmentRuns IS NOT NULL`,
    { matchKey, inningsNo, overNo }
  );
  return rows.length ? `Over ${overNo}'s 50-50 adjustment (${rows[0].AdjustmentRuns}) was cleared because its balls changed; save it again.` : null;
}

/**
 * POST /matches/:matchKey/innings/:inningsNo/balls
 * Records the next ball of the current (latest) over. See normaliseBall in scoring.js for the body.
 * Extra option: allowExtraBall: true records a 7th legal ball in an over that was miscounted.
 */
router.post(base, async (req, res) => {
  const { matchKey } = req.params;
  const inningsNo = Number(req.params.inningsNo);
  const seqNo = await withTransaction(async (tx) => {
    const inn = await s.loadInnings(tx, matchKey, inningsNo);
    const b = s.normaliseBall(req.body, inn.StreetRunValue);
    await s.checkPlayers(tx, inn, b);

    const [over] = await query(
      tx,
      `SELECT TOP (1) OverNo FROM dbo.InningsOver WITH (UPDLOCK, HOLDLOCK)
       WHERE MatchKey = @matchKey AND InningsNo = @inningsNo ORDER BY OverNo DESC`,
      { matchKey, inningsNo }
    );
    if (!over) throw conflict('No over has been started in this innings. POST .../overs first.');
    const [state] = await query(
      tx,
      `SELECT ISNULL(MAX(SeqNo), 0) AS LastSeq,
              ISNULL(SUM(CASE WHEN IsLegal = 1 THEN 1 ELSE 0 END), 0) AS LegalBalls,
              ISNULL(SUM(CASE WHEN IsLegal = 1 AND OverNo = @overNo THEN 1 ELSE 0 END), 0) AS LegalInOver,
              ISNULL(SUM(CASE WHEN IsWicket = 1 THEN 1 ELSE 0 END), 0) AS Wickets
       FROM dbo.Delivery WITH (UPDLOCK, HOLDLOCK) WHERE MatchKey = @matchKey AND InningsNo = @inningsNo`,
      { matchKey, inningsNo, overNo: over.OverNo }
    );
    if (state.LegalInOver >= 6 && !req.body.allowExtraBall)
      throw conflict(`Over ${over.OverNo} already has 6 legal balls. Start the next over (POST .../overs), or send allowExtraBall: true for a miscounted over.`);
    if (state.Wickets >= 10) throw conflict('The innings already has 10 wickets');

    const [prev] = await query(
      tx,
      'SELECT TOP (1) ExtraType, IsFreeHit, IsLegal FROM dbo.Delivery WHERE MatchKey = @matchKey AND InningsNo = @inningsNo ORDER BY SeqNo DESC',
      { matchKey, inningsNo }
    );
    const d = s.deriveFromBall(b, inn.StreetRunValue);
    const cols = {
      MatchKey: matchKey,
      InningsNo: inningsNo,
      SeqNo: state.LastSeq + 1,
      OverNo: over.OverNo,
      BallLabel: s.ballLabel(over.OverNo, state.LegalInOver),
      LegalBallNo: d.isLegal ? state.LegalBalls + 1 : null,
      IsLegal: d.isLegal ? 1 : 0,
      IsFreeHit: s.freeHitAfter(prev) ? 1 : 0,
      FeedTimestamp: Math.floor(Date.now() / 1000),
      ...s.deliveryColumns(b, d),
    };
    const names = Object.keys(cols);
    await query(tx, `INSERT INTO dbo.Delivery (${names.join(', ')}) VALUES (${names.map((n) => '@' + n).join(', ')})`, cols);
    await s.refreshSquadFlags(tx, matchKey);
    return cols.SeqNo;
  });
  res.status(201).json(await ballAndLive(matchKey, inningsNo, seqNo));
});

/**
 * PUT /matches/:matchKey/innings/:inningsNo/balls/:seqNo
 * Corrects a ball. Send the whole ball again (same body as POST). Over number and sequence stay the same;
 * labels, legal-ball numbers and free hits for the rest of the innings are recalculated.
 */
router.put(`${base}/:seqNo`, async (req, res) => {
  const { matchKey } = req.params;
  const inningsNo = Number(req.params.inningsNo);
  const seqNo = Number(req.params.seqNo);
  const warning = await withTransaction(async (tx) => {
    const inn = await s.loadInnings(tx, matchKey, inningsNo);
    const [existing] = await query(tx, 'SELECT OverNo FROM dbo.Delivery WITH (UPDLOCK) WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND SeqNo = @seqNo', { matchKey, inningsNo, seqNo });
    if (!existing) throw notFound(`Ball ${seqNo} not found`);
    const b = s.normaliseBall(req.body, inn.StreetRunValue);
    await s.checkPlayers(tx, inn, b);
    const cols = s.deliveryColumns(b, s.deriveFromBall(b, inn.StreetRunValue));
    await query(
      tx,
      `UPDATE dbo.Delivery SET ${Object.keys(cols).map((c) => `${c} = @${c}`).join(', ')}
       WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND SeqNo = @seqNo`,
      { ...cols, matchKey, inningsNo, seqNo }
    );
    await s.recalcInnings(tx, matchKey, inningsNo);
    await s.refreshSquadFlags(tx, matchKey);
    return clearStaleAdjustment(tx, matchKey, inningsNo, existing.OverNo);
  });
  res.json({ ...(await ballAndLive(matchKey, inningsNo, seqNo)), warning });
});

/** DELETE /matches/:matchKey/innings/:inningsNo/balls/last  -  undo the latest ball. */
router.delete(`${base}/last`, async (req, res) => {
  const { matchKey } = req.params;
  const inningsNo = Number(req.params.inningsNo);
  const { removed, warning } = await withTransaction(async (tx) => {
    await s.loadInnings(tx, matchKey, inningsNo);
    const [last] = await query(
      tx,
      'SELECT TOP (1) SeqNo, OverNo, BallLabel FROM dbo.Delivery WITH (UPDLOCK, HOLDLOCK) WHERE MatchKey = @matchKey AND InningsNo = @inningsNo ORDER BY SeqNo DESC',
      { matchKey, inningsNo }
    );
    if (!last) throw notFound('This innings has no balls');
    // a review of the ball goes with it (dbo.MatchReview, sql/26; the table may not exist yet)
    await query(
      tx,
      `IF OBJECT_ID('dbo.MatchReview', 'U') IS NOT NULL
         EXEC sp_executesql N'DELETE FROM dbo.MatchReview WHERE MatchKey = @m AND InningsNo = @i AND SeqNo = @s',
           N'@m varchar(20), @i tinyint, @s smallint', @matchKey, @inningsNo, @seqNo`,
      { matchKey, inningsNo, seqNo: last.SeqNo }
    );
    await query(tx, 'DELETE FROM dbo.Delivery WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND SeqNo = @seqNo', { matchKey, inningsNo, seqNo: last.SeqNo });
    await s.refreshSquadFlags(tx, matchKey);
    return { removed: last, warning: await clearStaleAdjustment(tx, matchKey, inningsNo, last.OverNo) };
  });
  res.json({ removed, ...(await ballAndLive(matchKey, inningsNo, null)), warning });
});

/** GET /matches/:matchKey/innings/:inningsNo/balls?sinceSeq=N  -  balls after SeqNo N (all if omitted). */
router.get(base, async (req, res) => {
  const rows = await query(
    await getPool(),
    `SELECT * FROM dbo.vw_DeliveryDetail WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND SeqNo > @sinceSeq ORDER BY SeqNo`,
    { matchKey: req.params.matchKey, inningsNo: Number(req.params.inningsNo), sinceSeq: Number(req.query.sinceSeq || 0) }
  );
  res.json(rows);
});

/**
 * GET /matches/:matchKey/innings/:inningsNo/balls/:seqNo  -  one ball, to check what was saved.
 * stored     = the Delivery row exactly as written
 * ballByBall = the ball's rows in vw_ballbyball (2 rows when the non-striker was dismissed)
 * detail     = the same ball with names, score after it, target etc. (vw_DeliveryDetail)
 */
router.get(`${base}/:seqNo`, async (req, res) => {
  const params = { matchKey: req.params.matchKey, inningsNo: Number(req.params.inningsNo), seqNo: Number(req.params.seqNo) };
  const pool = await getPool();
  const where = 'WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND SeqNo = @seqNo';
  const [[stored], ballByBall, [detail]] = await Promise.all([
    query(pool, `SELECT * FROM dbo.Delivery ${where}`, params),
    query(
      pool,
      'SELECT * FROM dbo.vw_ballbyball WHERE MatchID = @matchKey AND InningsID = @inningsNo AND BallID = @seqNo ORDER BY BatWkts, TeamWkts DESC',
      params
    ),
    query(pool, `SELECT * FROM dbo.vw_DeliveryDetail ${where}`, params),
  ]);
  if (!stored) throw notFound(`Ball ${params.seqNo} of ${params.matchKey} innings ${params.inningsNo} not found`);
  res.json({ stored, ballByBall, detail });
});

module.exports = router;
