Merge `phases_seen` and `entities_seen` from all full-text sections into ONE canonical registry. Return ONLY valid JSON. Do NOT choose T0 or entity introduction phases yet.

Rules:
- `phases`: list ALL narrative phases across the entire work in true chronological order (`order: 0, 1, 2, ...`, or `parents` if branching).
- `phase_aliases`: ONLY include true synonyms or spelling variants mapping to a DIFFERENT canonical `phases[].id`.
  - Never emit identity mappings where `from` equals `to`.
  - Never collapse a multi-phase range into a single endpoint phase.
- `entities`: merge duplicates into ONE canonical entity per recurring character, setting, faction, rule, item, or concept. Set accurate roles (characters are `"actor"`, settings/places are `"setting"`, systems/laws are `"rule"`).
- `slug_aliases`: ONLY include true synonyms or alternate names for the exact same entity. Never alias a broad category noun to one specific item or character. Never emit identity mappings where `from` equals `to`.
