Here is the **consolidated synthesis of the Archive**—the complete storage, indexing, temporal, and integrity layer behind the Story Engine.

Designed around **plain Markdown + YAML + Git + `ripgrep` (`rg`)**, it eliminates databases and sync bugs while staying **100% genre-agnostic, medium-agnostic, and archive-agnostic**.

---

### 1. Directory Topology

```text
story-repo/ (.git)
├── narrative_profile.yaml     # Title (display only), delivery cadence, agency_lock, strict_engine_authority
├── reader_taste.md            # ~10–15 compact Reader/Player stylistic rules
├── author_intent.md           # Author's subjective long-arc notes (Author-owned; read-only to Slot 2)
├── desk_showrunner.md         # Slot 1 pointer manifest (~15% of slot context) + sticky notes
├── desk_stage.md              # Slot 0 pointer manifest (~5% of slot context) + stage notes
├── debts.yaml                 # Bidirectional hooks: UNEXPLAINED_DEBT | DEFERRED | FORWARD_PREREQUISITE
├── turn_events.json           # Outbound qualitative story_events JSON for External Game Engines
│
├── entities/                  # STRICTLY FLAT namespace (no subfolders, lowercase snake_case)
│   ├── INDEX.md               # Auto-generated (0 LLM): aliases, status, Epoch DAG, #Section(tok)
│   ├── elena.md               # Living state node (Invariants + Epoch DAGs)
│   └── hooded_courier.md      # Optional 2-line redirect stub (merged_into: [[elena]])
│
├── units/                     # Immutable committed narrative units (Reading Order)
│   ├── TIMELINE.md            # Auto-generated (0 LLM): sorted by strand + topological DAG + entities
│   ├── unit_01.md             # Pure prose/dialogue + lightweight YAML (strand, relation, meaning)
│   └── unit_02.md
│
├── staged/                    # Mutable lookahead buffer (Cycle A Mode B only; max_lead = 1)
│   └── unit_03.md
│
├── states/                    # Optional standalone fallback (ONLY when no External Engine attached)
│   └── main.yaml              # Freeform per-strand invariants (no mandatory clock/weather fields)
│
└── archives/                  # Read-only external corpora (ingested via FanFicFare / MarkItDown / Crawl4AI)
    └── setting_lore/
        ├── INDEX.md
        └── ...
```

---

### 2. Canonical Entity Node (`entities/<slug>.md`)

Entities cover anything narratively persistent (characters, starships, factions, curses, rooms, artifacts), separated structurally without any hardcoded genre fields:

```markdown
---
kind: person                   # Completely freeform (person, ship, syndicate, law, location)
status: active                 # Or "deceased [unit_10]" / "destroyed [unit_10]" (NEVER deleted!)
aliases: [El, the courier]
links: [[marcus]], [[pier_09]]
---
## Invariants
- Hazel eyes; left-handed.
- Crescent scar under left cheekbone [since: past_harbor].

## Epoch: past_academy (before: past_harbor)
### Showrunner
- Idealistic recruit; trusts [[julian]] completely.
### Stage
- Clean navy uniform; unscarred; warm, open vocal cadence.

## Epoch: past_harbor (after: past_academy, before: main)
### Showrunner
- Suspects Julian sold out the dock patrol.
### Stage
- Fresh stitches on left cheek; worn canvas jacket.

## Epoch: main (after: past_harbor)
### Showrunner
- Hiding forged seal; wired emergency cash to "brother Leo" ([[debts.yaml#div_014]]).
### Stage
- Soaked grey trench coat; clipped speech without contractions when bluffing.
```

*   **Consistent Path Syntax:** Every linear story starts with `## Epoch: main` (`[[entities/elena.md#main/Stage]]`), so adding a flashback `## Epoch: past_academy` later uses the exact same `#epoch/Section` addressing with zero parser edge cases.
*   **Golden Anti-Bloat Rules:**
    1. **Persistence Gate:** Disposable extras/props stay in `units/` prose; only recurring/invariant/state-bearing elements get a file.
    2. **Material-Delta Only:** Quiet scenes don't touch `entities/*.md` (raw `units/` carry micro-continuity).
    3. **Edit In Place Per Strand, Fork Only on Discontinuities:** Continuous chapters update `## Epoch: main` in place (Git stores version ticks). Only create a new `## Epoch:` for flashbacks, major time-skips, or route splits (`diverged_from:`).
    4. **Never Delete Dead/Destroyed Nodes:** Marking `status: deceased` preserves Unknown Unknowns (warning against visiting burned ruins) and retains `#Stage` voice/appearance for flashbacks.

---

### 3. Two Cleanly Separated Temporal Axes

| Axis | Owned By | Tracks | Key Operations |
| :--- | :--- | :--- | :--- |
| **Authoring & Version Time** | **Git** | Commit order (`unit_01 → unit_02`), exact historical snapshots of every entity, rollbacks | `git show unit_03:entities/elena.md`, `git reset --hard unit_07` |
| **In-World Causal Story Time** | **`units/TIMELINE.md` + Entity `## Epoch:` DAGs** | Relative partial order (`after`, `before`, `parallel_with`, `unanchored`) grouped by `strand` + optional freeform `time_label` | Works with strict clocks, mythic eras, flashbacks, or timeless fever dreams without rigid timestamps |

---

### 4. Zero-LLM Auto-Generated Indexes *(Rebuilt on Every Save/Commit)*

1. **`entities/INDEX.md` (Solves Blind Heading Guessing & Budgets):**
   ```markdown
   - elena (person | active) | aliases: El, the courier | links: [[marcus]], [[pier_09]]
     invariants(24t) | epochs: past_academy → past_harbor → main
       #past_academy/Showrunner(55t), #past_academy/Stage(45t), #main/Showrunner(140t), #main/Stage(110t)
   ```
   Gives `Slot 2` exact entity slugs, aliases, link hops, status, and exact `#Section(tok)` sizes in one file.

2. **`units/TIMELINE.md` (Solves Tag Rot & 5W1H Intersections):**
   `Slot 2` writes *only* `strand`, optional `relation`/`time_label`, and causal **`meaning:`** in unit frontmatter. Code deterministically scans the unit text against all entity `aliases` + active `desk_stage.md` pointers to auto-populate **`[entities]`** (even retroactively back-linking newly discovered entities across earlier units!):
   ```markdown
   ## Strand: main
   - [unit_01] ("Rainy night") [marcus, pier_09, vane] — Vane corners Marcus over the harbor arson.
   - [unit_02] ("Later") [elena, forged_seal, laundromat_4th, marcus] — Elena claims to be an only child to deflect probing.

   ## Strand: past_academy
   - [unit_12] ("Before the harbor fire") [elena, julian] — Elena swears the dockside oath.

   ## Unanchored / Liminal
   - [unit_09] ("Dream") [elena, forged_seal] — Recurring nightmare of the flooded vault.
   ```
   Supports instant boolean + semantic `rg` pipes (`rg "elena" TIMELINE.md | rg -v "marcus" | rg -i "lie|deflect"`).

---

### 5. Pointer-Based Desks & `debts.yaml`

*   **Pointer Desks (`desk_showrunner.md` & `desk_stage.md`):** Tiny 5–15 line pointer lists (`- [[entities/elena.md#main/Stage]]`, `- [[debts.yaml#div_04]]`, `- [[units/unit_01.md:40-65]] | sticky: ...`). Middleware expands them **verbatim** in code—zero LLM paraphrasing, zero loss of micro-traits.
*   **Bidirectional `debts.yaml`:** Tracks `UNEXPLAINED_DEBT` (macro divergences turned into future twists), `DEFERRED` (user-postponed reveals with `earliest_unit`), and `FORWARD_PREREQUISITE` (setup required for End-First climaxes). Auto-flags entries untouched `> 8` units.

---

### 6. Automatic Linter & External Corpus Boundary

*   **Post-Write & Pre-Commit Integrity Gate** (run in-process; no Git hooks are installed)**:**
    1. Syntax valid (`YAML`/`JSON`).
    2. Flat `entities/<snake_case>.md` path check + fuzzy slug/alias duplicate gate (`distinct_from:` escape hatch).
    3. `[[wikilink]]` resolution (transparently following `merged_into:` stubs).
    4. Desk budget check against the profile's desk ratios of slot context (soft: warns, never blocks).
    5. `## Invariants` `git diff` guard (blocks silent edits without `debts.yaml` link or retcon).
    6. DAG cycle check across both `TIMELINE.md` and `entities/*.md` epochs.
*   **External Sources (`archives/` & `$PATH` CLIs):**
    *   Static corpora (AO3/fanfic via `FanFicFare`, PDF/EPUB/HTML via `markitdown`/`crawl4ai`) live read-only under `archives/`, queried by `Slot 2` via `rg` alongside live `$PATH` scripts (`wiki-lookup`).
    *   **Canon Precedence, authoritative Story Bible** (`archives/` seeded by Bible ingestion): committed `units/` (events already enacted in prose) > Story Bible (`archives/`) > `entities/*.md` (living working summary + deltas) > external reference/fanfic archives. A short entity digest never overrides Bible canon it omits. Bible-seeded entities keep a `source: "[[archives/...]]"` frontmatter backlink.
    *   **Canon Precedence, external reference archives:** `units/` + `entities/` **always** override source wikis and reference fics.

