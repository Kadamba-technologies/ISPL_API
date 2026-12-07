/* Match set-up and match flow: match, matchday squads, innings, overs, 50-50 adjustment, result. */
const express = require('express');
const { query, withTransaction } = require('../db');
const { badRequest, notFound, conflict } = require('../errors');
const { loadInnings } = require('../scoring');

const router = express.Router();
const need = (obj, fields) => {
  for (const f of fields) if (obj[f] === undefined || obj[f] === null || obj[f] === '') throw badRequest(`${f} is required`);
};
const bit = (v) => (v ? 1 : 0);

async function loadMatch(runner, matchKey, lock = false) {
  const rows = await query(runner, `SELECT * FROM dbo.Match ${lock ? 'WITH (UPDLOCK)' : ''} WHERE MatchKey = @matchKey`, { matchKey });
  if (!rows.length) throw notFound(`Match ${matchKey} not found`);
  return rows[0];
}

/* ---------------------------------------------------------------- match */

/** { matchKey, seasonId, matchNo, stage, isKnockout, matchDate, startTime, venueId, feedMatchId, team1Id, team2Id, tossWinnerId, tossDecision } */
router.post('/matches', async (req, res) => {
  const m = req.body || {};
  need(m, ['matchKey', 'seasonId', 'matchNo', 'matchDate', 'team1Id', 'team2Id']);
  await withTransaction((tx) =>
    query(
      tx,
      `INSERT INTO dbo.Match (MatchKey, SeasonId, MatchNo, Stage, IsKnockout, MatchDate, StartTime, VenueId, FeedMatchId,
                              Team1Id, Team2Id, TossWinnerId, TossDecision)
       VALUES (@matchKey, @seasonId, @matchNo, @stage, @isKnockout, @matchDate, @startTime, @venueId, @feedMatchId,
               @team1Id, @team2Id, @tossWinnerId, @tossDecision)`,
      {
        matchKey: m.matchKey,
        seasonId: m.seasonId,
        matchNo: String(m.matchNo),
        stage: m.stage || 'League',
        isKnockout: bit(m.isKnockout),
        matchDate: m.matchDate,
        startTime: m.startTime ?? null,
        venueId: m.venueId ?? null,
        feedMatchId: m.feedMatchId ?? null,
        team1Id: m.team1Id,
        team2Id: m.team2Id,
        tossWinnerId: m.tossWinnerId ?? null,
        tossDecision: m.tossDecision ?? null,
      }
    )
  );
  res.status(201).json({ matchKey: m.matchKey });
});

/** Update toss, venue, time etc. before or during the match. */
const PATCHABLE = {
  matchNo: 'MatchNo', stage: 'Stage', isKnockout: 'IsKnockout', matchDate: 'MatchDate', startTime: 'StartTime',
  venueId: 'VenueId', feedMatchId: 'FeedMatchId', tossWinnerId: 'TossWinnerId', tossDecision: 'TossDecision',
};
router.patch('/matches/:matchKey', async (req, res) => {
  const fields = Object.keys(req.body || {}).filter((k) => PATCHABLE[k]);
  if (!fields.length) throw badRequest(`Nothing to update. Allowed: ${Object.keys(PATCHABLE).join(', ')}`);
  await withTransaction(async (tx) => {
    await loadMatch(tx, req.params.matchKey, true);
    const params = { matchKey: req.params.matchKey };
    fields.forEach((f) => (params[f] = f === 'isKnockout' ? bit(req.body[f]) : req.body[f]));
    await query(tx, `UPDATE dbo.Match SET ${fields.map((f) => `${PATCHABLE[f]} = @${f}`).join(', ')} WHERE MatchKey = @matchKey`, params);
  });
  res.json({ updated: fields });
});

/* ---------------------------------------------------------------- matchday squads */

/**
 * PUT /matches/:matchKey/squads/:teamId   [{ playerId, battingOrder, isCaptain, isWicketKeeper }]
 * Replaces the team's matchday squad. A player who has already batted, bowled or fielded cannot be removed.
 */
router.put('/matches/:matchKey/squads/:teamId', async (req, res) => {
  const { matchKey, teamId } = req.params;
  const items = req.body;
  if (!Array.isArray(items) || !items.length) throw badRequest('Body must be a non-empty array of squad players');
  items.forEach((p) => need(p, ['playerId', 'battingOrder']));
  if (items.filter((p) => p.isCaptain).length !== 1) throw badRequest('Exactly one player must have isCaptain: true');
  if (items.filter((p) => p.isWicketKeeper).length > 1) throw badRequest('At most one player can have isWicketKeeper: true');
  if (new Set(items.map((p) => p.battingOrder)).size !== items.length) throw badRequest('battingOrder must be unique');

  await withTransaction(async (tx) => {
    const m = await loadMatch(tx, matchKey, true);
    if (![m.Team1Id, m.Team2Id].includes(teamId)) throw badRequest(`${teamId} is not playing in ${matchKey}`);
    // Every player must be in this team's squad for the match's season.
    const ids = items.map((p) => p.playerId);
    const inSquad = await query(
      tx,
      `SELECT PlayerId, TeamId FROM dbo.Squad WHERE SeasonId = @seasonId AND PlayerId IN (${ids.map((_, i) => '@squadPlayer' + i).join(',')})`,
      Object.assign({ seasonId: m.SeasonId }, ...ids.map((id, i) => ({ ['squadPlayer' + i]: id })))
    );
    const squadTeam = Object.fromEntries(inSquad.map((r) => [r.PlayerId, r.TeamId]));
    const missing = ids.filter((id) => squadTeam[id] !== teamId).map((id) => ({ playerId: id, seasonSquadTeam: squadTeam[id] || null }));
    if (missing.length)
      throw badRequest(
        `${missing.length} player(s) are not in ${teamId}'s season ${m.SeasonId} squad. Add them first with POST /api/seasons/${m.SeasonId}/squads/${teamId}/players`,
        missing
      );
    const keep = new Set(items.map((p) => p.playerId));
    const existing = await query(tx, 'SELECT PlayerId, TookPart FROM dbo.MatchSquad WITH (UPDLOCK) WHERE MatchKey = @matchKey AND TeamId = @teamId', { matchKey, teamId });
    const blocked = existing.filter((r) => !keep.has(r.PlayerId) && r.TookPart);
    if (blocked.length) throw conflict('These players have already taken part and cannot be removed', blocked.map((r) => r.PlayerId));
    for (const r of existing.filter((r) => !keep.has(r.PlayerId)))
      await query(tx, 'DELETE FROM dbo.MatchSquad WHERE MatchKey = @matchKey AND PlayerId = @playerId', { matchKey, playerId: r.PlayerId });
    // Free up batting orders and captain/keeper flags before writing the new values (unique indexes).
    await query(tx, 'UPDATE dbo.MatchSquad SET BattingOrder = BattingOrder + 100, IsCaptain = 0, IsWicketKeeper = 0 WHERE MatchKey = @matchKey AND TeamId = @teamId', { matchKey, teamId });
    for (const p of items) {
      const params = { matchKey, teamId, playerId: p.playerId, battingOrder: p.battingOrder, isCaptain: bit(p.isCaptain), isWicketKeeper: bit(p.isWicketKeeper) };
      await query(
        tx,
        `UPDATE dbo.MatchSquad SET TeamId = @teamId, BattingOrder = @battingOrder, IsCaptain = @isCaptain, IsWicketKeeper = @isWicketKeeper
         WHERE MatchKey = @matchKey AND PlayerId = @playerId;
         IF @@ROWCOUNT = 0
           INSERT INTO dbo.MatchSquad (MatchKey, TeamId, PlayerId, BattingOrder, IsCaptain, IsWicketKeeper)
           VALUES (@matchKey, @teamId, @playerId, @battingOrder, @isCaptain, @isWicketKeeper);`,
        params
      );
    }
  });
  res.json({ matchKey, teamId, players: items.length });
});

/**
 * PUT /matches/:matchKey/impact-subs  [{ teamId, inningsNo, afterBalls?, playerInId, playerOutId }, ...]
 * The match's Googly Impact Player swaps (dbo.MatchImpactSub, sql/24): the list replaces what is stored ([] clears it).
 * At most 1 per team per innings and 2 per team per match; both players must be in the team's matchday squad.
 */
router.put('/matches/:matchKey/impact-subs', async (req, res) => {
  const { matchKey } = req.params;
  const items = req.body;
  if (!Array.isArray(items)) throw badRequest('Body must be an array of Impact swaps ([] to clear them)');
  items.forEach((s) => need(s, ['teamId', 'inningsNo', 'playerInId', 'playerOutId']));
  const perInnings = new Set(items.map((s) => `${s.teamId}|${s.inningsNo}`));
  if (perInnings.size !== items.length) throw badRequest('At most one Impact swap per team per innings');
  for (const t of new Set(items.map((s) => s.teamId)))
    if (items.filter((s) => s.teamId === t).length > 2) throw badRequest(`${t}: at most 2 Impact swaps per match`);
  if (items.some((s) => s.playerInId === s.playerOutId)) throw badRequest('playerInId and playerOutId must differ');

  await withTransaction(async (tx) => {
    const m = await loadMatch(tx, matchKey, true);
    const squad = await query(tx, 'SELECT PlayerId, TeamId FROM dbo.MatchSquad WHERE MatchKey = @matchKey', { matchKey });
    const teamOf = Object.fromEntries(squad.map((r) => [r.PlayerId, r.TeamId]));
    for (const s of items) {
      if (![m.Team1Id, m.Team2Id].includes(s.teamId)) throw badRequest(`${s.teamId} is not playing in ${matchKey}`);
      const wrong = [s.playerInId, s.playerOutId].filter((id) => teamOf[id] !== s.teamId);
      if (wrong.length)
        throw badRequest(`Player(s) ${wrong.join(', ')} are not in ${s.teamId}'s matchday squad for ${matchKey}: send the squad first (PUT /api/matches/${matchKey}/squads/${s.teamId})`, wrong);
    }
    await query(tx, 'DELETE FROM dbo.MatchImpactSub WHERE MatchKey = @matchKey', { matchKey });
    for (const s of items)
      await query(
        tx,
        `INSERT INTO dbo.MatchImpactSub (MatchKey, TeamId, InningsNo, AfterBalls, PlayerInId, PlayerOutId)
         VALUES (@matchKey, @teamId, @inningsNo, @afterBalls, @playerInId, @playerOutId)`,
        { matchKey, teamId: s.teamId, inningsNo: s.inningsNo, afterBalls: s.afterBalls || 0, playerInId: s.playerInId, playerOutId: s.playerOutId }
      );
  });
  res.json({ matchKey, impactSubs: items.length });
});

/**
 * PUT /matches/:matchKey/reviews
 *   [{ inningsNo, seqNo, reviewType, reviewPlayerId?, teamId?, originalDecision, finalDecision, note? }, ...]
 * The match's decision reviews (dbo.MatchReview, sql/26): the list replaces what is stored ([] clears them).
 * seqNo is the ball reviewed (its SeqNo in that innings); the ball must already be recorded. reviewType is the dismissal
 * or extra reviewed: a dbo.DismissalType ("LBW", "Caught") or a dbo.ExtraType, by code or name ("wd" or "Wide"), any case.
 * reviewPlayerId, when sent,
 * must be in the matchday squad, and teamId defaults to his team. Reviews are numbered per innings in ball order.
 */
router.put('/matches/:matchKey/reviews', async (req, res) => {
  const { matchKey } = req.params;
  const items = req.body;
  if (!Array.isArray(items)) throw badRequest('Body must be an array of reviews ([] to clear them)');
  const text = (v, n) => (v === undefined || v === null ? '' : String(v).trim()).slice(0, n);
  const rows = items.map((r, k) => {
    need(r, ['inningsNo', 'seqNo', 'reviewType', 'originalDecision', 'finalDecision']);
    const row = {
      k,
      inningsNo: Number(r.inningsNo),
      seqNo: Number(r.seqNo),
      reviewType: text(r.reviewType, 30),
      dismissalType: null,
      extraType: null,
      reviewPlayerId: r.reviewPlayerId ? Number(r.reviewPlayerId) : null,
      teamId: r.teamId || null,
      originalDecision: text(r.originalDecision, 30),
      finalDecision: text(r.finalDecision, 30),
      note: text(r.note, 200) || null,
    };
    if (!Number.isInteger(row.inningsNo) || !Number.isInteger(row.seqNo) || row.seqNo < 1) throw badRequest(`Review ${k + 1}: inningsNo and seqNo must be whole numbers`);
    if (!row.reviewType || !row.originalDecision || !row.finalDecision) throw badRequest(`Review ${k + 1}: reviewType, originalDecision and finalDecision can't be blank`);
    return row;
  });

  await withTransaction(async (tx) => {
    const m = await loadMatch(tx, matchKey, true);
    const squad = await query(tx, 'SELECT PlayerId, TeamId FROM dbo.MatchSquad WHERE MatchKey = @matchKey', { matchKey });
    const teamOf = Object.fromEntries(squad.map((r) => [r.PlayerId, r.TeamId]));
    const balls = await query(tx, 'SELECT InningsNo, SeqNo FROM dbo.Delivery WHERE MatchKey = @matchKey', { matchKey });
    const dismissals = await query(tx, 'SELECT DismissalType FROM dbo.DismissalType', {});
    const extras = await query(tx, 'SELECT ExtraType, Description FROM dbo.ExtraType', {});
    const typeOf = new Map();
    extras.forEach((e) => [e.ExtraType, e.Description].forEach((n) => typeOf.set(n.toLowerCase(), { extraType: e.ExtraType })));
    dismissals.forEach((d) => typeOf.set(d.DismissalType.toLowerCase(), { dismissalType: d.DismissalType }));
    const ballSet = new Set(balls.map((b) => `${b.InningsNo}|${b.SeqNo}`));
    for (const r of rows) {
      const at = `Review ${r.k + 1}`;
      const type = typeOf.get(r.reviewType.toLowerCase());
      if (!type)
        throw badRequest(`${at}: reviewType "${r.reviewType}" is not a dismissal or an extra. Use one of: ${dismissals.map((d) => d.DismissalType).concat(extras.map((e) => `${e.Description} (${e.ExtraType})`)).join(', ')}`);
      Object.assign(r, type);
      if (!ballSet.has(`${r.inningsNo}|${r.seqNo}`)) throw badRequest(`${at}: innings ${r.inningsNo} of ${matchKey} has no ball ${r.seqNo}: send the ball first`);
      if (r.reviewPlayerId !== null) {
        if (!teamOf[r.reviewPlayerId]) throw badRequest(`${at}: player ${r.reviewPlayerId} is not in ${matchKey}'s matchday squads`);
        if (r.teamId && r.teamId !== teamOf[r.reviewPlayerId]) throw badRequest(`${at}: player ${r.reviewPlayerId} plays for ${teamOf[r.reviewPlayerId]}, not ${r.teamId}`);
        r.teamId = teamOf[r.reviewPlayerId];
      }
      if (r.teamId && ![m.Team1Id, m.Team2Id].includes(r.teamId)) throw badRequest(`${at}: ${r.teamId} is not playing in ${matchKey}`);
    }
    rows.sort((a, b) => a.inningsNo - b.inningsNo || a.seqNo - b.seqNo || a.k - b.k);
    await query(tx, 'DELETE FROM dbo.MatchReview WHERE MatchKey = @matchKey', { matchKey });
    let inn = 0;
    let no = 0;
    for (const r of rows) {
      no = r.inningsNo === inn ? no + 1 : 1;
      inn = r.inningsNo;
      await query(
        tx,
        `INSERT INTO dbo.MatchReview (MatchKey, InningsNo, ReviewNo, SeqNo, DismissalType, ExtraType, ReviewPlayerId, TeamId, OriginalDecision, FinalDecision, Note)
         VALUES (@matchKey, @inningsNo, @reviewNo, @seqNo, @dismissalType, @extraType, @reviewPlayerId, @teamId, @originalDecision, @finalDecision, @note)`,
        { matchKey, reviewNo: no, ...r }
      );
    }
  });
  res.json({ matchKey, reviews: rows.length });
});

/* ---------------------------------------------------------------- innings */

/**
 * POST /matches/:matchKey/innings  { inningsNo, battingTeamId, isSuperOver?, target? }
 * Innings 1: if the side batting first is Team2, Team1/Team2 are swapped so Team1 is always the side batting first.
 * Innings 2: Match.Target is set to innings 1 runs + 1 unless `target` is given.
 */
router.post('/matches/:matchKey/innings', async (req, res) => {
  const { matchKey } = req.params;
  const body = req.body || {};
  need(body, ['inningsNo', 'battingTeamId']);
  const inningsNo = Number(body.inningsNo);
  // 1-2 the match; 3-4 a super over; 5-6 a second super over if the first is tied (the database allows up to 6).
  if (![1, 2, 3, 4, 5, 6].includes(inningsNo)) throw badRequest('inningsNo must be 1-6 (3 and 4 are a super over, 5 and 6 a second super over)');
  const isSuperOver = body.isSuperOver ?? inningsNo >= 3;

  const result = await withTransaction(async (tx) => {
    const m = await loadMatch(tx, matchKey, true);
    if (![m.Team1Id, m.Team2Id].includes(body.battingTeamId)) throw badRequest(`${body.battingTeamId} is not playing in ${matchKey}`);
    const bowlingTeamId = body.battingTeamId === m.Team1Id ? m.Team2Id : m.Team1Id;
    const existing = await query(tx, 'SELECT InningsNo, BattingTeamId FROM dbo.Innings WHERE MatchKey = @matchKey ORDER BY InningsNo', { matchKey });
    if (existing.some((i) => i.InningsNo === inningsNo)) throw conflict(`Innings ${inningsNo} already exists`);
    if (inningsNo > 1 && !existing.some((i) => i.InningsNo === inningsNo - 1)) throw conflict(`Create innings ${inningsNo - 1} first`);
    const prev = existing.find((i) => i.InningsNo === inningsNo - 1);
    if (prev && inningsNo % 2 === 0 && prev.BattingTeamId === body.battingTeamId) throw badRequest('The same team cannot bat in both innings of a pair');

    if (inningsNo === 1 && body.battingTeamId !== m.Team1Id) {
      await query(tx, 'UPDATE dbo.Match SET Team1Id = Team2Id, Team2Id = Team1Id WHERE MatchKey = @matchKey', { matchKey });
    }
    let target = null;
    if (inningsNo === 2) {
      target = body.target ?? null;
      if (target === null) {
        const s = await query(tx, 'SELECT Runs FROM dbo.vw_InningsSummary WHERE MatchKey = @matchKey AND InningsNo = 1', { matchKey });
        if (!s.length) throw conflict('Innings 1 has no balls yet, so the target cannot be worked out; send target explicitly');
        target = s[0].Runs + 1;
      }
      await query(tx, 'UPDATE dbo.Match SET Target = @target WHERE MatchKey = @matchKey', { matchKey, target });
    }
    await query(
      tx,
      `INSERT INTO dbo.Innings (MatchKey, InningsNo, BattingTeamId, BowlingTeamId, IsSuperOver)
       VALUES (@matchKey, @inningsNo, @battingTeamId, @bowlingTeamId, @isSuperOver)`,
      { matchKey, inningsNo, battingTeamId: body.battingTeamId, bowlingTeamId, isSuperOver: bit(isSuperOver) }
    );
    return { matchKey, inningsNo, battingTeamId: body.battingTeamId, bowlingTeamId, isSuperOver: Boolean(isSuperOver), target };
  });
  res.status(201).json(result);
});

/* ---------------------------------------------------------------- overs */

/**
 * POST /matches/:matchKey/innings/:inningsNo/overs
 * { overNo?, isBowlingPowerplay?, isBattingPowerplay?, isTapeBallOver?, isFiftyFiftyOver?, allowShortPreviousOver? }
 * Starts the next over. Bowling powerplay defaults to overs 1-2.
 */
router.post('/matches/:matchKey/innings/:inningsNo/overs', async (req, res) => {
  const { matchKey } = req.params;
  const inningsNo = Number(req.params.inningsNo);
  const body = req.body || {};
  const result = await withTransaction(async (tx) => {
    const inn = await loadInnings(tx, matchKey, inningsNo);
    const last = await query(
      tx,
      `SELECT TOP (1) o.OverNo, (SELECT COUNT(*) FROM dbo.Delivery d WHERE d.MatchKey = o.MatchKey AND d.InningsNo = o.InningsNo
                                  AND d.OverNo = o.OverNo AND d.IsLegal = 1) AS LegalBalls
       FROM dbo.InningsOver o WITH (UPDLOCK, HOLDLOCK) WHERE o.MatchKey = @matchKey AND o.InningsNo = @inningsNo ORDER BY o.OverNo DESC`,
      { matchKey, inningsNo }
    );
    const nextNo = last.length ? last[0].OverNo + 1 : 1;
    const overNo = body.overNo ?? nextNo;
    if (overNo !== nextNo) throw conflict(`The next over is ${nextNo}`);
    if (overNo > inn.MaxOvers) throw conflict(`This innings has only ${inn.MaxOvers} over(s)`);
    if (last.length && last[0].LegalBalls < 6 && !body.allowShortPreviousOver)
      throw conflict(`Over ${last[0].OverNo} has only ${last[0].LegalBalls} legal ball(s). Send allowShortPreviousOver: true to move on anyway.`);
    const over = {
      matchKey,
      inningsNo,
      overNo,
      isBowlingPowerplay: bit(body.isBowlingPowerplay ?? (!inn.IsSuperOver && overNo <= 2)),
      isBattingPowerplay: bit(body.isBattingPowerplay),
      isTapeBallOver: bit(body.isTapeBallOver),
      isFiftyFiftyOver: bit(body.isFiftyFiftyOver),
    };
    await query(
      tx,
      `INSERT INTO dbo.InningsOver (MatchKey, InningsNo, OverNo, IsBowlingPowerplay, IsBattingPowerplay, IsTapeBallOver, IsFiftyFiftyOver)
       VALUES (@matchKey, @inningsNo, @overNo, @isBowlingPowerplay, @isBattingPowerplay, @isTapeBallOver, @isFiftyFiftyOver)`,
      over
    );
    return over;
  });
  res.status(201).json(result);
});

/** PATCH /matches/:matchKey/innings/:inningsNo/overs/:overNo  { isBowlingPowerplay, isBattingPowerplay, isTapeBallOver, isFiftyFiftyOver } */
const OVER_FLAGS = { isBowlingPowerplay: 'IsBowlingPowerplay', isBattingPowerplay: 'IsBattingPowerplay', isTapeBallOver: 'IsTapeBallOver', isFiftyFiftyOver: 'IsFiftyFiftyOver' };
router.patch('/matches/:matchKey/innings/:inningsNo/overs/:overNo', async (req, res) => {
  const fields = Object.keys(req.body || {}).filter((k) => OVER_FLAGS[k]);
  if (!fields.length) throw badRequest(`Nothing to update. Allowed: ${Object.keys(OVER_FLAGS).join(', ')}`);
  const params = { matchKey: req.params.matchKey, inningsNo: Number(req.params.inningsNo), overNo: Number(req.params.overNo) };
  fields.forEach((f) => (params[f] = bit(req.body[f])));
  const sets = fields.map((f) => `${OVER_FLAGS[f]} = @${f}`);
  if (fields.includes('isFiftyFiftyOver') && !req.body.isFiftyFiftyOver) sets.push('AdjustmentRuns = NULL');
  const rows = await withTransaction((tx) =>
    query(tx, `UPDATE dbo.InningsOver SET ${sets.join(', ')} OUTPUT inserted.* WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND OverNo = @overNo`, params)
  );
  if (!rows.length) throw notFound('Over not found');
  res.json(rows[0]);
});

/**
 * DELETE /matches/:matchKey/innings/:inningsNo/overs/last
 * Removes the latest over, only if it has no balls (undo its balls first with DELETE .../balls/last).
 * For when the scorer undoes back into the previous over after the next over was started.
 */
router.delete('/matches/:matchKey/innings/:inningsNo/overs/last', async (req, res) => {
  const { matchKey } = req.params;
  const inningsNo = Number(req.params.inningsNo);
  const result = await withTransaction(async (tx) => {
    await loadInnings(tx, matchKey, inningsNo);
    const [last] = await query(
      tx,
      `SELECT TOP (1) o.OverNo, (SELECT COUNT(*) FROM dbo.Delivery d WHERE d.MatchKey = o.MatchKey AND d.InningsNo = o.InningsNo
                                  AND d.OverNo = o.OverNo) AS Balls
       FROM dbo.InningsOver o WITH (UPDLOCK, HOLDLOCK) WHERE o.MatchKey = @matchKey AND o.InningsNo = @inningsNo ORDER BY o.OverNo DESC`,
      { matchKey, inningsNo }
    );
    if (!last) throw notFound('This innings has no overs');
    if (last.Balls > 0)
      throw conflict(`Over ${last.OverNo} still has ${last.Balls} ball(s). Remove them first with DELETE .../balls/last.`);
    await query(tx, 'DELETE FROM dbo.InningsOver WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND OverNo = @overNo', {
      matchKey,
      inningsNo,
      overNo: last.OverNo,
    });
    return { removedOverNo: last.OverNo, currentOverNo: last.OverNo > 1 ? last.OverNo - 1 : null };
  });
  res.json(result);
});

/**
 * PUT /matches/:matchKey/innings/:inningsNo/overs/:overNo/adjustment  { adjustmentRuns? , allowIncompleteOver? }
 * Saves the 50-50 bonus (+) or deduction (-). Without adjustmentRuns, the season's rule is applied to the over's runs.
 */
router.put('/matches/:matchKey/innings/:inningsNo/overs/:overNo/adjustment', async (req, res) => {
  const p = { matchKey: req.params.matchKey, inningsNo: Number(req.params.inningsNo), overNo: Number(req.params.overNo) };
  const body = req.body || {};
  const result = await withTransaction(async (tx) => {
    const rows = await query(
      tx,
      `SELECT o.IsFiftyFiftyOver, s.LegalBalls, s.RawRuns, s.ProjectedAdjustment, s.FiftyFiftyCutoff
       FROM dbo.InningsOver o WITH (UPDLOCK)
       LEFT JOIN dbo.vw_OverSummary s ON s.MatchKey = o.MatchKey AND s.InningsNo = o.InningsNo AND s.OverNo = o.OverNo
       WHERE o.MatchKey = @matchKey AND o.InningsNo = @inningsNo AND o.OverNo = @overNo`,
      p
    );
    if (!rows.length) throw notFound('Over not found');
    const o = rows[0];
    if (!o.IsFiftyFiftyOver) throw conflict('This over is not a 50-50 over');
    if ((o.LegalBalls || 0) < 6 && !body.allowIncompleteOver) throw conflict(`The over has ${o.LegalBalls || 0} legal ball(s); send allowIncompleteOver: true to save anyway`);
    let adjustmentRuns = body.adjustmentRuns;
    if (adjustmentRuns === undefined || adjustmentRuns === null) {
      if (o.FiftyFiftyCutoff === null) throw conflict('The season has no 50-50 cut-off; send adjustmentRuns explicitly');
      adjustmentRuns = o.ProjectedAdjustment ?? 0;
    }
    if (!Number.isInteger(adjustmentRuns)) throw badRequest('adjustmentRuns must be a whole number');
    await query(tx, 'UPDATE dbo.InningsOver SET AdjustmentRuns = @adjustmentRuns WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND OverNo = @overNo', { ...p, adjustmentRuns });
    return { ...p, rawRuns: o.RawRuns || 0, cutoff: o.FiftyFiftyCutoff, adjustmentRuns };
  });
  res.json(result);
});

/* ---------------------------------------------------------------- result */

const RESULT_FIELDS = {
  officialTeam1Runs: 'OfficialTeam1Runs', officialTeam1Wickets: 'OfficialTeam1Wickets', officialTeam1Overs: 'OfficialTeam1Overs',
  officialTeam2Runs: 'OfficialTeam2Runs', officialTeam2Wickets: 'OfficialTeam2Wickets', officialTeam2Overs: 'OfficialTeam2Overs',
  target: 'Target', winnerId: 'WinnerId', resultType: 'ResultType', winMargin: 'WinMargin', resultText: 'ResultText', manOfMatchId: 'ManOfMatchId',
};
/** PUT /matches/:matchKey/result  { officialTeam1Runs, ..., winnerId, resultType, winMargin, resultText, manOfMatchId } */
router.put('/matches/:matchKey/result', async (req, res) => {
  const fields = Object.keys(req.body || {}).filter((k) => RESULT_FIELDS[k]);
  if (!fields.length) throw badRequest(`Nothing to update. Allowed: ${Object.keys(RESULT_FIELDS).join(', ')}`);
  const params = { matchKey: req.params.matchKey };
  fields.forEach((f) => (params[f] = req.body[f]));
  const recon = await withTransaction(async (tx) => {
    await loadMatch(tx, req.params.matchKey, true);
    await query(tx, `UPDATE dbo.Match SET ${fields.map((f) => `${RESULT_FIELDS[f]} = @${f}`).join(', ')} WHERE MatchKey = @matchKey`, params);
    return query(tx, 'SELECT * FROM dbo.vw_InningsReconciliation WHERE MatchKey = @matchKey ORDER BY InningsNo', { matchKey: req.params.matchKey });
  });
  res.json({ updated: fields, reconciliation: recon });
});

/**
 * PUT /matches/:matchKey/lock  { locked: true | false }  -  locks a finished, checked match (dbo.Match.IsLocked, sql/23):
 * every other write to it is then refused with 423 (see matchLock.js), so no scoring server can change it any more.
 */
router.put('/matches/:matchKey/lock', async (req, res) => {
  const b = req.body || {};
  if (typeof b.locked !== 'boolean') throw badRequest('locked (true or false) is required');
  const matchKey = req.params.matchKey;
  await withTransaction(async (tx) => {
    const m = await loadMatch(tx, matchKey, true);
    if (!('IsLocked' in m)) throw badRequest('Match locks need the IsLocked column: run sql/23_add_Match_IsLocked.sql on the database first');
    await query(tx, 'UPDATE dbo.Match SET IsLocked = @locked WHERE MatchKey = @matchKey', { matchKey, locked: bit(b.locked) });
  });
  res.json({ matchKey, locked: b.locked });
});

/**
 * POST /matches/:matchKey/reset  -  takes a match back to before the first ball, all or nothing: every ball, over and
 * innings, both matchday squads, Impact swaps, reviews, the toss and the result go. The match itself (teams, date, time, venue, stage) stays,
 * so it can be scored again from the start. For the scoring app's "Reset match" and for test matches.
 */
router.post('/matches/:matchKey/reset', async (req, res) => {
  const p = { matchKey: req.params.matchKey };
  const removed = await withTransaction(async (tx) => {
    await loadMatch(tx, p.matchKey, true);
    const count = async (sql) => (await query(tx, `${sql}; SELECT @@ROWCOUNT AS n`, p))[0].n;
    // reviews and Impact swaps first (sql/26 and sql/24; either table may not exist yet): reviews point at the innings
    const opt = (t) => count(`IF OBJECT_ID('dbo.${t}', 'U') IS NOT NULL EXEC sp_executesql N'DELETE FROM dbo.${t} WHERE MatchKey = @m', N'@m varchar(20)', @matchKey`);
    const reviews = await opt('MatchReview');
    const impactSubs = await opt('MatchImpactSub');
    const out = {
      reviews,
      impactSubs,
      balls: await count('DELETE FROM dbo.Delivery WHERE MatchKey = @matchKey'),
      overs: await count('DELETE FROM dbo.InningsOver WHERE MatchKey = @matchKey'),
      innings: await count('DELETE FROM dbo.Innings WHERE MatchKey = @matchKey'),
      squadRows: await count('DELETE FROM dbo.MatchSquad WHERE MatchKey = @matchKey'),
    };
    await query(
      tx,
      `UPDATE dbo.Match SET TossWinnerId = NULL, TossDecision = NULL,
         OfficialTeam1Runs = NULL, OfficialTeam1Wickets = NULL, OfficialTeam1Overs = NULL,
         OfficialTeam2Runs = NULL, OfficialTeam2Wickets = NULL, OfficialTeam2Overs = NULL,
         Target = NULL, WinnerId = NULL, ResultType = NULL, WinMargin = NULL, ResultText = NULL, ManOfMatchId = NULL
       WHERE MatchKey = @matchKey`,
      p
    );
    return out;
  });
  res.json({ reset: p.matchKey, removed });
});

module.exports = router;
