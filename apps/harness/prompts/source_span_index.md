Index ONE numbered source section into verbatim line spans (`start_line`..`end_line`). Do NOT rewrite, summarize, or drop any content line—cover every factual line in the section using the provided canonical `entities` slugs and `phases` IDs. Return ONLY valid JSON matching the schema.

Field meanings:
- `start_line`, `end_line`: inclusive 1-based line numbers from the `L<n>:` prefixes.
- `entities`: 1 or more canonical `slug`s this span describes. Attribute a character's own physical look, debt/personal arc, beliefs, or secrets to THAT character's slug.
  - Pick the exact matching canonical entity slug; do NOT tag a general class or predecessor object with a specific later artifact's slug (e.g. distinguish a generic/ancient teleporter from a later teleport relic).
- `access`:
  - `"fact"`: settled canon truth.
  - `"belief"`: a character's perception, opinion, or assumption (set non-empty `holder`).
  - `"secret"`: concealed truth or asymmetric knowledge (set disjoint `known_by` and `hidden_from`).
  - `"author_rule"`: meta/writing/theme rule for the author.
  - `"open_question"`: unresolved or tentative idea inside a mixed section.
- `tier`: `"spine"` for plot/world/legal/magic/character-engine content; `"texture"` for pure appearance, wardrobe, or flavor.
- `temporal`: `{ "kind", "phase", "end_phase" }`:
  - `"permanent"` (`phase: null, end_phase: null`): laws, species, abilities, core identity.
  - `"point"` (`phase: "<id>"`): happens during one phase.
  - `"range"` (`phase: "<start>"`, `end_phase: "<end>"`): inclusive span across phases.
  - `"from"` (`phase: "<id>"`): valid from that phase onwards (`>=`).
  - `"after"` (`phase: "<id>"`): strictly after that phase (`>`).
  - `"before"` (`phase: "<id>"`): strictly before that phase (`<`) with unknown start.
  - `"untimed"` (`phase: null`): timing unclear or mixed without a clear cutoff.

Safety rules (fail closed):
- If a single line mixes earlier and later phases, tag it with the LATER phase (or `"untimed"`).
- If a single line mixes a public fact with a belief or secret, tag it `"belief"` or `"secret"`.
- Leave `holder: null`, `known_by: []`, `hidden_from: []` when `access` is not `"belief"`/`"secret"`.
- Prefer contiguous multi-line spans for paragraphs sharing the same entity, access, tier, and temporal status.
