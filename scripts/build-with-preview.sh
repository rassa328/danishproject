#!/usr/bin/env bash
# Build the live site into dist/, then a preview of unmerged work into
# dist/preview/ (see docs/preview.md).
#
# Run by .github/workflows/deploy.yml from a checkout of main. Safe to run
# locally: it writes only dist/ and a temporary git worktree.
#
# A failing preview never fails the script. The live build always decides the
# exit code; the preview folder then holds a short page saying what happened.
#
# Environment:
#   PREVIEW_REF   Branch to preview. Empty: the unmerged branch with the
#                 newest commit. "none": no preview.
#   PREVIEW_MAIN  Branch the live site is built from. Default: main.
set -euo pipefail

LIVE_BASE="/danishproject"
PREVIEW_BASE="$LIVE_BASE/preview"

# ---- child mode: build one commit as the preview (may fail) -----------------
if [ "${1:-}" = "--preview" ]; then
  ref="$2"
  commit="$3"
  src="$(mktemp -d)"
  trap 'git worktree remove --force "$src" >/dev/null 2>&1 || rm -rf "$src"' EXIT
  git worktree add --quiet --detach "$src" "$commit"
  (
    cd "$src"
    npm ci --no-audit --no-fund
    # SITE_BASE is read by astro.config.mjs. The --base flag says the same
    # thing and also covers a branch whose config predates SITE_BASE.
    SITE_BASE="$PREVIEW_BASE" \
      PUBLIC_PREVIEW=1 \
      PUBLIC_PREVIEW_REF="$ref" \
      PUBLIC_PREVIEW_SHA="${commit:0:7}" \
      npm run build -- --base "$PREVIEW_BASE"
  )
  rm -rf dist/preview
  cp -R "$src/dist" dist/preview
  exit 0
fi

# ---- live site ---------------------------------------------------------------
npm run build

# ---- preview -----------------------------------------------------------------
main="${PREVIEW_MAIN:-main}"
ref="${PREVIEW_REF:-}"

# Only letters, digits and ./_- reach the stub page.
clean() { printf '%s' "$1" | tr -cd 'A-Za-z0-9._/-'; }

stub() { # $1 = one sentence of HTML
  rm -rf dist/preview
  mkdir -p dist/preview
  cat > dist/preview/index.html <<EOF
<!doctype html>
<html lang="sv">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Förhandsvisning</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:20vh auto;padding:0 1.5rem;color:#222;background:#fafafa}
a{color:inherit}
</style>
</head>
<body>
<h1>Förhandsvisning</h1>
<p>$1</p>
<p><a href="$LIVE_BASE/">Till den riktiga sidan</a></p>
</body>
</html>
EOF
}

report() { # one line to the log and to the run summary on GitHub
  echo "preview: $1"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "Preview: $1" >> "$GITHUB_STEP_SUMMARY"; fi
}

# The unmerged branch with the newest commit, or nothing.
pick_ref() {
  local refs full name
  mapfile -t refs < <(git for-each-ref --sort=-committerdate --format='%(refname)' refs/remotes/origin)
  for full in "${refs[@]}"; do
    name="${full#refs/remotes/origin/}"
    case "$name" in "$main" | HEAD) continue ;; esac
    if [ "$(git rev-list --count "origin/$main..$full")" -gt 0 ]; then
      printf '%s' "$name"
      return 0
    fi
  done
}

if [ "$ref" = "none" ]; then
  stub "Förhandsvisningen är avstängd för den här publiceringen."
  report "switched off (PREVIEW_REF=none)"
  exit 0
fi

git fetch --quiet --no-tags --prune origin '+refs/heads/*:refs/remotes/origin/*' ||
  echo "preview: could not fetch branches, using what is already here"

if [ -z "$ref" ]; then ref="$(pick_ref)"; fi

if [ -z "$ref" ]; then
  stub "Det finns ingen förhandsvisning just nu. Allt arbete är sammanslaget med huvudgrenen."
  report "nothing unmerged"
  exit 0
fi

commit="$(git rev-parse --verify --quiet "origin/$ref^{commit}" ||
  git rev-parse --verify --quiet "$ref^{commit}" || true)"
shown="$(clean "$ref")"

if [ -z "$commit" ]; then
  stub "Grenen <code>$shown</code> finns inte, så det finns inget att förhandsvisa."
  report "branch '$shown' not found"
  exit 0
fi

if "$0" --preview "$ref" "$commit"; then
  report "$shown at ${commit:0:7}"
else
  stub "Förhandsvisningen av grenen <code>$shown</code> (${commit:0:7}) kunde inte byggas. Felet står i loggen under Actions på GitHub. Den riktiga sidan påverkas inte."
  report "build of '$shown' at ${commit:0:7} FAILED, stub page published instead"
fi
