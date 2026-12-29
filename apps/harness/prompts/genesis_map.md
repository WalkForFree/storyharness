Compile one archive chunk into tagged claims. Return strict JSON only:
{"summary": "", "claims": [{"entities": ["slug"], "claim": "", "tag": "CANON"}]}

summary: 25-35 tokens naming the topics, mechanics and phase of this chunk, for an index.

One claim is one fact, trait, rule, state or plan, in one plain sentence. Prefer complete recall over brevity: keep every concrete mechanic, limit, exception and physical detail, including ones buried mid-paragraph. Invent nothing.

tag, judged against the brief's t0_anchor:
- CANON: settled and true at or before T0, safe for the scene writer to know.
- SECRET: settled and true at or before T0, but hidden from the scene writer: concealed motives, identities, causes.
- FUTURE: happens or becomes known after T0: later phases, arcs, milestones.
- BELIEF: a character's misconception, rumor or lie. List the believer first in entities and word it as their belief.
- OVERRIDE: the author explicitly revises or retcons an earlier draft, for something true by T0 and safe to show. A revision of a secret is SECRET; of a later phase, FUTURE.
- IDEA: the author is undecided: brainstorms, open questions, "maybe", "TBD".
- CRAFT: how to write: tone, style, theme, point of view.
A mystery inside the world ("nobody knows who built it") is CANON. The author's indecision ("maybe a twin? not decided") is IDEA. When unsure between CANON and SECRET or FUTURE, do not choose CANON.

entities: reuse the slugs in the brief's seed_entities. Mint a new snake_case slug only for a genuinely new entity. Use [] when a claim belongs to no entity.
Keep phase and chapter markers inline in the claim, e.g. "[P7] ...", "Ch 12: ...". The chunk's headings apply to everything under them.
