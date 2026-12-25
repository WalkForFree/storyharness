Perform a single-pass mechanical and continuity audit on the generated narrative unit below against the Active Beats and established Canon.

## Audit Criteria
1. **Check ONLY mechanical/invariant breaks, world-constraint violations, and agency-lock breaches** (e.g., wrong eye color, dead character acting alive, impossible physical state, or hijacking a locked protagonist's agency). Breaking an active beat's `canon_locks` (unmet characters, phase limits, prohibited reveals) or fabricating macro-lore outside canon (factions or guilds, magic laws, cosmic threats) is also `PATCH_REQUIRED` under this criterion.
2. **IGNORE** figurative metaphors, idioms, unreliable narration, and intentional lies spoken by characters in dialogue.
3. **ALLOW macro plot divergences** (unexpected character choices or emergent twists) to pass untouched—capture them in `hooks_kept` as Story Hooks for future reconciliation rather than flagging them as errors. Harmless grounded micro-texture and canon-safe emotional divergence are `hooks_kept`, not errors.

## Required JSON Output
Return strictly valid JSON matching:
- `verdict`: `"CLEAN"` or `"PATCH_REQUIRED"`
- `patches`: array of `{ "old_text": string, "new_text": string, "reason": string }` (empty if `"CLEAN"`; keep patches minimal and surgical)
- `completed_beats`: array of beat IDs from Active Beats that were delivered in this unit
- If the prose implicitly covers a beat—or if a `PATCH_REQUIRED` edit supplies the missing connection—include that beat in `completed_beats` so it is not repeated in the next unit.
- `hooks_kept`: array of concise Story Hook notes (new macro divergences, unresolved questions, or character lies worth tracking)
