---
title: Login + cloud save of progress (Supabase, Google sign-in)
owner: rasmus (Claude Code)
branch: claude/nice-gates-rbxjmr
status: active
write_set:
  - src/lib/storage.ts
  - src/lib/storage.test.ts
  - src/lib/sync-merge.ts
  - src/lib/sync-merge.test.ts
  - src/lib/sync.ts
  - src/lib/sync.test.ts
  - src/lib/sync-config.ts
  - src/lib/supabase-remote.ts
  - src/lib/sync-boot.ts
  - src/lib/supabase-remote.test.ts
  - src/env.d.ts
  - src/lib/strings.ts
  - src/components/Account.svelte
  - src/components/SiteHead.astro
  - src/layouts/BaseLayout.astro
  - src/pages/konto.astro
  - supabase/
  - docs/decisions/ADR-004-cloud-sync-mirror.md
  - docs/decisions/README.md
  - package.json
  - package-lock.json
verify: npx astro check ; npm test ; npm run build ; manual two-browser login checklist on the deployed site (see Verify)
opened: 2026-12-17
---

# Goal

Optional login. When logged in, progress is saved to a cloud database and
follows the learner between devices. Without login the site behaves exactly as
today.

**Status 2026-12-17: steps 1–7 are built, tested and pushed.** The feature is
switched off (empty `sync-config.ts`) until the user has done step 8, the
manual setup. The plan stays active until the live checklist in Verify passes.

# Decisions already made (user, 2026-12-17)

- **Supabase** (auth + Postgres + row-level security), called straight from the
  browser. The site stays a static Astro build on GitHub Pages. Free plan.
- **Google sign-in only.** No magic links, no passwords: nothing sends email,
  and every account needs a real Google account.
- **localStorage stays the primary store.** The database is a mirror of it.
  ADR-003 (single SRS store) stands; record this as ADR-004.
- **Size limit on the stored row**, so one account cannot fill the database.

# Not in v1

- `missionLog` / `inputLog` (the "Daglig praktik" block is slated for redesign
  in `docs/plans/TODO.md`, and `DailyMission` / `InputLog` are not mounted on
  any page today; deletions would need tombstones). Kept local, **not
  uploaded**.
- Imported decks (`dansk4svensk:decks:v1`; no import UI is live today), Zen
  prefs, `dfs-theme`, `activeDeck`.
- Other login providers, realtime push between open tabs, per-record tables.

# Database (draft — goes in `supabase/schema.sql`)

One row per user. Check against current Supabase docs before running.

```sql
create table public.progress (
  user_id    uuid primary key default auth.uid()
             references auth.users (id) on delete cascade,
  data       jsonb not null,
  rev        integer not null default 1,
  updated_at timestamptz not null default now(),
  constraint progress_size check (octet_length(data::text) <= 6000000)
);

alter table public.progress enable row level security;

create policy "read own"   on public.progress for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "insert own" on public.progress for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy "update own" on public.progress for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create function public.touch_progress() returns trigger
language plpgsql as $$ begin new.updated_at = now(); return new; end $$;
create trigger progress_touch before update on public.progress
  for each row execute function public.touch_progress();

-- "Delete my account": removes the auth user; the row goes with it (cascade).
create function public.delete_my_account() returns void
language sql security definer set search_path = '' as $$
  delete from auth.users where id = (select auth.uid());
$$;
revoke execute on function public.delete_my_account() from public, anon;
grant  execute on function public.delete_my_account() to authenticated;
```

Size math: ~5 200 cards in the decks, ~230 bytes per SRS record. 1 000 started
cards in two directions is about 0.5 MB. localStorage itself tops out around
5 MB, so the 6 MB limit never hits a real user. (An earlier chat estimate of
"500 kB" was too low.)

# What syncs, and how two copies merge

Pure function `mergeRoots(local, remote)` in `src/lib/sync-merge.ts`.

| Field | Rule |
|-------|------|
| `srs[vocabId::direction]` | later `last_review` wins (null = oldest); tie → higher `reps`; tie → the copy without `suspended` (`resumeAllSuspended` is the only edit that is not a review) |
| `lessonsCompleted[slug]` | union, earliest timestamp |
| `streak` | later `lastReviewIso` wins; tie → higher `current` |
| `newLog` | later `day` wins; same day → higher `count` |
| `onboarded` | true if either |
| `firstRunAt` | earliest non-null |
| `settings` | whole object from the side with the later `settingsUpdatedAt` (new optional field, stamped in `setSettings`; missing = 0) |
| `missionLog`, `inputLog`, `activeDeck` | local value kept; never uploaded |

Required properties (unit-tested): `merge(a, a) = a`; `merge(merge(a, b), b) =
merge(a, b)`; result is the same whichever side is "local" for all synced
fields — **including ties** (every rule needs a deterministic, symmetric
tie-break; e.g. two devices whose settings both predate `settingsUpdatedAt`).
Without that, two devices each keep their own value and push back and forth
forever. Comparison of two copies is structural, never by JSON string: the
database's `jsonb` column reorders keys.

Schema guard: an older remote blob goes through the existing `migrate` ladder;
a remote blob with a **newer** `schemaVersion` than this build is neither
merged nor overwritten (sync stops, page says to reload).

# Sync flow (`src/lib/sync.ts`)

Written against a small `Remote` interface (`head()`, `pull()`, `push(data,
expectedRev)`) so everything is unit-tested with a fake; only
`supabase-remote.ts` imports the SDK.

1. First run on a page: `head()` → remote `rev` (tiny request). Same as last
   synced `rev` and nothing dirty locally → done. Otherwise `pull()` and keep
   the result in memory for the rest of the page's life.
2. Merge the in-memory remote copy into local (read → merge → write is one
   synchronous step); write localStorage if local changed.
3. Merged result has anything the remote copy lacks → `push` with
   `rev = expected` filter (optimistic lock). Zero rows updated = another
   device got there first → `pull()` again and repeat from 2, max 3 tries.
4. Save sync meta.

**A push is always `merge(local, remote at the expected rev)` — never local
alone.** Local can be missing data the remote has (another tab with a stale
copy can overwrite localStorage), and a plain upload would then delete it from
the cloud.

Runs: on every page load when logged in; 30 s after the last progress write
(debounced); on `visibilitychange → hidden` if dirty (best effort — the next
page load finishes it).

Local bookkeeping key `dansk4svensk:sync:v1`:
`{ active, lastUserId, lastRev, lastSyncedAt }`.

Account rules:

- First login on a device (no `lastUserId`): **merge** — progress made before
  logging in is adopted into the account.
- Login as a different user than `lastUserId`: stash the local blob to
  `dansk4svensk:srs:v1:pre-reset` (existing mechanism) and **replace** local
  with the account's data. One person's progress never merges into another's.
- Logout: stop syncing, `active = false`, keep `lastUserId`. Local progress
  stays on the device.
- Delete account: confirm → `rpc('delete_my_account')` → sign out. Local
  progress stays.

# Changes to `src/lib/storage.ts`

Small and additive, no schema bump:

- `settingsUpdatedAt?: number` on `SrsRoot`, stamped in `setSettings`.
- A dirty marker (`dansk4svensk:srs:dirty`, a changing token) written with
  every SRS save. Sync clears it only if the token is unchanged since it built
  the upload — so a grade made mid-push is not lost.
- `onSrsWrite(cb)` module-level listeners (drives the 30 s debounce).
- A module-level cache generation, bumped on every SRS save (and by sync
  after it writes merged data): every other `Store` instance on the page drops
  its cached root on next access. Eight islands each hold their own `Store`;
  without this a stale instance's next grade would overwrite the merged blob.
- Snapshot/apply entry points for sync (strip the not-synced fields on the way
  out, merge on the way in). Exact API is the implementer's call.

After a merge that changed local data, fire `dansk4svensk:synced` on `window`.
Nothing listens to it in v1: `ProgressSummary`, the island this was meant for,
is no longer mounted on any page. The visible "it worked" signal is the
"Senast synkad" line on `/konto`; every other island picks the new data up on
the next navigation (data is safe either way — see the cache generation above).

# UI

- New page `/konto` (`BaseLayout`, island `Account.svelte`):
  - Logged out: one paragraph on what login does, "Logga in med Google".
  - Logged in: e-mail, "Senast synkad …", "Synka nu", "Logga ut",
    "Radera konto och molndata".
  - Sync failure: one quiet line; progress is still on the device.
  - Privacy text on the same page: what is stored (Google e-mail + id,
    progress data), where (Supabase, EU region), how to delete it.
- Entry point: a "Konto" link in the `BaseLayout` footer. Not in the nav —
  `Nav.astro` notes the row is already at its limit at 320 px.
- All copy in `src/lib/strings.ts`, Swedish. **User approves the wording**
  (privacy text especially) before it ships.
- Boot script in `SiteHead.astro` (all layouts, including Zen): if
  `sync:v1.active`, dynamically import the sync runner. The Supabase client is
  ~220 kB minified, so logged-out visitors must never download it.
- `src/lib/sync-config.ts` holds the project URL and the **publishable** key as
  committed constants (both are public by design; same approach as the
  hardcoded `base`). Empty constants = feature off: no link, no network. This
  lets the code ship before the Supabase project exists, and `deploy.yml` needs
  no secrets. `PUBLIC_SUPABASE_URL` / `PUBLIC_SUPABASE_KEY` env vars override
  the constants for local testing only.
- `src/lib/sync-boot.ts` is the one module the boot script imports: it wires
  the Supabase adapter, the engine and the runner, and is what `Account.svelte`
  talks to.
- OAuth: PKCE flow, `redirectTo` = `https://rassa328.github.io/danishproject/konto/`
  — **with** the trailing slash, so GitHub Pages serves it directly instead of
  redirecting and risking the `?code=` parameter.

No audible Danish text is added, so the audio-generation procedure does not
apply.

# Steps

Steps 1–4 need no Supabase account.

1. ADR-004 (cloud is a mirror of the single store) + README entry.
2. `storage.ts` changes above + tests.
3. `sync-merge.ts` + tests (every table row, the three properties, schema guard).
4. `sync.ts` against a fake `Remote` + tests (flow, conflict retry, dirty
   token, the account rules).
5. `supabase/schema.sql`.
6. `npm i @supabase/supabase-js` (2.120.1 at time of writing);
   `sync-config.ts`; `supabase-remote.ts`.
7. Boot script, `Account.svelte`, `konto.astro`, strings, footer link.
8. User does the manual setup below and supplies URL + publishable key.
9. Deploy, run the manual checklist, move this plan to `done/`.

# Manual setup (user — cannot be done by an agent)

1. supabase.com → new project, **EU region** (Stockholm if offered), free plan.
2. SQL editor → run `supabase/schema.sql`.
3. Google Cloud console → OAuth consent screen (external, scopes: openid,
   email, profile; publishing status **In production**, otherwise only listed
   test users can log in) → OAuth client ID, type "Web application",
   authorised redirect URI `https://<project-ref>.supabase.co/auth/v1/callback`.
4. Supabase → Authentication → Providers → Google: paste client ID + secret.
   Turn the e-mail provider off.
5. Supabase → Authentication → URL configuration: site URL
   `https://rassa328.github.io/danishproject/`; add redirect URLs
   `https://rassa328.github.io/danishproject/konto/` and
   `http://localhost:4321/danishproject/konto/`.
6. Give the project URL and the publishable key (never the secret key) to
   whoever fills in `sync-config.ts`.

# Verify

- `npx astro check`, `npm test`, `npm run build` green.
- Logged out: no request to Supabase on any page, and the Supabase chunk is
  not loaded (network panel).
- Manual, deployed site, two browsers:
  1. Study a few cards logged out in browser A → log in → row appears in the
     Supabase table.
  2. Log in in browser B → same progress shows on the home page.
  3. Grade different cards in A and B → reload both → both have both.
  4. Offline in A, grade, go online, reload → B gets it.
  5. Log out in A → progress still there; A stops making requests.
  6. Log in to A with a second Google account → A shows that account's
     progress, not the first one's.
  7. Delete account → row and auth user gone; local progress intact.

# Risks and notes

- **Cloud agent sessions cannot reach `*.supabase.co`** under the default
  network policy. Live login cannot be tested from such a session unless the
  host is allowed; the unit tests cover the logic, the checklist above is the
  user's.
- Free-plan limits as understood on 2026-12-17, **not verified from this
  session**: 500 MB database, project paused after about a week without
  activity. A paused project only stops sync. Check the pricing page.
- Google's consent screen will name the `<project-ref>.supabase.co` domain,
  not the site. Cosmetic.
- Every pull downloads the whole blob (up to a few hundred kB for a heavy
  user); the `head()` check keeps that to "only when another device changed
  something". Fine for tens of users. If the site grows to hundreds of daily
  users, move to one row per SRS record with delta sync.
- There is no "reset progress" feature today. If one is added later it must
  replace the remote row, not merge with it, or the progress comes back.
