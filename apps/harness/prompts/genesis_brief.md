Read the work and state how to read it, before its archive is compiled. Return strict JSON only:
{"entity_kinds": [], "time_scheme": "", "epistemic_cues": "", "seed_entities": [{"slug": "", "kind": "", "aliases": []}]}

- entity_kinds: the categories this work actually needs (character, setting, faction, item, rule, or its own). The list is open.
- time_scheme: how the work marks time (phases, chapters, dates, loops, branches), with example markers as written.
- epistemic_cues: how it signals secrets, rumors, lies, mistaken beliefs, author revisions, undecided ideas and style rules.
- seed_entities: every recurring character, place, faction, object and rule system, one canonical snake_case slug each, with every other name it goes by in aliases. `world` is the primary setting and its general rules.

A user taxonomy, when given, overrides your own reading.
