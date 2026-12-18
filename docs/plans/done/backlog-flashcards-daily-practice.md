---
title: Backlog sweep, flashcard small fixes and removing Daglig praktik
owner: rasmus (Claude Code)
branch: claude/nice-gates-rbxjmr
status: done
write_set:
  - src/components/FlashcardReviewer.svelte
  - src/components/DailyMission.svelte
  - src/components/InputLog.svelte
  - docs/plans/TODO.md
verify: npx astro check ; npm test ; npm run build ; Playwright pass over the flashcards done screen and the listen reveal
opened: 2026-12-18
---

# Goal

The user asked on 2026-12-18 to work through the open backlog in
`docs/plans/TODO.md` while the database setup waits, and to remove the
"Daglig praktik" block.

`src/lib/strings.ts`, `src/lib/storage.ts` and `src/lib/storage.test.ts` are
edited under the claim of `cloud-sync-login.md` (same owner, same branch), so
they are not repeated in this write set.

# Flashcards

1. Done screen: show "Repetera förfallna" only when a scheduled restart would
   serve at least one card. Today it is always shown and leads straight to the
   "nothing due" card.
2. Reword the done-screen link "Läs en lektion →" to "Gå till lektionerna →"
   (the user: "man läser inte en lektion").
3. Explain the grades in the caption under a revealed card: Igen brings the
   card back soon, Svårt / Medel / Lätt let it rest longer. The digits are
   already printed on the buttons, so the caption no longer names the keys.
4. Listen and listen-sentence: hide the prompt's replay controls once the
   answer is revealed. The revealed card has its own play button.

# Daglig praktik

`DailyMission.svelte` and `InputLog.svelte` are mounted on no page. Remove
both components, the `UI.practice` strings and the `Store` methods only they
use (`isMissionDone`, `setMissionDone`, `getInputLog`, `addInputEntry`,
`removeInputEntry`) with their tests.

Saved data is not touched: `missionLog` and `inputLog` stay as optional legacy
fields on the root, so an existing blob or backup passes through unchanged and
sync keeps treating them as device-only. No schema bump.

# TODO.md

Tick what is already solved on `main` (the 🔥 in the streak line, the ghost
letters, Enter in the revealed phase, which was later decided as "Enter grades
the default") and what this plan solves.

# Wording

The user picks final wording for items 2 and 3. The texts here are a first
version, flagged in the hand-over.

# Result (2026-12-18)

All four flashcard items and the removal are in. 392 unit tests pass (three
tests of the removed store methods were replaced by one that proves legacy
`missionLog` / `inputLog` data survives a write and a backup round trip),
typecheck and build are green, and a 12-step Playwright pass over the done
screen, the caption and the listen reveal passed.
