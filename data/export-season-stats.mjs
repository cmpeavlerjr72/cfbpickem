/**
 * Frozen season-stats snapshot: every pool's slates + picks graded against
 * ESPN final scores with the app's REAL scoring code (web/src/pool/scoring.ts),
 * so the league's history survives ESPN dropping old scoreboards and any future
 * change to the scoring rules.
 *
 *   DB_URL='postgresql://postgres.<ref>:<PASSWORD>@aws-0-us-west-2.pooler.supabase.com:5432/postgres' \
 *     node data/export-season-stats.mjs [season=2026] [--archive-db]
 *
 * Needs Node >= 22.18 / 24 (native TypeScript type stripping for the scoring
 * import; on older 22.x add --experimental-strip-types).
 *
 * Writes backups/stats-<season>-<UTC stamp>/ (git-ignored):
 *   results-<season>.json, README.txt, pool-<slug>/{season.json,
 *   standings-regular.csv, standings-postseason.csv, weekly-points.csv, picks.csv}
 *
 * Safety: the DB session is read-only (SELECTs only) except, with
 * --archive-db, ONE explicit read-write transaction that upserts each pool's
 * season.json into public.season_archives. Never touches the auth schema; no
 * emails are read or written; console output is counts + top-3 names only.
 */
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  countsTowardSeason,
  gradeAts,
  gradeTotal,
  isWeekComplete,
  scoreWeek,
  seasonStandings,
  standingsPhase,
} from '../web/src/pool/scoring.ts';

const args = process.argv.slice(2);
const ARCHIVE_DB = args.includes('--archive-db');
const SEASON = Number(args.find((a) => /^\d{4}$/.test(a)) ?? 2026);

const dbUrl = process.env.DB_URL;
if (!dbUrl) {
  console.error('DB_URL is not set (Supabase pooler connection string).');
  process.exit(1);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seasonData = JSON.parse(fs.readFileSync(path.join(root, 'web/src/data/games.json'), 'utf8'));
if (seasonData.season !== SEASON) {
  console.error(`web/src/data/games.json is season ${seasonData.season}, not ${SEASON}.`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Copied from web/src/pool/store.ts (that module imports the supabase client).
const TOTAL_KEY_SUFFIX = ':ou';
function splitStoredPicks(raw) {
  const picks = {};
  const totals = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (key.endsWith(TOTAL_KEY_SUFFIX)) {
      if (value === 'over' || value === 'under') totals[key.slice(0, -TOTAL_KEY_SUFFIX.length)] = value;
    } else if (value === 'home' || value === 'away') {
      picks[key] = value;
    }
  }
  return { picks, totals };
}

// ---------------------------------------------------------------------------
// ESPN — same URL and the scoring-relevant subset of web/src/results.ts
// parseScoreboard (fields scoring.ts reads: state, completed, home/awayScore).
const SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard';

function parseScoreboard(json) {
  const results = {};
  for (const event of json.events ?? []) {
    const comp = event.competitions?.[0];
    if (!comp) continue;
    const statusType = comp.status?.type ?? {};
    const competitors = comp.competitors ?? [];
    const home = competitors.find((c) => c.homeAway === 'home');
    const away = competitors.find((c) => c.homeAway === 'away');
    const completed = statusType.completed === true;
    let winnerTeamId = null;
    if (completed) {
      const flagged = competitors.find((c) => c.winner === true);
      if (flagged?.team?.id) winnerTeamId = flagged.team.id;
      else {
        const hs = Number(home?.score);
        const as = Number(away?.score);
        if (Number.isFinite(hs) && Number.isFinite(as) && hs !== as) {
          winnerTeamId = (hs > as ? home?.team?.id : away?.team?.id) ?? null;
        }
      }
    }
    results[event.id] = {
      gameId: event.id,
      statusName: statusType.name ?? 'STATUS_SCHEDULED',
      state: statusType.state ?? 'pre',
      completed,
      detail: statusType.shortDetail ?? statusType.detail ?? null,
      homeScore: home?.score != null ? Number(home.score) : null,
      awayScore: away?.score != null ? Number(away.score) : null,
      winnerTeamId,
      homeTeamId: home?.team?.id ?? null,
      awayTeamId: away?.team?.id ?? null,
    };
  }
  return results;
}

const scoreboardCache = new Map();
async function getWeekResults(weekData) {
  // Same gate as results.ts: no fetch before the week's first kickoff.
  const now = Date.now();
  if (!weekData.games.some((g) => new Date(g.date).getTime() <= now)) return {};
  const espnWeek = weekData.espnWeek ?? weekData.week;
  const key = `${weekData.seasonType}:${espnWeek}`;
  if (!scoreboardCache.has(key)) {
    const url = `${SCOREBOARD}?dates=${SEASON}&seasontype=${weekData.seasonType}&week=${espnWeek}&groups=80&limit=400`;
    let lastErr;
    let parsed = null;
    for (let attempt = 0; attempt < 3 && !parsed; attempt++) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        parsed = parseScoreboard(await res.json());
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
    if (!parsed) throw new Error(`ESPN fetch failed for ${key}: ${lastErr?.message}`);
    scoreboardCache.set(key, parsed);
  }
  return scoreboardCache.get(key);
}

// ---------------------------------------------------------------------------
// Helpers
const slugify = (s) =>
  String(s ?? 'pool').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'pool';
const csvCell = (v) => {
  if (v == null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows) => '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
const leaderName = (row) => row.realName || row.playerName;
const fmtLine = (n) => (n == null ? '' : n === 0 ? 'PK' : n > 0 ? `+${n}` : `${n}`);
const POINTS_PER = (grade, pushPoints) => (grade === 'win' ? 1 : grade === 'push' ? pushPoints : 0);

const stamp = new Date().toISOString().slice(0, 16).replace(/:/g, '') + 'Z';
const outDir = path.join(root, 'backups', `stats-${SEASON}-${stamp}`);

// ---------------------------------------------------------------------------
// DB (read-only session)
const client = new pg.Client({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } });
await client.connect();
await client.query('set default_transaction_read_only = on');

const pools = (await client.query(
  `select id, name, slate_size, push_points, pick_type, pick_lock, created_at from public.pools order by created_at`)).rows;
// select * so a not-yet-pushed `standings` column is simply absent (store.ts treats absent as 'regular').
const slateRows = (await client.query(
  `select * from public.slates where season = $1`, [SEASON])).rows;
// Same shape as the week_entries RPC (commissioner view = every pick unfiltered).
const entryRows = (await client.query(
  `select e.pool_id, e.season_type, e.week, e.player_id, p.display_name, p.real_name,
          e.picks, e.tiebreaker, e.updated_at
     from public.entries e join public.profiles p on p.id = e.player_id
    where e.season = $1`, [SEASON])).rows;
const memberRows = (await client.query(
  `select m.pool_id, m.player_id, m.is_commissioner, m.joined_at, m.dues_paid,
          p.display_name, p.real_name
     from public.pool_members m join public.profiles p on p.id = m.player_id`)).rows;
const dbGames = new Map((await client.query(
  `select id, season_type, week, kickoff, time_tbd, home_school, away_school, home_abbrev, away_abbrev
     from public.games where season = $1`, [SEASON])).rows.map((g) => [g.id, g]));

const bundleGame = new Map();
for (const w of seasonData.weeks) for (const g of w.games) bundleGame.set(g.id, g);

function gameInfo(gameId) {
  const b = bundleGame.get(gameId);
  const d = dbGames.get(gameId);
  return {
    home: { id: b?.home?.id ?? null, school: d?.home_school ?? b?.home?.school ?? null, abbrev: d?.home_abbrev ?? b?.home?.abbrev ?? null },
    away: { id: b?.away?.id ?? null, school: d?.away_school ?? b?.away?.school ?? null, abbrev: d?.away_abbrev ?? b?.away?.abbrev ?? null },
    kickoff: d?.kickoff ? new Date(d.kickoff).toISOString() : (b?.date ?? null),
    timeTbd: d?.time_tbd ?? b?.timeTbd ?? false,
  };
}

const allResults = new Map(); // gameId -> results-<season>.json row
const loud = [];
const summaries = [];
const archives = [];
const usedSlugs = new Set();
const generatedAt = new Date().toISOString();

for (const pool of pools) {
  const pSlates = slateRows.filter((s) => s.pool_id === pool.id);
  const pEntries = entryRows.filter((e) => e.pool_id === pool.id);
  if (!pSlates.some((s) => s.published) || pEntries.length === 0) continue;

  const settings = {
    name: pool.name,
    slateSize: pool.slate_size,
    pushPoints: Number(pool.push_points),
    pickType: pool.pick_type === 'su' ? 'su' : 'ats',
    pickLock: pool.pick_lock === 'saturday_noon' ? 'saturday_noon' : 'kickoff',
  };

  // ---- loadScoredWeeks (web/src/pool/scoredWeeks.ts), verbatim logic ----
  const scoredWeeks = []; // { scored: ScoredWeek, weekData, results, seasonPointsBefore }
  const seasonPoints = {};
  for (const weekData of seasonData.weeks) {
    const row = pSlates.find((s) => s.season_type === weekData.seasonType && s.week === weekData.week);
    if (!row) continue;
    const slate = {
      season: SEASON,
      seasonType: weekData.seasonType,
      week: weekData.week,
      games: row.games ?? [],
      pickType: row.pick_type === 'su' ? 'su' : 'ats',
      standings: row.standings === 'postseason' ? 'postseason' : 'regular',
      published: row.published,
      spreadsLockedAt: row.spreads_locked_at ? new Date(row.spreads_locked_at).toISOString() : null,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    };
    if (!slate.published || slate.games.length === 0) continue;
    const entries = pEntries
      .filter((e) => e.season_type === weekData.seasonType && e.week === weekData.week)
      .map((e) => ({
        playerId: e.player_id,
        playerName: e.display_name,
        realName: e.real_name,
        ...splitStoredPicks(e.picks),
        tiebreaker: e.tiebreaker,
        updatedAt: e.updated_at ? new Date(e.updated_at).toISOString() : null,
      }));
    if (entries.length === 0) continue;
    const results = await getWeekResults(weekData);
    const before = { ...seasonPoints };
    const scores = scoreWeek(slate, entries, results, settings, { ...seasonPoints });
    const scored = { slate, label: weekData.label, scores, complete: isWeekComplete(slate, results) };
    scoredWeeks.push({ scored, weekData, results, seasonPointsBefore: before });
    if (countsTowardSeason(scored)) {
      for (const s of scores) seasonPoints[s.entry.playerId] = (seasonPoints[s.entry.playerId] ?? 0) + s.points;
    }
  }
  const weeks = scoredWeeks.map((w) => w.scored);
  const regular = seasonStandings(weeks, 'regular');
  const postseason = seasonStandings(weeks, 'postseason');

  // ---- build the snapshot ----
  const weekOut = [];
  const pickRows = [['week', 'phase', 'player', 'real_name', 'game', 'kickoff', 'pick_kind', 'pick', 'picked_team', 'line', 'final', 'grade', 'points']];
  let incompleteWeeks = 0;
  for (const { scored, weekData, results, seasonPointsBefore } of scoredWeeks) {
    const { slate } = scored;
    const phase = standingsPhase(scored);
    const games = slate.games.map((sg) => {
      const info = gameInfo(sg.gameId);
      const r = results[sg.gameId] ?? null;
      const final = !!r && r.completed && r.homeScore != null && r.awayScore != null;
      const cover = final ? r.homeScore + sg.homeSpread - r.awayScore : null;
      const tot = final && sg.total != null ? r.homeScore + r.awayScore - sg.total : null;
      const res = {
        gameId: sg.gameId,
        seasonType: weekData.seasonType,
        week: weekData.week,
        weekLabel: weekData.label,
        ...info,
        state: r?.state ?? null,
        statusName: r?.statusName ?? null,
        detail: r?.detail ?? null,
        completed: r?.completed ?? false,
        homeScore: r?.homeScore ?? null,
        awayScore: r?.awayScore ?? null,
        winnerTeamId: r?.winnerTeamId ?? null,
      };
      allResults.set(sg.gameId, res);
      if (!r || r.state !== 'post') {
        const started = info.kickoff && new Date(info.kickoff).getTime() <= Date.now();
        if (started || phase === 'regular') {
          loud.push(`${pool.name} / ${weekData.label}: game ${sg.gameId} (${info.away.abbrev} @ ${info.home.abbrev}) has no ESPN final (state=${r?.state ?? 'missing'})`);
        }
      }
      return {
        gameId: sg.gameId,
        home: info.home,
        away: info.away,
        kickoff: info.kickoff,
        timeTbd: info.timeTbd,
        homeSpread: sg.homeSpread,
        isTiebreaker: !!sg.isTiebreaker,
        pickTotal: !!sg.pickTotal,
        total: sg.total ?? null,
        result: r
          ? { state: r.state, completed: r.completed, statusName: r.statusName, homeScore: r.homeScore, awayScore: r.awayScore, winnerTeamId: r.winnerTeamId }
          : null,
        coverResult: cover == null ? null : cover > 0 ? 'home' : cover < 0 ? 'away' : 'push',
        totalResult: tot == null ? null : tot > 0 ? 'over' : tot < 0 ? 'under' : 'push',
      };
    });
    if (!scored.complete) incompleteWeeks++;
    const entriesOut = scored.scores.map((s) => {
      const picks = [];
      for (const sg of slate.games) {
        const r = results[sg.gameId];
        const info = gameInfo(sg.gameId);
        const finalStr = r && r.homeScore != null && r.awayScore != null
          ? `${info.away.abbrev} ${r.awayScore} - ${info.home.abbrev} ${r.homeScore}${r.completed ? '' : ' (not final)'}` : '';
        const gameStr = `${info.away.abbrev} @ ${info.home.abbrev}`;
        const side = s.entry.picks[sg.gameId];
        if (side) {
          const grade = gradeAts(side, sg, r);
          const line = side === 'home' ? sg.homeSpread : -sg.homeSpread;
          const points = POINTS_PER(grade, settings.pushPoints);
          picks.push({ gameId: sg.gameId, kind: 'side', pick: side, team: info[side].abbrev, line, grade, points });
          pickRows.push([weekData.label, phase, s.entry.playerName, s.entry.realName ?? '', gameStr, info.kickoff, 'side', side, info[side].abbrev,
            slate.pickType === 'su' ? 'SU' : fmtLine(line), finalStr, grade, points]);
        }
        const ou = sg.pickTotal ? s.entry.totals?.[sg.gameId] : undefined;
        if (ou) {
          const grade = gradeTotal(ou, sg, r);
          const points = POINTS_PER(grade, settings.pushPoints);
          picks.push({ gameId: sg.gameId, kind: 'total', pick: ou, line: sg.total ?? null, grade, points });
          pickRows.push([weekData.label, phase, s.entry.playerName, s.entry.realName ?? '', gameStr, info.kickoff, 'total', ou, '',
            sg.total ?? 'no line', finalStr, grade, points]);
        }
      }
      return {
        rank: s.rank,
        playerId: s.entry.playerId,
        playerName: s.entry.playerName,
        realName: s.entry.realName ?? null,
        points: s.points,
        wins: s.wins,
        losses: s.losses,
        pushes: s.pushes,
        pending: s.pending,
        tiebreaker: s.entry.tiebreaker ?? null,
        tiebreakerError: s.tiebreakerError,
        tbWinnerCorrect: s.tbWinnerCorrect,
        tbWinnerScoreError: s.tbWinnerScoreError,
        tbLoserScoreError: s.tbLoserScoreError,
        seasonPointsBefore: seasonPointsBefore[s.entry.playerId] ?? 0,
        updatedAt: s.entry.updatedAt,
        picks,
      };
    });
    weekOut.push({
      seasonType: weekData.seasonType,
      week: weekData.week,
      label: weekData.label,
      phase,
      countsTowardSeason: countsTowardSeason(scored),
      pickType: slate.pickType,
      published: slate.published,
      spreadsLockedAt: slate.spreadsLockedAt,
      slateUpdatedAt: slate.updatedAt,
      complete: scored.complete,
      generatedAt,
      winners: scored.complete ? scored.scores.filter((s) => s.rank === 1).map((s) => s.entry.playerId) : [],
      games,
      entries: entriesOut,
    });
  }

  const members = memberRows
    .filter((m) => m.pool_id === pool.id)
    .map((m) => ({
      playerId: m.player_id,
      displayName: m.display_name,
      realName: m.real_name ?? null,
      isCommissioner: m.is_commissioner,
      joinedAt: m.joined_at ? new Date(m.joined_at).toISOString() : null,
      duesPaid: m.dues_paid ?? null,
    }));
  const standingRow = (r) => ({ ...r });
  const payload = {
    schemaVersion: 1,
    season: SEASON,
    generatedAt,
    generator: 'data/export-season-stats.mjs',
    pool: { id: pool.id, name: pool.name, createdAt: pool.created_at ? new Date(pool.created_at).toISOString() : null, settings },
    members,
    regularSeasonComplete: weekOut.filter((w) => w.phase === 'regular' && w.countsTowardSeason).every((w) => w.complete),
    standings: { regular: regular.map(standingRow), postseason: postseason.map(standingRow) },
    weeks: weekOut,
  };

  // ---- write files ----
  let slug = slugify(pool.name);
  if (usedSlugs.has(slug)) slug = `${slug}-${pool.id.slice(0, 8)}`;
  usedSlugs.add(slug);
  const pDir = path.join(outDir, `pool-${slug}`);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, 'season.json'), JSON.stringify(payload, null, 2) + '\n');
  const standingsCsv = (rows) => toCsv([
    ['rank', 'name', 'display_name', 'points', 'wins', 'losses', 'pushes', 'weekly_wins', 'weeks_played'],
    ...rows.map((r) => [r.rank, leaderName(r), r.playerName, r.totalPoints, r.wins, r.losses, r.pushes, r.weeklyWins, r.weeksPlayed]),
  ]);
  fs.writeFileSync(path.join(pDir, 'standings-regular.csv'), standingsCsv(regular));
  fs.writeFileSync(path.join(pDir, 'standings-postseason.csv'), standingsCsv(postseason));
  // players x weeks matrix (blank = no entry that week)
  const players = new Map();
  for (const w of weekOut) for (const e of w.entries) players.set(e.playerId, e.realName || e.playerName);
  const order = [...regular.map((r) => r.playerId), ...[...players.keys()].filter((id) => !regular.some((r) => r.playerId === id))];
  const wpRows = [['player', ...weekOut.map((w) => `${w.label}${w.complete ? '' : ' (incomplete)'}${w.countsTowardSeason ? '' : ' (not counted)'}`), 'regular_season_total']];
  for (const id of order) {
    wpRows.push([
      players.get(id),
      ...weekOut.map((w) => {
        const e = w.entries.find((x) => x.playerId === id);
        return e ? e.points : '';
      }),
      regular.find((r) => r.playerId === id)?.totalPoints ?? 0,
    ]);
  }
  fs.writeFileSync(path.join(pDir, 'weekly-points.csv'), toCsv(wpRows));
  fs.writeFileSync(path.join(pDir, 'picks.csv'), toCsv(pickRows));

  archives.push({ poolId: pool.id, payload });
  summaries.push({
    name: pool.name,
    slug,
    weeksScored: weekOut.length,
    slates: pSlates.length,
    entries: weekOut.reduce((n, w) => n + w.entries.length, 0),
    incompleteWeeks,
    incompleteRegular: weekOut.filter((w) => w.phase === 'regular' && !w.complete).map((w) => w.label),
    top3: regular.slice(0, 3).map((r) => `${r.rank}. ${leaderName(r)} ${r.totalPoints}`),
  });
}

// ---- results + README ----
fs.mkdirSync(outDir, { recursive: true });
const resultsList = [...allResults.values()].sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));
fs.writeFileSync(path.join(outDir, `results-${SEASON}.json`), JSON.stringify({
  season: SEASON, generatedAt, source: 'ESPN site API scoreboard (groups=80)', games: resultsList,
}, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'README.txt'), [
  `Saturday Sweats - ${SEASON} season stats snapshot`,
  `Generated ${generatedAt} by data/export-season-stats.mjs`,
  '',
  `results-${SEASON}.json   Final score of every game that appeared on any league slate (from ESPN),`,
  '                        with teams, kickoff, state and winner. This is the durable copy of the',
  '                        scores; the app itself only fetches them live from ESPN.',
  'pool-<name>/season.json Full snapshot of one league: settings, members (display + real name,',
  '                        no emails), every week (slate games with locked spread/total and final',
  '                        score, every entry with per-pick grades, points, W-L-P, tiebreaker guess',
  '                        and tiebreak fields, weekly rank, winners, complete flag), regular-season',
  '                        and postseason standings. Same payload as public.season_archives.',
  'pool-<name>/standings-regular.csv     Regular-season table (Week 0 excluded, as in the app).',
  'pool-<name>/standings-postseason.csv  Postseason table (weeks stamped "postseason").',
  'pool-<name>/weekly-points.csv         Players x weeks points matrix (blank = no entry).',
  'pool-<name>/picks.csv                 One row per pick: week, player, game, side/OU, line,',
  '                                      final, grade (win/loss/push/pending/void), points.',
  '',
  'Grading uses the app\'s own web/src/pool/scoring.ts (scoreWeek / seasonStandings) with the',
  'same week-by-week accumulation as web/src/pool/scoredWeeks.ts (tiebreak level 5, Week 0 excluded).',
  '',
  'Regenerate (from the repo root, Node 24; DB_URL = Supabase pooler connection string):',
  `  DB_URL='postgresql://postgres.nczxyombguocejgurwop:<DB_PASSWORD>@aws-0-us-west-2.pooler.supabase.com:5432/postgres' node data/export-season-stats.mjs ${SEASON}`,
  'Add --archive-db to also upsert each league\'s season.json into public.season_archives.',
  '',
].join('\r\n'));

// ---- optional DB archive: the ONLY write, in one explicit read-write transaction ----
if (ARCHIVE_DB) {
  await client.query('begin transaction read write');
  try {
    for (const a of archives) {
      await client.query(
        `insert into public.season_archives (pool_id, season, payload)
         values ($1, $2, $3::jsonb)
         on conflict (pool_id, season) do update set payload = excluded.payload, archived_at = now()`,
        [a.poolId, SEASON, JSON.stringify(a.payload)],
      );
    }
    await client.query('commit');
    console.log(`season_archives: upserted ${archives.length} pool(s) for ${SEASON}`);
  } catch (err) {
    await client.query('rollback');
    throw err;
  }
}
await client.end();

// ---- sanity report (counts + top-3 names only) ----
console.log(`\nSeason ${SEASON} stats -> ${outDir}`);
console.log(`results-${SEASON}.json: ${resultsList.length} slate games, ${resultsList.filter((r) => r.completed).length} final`);
for (const s of summaries) {
  console.log(`\n[${s.name}] (pool-${s.slug}) slates=${s.slates} weeks scored=${s.weeksScored} entries=${s.entries} incomplete weeks=${s.incompleteWeeks}`);
  if (s.incompleteRegular.length) console.log(`  !!! INCOMPLETE REGULAR-SEASON WEEKS: ${s.incompleteRegular.join(', ')}`);
  console.log(`  regular-season top 3: ${s.top3.join(' | ') || '(none)'}`);
}
if (loud.length) {
  console.log(`\n!!! ${loud.length} slate game(s) without an ESPN final:`);
  for (const l of loud) console.log(`  !!! ${l}`);
} else {
  console.log('\nAll slate games in started/regular weeks have ESPN finals.');
}
