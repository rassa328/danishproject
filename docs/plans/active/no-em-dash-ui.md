---
title: Remove em dashes from the site interface
owner: rasmus (Claude Code)
branch: claude/nice-gates-rbxjmr
status: active
write_set:
  - src/components/DrillEngine.svelte
  - src/components/FlashcardReviewer.svelte
  - src/components/MinimalPairDrill.svelte
  - src/components/MinimalPairs.svelte
  - src/components/SpeakButton.svelte
  - src/components/StodCard.svelte
  - src/lib/vocab.ts
  - src/lib/word-audio.ts
  - src/pages/404.astro
  - src/pages/index.astro
verify: npx astro check ; npm test ; npm run build ; no U+2014 in dist/_astro/*.js or in built HTML outside lesson prose and word-list data
opened: 2026-12-17
---

# Goal

The user set a rule on 2026-12-17 (AGENTS.md, "Writing"): no em dash, ever.
Their priority is the interface: nav, home page, flashcards, Zen, drills,
ordlista page chrome, lesson page chrome, 404, footer, tooltips, labels and
meta descriptions. Lesson prose and word-list data matter less and are out of
scope here.

# Scope

- In: every user-visible string in `src/lib/strings.ts` and in the components
  and pages above (66 occurrences at the start, 41 of them in `strings.ts`).
  `strings.ts` is edited under the claim of `cloud-sync-login.md` (same owner,
  same branch), so it is not repeated in this write set.
- Out: lesson prose under `src/content/lessons/`, the deck CSVs, audio, code
  comments, tests' own comments, docs and old plans.
- Danish text that has a recorded clip is never changed (its clip is keyed by
  the text).

# How

Rewrite each sentence with a comma, colon, full stop or parentheses. No
substitute dash. Keep meaning and tone; change nothing else. Where a lone em
dash is used as an "empty value" placeholder, pick a neutral replacement that
fits the spot. Tests that assert changed copy are updated to match.

# Done when

`npm run build` output has no U+2014 in any JS chunk, and none in the built
HTML outside lesson prose and word-list data; tests and typecheck are green.
