---
title: Number dictation moves into flashcards, /tal is removed
owner: rasmus (Claude Code)
branch: claude/nice-gates-rbxjmr
status: active
write_set:
  - src/components/FlashcardReviewer.svelte
  - src/components/DrillEngine.svelte
  - src/components/Nav.astro
  - src/pages/flashcards.astro
  - src/pages/tal.astro
  - src/lib/deck-groups.ts
  - src/lib/deck-groups.test.ts
  - src/lib/danish-numbers.ts
  - src/lib/number-audio.ts
  - astro.config.mjs
  - docs/plans/TODO.md
verify: npx astro check ; npm test ; npm run build ; Playwright pass (pick the numbers entry, run a round, old /tal address lands in it, card decks unaffected)
opened: 2026-12-18
---

# Goal

Backlog item "Fold the number-dictation logic into flashcards and remove
`/tal`" (decided 2026-07-11, plan was pending). The user asked on 2026-12-18
to do it.

`/tal` is already out of the navigation and no page links to it. Its drill
becomes one more thing to pick on the flashcards page, and the standalone
page goes away.

`src/lib/strings.ts` is edited under the claim of `cloud-sync-login.md` (same
owner, same branch).

# Decisions on the open questions

- Numbers stay an ungraded practice mode, exactly as on `/tal`. They do not
  become FSRS cards: that would need card ids, levels as decks and a sync
  format for numbers, which nobody has asked for. The drill and its real
  recordings are reused unchanged.
- Entry point: a last entry in the deck picker, "Sifferdiktat", under its own
  heading "Tal". Picking it swaps the mode row and the card for the number
  drill. It is remembered like any other deck pick, and `?group=tal` opens it
  directly.
- Old address: `/tal` redirects to `/flashcards/?group=tal`.
- The drill component and the number clip list are loaded only when the entry
  is picked, so the flashcards page does not get heavier for card sessions.
- Zen keeps its own numbers source. `/skriv` is already a redirect.

# Steps

1. `deck-groups.ts`: a `numbers` match kind (matches no card) and an exported
   `NUMBERS_GROUP`. Not part of `buildStudyGroups`, so Zen's set picker does
   not get it.
2. `flashcards.astro`: append `NUMBERS_GROUP` to the groups.
3. `FlashcardReviewer.svelte`: when the selected group is the numbers group,
   render the lazily imported `DrillEngine kind="numbers"` in place of the
   mode row and the card; `start()` builds no card queue then.
4. Delete `tal.astro`, add the redirect, drop the strings only it used, fix
   comments that still call `/tal` a page.
5. Tick the item in `TODO.md`.
