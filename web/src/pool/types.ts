// Pool model: commissioner slate + ATS picks + weekly/season standings.
// Local-first for now; the store interface in store.ts is the seam where
// Supabase will slot in. Mobile parity intentionally deferred while the
// iOS build is in App Review (see CLAUDE.md standing rule).

export type PickSide = 'home' | 'away';

/** How the pool plays: against the spread or straight-up winners. */
export type PickType = 'ats' | 'su';

/** One game on the commissioner's weekly slate. */
export interface SlateGame {
  gameId: string;
  /**
   * Point spread applied to the HOME team's score when grading.
   * Negative = home favored (home -6.5 → homeSpread = -6.5).
   * Away team's line is always the negation.
   */
  homeSpread: number;
  /** The College GameDay game — players guess its final score as the tiebreaker. */
  isTiebreaker: boolean;
  /**
   * Commissioner flagged this game for an over/under (totals) pick too.
   * Absent on legacy slates = no totals pick.
   */
  pickTotal?: boolean;
  /**
   * The LOCKED over/under line (ESPN's total, frozen at the Monday spread
   * lock, or backfilled by the commissioner's browser afterwards). Null/absent
   * = not locked yet (clients overlay the live ESPN total for display); still
   * null at kickoff = no line, and the totals pick is void.
   */
  total?: number | null;
}

/** Over/under pick on a game's total points. */
export type TotalSide = 'over' | 'under';

/** Which standings table a week feeds. */
export type StandingsPhase = 'regular' | 'postseason';

/** The commissioner's weekly slate (any number of games they choose). */
export interface WeekSlate {
  season: number;
  seasonType: number;
  week: number;
  games: SlateGame[];
  /** Stamped from pool settings at save time; absent on legacy slates = ATS. */
  pickType?: PickType;
  /**
   * Which standings this week counts toward, stamped at save like pickType so
   * nothing historical is rewritten. Absent = 'regular'.
   */
  standings?: StandingsPhase;
  /** Once published, spreads are frozen (they're the Monday lines). */
  published: boolean;
  /** Set when the slate is published. */
  spreadsLockedAt: string | null;
  updatedAt: string;
}

export interface TiebreakerGuess {
  home: number;
  away: number;
}

/** One player's picks for one week. */
export interface PoolEntry {
  playerId: string;
  playerName: string;
  /**
   * The player's optional "real name" from their profile. Leaderboards prefer
   * this over playerName when it's set; null/absent falls back to playerName.
   * Every other surface (pick sheets, scoreboard, celebration overlay,
   * commissioner selector) keeps using playerName — leave this field alone
   * anywhere but the leaderboard.
   */
  realName?: string | null;
  /** gameId -> side picked to cover. */
  picks: Record<string, PickSide>;
  /**
   * gameId -> over/under pick, for slate games with `pickTotal`. Persisted
   * inside the same `entries.picks` jsonb under the key `<gameId>:ou` (so the
   * server's per-key lock + reveal covers it); store.ts splits/merges it so
   * nothing above the store ever sees a `:ou` key.
   */
  totals: Record<string, TotalSide>;
  tiebreaker: TiebreakerGuess | null;
  updatedAt: string;
}

/** Who's using this browser. Replaced by real auth when Supabase lands. */
export interface PoolProfile {
  playerId: string;
  playerName: string;
  isCommissioner: boolean;
}

/**
 * One row of the commissioner's roster. The email comes from auth.users via
 * the `league_roster` RPC, which the database refuses to anyone who isn't the
 * commissioner of that league — never fetch or cache it anywhere else.
 */
export interface RosterMember {
  playerId: string;
  playerName: string;
  /** null only in offline/local mode, where there are no accounts. */
  email: string | null;
  isCommissioner: boolean;
  joinedAt: string;
  duesPaid: boolean;
  duesUpdatedAt: string | null;
}

/** One league the signed-in player belongs to (dashboard row). */
export interface PoolMembership {
  poolId: string;
  poolName: string;
  inviteCode: string;
  isCommissioner: boolean;
}

/** 'kickoff' = each game at its own kickoff; 'saturday_noon' = non-Saturday
 * games at kickoff, all Saturday games together at 12:00 PM ET. */
export type PickLockMode = 'kickoff' | 'saturday_noon';

export interface PoolSettings {
  name: string;
  /** Target games per weekly slate — a guide for the commissioner, not a hard cap. */
  slateSize: number;
  /** Points awarded when a pick pushes (spread ties). */
  pushPoints: number;
  /** Against the spread or straight-up. */
  pickType: PickType;
  /** When picks lock + reveal (see pool/locks.ts). Absent = 'kickoff'. Set by
   * SQL on the pool row, never from the UI — flipping it mid-Saturday would
   * re-open picks the league has already seen. */
  pickLock?: PickLockMode;
}

export const DEFAULT_SETTINGS: PoolSettings = {
  name: 'CFB Pick’em Pool',
  slateSize: 12,
  pushPoints: 0.5,
  pickType: 'ats',
};

/** Market odds that each side covers its spread (0–1), from Kalshi. */
export interface CoverOdds {
  home: number | null;
  away: number | null;
  label?: string;
}

/** "-6.5" / "+3" / "PK" */
export function formatSpread(spread: number): string {
  if (spread === 0) return 'PK';
  return spread > 0 ? `+${trimNum(spread)}` : `${trimNum(spread)}`;
}

function trimNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** "51.5" / "48" — an over/under line. */
export function formatTotal(total: number): string {
  return trimNum(total);
}
