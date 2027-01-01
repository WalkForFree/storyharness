Extract structured canon claims from the provided archive sections into JSON `{ "c": [...] }`. Return ONLY valid JSON.

For each concrete claim:
- `e`: exact `slug` from `entity_catalog` (or new `snake_case` slug if missing).
- `t`: 1 concise, self-contained factual sentence.
- `tier`: `"A"` for plot/world/legal/magic/character-engine facts; `"B"` for pure physical appearance, wardrobe, or visual flavor.
- `ep`: `"fact"` (settled truth), `"belief"` (a character's view/assumption), `"secret"` (hidden truth), `"craft"` (authorial/writing rule), or `"open"` (unresolved brainstorm/question).
- `h`: required holder name/slug when `ep` is `"belief"` or `"secret"`, otherwise `null`.
- `ps`: `"timeless"` (laws, permanent traits, world physics), `"prior"` (before T0), `"active"` (at T0), `"deferred"` (after T0), or `"unknown"` (unclear timing—never guess `"active"` for uncertain events).
- `pr`: matching `phase_catalog` ID if phase-bound, else `null`.
- `pn`: exact temporal phrase from text (e.g. `"after P7"`, `"Act II"`), else `null`.
- `ov`: `true` ONLY if from override/revision notes replacing an older rule; `sup`: short phrase of the replaced rule if `ov` is `true`.

Apply all provided `overrides` with highest precedence. Do not invent facts or repeat identical claims.
