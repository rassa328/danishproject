---
title: Em dash, sparingly (soften the rule, restore label separators)
owner: rasmus (Claude Code)
branch: claude/nice-gates-rbxjmr
status: done
write_set:
  - AGENTS.md
  - src/components/DrillEngine.svelte
  - src/components/FlashcardReviewer.svelte
  - src/components/MinimalPairDrill.svelte
  - src/components/MinimalPairs.svelte
verify: npx astro check ; npm test ; npm run build
opened: 2026-12-18
---

# Goal

The user said on 2026-12-18 that the em dash changes went too far: the rule is
"do not overdo them", not "never". This plan follows up on
`docs/plans/done/no-em-dash-ui.md`.

# Scope

- Replace the "never" rule in AGENTS.md ("Writing") with "sparingly".
- Put the em dash back where it separated a word or label from its short
  explanation and the replacement read worse: the stød glosses in the minimal
  pair drill ("hon — utan stød"), the missed-items list in the drills, the set
  summary, the flashcard hint line, and five labels in `src/lib/strings.ts`
  ("Zen — övning", "Fritt — hela ordförrådet", "Flöde — tills du avslutar",
  "Enter — nästa", " — påverkar inte schemat").
  `strings.ts` is edited under the claim of `cloud-sync-login.md` (same owner,
  same branch), so it is not repeated in this write set.
- Keep the rewrites of running sentences ("Inget förfallet just nu. Allt är
  repeterat."). They read as well as before.
- Out: lesson prose, word-list data, docs, comments. No new mass rewrite.

# Done when

Tests, typecheck and build are green, and the rule in AGENTS.md says
"sparingly".

# Result (2026-12-18)

Rule in AGENTS.md now says "sparingly". Em dash restored in 20 label and
gloss spots (5 files). The 43 rewritten sentences are kept. Tests (394),
typecheck and build are green.
