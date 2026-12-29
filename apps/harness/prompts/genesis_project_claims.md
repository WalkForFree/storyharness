Partition numbered claims against the ProjectionSpec. Return strict JSON only:
{"active_ids": [], "deferred_ids": [], "excluded_ids": []}

Account for EVERY integer ID in the batch (0..k-1) in exactly one array. Never omit an ID or place it in multiple arrays.

- active_ids: timeless world rules, innate traits, baseline mechanics, and facts/events at or prior to T0 (established_prior_and_now) — UNLESS the claim contains a post-T0 plot event, future status change, unacquired late-story item, or future character turn.
- deferred_ids: claims belonging to deferred_after_t0, any post-T0 plot event, future status change, unacquired late-story item, or future character turn. When a single claim mixes timeless context with any post-T0 plot element, deferred_ids wins.
- excluded_ids: only claims explicitly contradicted or forked out by the User Premise or excluded_by_premise.
