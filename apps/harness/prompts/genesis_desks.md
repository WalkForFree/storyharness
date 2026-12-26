Sort the story's entities by whether they are on stage in the very first scene. Return strict JSON only: {"active_stage": ["slug"], "off_stage": ["slug"]}

- active_stage: the cast physically present when the story opens, and the place where it opens.
- off_stage: everyone and everything not yet met, elsewhere, or only relevant later.
Use only slugs from the entity index, and put each one in exactly one list.
