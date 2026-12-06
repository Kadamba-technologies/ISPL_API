/*
 * Smoke test: plays a short made-up match through the API and checks the numbers.
 * It WRITES data, so it only runs against a database whose name ends in "Test" (e.g. DB_DATABASE=ISPL_ApiTest).
 * Build that database from the sql/ scripts first (see api/README.md). Run: npm run smoke-test
 */
const assert = require('assert/strict');
const config = require('../src/config');

if (!/test$/i.test(config.db.database)) {
  console.error(`Refusing to run: DB_DATABASE is "${config.db.database}". Point it at a throwaway database whose name ends in "Test".`);
  process.exit(1);
}

const app = require('../src/app');
const { close, getPool, query } = require('../src/db');

/** Remove anything a previous run left behind (season 99 only). */
async function cleanUp() {
  await query(
    await getPool(),
    `DELETE d FROM dbo.Delivery d JOIN dbo.Match m ON m.MatchKey = d.MatchKey WHERE m.SeasonId = 99;
     DELETE o FROM dbo.InningsOver o JOIN dbo.Match m ON m.MatchKey = o.MatchKey WHERE m.SeasonId = 99;
     DELETE i FROM dbo.Innings i JOIN dbo.Match m ON m.MatchKey = i.MatchKey WHERE m.SeasonId = 99;
     DELETE s FROM dbo.MatchSquad s JOIN dbo.Match m ON m.MatchKey = s.MatchKey WHERE m.SeasonId = 99;
     DELETE FROM dbo.Match WHERE SeasonId = 99;
     DELETE FROM dbo.Squad WHERE SeasonId = 99;`
  );
}

let baseUrl;
async function call(method, path, body, expectStatus) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-API-Key': config.apiKey },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (expectStatus ? res.status !== expectStatus : res.status >= 400)
    throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}
const step = (msg) => console.log(`  ok  ${msg}`);

async function main() {
  const server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  try {
    await cleanUp();
    const M = 'T99-M01';
    const I1 = `/matches/${M}/innings/1`;
    const I2 = `/matches/${M}/innings/2`;

    // ---------------------------------------------------------- set-up
    await call('GET', '/health');
    await call('POST', '/seasons', { seasonId: 99, seasonCode: 'T99', seasonYear: 2027, fiftyFiftyCutoff: 10 });
    await call('POST', '/teams', [
      { teamId: 'TA', teamName: 'Test Alphas', firstSeasonId: 99 },
      { teamId: 'TB', teamName: 'Test Betas', firstSeasonId: 99, aliases: ['Betas'] },
    ]);
    const venue = await call('POST', '/venues', { venueName: 'Test Ground' });
    const A = [9001, 9002, 9003, 9004, 9005, 9006];
    const B = [9101, 9102, 9103, 9104, 9105, 9106];
    await call('POST', '/players', [
      { playerId: 0, playerName: 'Unknown Player' },
      ...A.map((id) => ({ playerId: id, playerName: `Alpha ${id}` })),
      ...B.map((id) => ({ playerId: id, playerName: `Beta ${id}` })),
    ]);
    await call('POST', '/seasons/99/squads', [...A.map((p) => ({ playerId: p, teamId: 'TA' })), ...B.map((p) => ({ playerId: p, teamId: 'TB' }))]);
    step('season, teams, venue, players, season squads');

    await call('POST', '/matches', {
      matchKey: M, seasonId: 99, matchNo: '1', stage: 'League', matchDate: '2027-01-10', startTime: '19:30',
      venueId: venue.VenueId, team1Id: 'TA', team2Id: 'TB', tossWinnerId: 'TA', tossDecision: 'bowl',
    });
    // Picking the XI: teams and season squads come from the API; a player outside the squad is refused until added.
    const teams = await call('GET', '/teams');
    assert.ok(teams.find((t) => t.TeamId === 'TB').aliases.includes('Betas'));
    assert.equal((await call('GET', '/seasons/99/squads?teamId=TA')).length, 6);
    const sheetA = [...A.map((p, i) => ({ playerId: p, battingOrder: i + 1, isCaptain: i === 0, isWicketKeeper: i === 1 })), { playerId: 9200, battingOrder: 7 }];
    const refused = await call('PUT', `/matches/${M}/squads/TA`, sheetA, 400);
    assert.deepEqual(refused.details, [{ playerId: 9200, seasonSquadTeam: null }]);
    const added = await call('POST', '/seasons/99/squads/TA/players', {
      playerId: 'ISPL9200', playerName: 'Late  Signing', playingRole: 'All Rounder', battingHand: 'Left Handed', bowlingStyle: 'Left Arm Spinner',
    }, 201);
    assert.equal(added.addedToSquad, true);
    assert.equal(added.player.PlayerId, 9200);
    assert.deepEqual([added.player.PlayingRole, added.player.BattingHand, added.player.BowlingStyle, added.player.PaceOrSpin], ['All-Rounder', 'LHB', 'LA spin', 'Spin']);
    await call('POST', '/seasons/99/squads/TB/players', { playerId: 9200 }, 409); // in TA's squad: moving needs moveFromOtherTeam
    assert.equal((await call('GET', '/seasons/99/squads?teamId=TA')).length, 7);
    await call('PUT', `/matches/${M}/squads/TA`, sheetA);
    step('teams + season squad read back; non-squad player refused, added via ISPL ID, then accepted');
    await call('PUT', `/matches/${M}/squads/TB`, B.map((p, i) => ({ playerId: p, battingOrder: i + 1, isCaptain: i === 0, isWicketKeeper: i === 1 })));
    // TB bats first, so the API should swap Team1/Team2.
    await call('POST', `/matches/${M}/innings`, { inningsNo: 1, battingTeamId: 'TB' });
    const m = (await call('GET', `/matches/${M}`)).match;
    assert.equal(m.Team1Id, 'TB');
    step('match, matchday squads, innings 1 (Team1 swapped to the side batting first)');

    // ---------------------------------------------------------- over 1: extras, free hits, street run, non-striker run out
    const bat = (striker, nonStriker, extra = {}) => ({ bowlerId: A[5], strikerId: striker, nonStrikerId: nonStriker, ...extra });
    const o1 = await call('POST', `${I1}/overs`, {});
    assert.equal(o1.isBowlingPowerplay, 1);
    const balls1 = [
      bat(B[0], B[1]),                                                    // 0.1 dot
      bat(B[0], B[1], { extraType: 'wd', extraRuns: 1 }),                  // wide
      bat(B[0], B[1], { extraType: 'nb', extraRuns: 1, batRuns: 4, isBoundary: true }), // no ball + 4 -> free hit next
      bat(B[0], B[1], { extraType: 'wd', extraRuns: 1 }),                  // wide on the free hit -> free hit continues
      bat(B[0], B[1], { batRuns: 1 }),                                     // 0.2 free hit, 1 run
      bat(B[1], B[0], { batRuns: 6, isBoundary: true }),                   // 0.3 six
      bat(B[1], B[0], { batRuns: 9 }),                                     // 0.4 street run
      bat(B[1], B[0], { extraType: 'lb', extraRuns: 1 }),                  // 0.5 leg bye
      bat(B[0], B[1], { batRuns: 1, wicket: { dismissalType: 'Run out', playerOutId: B[1], fielderId: A[2] } }), // 0.6 non-striker run out
    ];
    let last;
    for (const b of balls1) last = await call('POST', `${I1}/balls`, b, 201);
    const d1 = await call('GET', `${I1}/balls`);
    assert.deepEqual(d1.map((d) => Number(d.BallLabel)), [0.1, 0.2, 0.2, 0.2, 0.2, 0.3, 0.4, 0.5, 0.6]);
    assert.deepEqual(d1.map((d) => d.IsFreeHit ? 1 : 0), [0, 0, 0, 1, 1, 0, 0, 0, 0]);
    assert.equal(d1[6].IsStreetRun ? 1 : 0, 1);
    assert.equal(last.live.TeamScore ?? last.ball.TeamScore, 25);
    assert.equal(last.ball.TeamWickets, 1);
    step('over 1: labels, free hits, street run, run out -> 25/1');

    // 7th legal ball is refused without allowExtraBall
    await call('POST', `${I1}/balls`, bat(B[0], B[2]), 409);
    step('7th legal ball refused (409)');

    // ---------------------------------------------------------- correction that changes free hits
    await call('PUT', `${I1}/balls/3`, bat(B[0], B[1], { extraType: 'wd', extraRuns: 5 }));
    let d = await call('GET', `${I1}/balls`);
    assert.deepEqual(d.map((x) => x.IsFreeHit ? 1 : 0), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
    await call('PUT', `${I1}/balls/3`, balls1[2]);
    d = await call('GET', `${I1}/balls`);
    assert.deepEqual(d.map((x) => x.IsFreeHit ? 1 : 0), [0, 0, 0, 1, 1, 0, 0, 0, 0]);
    step('edit ball 3 (nb -> wd) recalculates free hits, and back again');

    // ---------------------------------------------------------- over 2: 50-50 over
    await call('POST', `${I1}/overs`, { isFiftyFiftyOver: true });
    for (let i = 0; i < 6; i++) last = await call('POST', `${I1}/balls`, { bowlerId: A[4], strikerId: i % 2 ? B[2] : B[0], nonStrikerId: i % 2 ? B[0] : B[2], batRuns: 1 }, 201);
    let adj = await call('PUT', `${I1}/overs/2/adjustment`, {});
    assert.equal(adj.rawRuns, 6);
    assert.equal(adj.adjustmentRuns, -3);
    const corrected = await call('PUT', `${I1}/balls/${last.ball.SeqNo - 5}`, { bowlerId: A[4], strikerId: B[0], nonStrikerId: B[2], batRuns: 4, isBoundary: true });
    assert.ok(corrected.warning && /cleared/.test(corrected.warning), 'stale 50-50 adjustment should be cleared');
    adj = await call('PUT', `${I1}/overs/2/adjustment`, {});
    assert.equal(adj.rawRuns, 9);
    assert.equal(adj.adjustmentRuns, -4);
    let live = (await call('GET', `/matches/${M}/live`))[0];
    assert.equal(live.TeamScore ?? live.Runs, 30);
    step('over 2 (50-50): -3, edit clears it, re-saved as -4 -> 30/1');

    // ---------------------------------------------------------- undo
    await call('POST', `${I1}/overs`, {});
    await call('POST', `${I1}/balls`, { bowlerId: A[5], strikerId: B[0], nonStrikerId: B[2], batRuns: 2 }, 201);
    const undo = await call('DELETE', `${I1}/balls/last`);
    assert.equal(undo.removed.OverNo, 3);
    const balls = await call('GET', `${I1}/balls?sinceSeq=15`);
    assert.equal(balls.length, 0);
    step('undo last ball');

    // Undo back into over 2: over 3 is now empty, so it can be removed; over 2 still has balls, so it can't.
    const ovDel = await call('DELETE', `${I1}/overs/last`);
    assert.deepEqual(ovDel, { removedOverNo: 3, currentOverNo: 2 });
    await call('DELETE', `${I1}/overs/last`, undefined, 409);
    assert.equal((await call('GET', `${I1}/overs`)).length, 2);
    step('delete the empty last over; an over with balls is refused (409)');

    // ---------------------------------------------------------- innings 2 and result
    const inn2 = await call('POST', `/matches/${M}/innings`, { inningsNo: 2, battingTeamId: 'TA' });
    assert.equal(inn2.target, 31);
    await call('POST', `${I2}/overs`, {});
    const bowlB = (striker, nonStriker, extra = {}) => ({ bowlerId: B[5], strikerId: striker, nonStrikerId: nonStriker, ...extra });
    await call('POST', `${I2}/balls`, bowlB(A[0], A[1], { batRuns: 4, isBoundary: true }), 201);
    const w = await call('POST', `${I2}/balls`, bowlB(A[0], A[1], { wicket: { dismissalType: 'Caught', fielderId: 0 } }), 201);
    assert.equal(w.ball.TeamWickets, 1);
    assert.equal(w.ball.RunsNeeded, 27);
    await call('POST', `${I2}/balls`, bowlB(A[2], A[1], { batRuns: 9 }), 201);
    step('innings 2: target 31, catch by Unknown Player, street run');

    // Players not in the matchday squad are refused
    await call('POST', `${I2}/balls`, bowlB(A[2], 9999), 400);
    step('unknown non-striker refused (400)');

    // The three newer dismissals: none is the bowler's wicket.
    await call('POST', `${I2}/balls`, bowlB(A[2], A[1], { wicket: { dismissalType: 'Obstructing field', playerOutId: A[1] } }), 201);
    await call('POST', `${I2}/balls`, bowlB(A[2], A[3], { wicket: { dismissalType: 'Hit the ball twice', playerOutId: A[3] } }), 400);
    await call('POST', `${I2}/balls`, bowlB(A[2], A[3], { wicket: { dismissalType: 'Hit the ball twice' } }), 201);
    await call('POST', `${I2}/balls`, bowlB(A[5], A[3], { wicket: { dismissalType: 'Timed out' } }), 400); // needs the incoming batter
    await call('POST', `${I2}/balls`, bowlB(A[5], A[3], { wicket: { dismissalType: 'Timed out', playerOutId: B[2] } }), 400); // not a batter
    const to = await call('POST', `${I2}/balls`, bowlB(A[5], A[3], { wicket: { dismissalType: 'Timed out', playerOutId: A[4] } }), 201);
    assert.equal(to.ball.TeamWickets, 4);
    assert.equal(to.ball.TeamScore, 13);
    // vw_ballbyball: the ball's own row (team wicket) plus a row for the timed-out batter.
    const toRows = (await call('GET', `${I2}/balls/${to.ball.SeqNo}`)).ballByBall;
    assert.equal(toRows.length, 2);
    const toRow = toRows.find((r) => r.StrikerID === A[4]);
    assert.deepEqual([toRow.NonStrikerID, toRow.BatWkts, toRow.TeamWkts, toRow.DismissalType], [A[3], 1, 0, 'Timed out']);
    assert.equal(toRows.find((r) => r.StrikerID === A[5]).TeamWkts, 1);
    step('obstructing the field (non-striker), hit the ball twice (striker only), timed out (incoming batter) -> 13/4');

    await call('PUT', `/matches/${M}/result`, {
      officialTeam1Runs: 30, officialTeam1Wickets: 1, officialTeam1Overs: 2,
      officialTeam2Runs: 13, officialTeam2Wickets: 4, officialTeam2Overs: 1,
      winnerId: 'TB', resultType: 'Runs', winMargin: 17, resultText: 'Test Betas won by 17 runs',
    });
    const recon = await call('GET', `/matches/${M}/reconciliation`);
    assert.deepEqual(recon.map((r) => [r.RunsDiff, r.WicketsDiff]), [[0, 0], [0, 0]]);
    const card = await call('GET', `/matches/${M}/scorecard`);
    assert.equal(card[0].batting.find((r) => r.PlayerId === B[1]).HowOut.startsWith('run out'), true);
    const howOut = (id) => card[1].batting.find((r) => r.PlayerId === id).HowOut;
    assert.deepEqual([howOut(A[1]), howOut(A[2]), howOut(A[4])], ['obstructing field', 'hit the ball twice', 'timed out']);
    assert.equal(card[1].bowling.find((r) => r.BowlerId === B[5]).Wickets, 1); // only the catch
    step('scorecard: how out for the newer dismissals; bowler credited with the catch only');
    const squads = await call('GET', `/matches/${M}/squads`);
    assert.equal(squads.find((r) => r.PlayerId === A[2]).DidField, true);
    step('result saved, reconciliation 0/0, scorecard and squad flags');

    // Read-back: one ball (the non-striker run out = ball 9 of innings 1) and the whole match
    const one = await call('GET', `${I1}/balls/9`);
    assert.equal(one.stored.PlayerOutId, B[1]);
    assert.equal(one.ballByBall.length, 2);
    assert.equal(one.detail.TeamScore, 25);
    await call('GET', `${I1}/balls/999`, undefined, 404);
    const full = await call('GET', `/matches/${M}/full`);
    assert.equal(full.innings.length, 2);
    assert.equal(full.innings[0].balls.length, 15);
    assert.equal(full.innings[0].summary.Runs, 30);
    step('read back one ball (2 vw_ballbyball rows for the non-striker run out) and the full match');

    // Super overs: 3-4, and a second pair 5-6 if the first is tied; 7 is refused.
    for (const [n, team] of [[3, 'TA'], [4, 'TB'], [5, 'TB'], [6, 'TA']]) {
      const so = await call('POST', `/matches/${M}/innings`, { inningsNo: n, battingTeamId: team }, 201);
      assert.equal(so.isSuperOver, true);
    }
    await call('POST', `/matches/${M}/innings`, { inningsNo: 7, battingTeamId: 'TB' }, 400);
    step('two super overs (innings 3-6); innings 7 refused (400)');

    // Reset: back to before the first ball; the match itself stays and can be scored again
    const reset = await call('POST', `/matches/${M}/reset`);
    assert.equal(reset.removed.innings, 6);
    assert.equal(reset.removed.balls > 0, true);
    const after = await call('GET', `/matches/${M}/full`);
    assert.deepEqual([after.innings.length, after.squads.length, after.match.TossWinnerId, after.match.WinnerId], [0, 0, null, null]);
    assert.deepEqual([after.match.Team1Id, after.match.Team2Id], [full.match.Team1Id, full.match.Team2Id]);
    await call('POST', `/matches/NO-SUCH-MATCH/reset`, undefined, 404);
    step('reset: balls, overs, innings, squads, toss and result gone; the match stays; unknown match 404');

    console.log('\nSmoke test passed.');
  } finally {
    server.close();
    await close();
  }
}

main().catch((err) => {
  console.error('\nSmoke test FAILED:', err.message);
  process.exitCode = 1;
  close().catch(() => {});
});
