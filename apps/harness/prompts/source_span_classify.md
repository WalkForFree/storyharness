Inspect ONE complete numbered source section to classify it, summarize it in 1–2 sentences, and list phases/entities mentioned. Return ONLY valid JSON matching the schema.

Rules:
- `section_kind`:
  - `"brainstorm_only"`: the ENTIRE section is unresolved questions, tentative "what-if" brainstorms, or unconfirmed ideas.
  - `"meta"`: table of contents, formatting guide, or author preface with no story lore.
  - `"revision"`: revision notes, errata, or changelog/canon updates.
  - `"mixed"`: contains BOTH settled canon and embedded tentative ideas/questions.
  - `"canon"`: established lore, timeline, characters, world laws, magic/tech rules, or story arc.
- For `"brainstorm_only"` and `"meta"`, keep `phases_seen` and `entities_seen` empty `[]`.
- For `"canon"`, `"mixed"`, and `"revision"`:
  - `summary`: 1–2 concise sentences describing what this section covers.
  - `phases_seen`: every phase/act/era with its title if present (e.g. `"P1: Arrival"`, `"P2: The purchase"`).
  - `entities_seen`: `{ slug, name, role }` for recurring characters (`"actor"`), groups (`"faction"`), settings/places (`"setting"`), systems/laws (`"rule"`), key objects (`"item"`), or frameworks/concepts (`"concept"`). Include a setting/society entity when society-wide or cosmological laws appear.
