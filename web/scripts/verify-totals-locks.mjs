#!/usr/bin/env node
/**
 * End-to-end check of totals-pick locking + reveal
 * (migration 20261202000000_totals_picks_postseason.sql).
 *
 *   cd web && node scripts/verify-totals-locks.mjs
 *
 * Anon key only (web/.env.local or .env.production). Signs up three throwaway
 * accounts (A commissioner, B and C members), builds a throwaway pool with one
 * slate holding a kicked-off game K and a not-yet-kicked game F, and asserts
 * that '<gameId>:ou' keys lock and reveal with their game. Cleans up through
 * delete_account() in a finally block. Never prints emails.
 *
 * Exit code 0 = every check passed.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const HERE = dirname(fileURLToPath(import.meta.url));

function env() {
  let url = process.env.VITE_SUPABASE_URL;
  let key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) {
    for (const file of ['.env.local', '.env.production']) {
      try {
        for (const line of readFileSync(join(HERE, '..', file), 'utf8').split(/\r?\n/)) {
          const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
          if (!m) continue;
          const v = m[2].replace(/^["']|["']$/g, '');
          if (m[1] === 'VITE_SUPABASE_URL') url ||= v;
          if (m[1] === 'VITE_SUPABASE_ANON_KEY') key ||= v;
        }
      } catch {
        // file not present — try the next one
      }
      if (url && key) break;
    }
  }
  if (!url || !key) throw new Error('No Supabase URL/anon key found (web/.env.local).');
  return { url, key };
}

const { url, key } = env();
const client = () => createClient(url, key, { auth: { persistSession: false } });

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function signUpAccount(label, displayName) {
  const db = client();
  const email = `totals-locks-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = randomUUID();
  const { data, error } = await db.auth.signUp({ email, password });
  if (error) throw new Error(`${label}: signUp failed — ${error.message}`);
  if (!data.session) throw new Error(`${label}: signUp returned no session (email confirmations on?)`);
  const { error: pErr } = await db.from('profiles').upsert({ id: data.user.id, display_name: displayName });
  if (pErr) throw new Error(`${label}: profile insert failed — ${pErr.message}`);
  return { db, userId: data.user.id, displayName };
}

const SEASON = 2026;
const STYPE = 2;
const WEEK = 99; // throwaway pool, so any (season_type, week) is harmless

const sameKeys = (obj, keys) =>
  !!obj && Object.keys(obj).length === keys.length && keys.every((k) => k in obj);

async function main() {
  console.log(`Supabase: ${url}\n`);
  const accounts = [];
  let poolId = null;
  let A = null;

  try {
    A = await signUpAccount('a', 'Totals A');
    accounts.push(A);
    const B = await signUpAccount('b', 'Totals B');
    accounts.push(B);
    const C = await signUpAccount('c', 'Totals C');
    accounts.push(C);

    // ---- pick games K (long past) and F (future) from public.games ----
    const now = new Date();
    const past = new Date(now.getTime() - 3 * 86400e3).toISOString();
    const future = new Date(now.getTime() + 2 * 86400e3).toISOString();
    const { data: kRows, error: kErr } = await A.db
      .from('games').select('id, kickoff, week').eq('season', SEASON).eq('season_type', 2)
      .lt('kickoff', past).order('kickoff', { ascending: false }).limit(1);
    const { data: fRows, error: fErr } = await A.db
      .from('games').select('id, kickoff, week').eq('season', SEASON).eq('season_type', 2)
      .gt('kickoff', future).order('kickoff', { ascending: true }).limit(1);
    if (kErr || fErr || !kRows?.length || !fRows?.length) {
      throw new Error(`could not pick games: ${kErr?.message ?? fErr?.message ?? 'no rows'}`);
    }
    const K = kRows[0].id;
    const F = fRows[0].id;
    console.log(`K = ${K} (wk ${kRows[0].week}, kicked ${kRows[0].kickoff}); F = ${F} (wk ${fRows[0].week}, kicks ${fRows[0].kickoff})`);

    // ---- pool setup ----
    const { data: newPool, error: cErr } = await A.db.rpc('create_pool', { p_name: 'Totals Locks Verification' });
    if (cErr) throw new Error(`create_pool failed — ${cErr.message}`);
    poolId = newPool;
    const { data: pool } = await A.db.from('pools').select('invite_code, pick_lock').eq('id', poolId).single();
    console.log(`Pool ${poolId}, pick_lock=${pool.pick_lock}`);
    for (const m of [B, C]) {
      const { error } = await m.db.rpc('join_pool', { p_code: pool.invite_code });
      if (error) throw new Error(`join_pool failed — ${error.message}`);
    }

    // ---- slate (mirrors store.saveSlate) ----
    const slateRow = {
      pool_id: poolId, season: SEASON, season_type: STYPE, week: WEEK,
      games: [
        { gameId: K, homeSpread: 0, isTiebreaker: false, pickTotal: true },
        { gameId: F, homeSpread: 0, isTiebreaker: false, pickTotal: true },
      ],
      pick_type: 'su', standings: 'postseason', published: true, spreads_locked_at: null,
    };
    const { error: sErr } = await A.db.from('slates')
      .upsert(slateRow, { onConflict: 'pool_id,season,season_type,week' });
    if (sErr) throw new Error(`slate save failed — ${sErr.message}`);

    const saveEntry = (acct, playerId, picks) =>
      acct.db.from('entries').upsert(
        { pool_id: poolId, season: SEASON, season_type: STYPE, week: WEEK, player_id: playerId, picks, tiebreaker: null },
        { onConflict: 'pool_id,season,season_type,week,player_id' },
      );
    const rejectedLocked = (error) => !!error && /pick locked/i.test(error.message);
    const fmt = (error) => (error ? `error: ${error.message}` : 'no error');

    // 1
    let { error } = await saveEntry(B, B.userId, { [F]: 'home', [`${F}:ou`]: 'over' });
    check('1. B saves F + F:ou=over', !error, fmt(error));
    // 2
    ({ error } = await saveEntry(B, B.userId, { [F]: 'home', [`${F}:ou`]: 'under' }));
    check('2. B changes F:ou to under', !error, fmt(error));
    // 3
    ({ error } = await saveEntry(B, B.userId, { [F]: 'home', [`${F}:ou`]: 'under', [`${K}:ou`]: 'over' }));
    check('3. B adding K:ou rejected with "pick locked"', rejectedLocked(error), fmt(error));
    // 4
    ({ error } = await saveEntry(B, B.userId, { [F]: 'home', [`${F}:ou`]: 'under', [K]: 'home' }));
    check('4. B adding K (side) rejected with "pick locked"', rejectedLocked(error), fmt(error));
    // 5
    const full = { [F]: 'home', [`${F}:ou`]: 'under', [K]: 'away', [`${K}:ou`]: 'over' };
    ({ error } = await saveEntry(A, B.userId, full));
    check("5. commissioner A writes B's entry incl. K keys", !error, fmt(error));
    // 6
    ({ error } = await saveEntry(B, B.userId, { ...full, [`${K}:ou`]: 'under' }));
    check('6a. B changing K:ou rejected with "pick locked"', rejectedLocked(error), fmt(error));
    ({ error } = await saveEntry(B, B.userId, { ...full, [`${F}:ou`]: 'over' }));
    check('6b. B changing only F:ou (K keys identical) succeeds', !error, fmt(error));

    // 7
    const weekArgs = { p_pool: poolId, p_season: SEASON, p_season_type: STYPE, p_week: WEEK };
    const { data: cView, error: cvErr } = await C.db.rpc('week_entries', weekArgs);
    const bRowC = cView?.find((r) => r.player_id === B.userId);
    check(
      "7. C sees B's K + K:ou only (F, F:ou hidden)",
      !cvErr && !!bRowC && sameKeys(bRowC.picks, [K, `${K}:ou`]) && bRowC.picks[K] === 'away' && bRowC.picks[`${K}:ou`] === 'over',
      cvErr?.message ?? `keys: ${Object.keys(bRowC?.picks ?? {}).join(', ')}`,
    );
    // 8
    const all4 = [F, `${F}:ou`, K, `${K}:ou`];
    const { data: bView, error: bvErr } = await B.db.rpc('week_entries', weekArgs);
    const bRowB = bView?.find((r) => r.player_id === B.userId);
    check('8a. B sees all four of own keys', !bvErr && sameKeys(bRowB?.picks, all4), bvErr?.message ?? `keys: ${Object.keys(bRowB?.picks ?? {}).length}`);
    const { data: aView, error: avErr } = await A.db.rpc('week_entries', weekArgs);
    const bRowA = aView?.find((r) => r.player_id === B.userId);
    check('8b. commissioner A sees all four of B\'s keys', !avErr && sameKeys(bRowA?.picks, all4), avErr?.message ?? `keys: ${Object.keys(bRowA?.picks ?? {}).length}`);

    // 9
    const { data: sl, error: slErr } = await A.db.from('slates').select('standings')
      .eq('pool_id', poolId).eq('season', SEASON).eq('season_type', STYPE).eq('week', WEEK).single();
    check("9a. slate reads back standings='postseason'", !slErr && sl?.standings === 'postseason', slErr?.message ?? String(sl?.standings));
    const { error: bogusErr } = await A.db.from('slates')
      .update({ standings: 'bogus' })
      .eq('pool_id', poolId).eq('season', SEASON).eq('season_type', STYPE).eq('week', WEEK);
    check("9b. standings='bogus' rejected by check constraint", !!bogusErr && /check|standings/i.test(bogusErr.message), fmt(bogusErr));
  } finally {
    // delete members first, commissioner last; the pool goes with the last member
    for (const acct of [...accounts].reverse()) {
      const { error } = await acct.db.rpc('delete_account');
      if (error) console.log(`WARN  cleanup failed for ${acct.displayName}: ${error.message}`);
    }
    console.log(`\nCleanup: ${accounts.length} throwaway account(s) deleted.`);
    if (poolId && A) {
      // Best effort: A's session is gone with the account, so this can only
      // prove the pool is not readable now (RLS would also hide a live pool
      // from a non-member). The real evidence is delete_account() returning
      // no error for the last member, which removes the league.
      const { data } = await A.db.from('pools').select('id').eq('id', poolId);
      check('cleanup: throwaway pool no longer visible', !data?.length, `${data?.length ?? 0} rows`);
    }
  }
  return poolId;
}

let poolIdForCheck = null;
main()
  .then(async (poolId) => {
    poolIdForCheck = poolId;
    console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error(`\nERROR: ${err.message}`);
    process.exit(1);
  });
