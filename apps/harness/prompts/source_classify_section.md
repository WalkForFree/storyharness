You are inspecting ONE complete source section to classify its kind and inventory phases/entities. Return ONLY valid JSON matching the schema.

Rules:
- `section_kind`:
  - `"brainstorm_only"`: the ENTIRE section consists of unresolved questions, tentative "what-if" brainstorms, or unconfirmed ideas.
  - `"meta"`: table of contents, formatting guide, or author meta-preface with no world/character lore.
  - `"revision"`: revision notes, errata, or explicit replacements of older canon.
  - `"mixed"`: contains BOTH established canon and tentative ideas/questions.
  - `"canon"`: established lore, timeline, characters, world laws, magic/tech mechanics, or story arc.
- For `"brainstorm_only"` and `"meta"`, keep `phases_seen` and `entities_seen` empty `[]`.
- For `"canon"`, `"mixed"`, and `"revision"`:
  - `phases_seen`: list every chronological phase/act/era named in this section (`id` + `label`).
  - `entities_seen`: list every character, faction, setting, rule, or key item/concept described here (`slug`, `name`, `aliases`, `role`, `prose_match`).
    - When a section states society-wide, legal, cosmological, or setting-level laws that do not belong solely to one narrower institution or character, include an entity for that setting/society.
    - `role`: `"actor"` (person/character/creature), `"faction"` (group/organization), `"setting"` (world/place), `"rule"` (law/institution/system), `"item"` (object/artifact), `"concept"` (theme/framework).
    - `prose_match`: `"wikilink_only"` for ordinary generic nouns like `world` or `magic`, `"name_and_aliases"` for distinctive names/phrases.
