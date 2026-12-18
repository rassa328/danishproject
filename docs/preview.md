# Preview of unmerged work

Live site: <https://rassa328.github.io/danishproject/> (built from `main`).
Preview: <https://rassa328.github.io/danishproject/preview/> (built from a
branch that is not merged yet).

The preview is the same site, built a second time from another branch and
placed in a subfolder of the one GitHub Pages deployment. Nothing about the
live site changes.

## What it shows

- Push to any branch other than `main`: a few minutes later the preview shows
  that branch.
- Push or merge to `main`: the preview shows the unmerged branch with the
  newest commit. If everything is merged, the preview is a short page saying
  so.
- A small red label in the bottom left corner names the branch and commit.
- If the branch cannot be built, the preview is a short page saying so. The
  live site is published anyway.

## Own storage

The preview lives on the same address as the live site, so the browser would
give both the same saved data. A preview build therefore stores everything
under keys that start with `preview:` (`src/lib/preview.ts`). The preview has
its own progress, starts empty, and cannot change real progress. Only the
light or dark theme choice is shared.

## How it works

- `.github/workflows/preview.yml` runs on every push to a branch other than
  `main` and starts `deploy.yml` on `main` with the branch name as
  `preview_ref`.
- `.github/workflows/deploy.yml` always runs from `main`. Its build step runs
  `scripts/build-with-preview.sh`: live site into `dist/`, then the preview
  into `dist/preview/` with `SITE_BASE=/danishproject/preview` and
  `PUBLIC_PREVIEW=1`.
- Preview pages carry `noindex` and are left out of the sitemap.

## By hand

GitHub, Actions, "Deploy to GitHub Pages", "Run workflow", field
`preview_ref`:

- a branch name: preview that branch
- empty: the newest unmerged branch
- `none`: no preview this time

Locally, from the repo root:

```bash
PREVIEW_REF=my-branch bash scripts/build-with-preview.sh
```

```bash
npx astro preview
```

Then open `http://localhost:4321/danishproject/preview/`.

## Limits

- One preview at a time. The last push wins.
- The preview needs a `deploy.yml` on `main` that accepts `preview_ref`.
  Until then `preview.yml` only prints a notice.
- A branch must contain `preview.yml` to trigger a preview by itself. Older
  branches can be previewed by hand (above). A branch that predates
  `src/lib/preview.ts` still builds, but without its own storage and label.
- The build is published twice, so the deployment is about twice as large
  (about 85 MB per copy, mostly audio).
- Cloud sync, once switched on, needs the preview's own return address in
  Supabase (`.../danishproject/preview/konto/`) before login works there.
