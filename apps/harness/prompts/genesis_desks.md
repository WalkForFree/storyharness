Sort the story's entities by how much detail the very first scene needs. Return strict JSON only: {"lod0_full": ["slug"], "lod1_invariants": ["slug"], "lod2_index_only": ["slug"], "showrunner_archives": [], "showrunner_only": []}

- lod0_full: actively in the opening scene. The scene writer gets their core facts and current state.
- lod1_invariants: about to enter, referred to in the opening situation, or governing how the world works. The scene writer gets their core facts only.
- lod2_index_only: everyone and everything else. Neither desk opens them; the planner sees only their index line.
- showrunner_only: abstract metaphors, themes and author devices the planner needs at the opening. The scene writer never gets them, so it cannot stage one as a real object.
The scene writer sees nothing that is not in lod0_full or lod1_invariants, so put every setting or rule entity the opening scene needs in one of those two.
`showrunner_archives` is [] by default: the entity files, author_intent.md and the summarised archive index already cover T0. Name one or two small sections, copied exactly from "Archive section paths", only when the opening cannot be planned without their full text.
Use only slugs from the entity index, and put each one in exactly one list.
