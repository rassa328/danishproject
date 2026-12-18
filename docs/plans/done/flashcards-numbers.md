---
title: Number dictation moves into flashcards, /tal is removed
owner: rasmus (Claude Code)
branch: claude/nice-gates-rbxjmr
status: done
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
  - src/lib/drill-modes.ts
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
- Entry point: "Sifferdiktat" in the deck picker, at the top level right
  under "Att repetera (alla)" (below the long praksis list nobody would find
  it). Picking it swaps the mode row and the card for the number drill. It is remembered like any other deck pick, and `?group=tal` opens it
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

# Result (2026-12-18)

Done as planned. 408 unit tests pass, typecheck and build are green
(24 pages, `/tal` is now a redirect page). An 18-step Playwright pass covered:
card sessions do not download the drill, the picker entry, a round with real
clips, no SRS records written, the pick surviving a reload, going back to a
card deck, the old `/tal` address, a 390 px phone width, and Zen untouched.

The drill's stylesheet (6.5 kB) is linked from the flashcards page up front;
its code (about 30 kB plus the clip list) loads only when the entry is picked.
