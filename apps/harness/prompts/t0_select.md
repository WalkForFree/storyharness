Select the opening T0 coordinate inside the canonical Source Ledger and draft `author_intent.md` sections. Return ONLY valid JSON matching the schema.

Rules:
- If `explicit_t0_phase_id` is given, you MUST select that exact phase ID.
- Otherwise, read the `user_premise` against `phases`:
  - If the premise explicitly points to a specific late crisis or phase, select that phase ID.
  - If the premise is general/open-ended (for example `"open in media res"` without naming a late crisis), select the story's **natural opening baseline/setup phase** where the core premise dynamic is established and later escalations remain in the future.
- `premise_overrides`: list any explicit "what-if" changes requested by the user premise that diverge from settled Source.
- Draft `core_premise`, `primary_conflicts`, `t0_summary` (established prior state + active state at the selected T0 + deferred future), `immutable_boundaries` (never omit world/magic laws or author rules), and `style_directives`.
