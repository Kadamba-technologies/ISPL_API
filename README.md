# ISPL scoring API

A small Node.js API that the scoring app calls to set up the season and record matches ball by ball into the
ISPL database. All the scoring rules sit here, so the app only sends what happened on each ball.
The API works out ball labels, legal-ball numbers, free hits, dots, fours, sixes and street runs, the target,
and the squad flags.

Rules and field meanings are in the S4 live scoring spec (`docs/S4_live_scoring_spec.md` in the ISPL database project).

## Setup

You need Node.js 18 or later, and the ISPL database already built and restored.

```powershell
cd api
npm install
copy .env.example .env
```

Then fill in `.env`:

| Setting | Meaning |
|---|---|
| `PORT` | Port the API listens on (default 3000) |
| `API_KEY` | A long random string. The app must send it as the `X-API-Key` header on every call |
| `DB_SERVER`, `DB_PORT`, `DB_DATABASE` | Where the ISPL database is |
| `DB_USER`, `DB_PASSWORD` | A SQL login. Leave `DB_USER` empty to use Windows authentication instead |
| `DB_ENCRYPT` | Keep `false` for SQL Server 2014 unless TLS 1.2 is set up |

### A SQL login for the API

Create a login with read and write access only, and nothing more. Run this in SSMS and pick your own password:

```sql
USE master;
CREATE LOGIN ispl_api WITH PASSWORD = 'pick-a-strong-password', CHECK_POLICY = ON;
USE ISPL;
CREATE USER ispl_api FOR LOGIN ispl_api;
ALTER ROLE db_datareader ADD MEMBER ispl_api;
ALTER ROLE db_datawriter ADD MEMBER ispl_api;
```

SQL logins need the server in mixed-mode authentication, and TCP/IP enabled in SQL Server Configuration Manager.

### Start it

```powershell
npm start
```

Check it is working by opening `http://localhost:3000/api/health`, which needs no key.

## How a match day goes

Every request and response is JSON. Team IDs are the short codes, for example `MM`, and player IDs are the
feed IDs. Player `0` is "Unknown Player" and is only allowed as a fielder.

1. **Before the season**, once:
   - `POST /api/seasons`
   - `POST /api/teams`
   - `POST /api/players`
   - `POST /api/seasons/4/squads`
   - `POST /api/venues`
2. **Create the match** with `POST /api/matches`.
3. **Send each matchday squad** with `PUT /api/matches/S4-M01/squads/MM`. Send one for each team, with batting order, captain and keeper.
   Pick the players from `GET /api/seasons/4/squads?teamId=MM`. Every player must be in that team's season squad; anyone
   who isn't (a late signing) is added first with `POST /api/seasons/4/squads/MM/players`
   (`{ "playerId": "ISPL1364389", "playerName": "...", "playingRole": "Batsman", "battingHand": "Right Handed", "bowlingStyle": "Right Arm Fast" }`).
4. **Start innings 1** with `POST /api/matches/S4-M01/innings` and `{ "inningsNo": 1, "battingTeamId": "MM" }`.
5. **For each over:**
   1. Start it with `POST .../innings/1/overs`. Add `{ "isFiftyFiftyOver": true }` or the other over flags if they apply.
   2. Post each ball with `POST .../innings/1/balls`.
   3. After a 50-50 over, call `PUT .../innings/1/overs/3/adjustment` with `{}`. The API applies the season's cut-off rule; to override it, send `{ "adjustmentRuns": -4 }`.
6. **Start innings 2** with `{ "inningsNo": 2, "battingTeamId": "..." }`. The target is set to innings 1 runs + 1.
7. **Save the result** with `PUT /api/matches/S4-M01/result`. The response compares the ball-by-ball totals with the official figures you sent.

### A ball

```json
{
  "bowlerId": 136725, "strikerId": 136737, "nonStrikerId": 136783,
  "batRuns": 4, "isBoundary": true,
  "extraType": null, "extraRuns": 0, "penaltyRuns": 0,
  "wicket": null,
  "shot": "Pull", "fieldRegion": "Deep mid-wicket",
  "commentary": "Pulled away for four"
}
```

| Situation | What to send |
|---|---|
| Dot ball | `batRuns: 0` |
| Four or six off the bat | `batRuns: 4` or `6`, plus `isBoundary: true`. Four runs that were run have no `isBoundary` |
| Street run | `batRuns: 9` |
| Wide | `extraType: "wd"`, with `extraRuns` = 1 + any runs taken |
| No ball | `extraType: "nb"`, `extraRuns: 1`, plus any `batRuns` off the bat. The next ball is a free hit automatically |
| Bye or leg bye | `extraType: "b"` or `"lb"`, with `extraRuns` = the runs |
| Penalty runs | `penaltyRuns`, -99 to 99: positive runs go to the batting side; negative runs are taken off the batting side's own total (a deduction). Put a penalty not tied to a ball on the innings' last ball |
| Wicket | `wicket: { dismissalType, playerOutId, fielderId }` |

Wicket details:
- `dismissalType` is one of: Bowled, Caught, Caught & bowled, LBW, Stumped, Hit wicket, Run out, Retired out,
  Obstructing field, Hit the ball twice, Timed out.
- If you leave out `playerOutId`, the striker is out. Only a run out, retired out or obstructing the field can dismiss the non-striker.
  A mankad is a `Run out` of the non-striker.
- `Timed out` is the incoming batter, who never reaches the crease: send it on the next ball bowled, with `playerOutId`
  = that batter (not the striker or non-striker of the ball) and no fielder.
- Run out, retired out, obstructing the field, hit the ball twice and timed out are team wickets but not the bowler's.
- `fielderId` is needed for Caught, Run out and Stumped. Use `0` if you don't know the fielder.
- For Caught & bowled, `fielderId` is set to the bowler for you.

Every ball response has:
- `ball`: the saved row from `vw_DeliveryDetail`, with the score, overs and runs needed after this ball.
- `live`: the row from `vw_LiveInningsState`, covering batters, bowler figures, run rates, free hit next, partnership and the 50-50 status.

### Mistakes

| Mistake | Call |
|---|---|
| Wrong details on a ball | `PUT .../balls/{seqNo}` with the whole corrected ball. Labels and free hits after it are recalculated |
| Last ball shouldn't be there | `DELETE .../balls/last` |
| Over miscounted, a 7th legal ball was bowled | Post it with `"allowExtraBall": true` |
| Over ended early | Start the next over with `"allowShortPreviousOver": true` |
| Undid back into the previous over after starting the next | Undo the new over's balls with `DELETE .../balls/last`, then `DELETE .../overs/last` removes the empty over |
| Wrong over flags | `PATCH .../overs/{overNo}` |

If you change or remove a ball in a 50-50 over whose adjustment is already saved, the API clears that adjustment
and returns a `warning`. Save the adjustment again.

## Endpoints

Every path starts with `/api` and needs the `X-API-Key` header, except `/api/health`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | API and database reachable |
| GET / POST | `/seasons` | List, or add/update (one or an array) |
| POST | `/teams`, `/players` | Add/update, with `aliases` |
| POST | `/venues` | Add if new; returns `VenueId` |
| POST | `/seasons/:seasonId/squads` | `[{ playerId, teamId }]` |
| GET | `/teams` | All teams with their other names |
| GET | `/seasons/:seasonId/squads?teamId=MM` | A team's season squad with player details, to pick the matchday XI from |
| POST | `/seasons/:seasonId/squads/:teamId/players` | Add a player to a team's season squad, creating the player if the ID is new (late signing) |
| GET / POST | `/matches` | List (`?seasonId=4`) / create |
| GET / PATCH | `/matches/:matchKey` | Match with innings totals / update toss, venue, time |
| PUT | `/matches/:matchKey/squads/:teamId` | Replace a team's matchday squad |
| GET | `/matches/:matchKey/squads` | Both squads with DidBat/DidBowl/DidField |
| PUT | `/matches/:matchKey/impact-subs` | Replace the match's Impact Player swaps (`[]` clears them) |
| PUT | `/matches/:matchKey/reviews` | Replace the match's decision reviews (`[]` clears them; see below) |
| POST | `/matches/:matchKey/innings` | Start an innings (3 and 4 are a super over; 5 and 6 a second super over) |
| POST | `/matches/:matchKey/innings/:n/overs` | Start the next over |
| PATCH | `/matches/:matchKey/innings/:n/overs/:overNo` | Change over flags |
| DELETE | `/matches/:matchKey/innings/:n/overs/last` | Remove the latest over, only if it has no balls |
| PUT | `/matches/:matchKey/innings/:n/overs/:overNo/adjustment` | Save the 50-50 bonus/deduction |
| GET | `/matches/:matchKey/innings/:n/overs` | Over-by-over summary |
| POST | `/matches/:matchKey/innings/:n/balls` | Record the next ball |
| GET | `/matches/:matchKey/innings/:n/balls?sinceSeq=N` | Balls after N (for a feed) |
| GET | `/matches/:matchKey/innings/:n/balls/:seqNo` | One ball: `stored` (exactly as saved), `ballByBall` (its `vw_ballbyball` rows) and `detail` (names, score after it) |
| PUT | `/matches/:matchKey/innings/:n/balls/:seqNo` | Correct a ball |
| DELETE | `/matches/:matchKey/innings/:n/balls/last` | Undo the last ball |
| GET | `/matches/:matchKey/live` | Live state of each innings |
| GET | `/matches/:matchKey/scorecard` | Batting and bowling cards |
| PUT | `/matches/:matchKey/result` | Official totals, winner, margin, man of the match |
| GET | `/matches/:matchKey/reconciliation` | Ball totals vs official totals |
| POST | `/matches/:matchKey/reset` | Back to before the first ball: balls, overs, innings, squads, Impact swaps, reviews, toss and result go; the match stays |
| GET | `/matches/:matchKey/full` | Everything stored for the match: squads, Impact swaps, reviews, and per innings totals, overs, every ball, scorecards |
| GET | `/stats/players?seasonId=3&teamId=MM&playerId=…&overall=true` | Player statistics per season, or combined (see below) |

### Decision reviews

`PUT /api/matches/{key}/reviews` sends every review of the match so far; the list replaces what is stored, so send
it whole each time (`[]` clears them).

```json
[{ "inningsNo": 1, "seqNo": 14, "reviewType": "LBW", "reviewPlayerId": 1467175,
   "originalDecision": "Not out", "finalDecision": "Out", "note": "optional" }]
```

- `seqNo` is the ball reviewed: its `SeqNo` in that innings (every ball response and `/full` give it). Record the ball first.
- `reviewType` is the dismissal or extra reviewed: a dismissal type (`Bowled`, `LBW`, `Caught`, `Run out`, `Stumped`...)
  or an extra by code or name (`wd`/`Wide`, `nb`/`No ball`, `b`/`Bye`, `lb`/`Leg bye`), any case. `/full` gives it back as
  `ReviewType`, with the stored `DismissalType` or `ExtraType` beside it.
- `originalDecision` and `finalDecision` are free text, up to 30 characters each (`Out`, `Not out`, `Wide`, `Not wide`...).
- `reviewPlayerId` is optional (leave it out for an umpire's own referral). When sent, he must be in the matchday squad,
  and `teamId` is filled in from his team. Without a player you can send `teamId` yourself.
- Reviews are numbered 1, 2, 3... per innings in ball order. `/full` returns them under `reviews`, with `BallLabel`,
  `ReviewPlayerName` and `IsOverturned` (the final decision differs from the original).
- Undoing a ball (`DELETE .../balls/last`) removes its reviews too.

### Player statistics

`GET /stats/players` gives one row per player per season, with the columns of the ISPL statistics sheet:
Matches, Innings, NotOut, Runs, BallsFaced, BestScore (`45*` = not out), Hundreds, Fifties, Thirties (innings of 30+),
Fours, Sixes, BowlerInnings, BallsBowled, RunsConceded, Wickets, BestFigures (`3-20`), DotBowled, Plus3 (innings of
3+ wickets), Plus5 (5+ wickets) and Catches. Each row also has the team for that season (`TeamId`, `TeamName`) and the
player's latest team (`CurrentTeamId`, `CurrentTeamName`). Super overs are not counted.

| Query | Meaning |
|---|---|
| `seasonId` | One season (`3`) or several (`1,2,3`). All seasons if left out |
| `teamId` | The team the player was in that season (with `overall`: the player's latest team) |
| `playerId` | One player, as `1364389` or `ISPL1364389`. An old ID merged into another player finds that player |
| `overall=true` | One row per player for the chosen seasons combined: counts added up, BestScore and BestFigures the best of those seasons, and `SeasonIds` listing the seasons played |

It needs `sql/14_create_vw_PlayerSeasonStats.sql` on the database (the view and `dbo.usp_PlayerSeasonStats`, which the
endpoint calls). It takes about a second.

Errors come back as `{ "error": "...", "details": ... }`:
- `400` for bad input, such as a player not in the squad, a wrong dismissal type or runs out of range.
- `401` for a missing or wrong key.
- `404` for something not found.
- `409` for out of order, such as no over started, an over already having 6 balls, or a duplicate.

## Smoke test

The smoke test plays a short made-up match through the API and checks every number. It writes data, so it only
runs against a database whose name ends in `Test`:

```powershell
.\test\build-test-db.ps1
```

```powershell
$env:DB_DATABASE='ISPL_ApiTest'; npm run smoke-test
```

The build script recreates an empty `ISPL_ApiTest` with Windows authentication, from the database project's `sql/` scripts
(02, 03, 05, 06 and 07). It looks for them in `..\..\sql`; if they're elsewhere, pass `-SqlDir C:\path\to\sql`.
Drop that database when you're done.

## Not handled yet

The scoring app also returns DT_Predicted/DT_Bowler, Impact_Player_*, is_miscount and Ball_Type. These have no
columns yet, because their rules aren't confirmed. Once they are, they can be added to the tables and to the
ball body.
