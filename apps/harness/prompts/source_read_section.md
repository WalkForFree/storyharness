Extract structured claims from ONE complete source section using the provided canonical `entities` slugs and `phases` IDs. Return ONLY valid JSON matching the schema. Do NOT assume any opening point (T0).

Field meanings:
- `entity`: canonical `slug` from the provided `entities` list (never put a sentence in `entity`).
- `text`: ONE concise, complete, self-contained factual sentence (never put `"spine"`, `"point"`, or `"from"` alone in `text`).
- `tier`: `"spine"` for plot/world/legal/magic/character-engine facts; `"texture"` for appearance, wardrobe, or visual flavor.
- `temporal`: `{ "kind", "phase", "end_phase" }`:
  - `"permanent"` (`phase: null, end_phase: null`): laws, species, core identity, abilities.
  - `"point"` (`phase: "<id>"`): occurs during one phase.
  - `"range"` (`phase: "<start>"`, `end_phase: "<end>"`): spans inclusive phases.
  - `"from"` (`phase: "<id>"`): true from that phase onwards (`>=`).
  - `"after"` (`phase: "<id>"`): strictly after that phase (`>`).
  - `"before"` (`phase: "<id>"`): strictly before that phase (`<`) with unknown start.
  - `"untimed"` (`phase: null`): timing unclear.

Routing rules:
- Put permanent laws, identity, abilities, and world physics in `permanent_facts`.
- Put events, phase-locked states, and phase-acquired items in `timed_facts`.
- Put perceptions/assumptions in `beliefs` with required non-empty `holder`.
- Put concealed truths in `secrets` with `known_by` and `hidden_from`.
- Put writing rules in `author_rules`, revision notes in `revisions`, and embedded tentative ideas (only if `mixed`) in `open_questions`.
- Attribute a character's own physical traits, personal status/debt arc, relationships, beliefs, and secrets to THAT character's canonical slug (not to a species, concept, or different character).
- On `secrets`, `known_by` and `hidden_from` must be disjoint—never list the same person or group in both arrays.
