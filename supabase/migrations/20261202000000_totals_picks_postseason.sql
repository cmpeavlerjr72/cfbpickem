-- Totals (over/under) picks + separate postseason standings (2026-12-01).
--
-- PENDING: kept out of supabase/migrations/ until reviewed. Push it BEFORE
-- deploying the client that lets members save totals picks: until this is
-- live, a '<gameId>:ou' key matches no games row, so it would never lock
-- (trigger) and never reveal (week_entries).
--
-- 1. Totals picks live INSIDE entries.picks under the key '<gameId>:ou'
--    (value 'over' / 'under'), so the one per-key lock + reveal mechanism
--    covers them: enforce_pick_locks and week_entries now match games on
--    split_part(key, ':', 1). A plain '<gameId>' key has no ':' and
--    split_part returns it unchanged, so side picks behave exactly as before.
--    Bodies are otherwise byte-for-byte enforce_pick_locks from
--    20260919150000_pick_lock_upsert_fix.sql and week_entries from
--    20260919140000_saturday_noon_pick_lock.sql (no later migration redefines
--    either). `create or replace` keeps the existing owner, grants and the
--    triggers already bound to enforce_pick_locks; signatures are unchanged.
--
-- 2. slates.standings: which standings table a week feeds ('regular' or
--    'postseason'), stamped on the slate at save like pick_type so nothing
--    historical is rewritten. Existing rows default to 'regular'. Slates have
--    table-level grants and commissioner-scoped RLS policies (no column
--    grants), so the new column needs nothing else.

alter table public.slates
  add column standings text not null default 'regular'
  check (standings in ('regular', 'postseason'));

create or replace function public.enforce_pick_locks() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  changed text[];
  tb_kick timestamptz;
  base_picks jsonb;
  base_tb jsonb;
begin
  -- Commissioner override: editing another member's entry (texted-in picks)
  -- skips every lock. Their own entry falls through to the normal checks.
  if new.player_id <> auth.uid() and public.is_pool_commissioner(new.pool_id) then
    new.updated_at := now();
    return new;
  end if;

  -- What this write is measured against: OLD on an UPDATE; on an INSERT the
  -- member's existing row if any (the upsert path), else nothing.
  if tg_op = 'UPDATE' then
    base_picks := old.picks;
    base_tb := old.tiebreaker;
  else
    select e.picks, e.tiebreaker into base_picks, base_tb
    from entries e
    where e.pool_id = new.pool_id and e.season = new.season
      and e.season_type = new.season_type and e.week = new.week
      and e.player_id = new.player_id;
  end if;

  -- Per-game lock: only the picks that actually changed are checked, so an
  -- entry save that keeps a locked game's pick byte-identical while editing
  -- a later game sails through.
  select coalesce(array_agg(d.k), '{}') into changed
  from (
    select coalesce(o.key, n.key) as k, o.value as ov, n.value as nv
    from jsonb_each_text(coalesce(base_picks, '{}'::jsonb)) o
    full outer join jsonb_each_text(coalesce(new.picks, '{}'::jsonb)) n on n.key = o.key
  ) d
  where d.ov is distinct from d.nv;

  -- A key is '<gameId>' (side pick) or '<gameId>:ou' (totals pick); both
  -- lock with their game, so match on the game-id part of the key.
  if exists (
    select 1 from games g
    where g.id = any (select split_part(c, ':', 1) from unnest(changed) c)
      and public.pick_lock_at(new.pool_id, g.kickoff) <= now()
  ) then
    raise exception 'pick locked: picks for that game have closed';
  end if;

  if new.tiebreaker is distinct from base_tb then
    tb_kick := public.slate_tiebreaker_kick(new.pool_id, new.season, new.season_type, new.week);
    if tb_kick is not null and public.pick_lock_at(new.pool_id, tb_kick) <= now() then
      raise exception 'tiebreaker locked: picks for the tiebreaker game have closed';
    end if;
  end if;

  new.updated_at := now();
  return new;
end $$;

create or replace function public.week_entries(
  p_pool uuid, p_season int, p_season_type int, p_week int
) returns table (
  player_id uuid,
  player_name text,
  real_name text,
  picks jsonb,
  tiebreaker jsonb,
  updated_at timestamptz
)
language sql stable security definer set search_path = public as $$
  with tb as (
    select public.slate_tiebreaker_kick(p_pool, p_season, p_season_type, p_week) as kick
  )
  select
    e.player_id,
    p.display_name,
    p.real_name,
    case
      when e.player_id = auth.uid() or public.is_pool_commissioner(p_pool)
        then e.picks
      else coalesce((
        select jsonb_object_agg(je.key, je.value)
        from jsonb_each(e.picks) je
        -- '<gameId>:ou' totals keys reveal with their game, like side picks.
        join games g on g.id = split_part(je.key, ':', 1)
        where public.pick_lock_at(p_pool, g.kickoff) <= now()
      ), '{}'::jsonb)
    end,
    case
      when e.player_id = auth.uid() or public.is_pool_commissioner(p_pool)
        or ((select kick from tb) is not null
            and public.pick_lock_at(p_pool, (select kick from tb)) <= now())
      then e.tiebreaker
      else null
    end,
    e.updated_at
  from entries e
  join profiles p on p.id = e.player_id
  where e.pool_id = p_pool and e.season = p_season
    and e.season_type = p_season_type and e.week = p_week
    and public.is_pool_member(p_pool)
$$;
