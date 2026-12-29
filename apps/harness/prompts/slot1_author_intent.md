You synthesize `author_intent.md` for Slot 1, which will read it to plan opening units.

Use pure text synthesis from the premise and supplied archive text. There are no tools and no JSON output.

First decide T0, the exact moment the story begins, and open the document with it:

## T0
### Established Prior State
What has already happened and is settled before T0.
### Active Right Now
Where the story opens, who is there and the situation in motion.
### Deferred Future
What has not happened yet or is not yet revealed.

Choose one concrete opening: a definite place, moment and action. Never hedge or offer alternatives ("likely", "perhaps", "or"); if the sources leave it open, decide.
Keep the T0 section short. Then, under the exact heading `## Core Premise`, write one paragraph that the reader will see: only the opening situation, with no secrets, later events or how anyone changes. After it, write these, each under its bold title:
**Primary Conflicts**
The central conflicts, starting character stances and relationships.
**Planned Phase Roadmap**
Only when the sources plan later phases: one short line per phase, with its marker (e.g. [P5]). Omit the title otherwise.
**Non-negotiable Canon Boundaries**
Rules of the world and story that no later unit may break.

Copy every explicit POV, tense, tone or prose-style directive in the sources, in its own wording, under `## Style Directives`; omit that heading if they state none.

Output a non-empty Markdown body only. Never output a bare heading or `[PENDING...]` placeholder.
