---
title: Flashcards, fast flip mode (Vänd)
owner: rasmus (Claude Code)
branch: claude/nice-gates-rbxjmr
status: done
write_set:
  - src/components/FlashcardReviewer.svelte
  - src/components/FlashcardEmptyState.svelte
  - src/components/FlashcardSettings.svelte
  - src/components/SettingsPanel.svelte
  - src/lib/session.ts
  - src/lib/session.test.ts
  - src/lib/swipe.ts
  - src/lib/swipe.test.ts
  - src/lib/fc-settings.ts
  - src/lib/fc-settings.test.ts
verify: npx astro check ; npm test ; npm run build ; Playwright pass over the flip mode (keys, buttons, swipe, reduced motion, persistence)
opened: 2026-12-18
---

# Goal

Backlog item "Fast flip-review mode (game-like)", shape agreed 2026-07-11 in
`docs/plans/TODO.md`. The user asked on 2026-12-18 to build it.

A new review direction `flip` inside the existing reviewer: see the Swedish,
think or say the Danish, flip the card, answer yes or no. No typing.

`src/lib/storage.ts` (the `Direction` type), `src/lib/storage.test.ts`,
`src/lib/strings.ts`, `src/lib/sync-merge.ts` and `src/lib/sync-merge.test.ts`
are edited under the claim of `cloud-sync-login.md` (same owner, same branch).

# Behaviour

- `flip` is a full `Direction`: own FSRS records, part of the due-all group,
  `?direction=flip` links, group scoping, persistence, free practice.
  Label in the direction picker: "Vänd".
- Prompt: the Swedish word (and the Swedish example when there is one).
- Reveal: Enter, Space or a tap on the card. Shows the Danish word with its
  play button, the example and the note, like the other modes.
- Grade, two choices only:
  - knew it = FSRS Good: swipe right, →, Enter, or the "Ja" button.
  - did not = FSRS Again: swipe left, ←, or the "Nej" button. The existing
    re-entry brings the card back a few positions later.
  - Enter then Enter is the whole happy path.
- Swipe: pointer-event drag on the revealed card, the card follows the
  finger with a slight tilt and a green or red edge tint, commits past about
  60 px, springs back otherwise. With `prefers-reduced-motion` it snaps, no
  animation. Buttons and keys always work without the gesture.
- Sound at reveal follows the existing "Automatiskt uttal" setting
  (`autoSpeech`). No new toggle: the backlog asked for a speaker button in the
  header, the existing setting already does that job.
- Captions under the card say what the keys or gestures do, with a touch
  variant.

# Compatibility

- No schema bump. Records for the new direction are ordinary records under
  `<id>::flip`.
- Sync must carry them: the merge normaliser must accept the new direction.
- A build that does not know `flip` must not lose such records (checked
  against how `storage.ts` and `sync-merge.ts` treat unknown directions).

# Out of scope

Zen, the drills, sounds, and any redesign of the other modes.

# Result (2026-12-18)

Built by a delegated agent in its own worktree, reviewed and merged.
405 unit tests pass, typecheck and build are green. Browser checks: the
agent's 31 and the reviewer's own 15 (keys, buttons, mouse drag, touch,
reduced motion, record written with a future due date, no overflow at 390 px).

- `session.ts` and `fc-settings.ts` needed no change: flip takes the whole
  card pool.
- Sync needed no change: the merge does not look at directions. New tests
  prove that `::flip` records and a flip default mode survive a merge.
- A build that does not know `flip` keeps such records untouched. Side effect:
  its due count includes them, so it may open on "Att repetera (alla)" with
  nothing to show in its own modes. No data is lost.
- Picking a mode with the mode buttons is not remembered across a reload.
  That is how every mode works; only the default mode in the settings is saved.

Not verified: a real finger on a real phone (touch was simulated).
Wording is a first version for the user to approve.
