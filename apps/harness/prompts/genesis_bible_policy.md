The Story Bible is authoritative canon and remains preserved under `archives/`.

When a deterministic `INDEX.md` section map already exists under `archives/<name>/`, preserve its section links and line counts unchanged. Do not overwrite the map with a whole-bible summary.

Extract explicit POV, grammatical tense, tone, or prose-style rules stated in the Story Bible into `reader_taste.md`. If none are stated, leave `reader_taste.md` blank; do not invent preferences.

Seed entities for what is in play at the starting phase, using exact H2 `## Invariants`, exact H2 `## Epoch: <id>` (Time Period; `main` unless the Bible names an opening phase), and exact H3 `### Showrunner` (Off-Screen Notes) and `### Stage` (On-Screen Now; never `(None)` for active cast). `kind` is the entity's Category, such as `character`, `setting`, `faction`, `item` or `rule`. Never put `meaning:` on an entity. Keep later-phase events and reveals in `archives/`.

Add Open Threads to `debts.yaml`, with `entities: [...]` populated, only for plot obligations and constraints already in force at the starting phase:
- Required Setup / Active Condition (`FORWARD_PREREQUISITE`): something that must be established or resolved before a future event, or a binding contract or bond that constrains future scenes. Static background facts and finished transactions stay in `entities/`.
- Open Mystery (`UNEXPLAINED_DEBT`): something that already happened in-world and is still unexplained. The Bible's "TBD", "undecided" and brainstorm notes are not mysteries; leave them in `archives/`.
- On Hold (`DEFERRED`): intentionally paused until `earliest_unit`.

Each entity seeded from the Bible carries a backlink to the section it came from in its frontmatter: `source: "[[archives/<name>/sections/<file>.md]]"` (quoted, so YAML keeps it a string).

Extract concrete invariants, not two or three abstract theme bullets: physical appearance, age and role, magic or ability mechanics and their limits, institutional rules, and opening relationships. Include whichever of these the Bible states for that entity; do not invent the rest.

When `archives/<name>/sections/` exists, read the split section files listed in `INDEX.md` (including cast, setting/world, and the starting timeline phase) rather than `cat`ing the combined source file, which may truncate before later sections.

`debts.yaml` (Open Threads) uses this shape (an empty file is `debts: []`):
```yaml
debts:
  - debt_id: example_debt_id
    type: UNEXPLAINED_DEBT # Open Mystery; or FORWARD_PREREQUISITE (Required Setup / Active Condition) | DEFERRED (On Hold)
    summary: Short factual description
    entities:
      - "[[entities/example.md]]"
    status: OPEN # or DEFERRED | RESOLVED
    created_unit: unit_00
```

`author_intent.md` includes `## T0`, `## Core Premise`, `**Primary Conflicts**`, a concise `**Planned Phase Roadmap**` when later phases exist, and `**Non-negotiable Canon Boundaries**`.
