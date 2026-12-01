// Pool persistence behind one interface. SupabasePoolStore is the real
// multi-user backend; LocalPoolStore remains as the offline/dev fallback
// when web/.env.local has no Supabase credentials.

import type {
  PickSide,
  PoolEntry,
  PoolProfile,
  PoolSettings,
  RosterMember,
  TotalSide,
  WeekSlate,
} from './types';
import { DEFAULT_SETTINGS } from './types';
import { supabase } from './supabase';

export interface PoolStore {
  /**
   * The pool's id, or null in offline/local mode (LocalPoolStore is a single
   * browser with no accounts, so there is no pool row to identify). Exists
   * so a rare pool-specific UI touch (e.g. WinnerCelebration's hardcoded
   * league id) can gate on it without reaching past this interface.
   */
  readonly poolId: string | null;

  getProfile(): Promise<PoolProfile | null>;
  saveProfile(profile: PoolProfile): Promise<void>;

  getSettings(): Promise<PoolSettings>;
  saveSettings(settings: PoolSettings): Promise<void>;

  getSlate(season: number, seasonType: number, week: number): Promise<WeekSlate | null>;
  saveSlate(slate: WeekSlate): Promise<void>;

  /** All entries for a week (every player in the pool). */
  getEntries(season: number, seasonType: number, week: number): Promise<PoolEntry[]>;
  saveEntry(season: number, seasonType: number, week: number, entry: PoolEntry): Promise<void>;

  /** Everyone in the pool, whether or not they've entered picks yet. */
  getMembers(): Promise<PoolProfile[]>;

  /**
   * Commissioner only: the roster with contact emails and dues status. The
   * database (league_roster RPC) rejects the call for anyone else — the UI
   * gating is a courtesy, not the protection.
   */
  getRoster(): Promise<RosterMember[]>;

  /** Commissioner only: mark a member paid / unpaid (RLS-enforced). */
  setDuesPaid(playerId: string, paid: boolean): Promise<void>;
}

// ---------------------------------------------------------------------------
// Totals (over/under) picks ride INSIDE the persisted picks map under the key
// `<gameId>:ou`, so the server's per-key lock (enforce_pick_locks) and per-key
// reveal (week_entries) cover them with the same mechanism as side picks —
// one game, one lock instant, one reveal instant. These two helpers are the
// only place that knows the encoding; everything above the store sees clean
// `picks` (PickSide only) and `totals`.

const TOTAL_KEY_SUFFIX = ':ou';

/** Persisted picks map -> { side picks, totals picks }. Unknown values are dropped. */
export function splitStoredPicks(raw: Record<string, string> | null | undefined): {
  picks: Record<string, PickSide>;
  totals: Record<string, TotalSide>;
} {
  const picks: Record<string, PickSide> = {};
  const totals: Record<string, TotalSide> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (key.endsWith(TOTAL_KEY_SUFFIX)) {
      if (value === 'over' || value === 'under') {
        totals[key.slice(0, -TOTAL_KEY_SUFFIX.length)] = value;
      }
    } else if (value === 'home' || value === 'away') {
      picks[key] = value;
    }
  }
  return { picks, totals };
}

/** { side picks, totals picks } -> the single persisted picks map. */
export function mergeStoredPicks(
  picks: Record<string, PickSide>,
  totals: Record<string, TotalSide> | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = { ...picks };
  for (const [gameId, side] of Object.entries(totals ?? {})) {
    out[`${gameId}${TOTAL_KEY_SUFFIX}`] = side;
  }
  return out;
}

/** Normalize an entry read from storage (legacy rows have no `totals`). */
function fromStored(entry: PoolEntry): PoolEntry {
  return {
    ...entry,
    ...splitStoredPicks({ ...(entry.picks ?? {}), ...mergeStoredPicks({}, entry.totals) }),
  };
}

const profileKey = 'cfb-pickem:pool:profile';
const settingsKey = 'cfb-pickem:pool:settings';
const slateKey = (season: number, seasonType: number, week: number) =>
  `cfb-pickem:pool:slate:${season}:${seasonType}:${week}`;
const entriesKey = (season: number, seasonType: number, week: number) =>
  `cfb-pickem:pool:entries:${season}:${seasonType}:${week}`;
const duesKey = 'cfb-pickem:pool:dues';

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage full — data just won't persist
  }
}

class LocalPoolStore implements PoolStore {
  readonly poolId = null;

  async getProfile(): Promise<PoolProfile | null> {
    return readJson<PoolProfile>(profileKey);
  }

  async saveProfile(profile: PoolProfile): Promise<void> {
    writeJson(profileKey, profile);
  }

  async getSettings(): Promise<PoolSettings> {
    return readJson<PoolSettings>(settingsKey) ?? DEFAULT_SETTINGS;
  }

  async saveSettings(settings: PoolSettings): Promise<void> {
    writeJson(settingsKey, settings);
  }

  async getSlate(season: number, seasonType: number, week: number): Promise<WeekSlate | null> {
    return readJson<WeekSlate>(slateKey(season, seasonType, week));
  }

  async saveSlate(slate: WeekSlate): Promise<void> {
    writeJson(slateKey(slate.season, slate.seasonType, slate.week), slate);
  }

  async getEntries(season: number, seasonType: number, week: number): Promise<PoolEntry[]> {
    const map = readJson<Record<string, PoolEntry>>(entriesKey(season, seasonType, week));
    return map ? Object.values(map).map(fromStored) : [];
  }

  async saveEntry(
    season: number,
    seasonType: number,
    week: number,
    entry: PoolEntry,
  ): Promise<void> {
    const key = entriesKey(season, seasonType, week);
    const map = readJson<Record<string, PoolEntry>>(key) ?? {};
    // Same on-disk shape as the server row: totals merged into picks.
    const { totals, ...rest } = entry;
    map[entry.playerId] = {
      ...rest,
      picks: mergeStoredPicks(entry.picks, totals) as PoolEntry['picks'],
    } as PoolEntry;
    writeJson(key, map);
  }

  async getMembers(): Promise<PoolProfile[]> {
    const profile = await this.getProfile();
    return profile ? [profile] : [];
  }

  // Offline mode is a single browser with a single player and no accounts,
  // so the "roster" is just you and dues are a local note to self.
  async getRoster(): Promise<RosterMember[]> {
    const profile = await this.getProfile();
    if (!profile) return [];
    return [
      {
        playerId: profile.playerId,
        playerName: profile.playerName,
        email: null,
        isCommissioner: profile.isCommissioner,
        joinedAt: '',
        duesPaid: readJson<Record<string, boolean>>(duesKey)?.[profile.playerId] ?? false,
        duesUpdatedAt: null,
      },
    ];
  }

  async setDuesPaid(playerId: string, paid: boolean): Promise<void> {
    const map = readJson<Record<string, boolean>>(duesKey) ?? {};
    map[playerId] = paid;
    writeJson(duesKey, map);
  }
}

export const localPoolStore: PoolStore = new LocalPoolStore();

export function newPlayerId(): string {
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Supabase-backed store. One instance per signed-in member; AuthGate resolves
// the session/pool and constructs it. Row shapes live in the migration
// (supabase/migrations/*_pool_schema.sql).

interface SlateRow {
  games: WeekSlate['games'];
  pick_type: string;
  /** Absent only if the 20261202000000 migration hasn't been pushed yet. */
  standings?: string;
  published: boolean;
  spreads_locked_at: string | null;
  updated_at: string;
}

interface WeekEntryRow {
  player_id: string;
  player_name: string;
  real_name: string | null;
  /** Side picks and `<gameId>:ou` totals picks in one map — see splitStoredPicks. */
  picks: Record<string, string> | null;
  tiebreaker: PoolEntry['tiebreaker'];
  updated_at: string;
}

interface RosterRow {
  player_id: string;
  display_name: string | null;
  email: string | null;
  is_commissioner: boolean;
  joined_at: string;
  dues_paid: boolean;
  dues_updated_at: string | null;
}

export class SupabasePoolStore implements PoolStore {
  readonly poolId: string;
  private profile: PoolProfile;

  constructor(poolId: string, profile: PoolProfile) {
    this.poolId = poolId;
    this.profile = profile;
  }

  private get db() {
    if (!supabase) throw new Error('Supabase is not configured');
    return supabase;
  }

  async getProfile(): Promise<PoolProfile | null> {
    return this.profile;
  }

  async saveProfile(profile: PoolProfile): Promise<void> {
    this.profile = profile;
    const { error } = await this.db
      .from('profiles')
      .update({ display_name: profile.playerName })
      .eq('id', profile.playerId);
    if (error) throw new Error(error.message);
  }

  async getSettings(): Promise<PoolSettings> {
    const { data, error } = await this.db
      .from('pools')
      .select('name, slate_size, push_points, pick_type, pick_lock')
      .eq('id', this.poolId)
      .single();
    if (error || !data) return DEFAULT_SETTINGS;
    return {
      name: data.name,
      slateSize: data.slate_size,
      pushPoints: Number(data.push_points),
      pickType: data.pick_type === 'su' ? 'su' : 'ats',
      pickLock: data.pick_lock === 'saturday_noon' ? 'saturday_noon' : 'kickoff',
    };
  }

  async saveSettings(settings: PoolSettings): Promise<void> {
    const { error } = await this.db
      .from('pools')
      .update({
        name: settings.name,
        slate_size: settings.slateSize,
        push_points: settings.pushPoints,
        pick_type: settings.pickType,
      })
      .eq('id', this.poolId);
    if (error) throw new Error(error.message);
  }

  async getSlate(season: number, seasonType: number, week: number): Promise<WeekSlate | null> {
    const read = (columns: string) =>
      this.db
        .from('slates')
        .select(columns)
        .eq('pool_id', this.poolId)
        .eq('season', season)
        .eq('season_type', seasonType)
        .eq('week', week)
        .maybeSingle<SlateRow>();
    let { data, error } = await read(
      'games, pick_type, standings, published, spreads_locked_at, updated_at',
    );
    // 42703 = undefined column: the slates.standings migration isn't live yet.
    // Read without it rather than blanking every slate in the app.
    if (error?.code === '42703') {
      ({ data, error } = await read('games, pick_type, published, spreads_locked_at, updated_at'));
    }
    if (error || !data) return null;
    return {
      season,
      seasonType,
      week,
      games: data.games ?? [],
      pickType: data.pick_type === 'su' ? 'su' : 'ats',
      standings: data.standings === 'postseason' ? 'postseason' : 'regular',
      published: data.published,
      spreadsLockedAt: data.spreads_locked_at,
      updatedAt: data.updated_at,
    };
  }

  async saveSlate(slate: WeekSlate): Promise<void> {
    const { error } = await this.db.from('slates').upsert(
      {
        pool_id: this.poolId,
        season: slate.season,
        season_type: slate.seasonType,
        week: slate.week,
        games: slate.games,
        pick_type: slate.pickType ?? 'ats',
        standings: slate.standings ?? 'regular',
        published: slate.published,
        spreads_locked_at: slate.spreadsLockedAt,
      },
      { onConflict: 'pool_id,season,season_type,week' },
    );
    if (error) throw new Error(error.message);
  }

  async getEntries(season: number, seasonType: number, week: number): Promise<PoolEntry[]> {
    const { data, error } = await this.db.rpc('week_entries', {
      p_pool: this.poolId,
      p_season: season,
      p_season_type: seasonType,
      p_week: week,
    });
    if (error || !data) return [];
    return (data as WeekEntryRow[]).map((row) => ({
      playerId: row.player_id,
      playerName: row.player_name,
      realName: row.real_name,
      ...splitStoredPicks(row.picks),
      tiebreaker: row.tiebreaker,
      updatedAt: row.updated_at,
    }));
  }

  async saveEntry(
    season: number,
    seasonType: number,
    week: number,
    entry: PoolEntry,
  ): Promise<void> {
    const { error } = await this.db.from('entries').upsert(
      {
        pool_id: this.poolId,
        season,
        season_type: seasonType,
        week,
        player_id: entry.playerId,
        picks: mergeStoredPicks(entry.picks, entry.totals),
        tiebreaker: entry.tiebreaker,
      },
      { onConflict: 'pool_id,season,season_type,week,player_id' },
    );
    if (error) throw new Error(error.message);
  }

  async getMembers(): Promise<PoolProfile[]> {
    const { data, error } = await this.db
      .from('pool_members')
      .select('player_id, is_commissioner, profiles(display_name)')
      .eq('pool_id', this.poolId);
    if (error || !data) return [];
    return data.map((row) => ({
      playerId: row.player_id,
      playerName:
        (row.profiles as unknown as { display_name: string } | null)?.display_name ?? 'Player',
      isCommissioner: row.is_commissioner,
    }));
  }

  // Emails live in auth.users, which no client can read. league_roster is a
  // SECURITY DEFINER function that raises unless the caller commissions this
  // pool, so a non-commissioner gets an error here rather than a filtered
  // list (see 20260828180000_league_dues.sql).
  async getRoster(): Promise<RosterMember[]> {
    const { data, error } = await this.db.rpc('league_roster', { p_pool: this.poolId });
    if (error) throw new Error(error.message);
    return ((data ?? []) as RosterRow[]).map((row) => ({
      playerId: row.player_id,
      playerName: row.display_name ?? 'Player',
      email: row.email,
      isCommissioner: row.is_commissioner,
      joinedAt: row.joined_at,
      duesPaid: row.dues_paid,
      duesUpdatedAt: row.dues_updated_at,
    }));
  }

  // RLS lets only this pool's commissioner update the row, and a column grant
  // limits the write to dues_paid. A denied update comes back as zero rows
  // (not an error), so the returned row is what proves the write landed.
  async setDuesPaid(playerId: string, paid: boolean): Promise<void> {
    const { data, error } = await this.db
      .from('pool_members')
      .update({ dues_paid: paid })
      .eq('pool_id', this.poolId)
      .eq('player_id', playerId)
      .select('player_id');
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) {
      throw new Error('Only this league’s commissioner can change dues.');
    }
  }
}
