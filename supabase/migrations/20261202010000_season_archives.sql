-- Frozen per-league season snapshots (league request 2026-12-01: keep this
-- season's stats to look back on in future seasons).
--
-- Supabase stores slates/entries but NOT final scores — those come from ESPN
-- in the browser — so a season's standings only exist while ESPN keeps
-- serving its scoreboards and the scoring code never changes. One row per
-- (pool, season) holds the full graded snapshot produced by
-- data/export-season-stats.mjs (same payload as its season.json): settings,
-- members (display/real name, never emails), every week's slate with locked
-- lines + final scores, every entry's graded picks, weekly ranks/winners, and
-- regular-season + postseason standings.
--
-- Written ONLY by that script over the direct DB connection (--archive-db), as
-- the table owner, which bypasses RLS. Clients may only read: members of the
-- league see its archives. There are deliberately no insert/update/delete
-- policies, and the table-level write privileges are revoked as well so a
-- future permissive policy can't quietly open it.

create table public.season_archives (
  pool_id uuid not null references public.pools (id) on delete cascade,
  season int not null,
  payload jsonb not null,
  archived_at timestamptz not null default now(),
  primary key (pool_id, season)
);

alter table public.season_archives enable row level security;

create policy "members read season archives"
  on public.season_archives for select to authenticated
  using (public.is_pool_member(pool_id));

revoke insert, update, delete, truncate on public.season_archives from anon, authenticated;
