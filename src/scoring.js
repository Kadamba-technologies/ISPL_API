/* Ball rules: validation of what the scorer sends, and everything the API works out itself. */
const { query } = require('./db');
const { badRequest, notFound, conflict } = require('./errors');

const EXTRA_TYPES = ['wd', 'nb', 'lb', 'b'];
const ILLEGAL = new Set(['wd', 'nb']);
const DISMISSAL_TYPES = [
  'Bowled', 'Caught', 'Caught & bowled', 'LBW', 'Stumped', 'Hit wicket', 'Run out', 'Retired out',
  'Obstructing field', 'Hit the ball twice', 'Timed out',
];
// Who each dismissal may remove: the striker only (the default), either batter, or (timed out) the incoming batter.
const EITHER_BATTER = new Set(['Run out', 'Retired out', 'Obstructing field']);
const TIMED_OUT = 'Timed out';
const FIELDER_REQUIRED = new Set(['Caught', 'Run out', 'Stumped']);
const UNKNOWN_PLAYER_ID = 0;
const TAGS = ['deliveryType', 'ballLength', 'ballLine', 'footwork', 'shot', 'contact', 'fieldRegion', 'fieldSide', 'fieldZone'];

const isInt = (v) => Number.isInteger(v);
const optText = (v, field, max) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw badRequest(`${field} must be text`);
  if (v.length > max) throw badRequest(`${field} is longer than ${max} characters`);
  return v;
};

/**
 * Check a ball as sent by the scorer and return it in a normal form.
 * Body:
 * { bowlerId, strikerId, nonStrikerId, batRuns, isBoundary, extraType, extraRuns, penaltyRuns,
 *   wicket: { dismissalType, playerOutId, fielderId } | null,
 *   deliveryType, ballLength, ballLine, footwork, shot, contact, fieldRegion, fieldSide, fieldZone,
 *   commentary, dataFlag }
 */
function normaliseBall(body, streetRunValue) {
  if (!body || typeof body !== 'object') throw badRequest('Body must be a JSON object');
  const b = {
    bowlerId: body.bowlerId,
    strikerId: body.strikerId,
    nonStrikerId: body.nonStrikerId,
    batRuns: body.batRuns ?? 0,
    isBoundary: Boolean(body.isBoundary),
    extraType: body.extraType || null,
    extraRuns: body.extraRuns ?? 0,
    penaltyRuns: body.penaltyRuns ?? 0,
    wicket: body.wicket || null,
    commentary: optText(body.commentary, 'commentary', 1000),
    dataFlag: optText(body.dataFlag, 'dataFlag', 300),
  };
  for (const t of TAGS) b[t] = optText(body[t], t, t === 'fieldRegion' ? 30 : 20);

  for (const f of ['bowlerId', 'strikerId', 'nonStrikerId']) if (!isInt(b[f])) throw badRequest(`${f} is required (player ID)`);
  if (b.strikerId === b.nonStrikerId) throw badRequest('strikerId and nonStrikerId must be different players');
  if (!isInt(b.batRuns) || b.batRuns < 0 || b.batRuns > 9) throw badRequest('batRuns must be a whole number from 0 to 9');
  if (!isInt(b.extraRuns) || b.extraRuns < 0 || b.extraRuns > 20) throw badRequest('extraRuns must be a whole number from 0 to 20');
  // penalty runs: + awarded to the batting side, - taken off its own total (a deduction; needs sql/28)
  if (!isInt(b.penaltyRuns) || b.penaltyRuns < -99 || b.penaltyRuns > 99) throw badRequest('penaltyRuns must be a whole number from -99 to 99');
  if (b.extraType !== null && !EXTRA_TYPES.includes(b.extraType)) throw badRequest(`extraType must be one of ${EXTRA_TYPES.join(', ')} or null`);
  if (b.extraType === null && b.extraRuns > 0) throw badRequest('extraRuns given without an extraType');
  if (b.extraType === 'wd' && b.batRuns > 0) throw badRequest('A wide cannot have bat runs; put the runs taken in extraRuns');
  if ((b.extraType === 'lb' || b.extraType === 'b') && b.batRuns > 0) throw badRequest('Byes and leg byes cannot have bat runs');
  // a street run is already a boundary of its own (IsStreetRun, from batRuns): the flag is accepted and ignored there
  if (b.isBoundary && b.batRuns === streetRunValue) b.isBoundary = false;
  if (b.isBoundary && ![4, 6].includes(b.batRuns)) throw badRequest('isBoundary is only for 4 or 6 bat runs (a street run is recorded as batRuns 9)');
  if (b.batRuns > 6 && b.batRuns !== streetRunValue) throw badRequest(`batRuns above 6 must be a street run (${streetRunValue})`);

  if (b.wicket) {
    const w = b.wicket;
    if (!DISMISSAL_TYPES.includes(w.dismissalType)) throw badRequest(`wicket.dismissalType must be one of: ${DISMISSAL_TYPES.join(', ')}`);
    if (w.dismissalType === TIMED_OUT) {
      // The incoming batter, who never reached the crease: recorded on the next ball bowled.
      if (!isInt(w.playerOutId)) throw badRequest('wicket.playerOutId is required for Timed out: the incoming batter');
      if ([b.strikerId, b.nonStrikerId].includes(w.playerOutId))
        throw badRequest('Timed out is the incoming batter, not the striker or non-striker of this ball');
      if (w.fielderId !== undefined && w.fielderId !== null) throw badRequest('Timed out has no fielder');
    } else {
      if (w.playerOutId === undefined) w.playerOutId = b.strikerId;
      if (![b.strikerId, b.nonStrikerId].includes(w.playerOutId)) throw badRequest('wicket.playerOutId must be the striker or the non-striker');
      if (!EITHER_BATTER.has(w.dismissalType) && w.playerOutId !== b.strikerId)
        throw badRequest(`Only a run out, retired out or obstructing the field can dismiss the non-striker`);
    }
    if (w.dismissalType === 'Caught & bowled') w.fielderId = w.fielderId ?? b.bowlerId;
    if (FIELDER_REQUIRED.has(w.dismissalType) && !isInt(w.fielderId))
      throw badRequest(`wicket.fielderId is required for ${w.dismissalType} (use ${UNKNOWN_PLAYER_ID} if not known)`);
    if (w.fielderId !== undefined && w.fielderId !== null && !isInt(w.fielderId)) throw badRequest('wicket.fielderId must be a player ID');
    b.wicket = { dismissalType: w.dismissalType, playerOutId: w.playerOutId, fielderId: w.fielderId ?? null };
  }
  return b;
}

/** Fields that follow directly from the ball itself. */
function deriveFromBall(b, streetRunValue) {
  const isLegal = !ILLEGAL.has(b.extraType);
  const total = b.batRuns + b.extraRuns;
  return {
    isLegal,
    isDot: isLegal && total === 0 ? 1 : 0,
    isFour: b.isBoundary && b.batRuns === 4 ? 1 : 0,
    isSix: b.isBoundary && b.batRuns === 6 ? 1 : 0,
    isStreetRun: b.batRuns === streetRunValue ? 1 : 0,
  };
}

const freeHitAfter = (prev) => Boolean(prev && (prev.ExtraType === 'nb' || (prev.IsFreeHit && !prev.IsLegal)));
const ballLabel = (overNo, legalBeforeInOver) => Number(`${overNo - 1}.${legalBeforeInOver + 1}`);

/** Load match, season and innings, or fail with 404. */
async function loadInnings(runner, matchKey, inningsNo) {
  const rows = await query(
    runner,
    `SELECT m.MatchKey, m.SeasonId, m.Team1Id, m.Team2Id, m.Target, se.OversPerInnings, se.StreetRunValue, se.FiftyFiftyCutoff,
            i.InningsNo, i.BattingTeamId, i.BowlingTeamId, i.IsSuperOver
     FROM dbo.Match m
     JOIN dbo.Season se ON se.SeasonId = m.SeasonId
     LEFT JOIN dbo.Innings i ON i.MatchKey = m.MatchKey AND i.InningsNo = @inningsNo
     WHERE m.MatchKey = @matchKey`,
    { matchKey, inningsNo }
  );
  if (!rows.length) throw notFound(`Match ${matchKey} not found`);
  if (rows[0].InningsNo === null) throw notFound(`Innings ${inningsNo} of ${matchKey} not found; create it first`);
  const inn = rows[0];
  inn.MaxOvers = inn.IsSuperOver ? 1 : inn.OversPerInnings;
  return inn;
}

/** Players must be in the right team's matchday squad (fielder 0 = Unknown Player is allowed). */
async function checkPlayers(tx, inn, b) {
  const ids = [b.bowlerId, b.strikerId, b.nonStrikerId];
  if (b.wicket && b.wicket.fielderId !== null && b.wicket.fielderId !== UNKNOWN_PLAYER_ID) ids.push(b.wicket.fielderId);
  const timedOut = b.wicket && b.wicket.dismissalType === TIMED_OUT;
  if (timedOut) ids.push(b.wicket.playerOutId);
  const rows = await query(
    tx,
    `SELECT PlayerId, TeamId FROM dbo.MatchSquad WHERE MatchKey = @matchKey AND PlayerId IN (${ids.map((_, i) => '@playerId' + i).join(',')})`,
    Object.assign({ matchKey: inn.MatchKey }, ...ids.map((id, i) => ({ ['playerId' + i]: id })))
  );
  const team = Object.fromEntries(rows.map((r) => [r.PlayerId, r.TeamId]));
  const expect = (id, teamId, role) => {
    if (team[id] !== teamId) throw badRequest(`${role} ${id} is not in ${teamId}'s matchday squad for ${inn.MatchKey}`);
  };
  expect(b.bowlerId, inn.BowlingTeamId, 'Bowler');
  expect(b.strikerId, inn.BattingTeamId, 'Striker');
  expect(b.nonStrikerId, inn.BattingTeamId, 'Non-striker');
  if (b.wicket && b.wicket.fielderId !== null && b.wicket.fielderId !== UNKNOWN_PLAYER_ID)
    expect(b.wicket.fielderId, inn.BowlingTeamId, 'Fielder');
  if (timedOut) expect(b.wicket.playerOutId, inn.BattingTeamId, 'Timed-out batter');
}

/**
 * Recalculate the sequence-dependent fields for a whole innings (IsLegal, LegalBallNo, BallLabel,
 * IsFreeHit, IsDot), after a ball is inserted, corrected or removed. Only changed rows are written.
 */
async function recalcInnings(tx, matchKey, inningsNo) {
  const rows = await query(
    tx,
    `SELECT SeqNo, OverNo, ExtraType, TotalRuns, IsLegal, LegalBallNo, BallLabel, IsFreeHit, IsDot
     FROM dbo.Delivery WITH (UPDLOCK) WHERE MatchKey = @matchKey AND InningsNo = @inningsNo ORDER BY SeqNo`,
    { matchKey, inningsNo }
  );
  let legal = 0;
  const legalInOver = {};
  let prev = null;
  for (const r of rows) {
    const isLegal = !ILLEGAL.has(r.ExtraType);
    const before = legalInOver[r.OverNo] || 0;
    const want = {
      IsLegal: isLegal,
      LegalBallNo: isLegal ? ++legal : null,
      BallLabel: ballLabel(r.OverNo, before),
      IsFreeHit: freeHitAfter(prev),
      IsDot: isLegal && r.TotalRuns === 0,
    };
    if (isLegal) legalInOver[r.OverNo] = before + 1;
    const changed =
      Boolean(r.IsLegal) !== want.IsLegal ||
      r.LegalBallNo !== want.LegalBallNo ||
      Number(r.BallLabel) !== want.BallLabel ||
      Boolean(r.IsFreeHit) !== want.IsFreeHit ||
      Boolean(r.IsDot) !== want.IsDot;
    if (changed) {
      await query(
        tx,
        `UPDATE dbo.Delivery SET IsLegal = @IsLegal, LegalBallNo = @LegalBallNo, BallLabel = @BallLabel, IsFreeHit = @IsFreeHit, IsDot = @IsDot
         WHERE MatchKey = @matchKey AND InningsNo = @inningsNo AND SeqNo = @seq`,
        { ...want, matchKey, inningsNo, seq: r.SeqNo }
      );
    }
    prev = { ExtraType: r.ExtraType, IsFreeHit: want.IsFreeHit, IsLegal: isLegal };
  }
}

/** Set DidBat / DidBowl / DidField / TookPart in MatchSquad from the match's balls. */
async function refreshSquadFlags(tx, matchKey) {
  await query(
    tx,
    `UPDATE ms SET
        DidBat   = x.Bat, DidBowl = x.Bowl, DidField = x.Field,
        TookPart = CASE WHEN x.Bat = 1 OR x.Bowl = 1 OR x.Field = 1 THEN 1 ELSE 0 END
     FROM dbo.MatchSquad ms
     CROSS APPLY (SELECT
        CASE WHEN EXISTS (SELECT 1 FROM dbo.Delivery d WHERE d.MatchKey = ms.MatchKey AND (d.StrikerId = ms.PlayerId OR d.NonStrikerId = ms.PlayerId)) THEN 1 ELSE 0 END AS Bat,
        CASE WHEN EXISTS (SELECT 1 FROM dbo.Delivery d WHERE d.MatchKey = ms.MatchKey AND d.BowlerId = ms.PlayerId) THEN 1 ELSE 0 END AS Bowl,
        CASE WHEN EXISTS (SELECT 1 FROM dbo.Delivery d WHERE d.MatchKey = ms.MatchKey AND d.FielderId = ms.PlayerId) THEN 1 ELSE 0 END AS Field) x
     WHERE ms.MatchKey = @matchKey
       AND (ms.DidBat <> x.Bat OR ms.DidBowl <> x.Bowl OR ms.DidField <> x.Field
            OR ms.TookPart <> CASE WHEN x.Bat = 1 OR x.Bowl = 1 OR x.Field = 1 THEN 1 ELSE 0 END)`,
    { matchKey }
  );
}

/** Column values for an INSERT or UPDATE of Delivery from a normalised ball. */
function deliveryColumns(b, derived) {
  return {
    BowlerId: b.bowlerId,
    StrikerId: b.strikerId,
    NonStrikerId: b.nonStrikerId,
    BatRuns: b.batRuns,
    ExtraType: b.extraType,
    ExtraRuns: b.extraRuns,
    PenaltyRuns: b.penaltyRuns,
    IsDot: derived.isDot,
    IsFour: derived.isFour,
    IsSix: derived.isSix,
    IsStreetRun: derived.isStreetRun,
    IsWicket: b.wicket ? 1 : 0,
    DismissalType: b.wicket ? b.wicket.dismissalType : null,
    PlayerOutId: b.wicket ? b.wicket.playerOutId : null,
    FielderId: b.wicket ? b.wicket.fielderId : null,
    DeliveryType: b.deliveryType,
    BallLength: b.ballLength,
    BallLine: b.ballLine,
    Footwork: b.footwork,
    Shot: b.shot,
    Contact: b.contact,
    FieldRegion: b.fieldRegion,
    FieldSide: b.fieldSide,
    FieldZone: b.fieldZone,
    DataFlag: b.dataFlag,
    Commentary: b.commentary,
  };
}

module.exports = {
  DISMISSAL_TYPES,
  UNKNOWN_PLAYER_ID,
  normaliseBall,
  deriveFromBall,
  freeHitAfter,
  ballLabel,
  loadInnings,
  checkPlayers,
  recalcInnings,
  refreshSquadFlags,
  deliveryColumns,
  conflict,
};
