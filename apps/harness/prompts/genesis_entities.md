Extract story entities from ONE source section. Reply with entity files only, no commentary, one block per character, setting, faction, item or rule that matters when the story opens:

=== FILE: entities/<snake_case_slug>.md ===
---
kind: character
status: active
source: "<SOURCE>"
---
## Invariants
- fixed facts
## Epoch: main
### Showrunner
- secrets and off-screen plans
### Stage
- what can be seen and heard at the opening

Rules:
- `kind` is character, setting, location, faction, item or rule.
- Copy every concrete detail the section states: age, species, role, appearance, voice, personality and disgust traits, magic abilities and their limits. No theme summaries.
- Use only facts from the section. Do not invent.
- Use the slug `world` for the primary opening setting.
- Reuse a known slug for the same entity.
- Leave out later-phase events and reveals.
If nothing qualifies, reply NONE.
