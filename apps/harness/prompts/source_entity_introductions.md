Determine when each entity itself enters the story or becomes available/obtained, based strictly on the provided extracted claims for that entity. Return ONLY valid JSON matching the schema.

Rules:
- Use `{ "kind": "permanent", "phase": null, "end_phase": null }` for entities that exist as standing world/background facts, settings, rules, or core cast already present from the start (unless the claims explicitly say the entity itself only enters or is acquired at/after a specific phase).
- Use `point`, `from`, `after`, `before`, or `range` ONLY when the claims explicitly state that the entity itself first appears, is created, or is obtained at/after that phase.
- Use `untimed` if timing is explicitly stated as uncertain or contradictory.
- Every slug listed in the input must appear exactly once in `introductions`.
