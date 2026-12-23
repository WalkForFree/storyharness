Here is the **consolidated, final Story Engine Architecture**—unifying both `split_slots` (3-slot `gemma4_26b.yaml`) and `freehand_single` (`freehand_frontier.yaml`) execution modes, the archive layer, and the headless I/O boundary.

> **FreeHand Profile Model:** Magic numbers and model crutches live in `profiles/*.yaml` (`MODEL_PROFILE`), and soft context/desk/rolling-prose targets derive dynamically from `GET /props` (`n_ctx` / `total_slots`). `lintRepo()` enforces **hard boundaries** (YAML/JSON syntax, `[[wikilinks]]`, DAG cycles, required unit `meaning`, path containment, `strict_engine_authority`, stripped `bash` secrets) while downgrading heuristics (`ENTITY_COLLISION`, desk ratio overages, `INVARIANT_GUARD`, subfolder hints) to non-blocking `[LINT WARN]` feedback.

---

### 1. System Boundary & Core Contract

Our scope is strictly the **headless Story Engine Kernel**. Rendering (UI, sprites, display pacing) and deterministic game mechanics (RNG, HP, inventory/affection math) belong exclusively to whatever external consumer attaches to it.

```text
┌────────────────────────────────────────────────────────────────────────────┐
│             EXTERNAL CONSUMER / GAME ENGINE (OUT OF OUR SCOPE)             │
│    (E-Reader, Ren'Py, Godot, TTRPG VTT, CLI — owns UI, assets, RNG, math)  │
└──────────────┬──────────────────────────────────────────▲──────────────────┘
               │ (1) JSON IN: TurnRequest                 │ (4) Pure Natural Text
               │     (external_input, world_constraints,  │     + Qualitative `story_events`
               ▼      narrative_profile, taste/veto)      │       JSON (turn_events.json)
┌──────────────┴──────────────────────────────────────────┴──────────────────┐
│                       HEADLESS STORY ENGINE KERNEL                         │
│                                                                            │
│  [ Inbound Formatter (0 ms Code) ]  JSON constraints ─► crisp plain English│
│                                                                            │
│  llama-server (-np 3 -kvu -c 40960 -sps 0.0 --no-cache-idle-slots)         │
│  ┌───────────────────────┐ ┌───────────────────────┐ ┌──────────────────┐  │
│  │ SLOT 0: SCENE WRITER  │ │ SLOT 1: AUTHOR        │ │ SLOT 2: ASSISTANT│  │
│  │ (Medium Director)     │ │ (Persistent Macro)    │ │ (Agentic Bridge) │  │
│  │ • 100% Pure Language  │ │ • Append-only memory  │ │ • bash +         │  │
│  │ • Elastic pacing,     │ │ • Non-linear Arcs &   │ │   str_replace    │  │
│  │   dialogue, spatial & │ │   Macro Compass       │ │ • Ephemeral per  │  │
│  │   cast craft          │ │ • 1-pass Unit Audit   │ │   request branch │  │
│  │ • Trailing Call Sheet │ │   & Hook Harvest      │ │ • Linter + Git   │  │
│  └───────────▲───────────┘ └───────────▲───────────┘ └────────▲─────────┘  │
│              └─────────────────────────┼──────────────────────┘            │
│                                        ▼                                   │
│           [ The Archive: Markdown + YAML + Git + ripgrep (rg) ]            │
│  (entities/ + INDEX.md | units/ + TIMELINE.md | desks | debts | archives/) │
└────────────────────────────────────────────────────────────────────────────┘
```

---

### 2. Execution Engine & KV-Cache Discipline

```bash
llama-server -m your-model.gguf \
  -np 3 -kvu -c 40960 \
  -sps 0.0 --cache-prompt --no-cache-idle-slots \
  --slots --reasoning-format deepseek
```

*   **Concurrency Invariant (`<= 2` active slots at any instant):** Never let all 3 slots decode simultaneously—preserving full dual-slot decode speed (`~16 tok/s` per active slot) with zero 3-way penalty.
*   **Raw `/completion` Endpoint:** Middleware renders prompt templates directly so `<think>\n</think>\n` prefill cleanly suppresses reasoning on `Slot 0` prose and `Slot 1` quick audits, while keeping `<think>` active for `Slot 1` arc planning and `Slot 2` ReAct investigation.

#### Per-Slot KV-Cache Layout
1. **`Slot 0` (Scene Writer — Trailing Replacement):**
   `[Voice + narrative_profile + reader_taste] + [Rolling Published Units]` *(100% cached prefix!)* followed by **`[CURRENT expanded desk_stage.md (<=800 tok) + Macro Compass / Active Beats + Plain-English world_constraints]`** *(replaced—never stacked—per turn!)* Rolled cleanly at Arc breaks.
2. **`Slot 1` (Persistent Author — Append-Only Mind):**
   Never evicted between scenes. Appends `[Desk Delta]` and `[Hook / Evolution Commit]` at the bottom, consolidating subjective intentions into `author_intent.md` only at Act boundaries (~10–15 scenes).
3. **`Slot 2` (Agentic Assistant — Ephemeral Branch Off Cached Root):**
   Every new request starts from `[Static Assistant System Prompt] + [Fresh Snapshot: INDEX.md + annotated desk sizes + stale debts]`, letting `cache_prompt: true` reuse the System Prompt while automatically dropping old `bash` traces. *(Calls `action=erase` only after giant one-off `ingest` jobs.)*

---

### 3. The 3 Dedicated Slots

| Role | Tools & Mode | Owns | Forbidden From |
| :--- | :--- | :--- | :--- |
| **`Slot 0`** *(Scene Writer)* | **Zero tools** (`Thinking OFF`, `Temp ~0.85`, `DRY/XTC`) | Medium adaptation (`narrative_profile`), elastic length/pacing, dialogue chemistry, spatial/vocal depth (`desk_stage.md`), `agency_lock` compliance | JSON schemas, `rg`, repo files, game math, RNG |
| **`Slot 1`** *(Author)* | 1 semantic tool: `consult_assistant(request, need, verbatim)` | Non-linear Beat Queues (`Cycle A`), `Macro Compass` (`Cycle B`), `author_intent.md`, 1-pass unit audit & Story Hook capture | Desk capacity math, YAML editing, micromanaging prose cadence |
| **`Slot 2`** *(Assistant)* | 2 coding-agent tools: `bash(cmd)` + `str_replace(path, old, new)` | Archive-agnostic `rg`/external CLI lookup distillation, material-delta entity/debt updates, dual-desk pointer curation, qualitative `turn_events.json`, Git commits | Writing prose, inventing missing lore, editing `author_intent.md`, vetoing plot twists |

---

### 4. Dual Bidirectional Execution Cycles

The middleware runs **Cycle A** (Script-First) or **Cycle B** (Action-First)—and can switch between them mid-story:

#### Cycle A: Script-First / Top-Down *(Plotted Novels, Mysteries, Cutscenes — Mode B `max_lead = 1`)*
1. **`Slot 1`** plans a non-linear **3-Unit Beat Queue** (`End-First`, `Strand-by-Strand`, `Tentpole-First`, or `Linear`), calling `consult_assistant()` (`Slot 2`) on demand while pausing (`1` active).
2. **`Slot 0`** generates `staged/unit_{N+1}.md` uninterrupted, deciding pacing and stopping at natural dramatic beats (`rendered` vs `remaining` beats). *(Cold start `Unit 1` and post-Pivot run Mode A live-edge directly.)*
3. **`Slot 1`** executes **1 unified Audit + Cross-Review pass** on `staged/unit_{N+1}.md` (fixing mechanical slips surgically in-place; harvesting macro divergences as Story Hooks).
4. **Wait Barrier → Overlap:** Once `Unit_{N+1}` promotes (`staged/ → units/`), **`Slot 2`** commits it and updates both desks (`Slot 0` waits for any `desk_stage.md` / Beat adjustment before staging `Unit_{N+2}`, then both run concurrently `<= 2` active).

#### Cycle B: Action-First / Bottom-Up *(Live RP, TTRPG, Choice Games, Discovery — Mode A Live-Edge)*
1. **External Engine (if any) resolves mechanics first** (`d20`, HP, inventory, route gates) and passes `world_constraints`.
2. **`Slot 0` Acts First:** Streams immediate response guided by expanded `desk_stage.md` + `Slot 1`'s **`Macro Compass`** (~200 tok of off-screen pressure, secrets, active hooks). *(Optional ~2s `Slot 1` sanity gate if `strict_engine_authority` requires pre-display validation.)*
3. **Turn Gate + `Slot 2` Upward Bridge:** `Slot 2` commits `units/` (`meaning:` + `story_events` JSON), updates `entities/*.md` & `desk_stage.md` **only if a material delta occurred** (fast ~4s 1-step commit on quiet banter!), and flags `plot_significance: major | minor`.
4. **`Slot 1` Evolves Macroplot Upward:** Wakes on `major` turns, location shifts, or every ~4–5 turns (aborting/yielding gracefully if a fast player replies early so `<= 2` active holds!). Reshapes arcs, updates `debts.yaml`, and refreshes **`Macro Compass`**.

---

### 5. The Archive & Integrity Stack *(Markdown + YAML + Git + `rg`)*

*   **Flat, Genre-Agnostic Entities (`entities/<snake_case>.md`):** Categorized by free-form `kind:` YAML, never subfolders. Contains `## Invariants` (with optional `[since: epoch]`) and **`## Epoch: <id>` DAG nodes** (`### Showrunner`, `### Stage`). Continuous progression edits `## Epoch: main` in place (Git stores chapter history); new epochs fork *only* on flashbacks, time-skips, or route splits. Dead/destroyed nodes stay on disk (`status: deceased`) for Unknown Unknowns and flashbacks. Redirect stubs (`merged_into: [[target]]`) handle mystery unmaskings.
*   **Deterministic Zero-LLM Indexes (Rebuilt on Every Save/Commit):**
    *   `entities/INDEX.md`: Exposes slugs, `kind`, `aliases`, `links`, `status`, Epoch DAG chains, and exact `#Epoch/Section(tok)` costs.
    *   `units/TIMELINE.md`: Grouped by `strand` / `Unanchored`, topologically sorted via relative `after`/`before`/`parallel_with` + optional freeform `time_label`, pairing **`Slot 2`'s causal `meaning:`** with **code-extracted `[entities]`** (retroactively back-linking newly discovered entities across all prior units!).
*   **Pointer Desks & Bidirectional Debt:**
    *   `desk_showrunner.md` (`<= 3,500 tok`) & `desk_stage.md` (`<= 800 tok`): Tiny pointer lists expanded **verbatim** by code.
    *   `debts.yaml`: Tracks `UNEXPLAINED_DEBT` (macro surprises turned into twists), `DEFERRED`, and `FORWARD_PREREQUISITE` (End-First setup locks).
*   **Automatic Linter Hooks (Post-Write + `.git/hooks/pre-commit`):** Enforces YAML/JSON syntax, flat slug + alias duplicate check (`distinct_from:` escape hatch), `[[wikilink]]` resolution, `/tokenize` desk budgets, `## Invariants` `git diff` guard, `strict_engine_authority`, and Timeline/Epoch DAG cycle detection.
*   **External Archives (`archives/` & `$PATH` CLIs):** Ingested one-time (`FanFicFare`/`markitdown`/`crawl4ai`), queried via `Slot 2`'s `bash`, governed by strict precedence (`units/ > external wikis > ref fics`).

---

### 6. Live User Steering (`Taste`, `Deferral`, `Pivot`)

*   **Taste Veto:** `Slot 2` updates `reader_taste.md` inline (cleaning conflicting rules); `Slot 0` polishes `staged/` in place without re-scripting.
*   **Soft Plot Deferral:** `Slot 2` marks `DEFERRED` + `earliest_unit` in `debts.yaml`; `Slot 0` surgically rewrites only the affected beat in `staged/` (or `Slot 1` updates `Macro Compass`).
*   **Hard Plot Pivot:** Abort active slots → `git reset --hard unit_{N-1}` → truncate `Slot 1` cleanly to `unit_{N-1}` → rebuild indexes (~2 ms) → regenerate.

---
