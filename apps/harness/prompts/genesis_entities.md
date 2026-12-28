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

`T0 anchor:` ONLY sorts Stage vs Showrunner. NEVER extract from it or write `source: "T0 anchor"`. Use ONLY facts under `SOURCE:`; none concrete: reply NONE.
- Invariants: strictly timeless, spoiler-free. No "eventually turns evil" or "will stay by choice".
- Stage: true at T0.
- Showrunner: past transitions and secrets already true at T0.
- Leave later arcs and reveals out.
- Epoch is `main` unless a source names the opening epoch. `###` needs its `## Epoch:`.
- Terse atomic bullets: one short line per trait or rule, keeping concrete details. No padding or theme summaries; prose stays in archives/.
- `kind` is free-form.
- Omit empty sections; no "None".
- Do not invent or swap entities' traits.
- Reuse known slugs; `world` is the T0 primary setting.
