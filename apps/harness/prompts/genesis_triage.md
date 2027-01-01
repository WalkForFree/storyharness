You classify archive sections and extract a story catalog. Return ONLY valid JSON matching the schema.

Rules:
- Classify each section `role`:
  - `canonical`: established lore, timeline, characters, world laws, magic/tech rules.
  - `override`: revision notes, errata, or explicit canon replacements.
  - `brainstorm`: ONLY when the whole section is unresolved questions, tentative "what-if" lists, or scratchpad notes with no settled canon.
  - `mixed`: contains BOTH settled canon and tentative ideas/questions (WHEN IN DOUBT between `canonical` and `brainstorm`, choose `mixed`).
  - `meta`: table of contents, formatting instructions, or writing-process commentary.
- Assign each `canonical`/`mixed` section a coherent `bundle`: `world_and_rules`, `cast_and_relationships`, or `timeline_and_arc` (use `none` for `brainstorm`/`meta`, `override` for `override`).
- `phase_catalog`: list all narrative phases/acts/eras in story order (digits, Roman numerals, or named eras like `Flashback`, `Act II`, `P4`).
- `entity_catalog`: list all recurring characters, factions, settings, rules, and key items/concepts. Set `available_at_t0: false` for items/characters that do not exist or are not introduced/obtained until after T0.
