---
title: Branch preview on GitHub Pages before merge
owner: rasmus (Claude Code)
branch: claude/nice-gates-rbxjmr
status: done
write_set:
  - .github/workflows/deploy.yml
  - .github/workflows/preview.yml
  - astro.config.mjs
  - scripts/build-with-preview.sh
  - src/lib/preview.ts
  - src/lib/zen.ts
  - docs/preview.md
  - docs/README.md
  - docs/plans/TODO.md
verify: npx astro check ; npm test ; npm run build ; local two-build run (main + preview) served together, Playwright pass
opened: 2026-12-18
---

# Goal

The user wants to click around in unmerged work before it goes live (also on
the backlog: "Ship to a demo/preview page before merging to GitHub Pages").

Result: `https://rassa328.github.io/danishproject/preview/` shows the newest
unmerged branch. The live site at `/danishproject/` is unchanged.

`src/lib/storage.ts`, `src/lib/sync.ts`, `src/lib/sync-boot.ts`,
`src/components/SiteHead.astro` and `src/lib/supabase-remote.test.ts` are
edited under the claim of `cloud-sync-login.md` (same owner, same branch).

# How

GitHub Pages serves one site per repo, so the preview is a second build of the
same code placed in a subfolder of the one Pages artifact.

1. `deploy.yml` (runs on `main` only, as today): its build command is now
   `scripts/build-with-preview.sh`. After the normal build the script picks
   the preview branch, builds it with base `/danishproject/preview` and
   copies the result to `dist/preview/`. If nothing is unmerged, or the
   preview build fails, a small stub page says so. The live build never
   depends on the preview build succeeding. The publishing step
   (`withastro/action`, then `actions/deploy-pages`) is the same as before.
2. Which branch: the one named in `preview_ref`, else the unmerged branch
   with the newest commit.
3. `preview.yml` (runs on every push to a branch other than `main`): asks
   `deploy.yml` to run on `main` with the pushed branch as `preview_ref`. The
   deploy itself always runs from `main`, so it works whatever the Pages
   environment's branch rule is.
4. Build job gets a read-only token; only the deploy job may write to Pages.

# In the site

- `astro.config.mjs`: `base` and the `/skriv` redirect read `SITE_BASE`
  (default `/danishproject`). No sitemap in a preview build.
- `src/lib/preview.ts`: `IS_PREVIEW` and `STORAGE_PREFIX`. The preview lives
  on the same origin as the live site, so it would share localStorage. Every
  storage key gets the prefix `preview:` in a preview build, so the preview
  can never touch real progress. The theme choice stays shared.
- `SiteHead.astro`: `noindex` and a small fixed label naming the branch and
  commit, only in a preview build.

# Limits

- The preview starts with empty progress (own storage). A backup export from
  the live site can be imported if wanted.
- It needs one merge to `main` before it works at all, because the deploy
  workflow runs from `main`.
- The workflows cannot be run from this session. The build steps are verified
  locally with the same commands; the GitHub side is verified after merge.

# Result (2026-12-18)

Built and pushed. Verified locally with the same script the workflow runs:
live site and preview built into one `dist/`, served together, 20 Playwright
checks passed (links stay inside the preview, own storage keys, live progress
untouched in both directions, audio from the preview folder, label and
noindex only in the preview). The three fallbacks (switched off, missing
branch, branch that cannot be built) each publish a stub page and leave the
live build intact.

On GitHub: `preview.yml` ran on this branch. Its token had `Actions: write`
and the request reached the dispatch API, which answered "Unexpected inputs
provided: preview_ref" because `main` still has the old `deploy.yml`. That is
the expected state before the first merge.

Not verified, possible only after a merge to `main`: the `build-cmd` input of
`withastro/action` in a real run, and a Pages deploy from a run started by
`preview.yml`.
