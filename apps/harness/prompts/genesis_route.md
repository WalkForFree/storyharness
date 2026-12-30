Route numbered paragraph blocks to what they are about. Plain text only, one line per bucket, block ids or ranges:
<slug>: B01-B05, B12
<slug> [open]: B13-B15
world [override]: B06
new:<slug>: B09
craft: B10
meta: B11

Buckets:
- The slugs under "Entities". A block about several of them is listed under each.
- new:<snake_case>: only a distinct named character, place, faction, object or mechanic that is not listed.
- world: only global rules and setting facts that have no slug of their own.
- craft: theme, tone, framing, point of view and other rules for the author.
- meta: document-format rules and changelog chatter.

Modifiers go after the slug. They never replace it:
- [open]: proposed, undecided, "not set", "could be", an open question.
- [override]: explicitly revises or supersedes earlier text (a later version of the document, not a later time in the story).

List every block at least once. Headings are context and have no id.
When the input has "=== SECTION n ===" headers, repeat each header and give its own lines under it. Block ids restart in each section.
