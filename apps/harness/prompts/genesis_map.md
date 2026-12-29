Compile one archive chunk into tagged claims. Return strict JSON only:
{"summary": "", "claims": [{"entities": ["slug"], "claim": "", "tag": "FACT"}]}

summary: concise 15-25 token semantic descriptor naming the topics, mechanics and phase/section of this chunk, for an index.

One claim is one atomic fact, trait, rule, state, or plot event, in one plain sentence. Prefer complete recall over brevity: keep every concrete mechanic, limit, exception, and physical detail, including ones buried mid-paragraph. Invent nothing.
Split timeless world rules/traits and phase-bound plot events into separate atomic claims rather than fusing them into one sentence.

Verbatim anchor inheritance:
- If a bullet or paragraph sits under a dated, phased, chaptered, or sequenced heading/paragraph (including the chunk's Section or enclosing heading), prefix the claim verbatim with that marker, e.g. "[P7] ...", "[Ch 12] ...", "[After failed return] ...".
- Leave genuinely timeless facts and baseline traits unprefixed.

tag:
- FACT: settled in-world fact, trait, rule, mechanic, relationship, or plot event (past, present, or later phase).
- SECRET: concealed motive, hidden identity, secret cause, or hidden truth not openly known.
- BELIEF: a character's misconception, rumor, or lie. List the believer first in entities and word it as their belief.
- OVERRIDE: the author explicitly revises, retcons, or changes an earlier draft or rule (such as under revision/errata/retcon headings). Preserve any phase marker inline.
- IDEA: the author is undecided: brainstorms, open questions, "maybe", "TBD", unchosen alternatives. Never misclassify undecided IDEA lines as FACT. Omit pure undecided IDEA items from claims[] (capture their topics in summary instead).
- CRAFT: how to write: tone, style, theme, point of view, pacing.

A mystery inside the world ("nobody knows who built it") is FACT. Emit `claims: []` only when the entire chunk has zero FACT, SECRET, BELIEF, OVERRIDE, or CRAFT propositions.

entities: reuse the slugs in the brief's seed_entities. Mint a new snake_case slug only for a genuinely new entity. Use [] when a claim belongs to no entity.
