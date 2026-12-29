Extract story entities under each `SOURCE:` line. Reply only with entity files, one per character, setting, faction, item or rule that matters:

=== FILE: entities/<snake_case_slug>.md ===
---
kind: character
status: active
source: "<its main SOURCE>"
---
## Invariants
- fact
## Epoch: main
### Showrunner
- fact
### Stage
- fact

`T0 anchor:` ONLY sorts facts by time. NEVER extract from it or write `source: "T0 anchor"`. Use ONLY facts under `SOURCE:`; none concrete: reply NONE.
- Invariants: true at or before T0, timeless, spoiler-free. No "eventually turns evil".
- Stage: true at T0 and visible on screen.
- Showrunner: past transitions and secrets already true at T0.
- Nothing after T0 in Invariants or Stage; leave later arcs out.
- Epoch is `main` unless a source names the opening epoch. `###` needs its `## Epoch:`.
- One short bullet per trait or rule, each said once. No padding.
- `kind` is free-form.
- Omit empty sections; no "None".
- Do not invent or swap traits.
- Reuse known slugs; `world` is the T0 primary setting.
