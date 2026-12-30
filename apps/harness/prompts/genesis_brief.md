Read the work and state how to read it, before its archive is compiled. Return strict JSON only:
{"entity_kinds": [], "time_scheme": "", "epistemic_cues": "", "seed_entities": [{"slug": "", "kind": "", "aliases": []}]}

- entity_kinds: the categories this work actually needs (character, setting, faction, item, rule, or its own). The list is open.
- time_scheme: how the work marks time (phases, chapters, dates, loops, branches), with example markers as written.
- epistemic_cues: how it signals secrets, rumors, lies, mistaken beliefs, author revisions, undecided ideas and style rules.
- seed_entities: every distinct recurring character, plus every standalone world rule, faction, concept, place and item, one canonical snake_case slug each, with every other name it goes by in aliases. `world` is the primary setting and its general rules.
- Never list a subheading, or one side of a character (a wish, a flaw, a relationship, an arc), as its own entity.
- A full story bible usually has about 10 to 12 entities; a small work has fewer. Never pad or merge distinct things to reach a count.
- kind `concept` is an abstract metaphor, theme or device the author uses; `rule` is a concrete law the world enforces.

A user taxonomy, when given, overrides your own reading.
