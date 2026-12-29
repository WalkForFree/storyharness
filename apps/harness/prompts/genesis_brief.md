Read the work and state how to read it, before its archive is compiled. Return strict JSON only:
{"t0_anchor": "", "entity_kinds": [], "time_scheme": "", "epistemic_cues": "", "seed_entities": [{"slug": "", "kind": "", "aliases": []}]}

- t0_anchor: two to four sentences fixing the boundary: what is `<= T0` (already true when the story opens) and what is `> T0` (not yet happened or not yet revealed), in the work's own phase or chapter labels.
- entity_kinds: the categories this work actually needs (character, setting, faction, item, rule, or its own). The list is open.
- time_scheme: how the work marks time (phases, chapters, dates, loops), with example markers as written.
- epistemic_cues: how it signals secrets, rumors, lies, mistaken beliefs, author revisions, undecided ideas and style rules.
- seed_entities: every recurring character, place, faction, object and rule system, one canonical snake_case slug each, with every other name it goes by in aliases. `world` is the primary setting and its general rules.

A user taxonomy, when given, overrides your own reading.
