Classify every phase in `phase_catalog` relative to the opening scene (T0) given the user premise and author intent. Return ONLY valid JSON matching the schema.

Rules:
- `prior`: already happened before T0 (backstory/setup already in place).
- `active`: happening right now at T0 (the opening situation).
- `deferred`: happens later in the story after T0 (future arcs, reveals, late items).
- `excluded_by_premise`: explicitly contradicted or replaced by the user premise.
- Every `phase_catalog` ID must appear in at least one list.
