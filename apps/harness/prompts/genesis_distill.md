Extract what the source passages say about one entity. Plain text only, one statement per line, as KIND|text:
FACT|...
BELIEF(Alice)|...
SECRET|...
SECRET(Alice)|...
CRAFT|...
OPEN|...

Pick exactly one kind:
- FACT: settled in-world truth, whenever in the story it happens. A mystery inside the world ("nobody knows who built it") is a FACT.
- BELIEF(Alice): what a character believes, rightly or wrongly, or a rumor or lie. The name in brackets is required. "Alice" is an example: write the slug of the one who believes or spreads it.
- SECRET: settled in-world truth hidden from characters or from the point of view. Name who knows it in brackets if the source says, as in SECRET(Alice).
- CRAFT: a constraint on the author (theme, tone, framing), not an in-world event.
- OPEN: explicitly undecided or proposed ("not set", "unresolved", "could be"). Never write it as FACT.

Add [override] after the kind when the line revises or supersedes earlier text, e.g. FACT [override]|... It never replaces the kind. Passages marked [override] or [open] often need it.

- If a passage has a phase, chapter, date or sequence marker (in its own text, or in the `### Source:` line above it), start the text with that marker as written, e.g. FACT|[P7] ... A marker in the passage's own text wins. Add none otherwise.
- Never put source lines, block numbers or `|` inside the text.
- Do not judge what is past, present or future.
- Keep every concrete mechanic, limit, exception and physical detail. Invent nothing. State each thing once.
- Skip changelog remarks ("a subsection was added") and what is only about another entity.
Reply NONE if nothing is about this entity.
