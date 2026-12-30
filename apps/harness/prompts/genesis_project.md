Project the User Premise and Author Intent onto the archive's timeline and branches. Return strict JSON only:
{"t0_state": "", "established_prior": [], "active_now": [], "deferred_after_t0": [], "excluded_by_premise": [], "projection_notes": ""}

- t0_state: two to four concrete sentences describing the starting camera state at T0 for this premise and projection.
- established_prior: source-native anchors, phases, chapters, or milestones that came before T0.
- active_now: the anchors, phase, or chapter T0 itself is in. Do not repeat them in established_prior.
- deferred_after_t0: source-native anchors, phases, chapters, or milestones not yet reached under this projection (> T0).
- excluded_by_premise: facts, timelines, or branches explicitly contradicted or forked out by the sovereign User Premise.
- projection_notes: brief guidance handling non-linear, flashback, branching, or timeless works cleanly.

Use the work's own stated labels (phases, chapters, dates, arcs, branches). Never invent phases or milestones if none exist in the archive.
