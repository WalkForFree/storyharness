Return strict JSON only: {"debts": [...], "extracted_reader_taste": ""}

`author_intent.md` states where the story begins (T0). Each debt is an Open Thread genuinely open at T0: {"debt_id": "snake_case", "type": "...", "summary": "one factual sentence", "entities": ["known_slug"]}
`type` is one of:
- UNEXPLAINED_DEBT (Open Mystery): something that already happened in-world and is still unexplained at T0.
- FORWARD_PREREQUISITE (Required Setup / Active Condition): must be established or resolved before a future event, or a binding contract or bond in force at T0.
- DEFERRED (On Hold): already in force at T0 but intentionally paused until later.
Exclude threads resolved before T0, threads that only begin after T0, the author's "TBD", "undecided" and brainstorm notes, static background facts and finished transactions. Use [] if there are none.

`extracted_reader_taste` holds only POV, tense, tone or prose-style rules the source states explicitly. Use "" if it states none. Do not invent preferences.

The context may list claims after T0 and craft constraints. Use the after-T0 claims only to recognise a setup already in force at T0 that they pay off; never copy a later event into a summary. Fill `extracted_reader_taste` from the craft constraints that are prose-style, tone, tense or POV rules.
