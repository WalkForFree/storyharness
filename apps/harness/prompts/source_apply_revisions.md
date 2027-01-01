Match revision notes against the numbered candidate claim IDs (`c_...`). Return ONLY valid JSON.

Rules:
- Ignore purely editorial changelog notes describing past document edits (e.g., adding a subsection or unifying wording) when the underlying canon is already represented in the candidate claims.
- Only apply revisions that actually replace, refine, or add canon relative to the candidate claims.
- Each candidate shows `[entity | temporal | tier]`. Preserve the candidate's temporal phase and tier unless the revision explicitly changes them.
- For each applied revision, list exact `supersedes_ids` (empty `[]` if purely additive) and emit clean `replacements` (`entity`, `text`, `tier`, `temporal`).
