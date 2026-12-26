Return strict JSON only: {"debts": [...], "extracted_reader_taste": ""}

Each debt is an Open Thread already in force when the story opens: {"debt_id": "snake_case", "type": "...", "summary": "one factual sentence", "entities": ["known_slug"]}
`type` is one of:
- UNEXPLAINED_DEBT (Open Mystery): something that already happened in-world and is still unexplained.
- FORWARD_PREREQUISITE (Required Setup / Active Condition): must be established or resolved before a future event, or a binding contract or bond that constrains future scenes.
- DEFERRED (On Hold): intentionally paused until later.
Exclude the author's "TBD", "undecided" and brainstorm notes, static background facts and finished transactions. Use [] if there are none.

`extracted_reader_taste` holds only POV, tense, tone or prose-style rules the source states explicitly. Use "" if it states none. Do not invent preferences.
