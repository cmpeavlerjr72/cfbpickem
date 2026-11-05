// ESPN scoreboard event -> the app's Game shape. Used by fetch-games.mjs.
// The refresh-games Edge Function carries a line-for-line TypeScript copy
// (supabase/functions/refresh-games/normalize.ts) — change them together;
// data/check-normalize.mjs asserts the two agree.

// ESPN gives a game with no announced kickoff a midnight-ET placeholder
// (T04:00Z in EDT, T05:00Z in EST) and flags it competitions[0].timeValid
// === false. Stored as-is, that placeholder locked whole Saturdays at
// midnight (incidents 2026-09-26 and 2026-09-30). Rule: a TBD game's
// kickoff becomes 12:00 PM ET of the same ET calendar day (placeholder +
// 12h — right in both EDT and EST) and carries timeTbd: true so the UI
// shows "TBD". Noon is exactly the saturday_noon lock and a safe early lock
// under the kickoff rule; day grouping and sorting stay correct.
export const TBD_SHIFT_MS = 12 * 60 * 60 * 1000;

/** ISO instant in ESPN's own format: 2026-10-03T16:00Z. */
export function espnIso(ms) {
  return `${new Date(ms).toISOString().slice(0, 16)}Z`;
}

export function normalizeKickoff(date, timeValid) {
  if (!date || timeValid !== false) return { date, timeTbd: false };
  return { date: espnIso(Date.parse(date) + TBD_SHIFT_MS), timeTbd: true };
}

// Ranks: ESPN's per-game curatedRank is the AP poll all season. Once the CFP
// committee has published (first poll ~early November), the app shows the
// CFP Top 25 instead (owner request 2026-11-05). cfpRanks = { from, ranks }
// from fetchCfpRanks(); it applies only to games kicking off at/after the
// poll's release, so earlier weeks keep the AP rank they were played under.
// A team missing from the CFP Top 25 is unranked, even if AP ranks it.
export const RANKINGS_URL =
  'https://site.api.espn.com/apis/site/v2/sports/football/college-football/rankings';

/** Latest CFP poll for the season as { from: ms, ranks: Map<teamId, rank> }, or null. */
export async function fetchCfpRanks(season) {
  const res = await fetch(`${RANKINGS_URL}?dates=${season}`, {
    headers: { 'user-agent': 'Mozilla/5.0', 'cache-control': 'no-cache' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for CFP rankings`);
  return parseCfpRanks(await res.json());
}

export function parseCfpRanks(json) {
  const poll = (json.rankings ?? []).find((r) => r.type === 'cfp');
  const from = Date.parse(poll?.date ?? '');
  if (!poll || !Number.isFinite(from) || !poll.ranks?.length) return null;
  const ranks = new Map();
  for (const r of poll.ranks) {
    if (r.team?.id && r.current >= 1 && r.current <= 25) ranks.set(String(r.team.id), r.current);
  }
  return ranks.size ? { from, ranks } : null;
}

export function normalizeTeam(competitor, cfp = null) {
  const t = competitor.team ?? {};
  const rank = cfp ? cfp.ranks.get(String(t.id)) : competitor.curatedRank?.current;
  return {
    id: t.id ?? null,
    school: t.location ?? t.name ?? 'TBD',
    mascot: t.name ?? null,
    abbrev: t.abbreviation ?? null,
    displayName: t.displayName ?? null,
    logo: t.logo ?? null,
    color: t.color ? `#${t.color}` : null,
    altColor: t.alternateColor ? `#${t.alternateColor}` : null,
    conferenceId: t.conferenceId ?? null,
    rank: rank && rank <= 25 ? rank : null,
    homeAway: competitor.homeAway ?? null,
  };
}

export function normalizeEvent(event, seasonType, cfpRanks = null) {
  const comp = event.competitions?.[0] ?? {};
  const competitors = comp.competitors ?? [];
  const home = competitors.find((c) => c.homeAway === 'home') ?? competitors[0];
  const away = competitors.find((c) => c.homeAway === 'away') ?? competitors[1];
  const venue = comp.venue ?? {};
  const broadcasts = (comp.broadcasts ?? []).flatMap((b) => b.names ?? []);
  const kick = normalizeKickoff(event.date, comp.timeValid);
  const cfp = cfpRanks && Date.parse(event.date) >= cfpRanks.from ? cfpRanks : null;
  return {
    id: event.id,
    date: kick.date,
    timeTbd: kick.timeTbd,
    week: event.week?.number ?? null,
    seasonType,
    name: event.name,
    shortName: event.shortName,
    neutralSite: comp.neutralSite ?? false,
    conferenceGame: comp.conferenceCompetition ?? false,
    venue: {
      name: venue.fullName ?? null,
      city: venue.address?.city ?? null,
      state: venue.address?.state ?? null,
    },
    broadcast: broadcasts.length ? broadcasts.join(', ') : null,
    status: comp.status?.type?.name ?? 'STATUS_SCHEDULED',
    home: home ? normalizeTeam(home, cfp) : null,
    away: away ? normalizeTeam(away, cfp) : null,
  };
}
