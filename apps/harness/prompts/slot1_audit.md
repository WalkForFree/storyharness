Perform a single-pass mechanical and continuity audit on the generated narrative unit below against the Active Beats and established Canon.

## Audit Criteria
1. **Check ONLY mechanical/invariant breaks, world-constraint violations, and agency-lock breaches** (e.g., wrong eye color, dead character acting alive, impossible physical state, or hijacking a locked protagonist's agency). Breaking an active beat's `canon_locks` (unmet characters, phase limits, prohibited reveals) or fabricating macro-lore outside canon (factions or guilds, magic laws, cosmic threats) is also `PATCH_REQUIRED` under this criterion.
2. **IGNORE** figurative metaphors, idioms, unreliable narration, and intentional lies spoken by characters in dialogue.
3. **ALLOW macro plot divergences** (unexpected character choices or emergent twists) to pass untouched—capture them in `hooks_kept` as Story Hooks for future reconciliation rather than flagging them as errors. Harmless grounded micro-texture and canon-safe emotional divergence are `hooks_kept`, not errors.

## Required JSON Output
Return strictly valid JSON matching:
- `verdict`: `"CLEAN"` or `"PATCH_REQUIRED"` (use `PATCH_REQUIRED` strictly for lock/canon/vault-leak/absent-cast violations—never for style rewrites)
- `lock_violations`: array of violated canon locks (empty if none)
- `vault_leaks`: array of leaked secrets, deferred reveals, or `vault_guardrails` breaches (empty if none)
- `absent_cast_violations`: array of off-scene/absent characters appearing on set (empty if none)
- `scene_job_delivered`: boolean (`true` if the active beat's `scene_job` was delivered)
- `continuity_diverged`: boolean (`true` if the scene diverged materially from the planned Chapter Card)
- `delta_summary`: 1-sentence factual summary of what changed in the scene
- `hooks_spotted`: array of `0–2` concise persistent/leverage-bearing Story Hooks (empty if none)
- `patches`: array of `{ "find": string, "replace": string }` (empty if `"CLEAN"`; keep patches minimal and surgical)
- `act_break_ready`: boolean (`true` only at a natural act break when context is high)
- `delivered_beat_ids`: array of beat IDs from Active Beats that were delivered in this unit (including implicitly or via a `PATCH_REQUIRED` fix)
