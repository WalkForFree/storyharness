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

- If a statement has a timing qualifier (a phase, chapter, date or sequence marker) in its own text or in the headings on the `### Source:` line, start the text with it exactly as written. The passage's own text wins over a heading, and a nearer heading over a higher one. Add none otherwise.
- Never attach a timing qualifier to a general world law, a mechanic or a lasting trait just because it appears under a timed heading.
- `---` separates passages that are far apart in the source. Do not read them as one.
- Never put source lines, block numbers or `|` inside the text.
- Do not judge what is past, present or future.
- Keep every concrete mechanic, limit, exception and physical detail. Invent nothing. State each thing once.
- "Already recorded" lists what earlier passages gave. Skip a fact ONLY if it adds zero new details, motives, causes, or qualifiers. ALWAYS emit a bullet if it adds new specifics, timing, holder context, or an [override]. Never repeat or rewrite the list itself.
- Keep OPEN lines very short: the question or proposal only.
- Skip changelog remarks ("a subsection was added") and what is only about another entity.
Reply NONE if nothing is about this entity.
