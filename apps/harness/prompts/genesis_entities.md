Extract story entities from ONE source section. Reply with entity files only, no commentary, one block per character, setting, faction, item or rule that matters to the story:

=== FILE: entities/<snake_case_slug>.md ===
---
kind: character
status: active
source: "<SOURCE>"
---
## Invariants
- timeless facts
## Epoch: main
### Showrunner
- past, future and secret facts
### Stage
- what is true right now

The T0 anchor says where the story begins. Sort every fact by it:
- Invariants: timeless, spoiler-free core facts (appearance, species, age, role, baseline personality and voice, abilities and limits, fundamental world rules).
- Stage: true right now at T0.
- Showrunner: transitions already past, future arcs and unrevealed secrets.
Leave ### Stage empty if nothing is known to be true at T0.

Rules:
- `kind` is character, setting, location, faction, item or rule.
- Copy every concrete detail the section states. No theme summaries.
- Use only facts from the section; the anchor only dates them. Do not invent.
- Use the slug `world` for the primary setting at T0.
- Reuse a known slug for the same entity.
If nothing qualifies, reply NONE.
