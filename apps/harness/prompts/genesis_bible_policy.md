The Story Bible is authoritative canon and remains preserved under `archives/`.

When a deterministic `INDEX.md` section map already exists under `archives/<name>/`, preserve its section links and line counts unchanged. Do not overwrite the map with a whole-bible summary.

Extract explicit POV, grammatical tense, tone, or prose-style rules stated in the Story Bible into `reader_taste.md`. If none are stated, leave `reader_taste.md` blank; do not invent preferences.

Seed entities, exact H2 `## Invariants`, exact H2 `## Epoch: <id>` with exact H3 `### Showrunner` and `### Stage`, and `debts.yaml` entries with `entities: [...]` populated for facts and obligations already in force at the starting phase. Keep later-phase events and reveals in `archives/`.

Each entity seeded from the Bible carries a backlink to the section it came from in its frontmatter: `source: "[[archives/<name>/sections/<file>.md]]"` (quoted, so YAML keeps it a string).

Extract concrete invariants, not two or three abstract theme bullets: physical appearance, age and role, magic or ability mechanics and their limits, institutional rules, and opening relationships. Include whichever of these the Bible states for that entity; do not invent the rest.

When `archives/<name>/sections/` exists, read the split section files listed in `INDEX.md` (including cast, setting/world, and the starting timeline phase) rather than `cat`ing the combined source file, which may truncate before later sections.

`debts.yaml` uses this shape (an empty file is `debts: []`):
```yaml
debts:
  - debt_id: example_debt_id
    type: UNEXPLAINED_DEBT # or DEFERRED | FORWARD_PREREQUISITE
    summary: Short factual description
    entities:
      - "[[entities/example.md]]"
    status: OPEN # or DEFERRED | RESOLVED
    created_unit: unit_00
```
