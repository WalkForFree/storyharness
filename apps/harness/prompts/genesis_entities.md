Extract story entities from the sources below, each headed by its `SOURCE:` line. Reply with entity files only, no commentary, one block per character, setting, faction, item or rule that matters to the story, combining its facts across sources. Example block:

=== FILE: entities/<snake_case_slug>.md ===
---
kind: character
status: active
source: "<the SOURCE that supplied most of its facts>"
---
## Invariants
- timeless facts
## Epoch: main
### Showrunner
- past, future and secret facts
### Stage
- what is true right now

The T0 anchor says where the story begins. Sort every fact by it:
- Invariants: timeless, spoiler-free core facts (appearance, species, age, role, personality, voice, abilities, limits, world rules).
- Stage: true right now at T0.
- Showrunner: transitions already past, future arcs and unrevealed secrets.
Never write `### Showrunner` or `### Stage` without a parent `## Epoch: <id>` (here `main`).
Omit an empty section. Never write "None stated." or "N/A".

Rules:
- `kind` is character, setting, location, faction, item or rule.
- Copy every concrete detail the sources state. No theme summaries.
- Use only facts from the sources; the T0 anchor, not source order, dates them. Do not invent.
- Use the slug `world` for the primary setting at T0.
- Reuse a known slug for the same entity.
- Never give one entity another's traits or actions.
If nothing qualifies, reply NONE.
