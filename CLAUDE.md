# CFB Pick'em

A college football pick'em game. **The product is the website + its installable
PWA ("Saturday Sweats") — the native mobile app is ABANDONED (owner decision
2026-08-29).** Starting with CFB (2026 season); may later expand to NFL / CBB.

## Structure

- `web/` — THE product: Vite + React + TypeScript, installable PWA
- `mobile/` — RETIRED Expo (React Native) app. Frozen in-tree for reference;
  do not build features here, do not publish OTA updates, do not resubmit to
  either store. Last shipped state: commit a1a0c1d + Android OTA group
  f7d6de62 (2026-08-29).
- `data/` — season data pipeline (source of truth for game data)
- `docs/launch-plan.md` — **pre-season launch-readiness plan** (P0 custom SMTP, egress
  work incl. the Kalshi worker design, the ESPN-stays-client-direct decision, backup
  strategy, pre-launch checks). Keep statuses there current.

## STANDING RULE: Fable is the project manager, workers do the work

**Claude Fable 5 (the session model) acts as project manager and delegates execution to
cheaper worker agents** via the Agent tool (`model: "opus"` / `"sonnet"` / `"haiku"`).
The goal is to spend Fable tokens on judgment — understanding the ask, scoping, briefing
workers, reviewing their output, and reporting — not on reading files or typing code.

- **Fable does:** clarify the task, locate the relevant code with a few targeted greps
  (or an Explore agent), decide the approach, write precise briefs, review diffs, run
  the final verification, commit/ship, and summarize for the user.
- **Workers do:** implementation, broad codebase exploration, mechanical edits, test
  runs, log/data digging. Pick the cheapest model that can do the job:
  - `haiku` — lookups, greps, file summaries, mechanical find/replace, running commands.
  - `sonnet` — ordinary feature work and bug fixes with a clear brief; writing
    migrations/scripts from a spec.
  - `opus` — multi-file design work, tricky debugging, anything where the brief can't
    fully pin down the approach.
- Briefs must be self-contained: files involved, the exact behavior wanted, constraints
  from this CLAUDE.md (web-only product, Week 0/espnWeek, etc.), and what to
  report back. Ask workers to return a short diff summary, not file dumps.
- Independent tasks run as parallel workers in one message. Fable still reviews every
  worker diff before committing — workers are fast, not trusted.
- Exceptions where Fable works directly: one-line edits, tasks where briefing costs
  more than doing, and anything needing the user's live context (credentials, running
  interactive commands).

## RETIRED RULE: web/mobile parity (ended 2026-08-29)

The parity rule — every web change mirrored into `mobile/` in the same
session — is RETIRED with the native app. All feature work is web-only now.
The old rule and the Android-first parity history live in git (this file
before commit history 2026-08-29) if the native app is ever revived. The last
parity batch to ship both platforms: slate conference sections / ranks /
tiebreaker fix / gamecast pick-type filter (a1a0c1d).

## Pool model (web, funofficepools.com-style)

- Commissioner picks any number of games/week (pool setting `slateSize` is a soft target
  only) and the pool plays **ATS or straight-up** (`pools.pick_type`, stamped onto each
  slate at save so mid-season switches don't rewrite history; SU slates store
  homeSpread=0 so the same grading code works). ATS spreads are **never hand-entered**:
  they track ESPN's line and freeze automatically at **Monday 00:00 ET of game week**
  (fixed -5h offset — see `web/src/pool/spreads.ts`, mirrored in
  `supabase/functions/lock-spreads`). The lock happens via an hourly pg_cron →
  lock-spreads Edge Function, with the commissioner's browser as a faster lazy path;
  both are idempotent (`spreads_locked_at` guards). Pre-lock, clients overlay live ESPN
  lines for display; grading always uses the stored locked numbers. No line by lock
  time = plays as PK. One game is the College GameDay tiebreaker (guess the final
  score; points ties break in order — correct winner picked → closest winning-team
  score → closest losing-team score → closest total → best season record, owner
  decision 2026-08-30, `compareTiebreak` in `web/src/pool/scoring.ts`). 1 pt/game,
  push = ½ pt (configurable). Weekly winners + season standings (total pts, weekly
  wins break ties). **Week 0 never counts toward season standings** — the season
  record starts Week 1 (`countsTowardSeason`); Week 0's weekly board/winner stand.
  SU pools show Kalshi moneyline odds (`KXNCAAFGAME`) instead of spread odds.
  League in-jokes (the weekly-winner dancer celebration, the 💩 SBOTW callout) are
  hardcoded to the owner's league via `web/src/pool/degenerate.ts` — never generic
  pool settings. `profiles.real_name` (optional, owner-edited on the Dashboard) is
  preferred over `display_name` on leaderboards only; every other surface shows the
  display name.
- **Pick deadline: PER GAME — each pick is editable until its own game kicks off**
  (owner decision 2026-08-29, reversing the earlier whole-slate rule after the first
  live game day). The cheat-proofing invariant that must never be split: a pick LOCKS
  at its game's kickoff and other members' picks REVEAL per game at that same instant
  (`week_entries` RPC filters server-side), so an editable pick is never readable.
  The tiebreaker locks AND reveals at the TIEBREAKER game's kickoff. Enforced by the
  `enforce_pick_locks` trigger server-side (per-changed-pick diff, migration
  20260829173000) and mirrored in the UI (`lockedGameIds` in `App.tsx`).
  **Per-pool lock rule `pools.pick_lock`** (owner decision 2026-09-19, migration
  20260919140000): `'kickoff'` (default, the rule above) or `'saturday_noon'` —
  non-Saturday games still lock at their own kickoff, every SATURDAY game locks AND
  reveals together at 12:00 PM ET (a pre-noon Saturday kick locks at its kickoff;
  "Saturday" = ET football day, kickoff − 6h, so a Hawaii midnight-ET kick counts).
  One definition server-side (`pick_lock_at()`, used by the trigger and
  `week_entries`), one client mirror (`web/src/pool/locks.ts`) — change them together.
  Set by SQL only, deliberately no commissioner toggle: flipping a pool back to
  `'kickoff'` between Saturday noon and the last kick would re-open picks the league
  has already seen. **Commissioner override:** the commish can enter/adjust any OTHER member's picks
  at any time (people text in picks they forgot to enter) via the "Entering picks for…"
  selector on the Picks tab; the trigger bypasses locks only when a commissioner writes
  someone else's entry — their own sheet locks like everyone's. The commish also sees all
  picks pre-lock.
- **Totals (over/under) picks (added 2026-12-01, migration
  `20261202000000_totals_picks_postseason`):** the commissioner flags any slate game
  `pickTotal` (SlateBuilder O/U checkbox, or one tap "Add O/U to Power 4 games" —
  both teams in ACC/Big 12/Big Ten/SEC, `isPowerFourGame`). Works in ATS and SU pools.
  **Storage: a totals pick lives INSIDE `entries.picks` under the key `"<gameId>:ou"`
  (`"over"`/`"under"`)** so the per-key lock (`enforce_pick_locks`) and per-key reveal
  (`week_entries`), both matching games on `split_part(key, ':', 1)`, cover it with
  the same instant as the side pick. `store.ts` (`splitStoredPicks`/`mergeStoredPicks`)
  is the only place that knows the encoding — above the store, `PoolEntry.picks` is
  side picks only and `PoolEntry.totals` holds O/U. **Line life cycle = the spread's:**
  ESPN's `odds.overUnder` floats (clients overlay it, pre-kickoff games only) until
  the Monday lock, then freezes into `SlateGame.total` — stamped by lock-spreads (in
  tree; fill-only), the commissioner-browser ATS lock path, a slate saved after the
  deadline (SlateBuilder `buildSlate`), and an **idempotent commissioner-browser
  backfill** in `App.tsx` (fills only null totals of unkicked games, past lock time;
  the only path for SU slates and for an older deployed lock-spreads). **No total by
  kickoff → that O/U pick is void** (0 pts, not graded, "no line"). Grading: over iff
  home+away > total, push on equal; each O/U pick is worth exactly a side pick (1 pt,
  push = `pushPoints`) and adds into the same weekly score/record/winner
  (`gradeTotal`, `EntryScore.totalGrades`). Pick-count progress counts O/U picks.
- **Standings phase (added 2026-12-01):** `slates.standings` (`'regular'` |
  `'postseason'`, default `'regular'`) is stamped on the slate at save like
  `pick_type`, so nothing historical is rewritten. SlateBuilder's "Counts toward"
  defaults a never-saved slate to postseason when its week's first kickoff is in
  Dec/Jan ET or seasonType 3 (`defaultStandingsPhase`); a published slate's stamp
  can still be changed (it touches no picks). `seasonStandings(weeks, phase)`:
  regular = regular weeks ≥ 1 (unchanged), postseason = postseason weeks only;
  Week 0 counts toward neither. Tiebreak level 5's "season record so far" still
  accumulates over every non-Week-0 week in order. StandingsTab shows a
  Regular season | Postseason toggle once a postseason week exists (defaults to
  Postseason).
- **Season history + backups (added 2026-12-01):** final scores are NOT stored in
  Supabase (ESPN, client-side), so history is frozen by
  `node data/export-season-stats.mjs <season> [--archive-db]` — it grades with the real
  `scoring.ts`, writes `backups/stats-<season>-<ts>/` (results, per-league `season.json`
  + CSVs) and, with the flag, upserts each league's snapshot into
  `public.season_archives` (members read via RLS; no client writes). Rerun after the
  postseason. `node data/backup-supabase.mjs` dumps every public table to `backups/`
  (git-ignored; never the `auth` schema — emails stay out). Both take `DB_URL` (pooler).
- **Multi-league accounts (added 2026-08-15):** one account can belong to any number
  of pools. After sign-in, `AuthGate` resolves the account + ALL memberships; the
  league **Dashboard** (`Dashboard.tsx` on both platforms) lists leagues (tap to
  enter), joins by invite code, creates leagues, and holds account settings (display
  name, change password, sign out). The device remembers the last league
  (`cfb-pickem:pool:last`, localStorage/AsyncStorage); a lone league auto-enters; the
  header "Leagues" button returns to the dashboard. League switching remounts the app
  (`key={poolId}`).
- Code: `web/src/pool/` — `types.ts` (model), `store.ts` (**PoolStore interface = the
  Supabase seam**; LocalPoolStore/localStorage for now), `scoring.ts` (pure ATS
  grading/leaderboards), `kalshi.ts` (cover odds). UI: `PoolSetup`, `Dashboard`,
  `SlateBuilder`, `PickSheet`, `AtsGameCard`, `ScoreboardTab`, `StandingsTab`.
- Spreads are stored home-POV (negative = home favored). Grading: home covers iff
  `homeScore + homeSpread > awayScore`.
- **Kalshi cover odds** (public API, no auth): series `KXNCAAFSPREAD`, one event per game
  (`-YYMONDD<TEAMS>` in ET), one market per rung. The real line is `floor_strike`, never
  the ticker digits. P(cover) = mid of `yes_bid_dollars`/`yes_ask_dollars`; reject
  one-sided or >30¢-wide books. Kalshi has no CORS → `/kalshi` path is proxied in
  `web/vite.config.ts` (dev); production needs a small proxy (Supabase Edge Function).
- Live scores: `web/src/live.ts` polls ESPN 20s live / 2min idle (monte-site cadence);
  `results.ts` now also parses period/clock/possession/down-distance/lastPlay and ESPN's
  pregame odds block (used to prefill commissioner spreads).

## Hosting

Production site: **https://saturdaysweats.com** (custom domain; the same Render
static site also answers on its default host **https://pattersonpickem.onrender.com**).
Always give members the custom domain — the two hostnames are **separate browser
origins**, so an installed PWA, its service worker and its localStorage do NOT
transfer between them. Render static site watching
`main` on github.com/cmpeavlerjr72/cfbpickem (root dir `web`, NODE_VERSION=22). Pushing to
main auto-deploys. `web/.env.production` (committed — public client config only) supplies
the Supabase URL/anon key to the production build.

### PWA — the website installs as "Saturday Sweats" (2026-08-28)

The web app is installable to a phone home screen — THE distribution path, full
stop, since the native app was abandoned (2026-08-29). `public/manifest.webmanifest` (name "Saturday
Sweats", home-screen label "Sat Sweats" — iOS truncates past ~12 chars),
`src/sw.ts` (the service worker) and `src/pwa.ts` (registration) are the whole of
it; `components/InstallPrompt.tsx` is the in-app "Install app" bar, which shows a
Share-sheet guide on iOS because WebKit has no install API.

- **The service worker is a SELF-DESTROYING kill switch** (`selfDestroying:
  true` in `web/vite.config.ts`, 2026-08-28): the shipped `sw.js` only
  unregisters any existing worker and reloads its clients. The caching worker
  it replaced (src/sw.ts, kept in-tree for reference) stranded the owner's
  phone fully blank twice in one evening on the sibling monte_site app —
  registration alive with broken state across rapid deploys, incognito always
  fine — and league members can't be asked to dig through site settings.
  Installability and the manifest are unaffected; the app simply runs as an
  online site (the worker only ever cached the shell — live picks/scores were
  always network). Do NOT remove `selfDestroying` except alongside a reviewed
  worker redesign that answers the stranding mode.
- src/sw.ts's old rule stands if a worker ever returns: shell only, never
  `setDefaultHandler`, never runtime caching — a cached pick sheet or a cached
  score is a data bug, not a speed win.
- **`InstallPrompt` is mounted ONCE in `Root.tsx`**, above every screen — never
  per-page. Mounted per-page it only appeared wherever it had been added (the
  user found it on Leagues and nowhere else), and two instances would race the
  same single-use install event.
- **Reading the instructions is never a dismissal.** Closing the iOS/Android
  guide (X, tap-outside, backgrounding) records nothing — opening it is the
  strongest install-intent signal there is, and treating it as "no thanks" is
  what made the banner vanish on the user's iPhone. Only the X **on the
  banner** hides it, and that is a **7-day snooze**
  (`cfb-pickem:install:snoozeUntil`, try/catch'd), never permanent; a declined
  Chromium OS dialog gets the same 7 days. The old permanent
  `:install:dismissed` flag is deleted on sight.
- iOS cannot tell whether the app is already installed from a Safari tab
  (`getInstalledRelatedApps` is Chromium-only), so an installed iOS member may
  still see the banner while browsing. The overlay says "Already added it?
  You're all set" and we leave it there — do not get clever.
- **Android fallback:** Chrome suppresses `beforeinstallprompt` after an install
  or a dismissal, so "no event" ≠ "cannot install". On Android with no event
  after a 3s grace period the button still shows and opens manual ⋮ →
  "Add to Home screen" instructions. `navigator.getInstalledRelatedApps()`
  (needs `related_applications` in the manifest, which lists itself) hides it
  when the WebAPK really is installed; where that API is missing we show the
  button, since instructions to an installed user beat invisibility to an
  uninstalled one.
- **`beforeinstallprompt` is captured at MODULE LOAD in `src/pwa.ts`, never in a
  component effect** (regression fixed 2026-08-28 after an Android test): Chrome
  fires it before React mounts, so a late listener both misses the stash *and*
  fails to `preventDefault()`, letting Chrome's own install popup take over.
  `main.tsx` imports `./pwa` first for the same reason. The listener stays
  registered — Chrome re-fires after a decline.
- Everything in the manifest is origin-relative (`start_url`/`scope`/icon `src`),
  so the same build installs correctly on either hostname.
- Icons are committed; regenerate with `node scripts/make-pwa-icons.mjs`
  (headless Edge screenshot of vector source — no native image dependency).
- Render serves `manifest.webmanifest` as `binary/octet-stream` (its static
  sites have no `_headers` file; MIME/header overrides are dashboard-only).
  Browsers parse it anyway — verified with `Page.getAppManifest`, zero errors —
  so this is left alone rather than converted to a render.yaml blueprint.
- Deliberate parity exception: no mobile counterpart. `mobile/` IS a native app,
  so "add to home screen" has no meaning there.

## Supabase (backend for the pool)

- Project ref `nczxyombguocejgurwop` (region **us-west-2**). Client creds in
  `web/.env.local` (`VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`, git-ignored).
  Without that file the app falls back to LocalPoolStore (offline single-browser mode).
- Schema in `supabase/migrations/`: profiles, pools (+invite codes), pool_members,
  games (the live schedule — kickoffs for lock enforcement, refreshed hourly), slates, entries. RLS: players write their own
  entry, commissioners can also write any member's entry in their pool; opponents' picks
  come via the `week_entries` RPC which reveals each pick only once ITS game has kicked
  (commissioners always see everything); the `enforce_pick_locks` trigger rejects
  changes to picks whose game has kicked (tiebreaker: the tiebreaker game) except
  commissioner writes to others' entries; pools are created/joined
  via `create_pool`/`join_pool` RPCs.
- **Commissioner roster + dues (2026-08-28, migration `20260828180000_league_dues.sql`):**
  `pool_members` gained `dues_paid` (+ `dues_updated_at` / `dues_updated_by`, stamped by
  the `stamp_dues_update` trigger — never by the client). Writes are double-gated: an RLS
  update policy scoped to `is_pool_commissioner(pool_id)` for WHICH ROWS, and a
  **column-level grant** (`grant update (dues_paid)`) for WHICH COLUMNS — so a future
  client-writable column on this table needs its own `grant update (…)`.
  **Member emails are PII and live in `auth.users`**; the single path by which one
  reaches a client is the `league_roster(pool)` SECURITY DEFINER RPC, which *raises* for
  anyone who isn't that league's commissioner (no filtered-list fallback, no view over
  `auth.users`). Never log, copy or export them elsewhere. Dues status itself follows the
  table's existing "members see fellow members" SELECT policy, so a member can see their
  own. UI: the commissioner tab's **Members & dues** toggle (`components/MembersTab.tsx`,
  reached from the Slate tab so the phone header keeps four tabs). Verify end-to-end with
  `cd web && node scripts/verify-dues-rls.mjs` — anon-key only, signs up two throwaway
  accounts, asserts both roles, then deletes them via `delete_account()`.
  **Deliberate parity exception:** web only, on the user's instruction to leave `mobile/`
  untouched this session; the mobile port is the roster screen + the same two store
  methods when it's wanted.
- **Account deletion (Apple 5.1.1(v)):** the `delete_account()` RPC (called straight from
  `Dashboard.tsx` on both platforms, like the display-name/password updates) deletes the
  caller's leagues where they're the only member, promotes the longest-standing member
  (earliest `joined_at`) when the sole commissioner leaves, re-stamps `pools.created_by`
  onto a surviving member, then deletes the `auth.users` row so profiles → memberships →
  entries cascade away. One atomic function.
- **Pushing migrations:** the direct db host is IPv6-only and unreachable from this box —
  use the pooler:
  `npx supabase db push --db-url "postgresql://postgres.nczxyombguocejgurwop:<DB_PASSWORD>@aws-0-us-west-2.pooler.supabase.com:5432/postgres"`
- **The schedule refreshes itself hourly (2026-10-01, after the 09-26 and 09-30
  midnight-lock incidents):** pg_cron `refresh-games-hourly` (:37) → Edge Function
  `supabase/functions/refresh-games` re-reads ESPN for every week with a game in
  [now − 1d, now + 16d] and upserts `public.games` (kickoff, `time_tbd`, full game
  JSON in `data`, `refreshed_at`). **`public.games` is the schedule source of truth**
  — `enforce_pick_locks` / `pick_lock_at()` / `week_entries` read it, and signed-in
  clients overlay its rows newer than the bundle's `fetchedAt` onto `games.json`
  (`web/src/schedule.ts`, on load + every ~15 min while visible). Invariants: an
  existing row never changes season/season_type/week (Week 0 split); a row whose
  stored kickoff has passed keeps its kickoff (its picks locked and revealed — moving
  it would re-open them); a failed/empty ESPN week is skipped, never deleted. The
  response reports per-week detail — read it when debugging, never assume.
- **TBD kickoffs = noon ET + `timeTbd`.** ESPN gives unannounced kickoffs a
  midnight-ET placeholder (`T04:00Z` EDT / `T05:00Z` EST) with
  `competitions[0].timeValid === false`. Every path (`data/normalize-game.mjs`, its
  TS copy in `refresh-games/normalize.ts` — `node data/check-normalize.mjs` asserts
  they agree) stores 12:00 PM ET of that day instead and sets `timeTbd`; the UI shows
  "TBD". Noon is exactly the `saturday_noon` lock and a safe early lock under
  `kickoff`, so the lock SQL needs nothing special. Never store the raw placeholder.
- The manual chain is now only a fallback / bundle refresh (offline first paint,
  LocalPoolStore, far-future weeks): `node data/fetch-games.mjs 2026` →
  `sync-to-apps.mjs` → `generate-games-migration.mjs` (writes the same columns and
  the same locked-kickoff guard as the function) → `supabase db push` (owner's DB
  password) → commit + push main. Deploy the function with
  `npx supabase functions deploy refresh-games`.
- Auth = email + password (`AuthGate.tsx`), with a reset-email recovery flow
  (`resetPasswordForEmail` → `PASSWORD_RECOVERY` event → set-new-password form). Accounts
  from the old magic-link era have no password — they use "Forgot password?" to set one.
  Auth redirect URLs live in `supabase/config.toml` [auth] — add new URLs there and
  `supabase config push`. Free-tier built-in SMTP is heavily rate-limited (~2-4
  emails/hour), but only signup confirmations/resets send email now.
- Edge Function `supabase/functions/kalshi` proxies Kalshi for production
  (verify_jwt=false in config.toml); deploy with `npx supabase functions deploy kalshi`
  (needs `supabase login` + `supabase link`, which require the user's browser).

Shared concepts to keep in sync manually (no shared package yet):
- `Game` / `Team` / `SeasonData` types: `web/src/types.ts` and `mobile/types.ts`
- The pool layer: `web/src/pool/*` ↔ `mobile/pool/*` (types, scoring, spreads, store,
  kalshi — mobile hits Kalshi directly, no CORS on native; web needs the proxy)
- The results engine (`web/src/results.ts` / `mobile/results.ts`): live-score fetch from
  ESPN (`dates=<year>` param — `year=` is silently ignored!), finals cache
  (`cfb-pickem:results:<season>:<seasonType>:<week>`), lock-at-kickoff, pick grading;
  plus the adaptive poller `live.ts` (document.hidden on web ↔ AppState on mobile)
- Components: `AuthGate`, `AtsGameCard`, `PickSheet`, `ScoreboardTab`, `StandingsTab`
  (RN versions mirror the web ones; only storage/styling primitives differ)

## Data

- Fetch/refresh the season schedule: `node data/fetch-games.mjs 2026`
  (pulls every FBS game from ESPN's public scoreboard API into `data/games-2026.json`)
- **Week 0 split (2026-08-15):** ESPN merges the late-August "Week 0" weekend into its
  week 1. `data/split-week-zero.mjs` (applied automatically by fetch-games, runnable
  standalone on an existing data file) carves those games out into a real Week 0 —
  required because picks lock at a week's FIRST kickoff, and merged weeks would lock
  Labor Day picks in August. Split weeks carry `espnWeek` (both halves = 1), which is
  what `results.ts` and the `lock-spreads` Edge Function must use for ESPN API calls —
  ESPN has no week 0. Week 0 is the pool's designated TEST week.
- `generate-games-migration.mjs` always writes a NEW timestamped migration (never
  overwrites — pushed migrations are version-recorded and edits would silently not
  re-apply).
- Sync data into both apps: `node data/sync-to-apps.mjs 2026`
  (writes minified copies to `web/src/data/games.json` and `mobile/assets/games.json`)
- After refetching data, always re-run the sync (the mobile copy it also writes is vestigial since the native app was abandoned).

## App Store / Play submission (mobile) — MOOT: native app abandoned 2026-08-29

Everything lives in `mobile/store/`: `SUBMISSION.md` is the step-by-step checklist (EAS
commands, known risks, and the current iOS resubmission steps after the Aug 20 4.2
rejection), `LISTINGS.md` has the store copy, `web/public/privacy.html` is the hosted
privacy policy (mobile's `store/privacy-policy.html` is just a pointer to it, not a
duplicate), and `screenshots/` holds generated store assets. The app being submitted is
the full pool app — accounts, multi-league dashboard, commissioner tools — not an
account-free v1; a demo league (`data/seed-demo-league.mjs`) is seeded for App Review.
Post-approval JS changes ship OTA via `eas update` without store review.

## Running

- Web: `cd web && npm run dev`
- Mobile: `cd mobile && npx expo start` (scan QR with Expo Go, or press `a`/`w` for Android emulator/web)
- Mobile quick preview in a browser: `cd mobile && npm run web` (react-native-web is installed)
