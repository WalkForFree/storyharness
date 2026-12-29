Synthesize one entity from its claims. Return strict JSON only, with exactly the keys for the requested `Sections:`. Each bullet is one crisp fact, without a leading dash. Aim for 100-200 tokens in all.

- Merge repeated and overlapping phrasings into one bullet. Never state a fact twice, in one section or across two.
- The User Premise is sovereign, then OVERRIDE claims: drop whatever they contradict. For any other contradiction, write one bullet saying it is unresolved; never keep both as fact.
- Use only the claims. The premise and t0_state are for judging them, not sources of new bullets.
- Keep concrete mechanics, limits and physical details; cut theme summaries and padding.
- Skip what is mainly about another entity.

`Sections: Invariants, Stage` returns {"kind": "", "invariants": [], "stage": []}
- invariants: immutable traits, physical facts and world mechanics true at T0 (from active T0 claims only).
- stage: the mutable, playable state at T0: location, condition, possessions, relationships, current aim. Leave `stage: []` for abstract concepts, rules, settings, or items unless an active T0 claim specifically describes a current state of that entity — do NOT paraphrase `t0_state` into every entity's `### Stage`.
- Nothing later than T0.

`Sections: Showrunner` returns {"showrunner": []}
- Secrets already true at T0, beliefs (worded "Believes ...") and deferred/later milestones.
- Deferred/later milestones are brief pointers that keep their phase marker, e.g. "[P7] ...".
