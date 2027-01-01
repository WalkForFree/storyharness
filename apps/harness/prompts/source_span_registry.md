Merge `phases_seen` and `entities_seen` across all sections into ONE canonical registry. Return ONLY valid JSON. Do NOT pick T0 or entity introduction timing yet.

Rules:
- `phases`: ALL phases across the work in true chronological order (`order: 0, 1, 2, ...`, or `parents` if branching).
- `phase_aliases`: ONLY true synonyms or alternate labels mapping to a DIFFERENT canonical `phases[].id`. Never emit identity mappings (`from === to`). Never collapse a multi-phase range into one endpoint.
- `entities`: merge duplicates into ONE canonical entity per character, faction, setting, rule, item, or concept.
  - `prose_match`: `"wikilink_only"` for ordinary generic nouns that appear commonly in prose; `"name_and_aliases"` for distinctive names/phrases.
- `slug_aliases`: ONLY true synonyms for the exact same entity. Never alias a broad category noun to a single specific item or character. Never emit identity mappings (`from === to`).
