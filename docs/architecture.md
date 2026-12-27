Here is the **consolidated, final Story Engine Architecture**—unifying both `split_slots` (3-slot `gemma4_26b.yaml`) and `freehand_single` (`freehand_frontier.yaml`) execution modes, the archive layer, and the headless I/O boundary.

> **FreeHand Profile Model:** Magic numbers and model crutches live in `profiles/*.yaml` (`MODEL_PROFILE`), and soft context/desk/rolling-prose targets derive dynamically from `GET /props` (`n_ctx` / `total_slots`). `lintRepo()` enforces **hard boundaries** (YAML/JSON syntax, `[[wikilinks]]`, DAG cycles, required unit `meaning`, path containment, `strict_engine_authority`, stripped `bash` secrets) while downgrading heuristics (`ENTITY_COLLISION`, desk ratio overages, `INVARIANT_GUARD`, subfolder hints) to non-blocking `[LINT WARN]` feedback.

---

### 1. System Boundary & Core Contract

The core is a **headless Story Engine Kernel**. Game rendering (sprites, display pacing) and deterministic game mechanics (RNG, HP, inventory/affection math) belong to whatever external consumer attaches to it.

The repo ships two consumers, both outside the core packages: `apps/web` (viewer and inspector) and `apps/mcp` (stdio MCP server). `GET /api/stories/:id/events` streams every generation for a story, whoever started it. The harness also proxies `/v1/chat/completions` and `/v1/models` to `llama-server` through the slot scheduler.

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
   `[Voice + narrative_profile + reader_taste] + [Rolling Published Units]` *(100% cached prefix!)* followed by **`[CURRENT expanded desk_stage.md + Macro Compass / Active Beats + Plain-English world_constraints]`** *(replaced—never stacked—per turn!)* Rolled cleanly at Arc breaks.
   *KV cache note:* the rolling prose block reliably hits the prefix cache only when it is updated incrementally (appended to) or backed by a matching `llama-server` checkpoint. Dropping the oldest unit to stay within budget changes the prefix and forces re-evaluation.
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

#### Scene Director (`Slot 0`) Specification

Film-crew model: `Slot 1` is the **Showrunner** (why a turn matters across arcs), `Slot 2` the **Script Supervisor** (what is true on set), and `Slot 0` the **Director on set** (how the moment is lived). It is pure natural-language craft with no tools, JSON, or bookkeeping.

**By cycle:** in **Cycle A** (script-first) it dramatizes the single active beat under the queue's and that beat's `canon_locks`. In **Cycle B** (action-first) it is the live front line, answering `external_input` and resolved outcomes with `macro_compass.md` as background pressure.

**The 6 pillars:**
1. **Time elasticity & the cut:** stretches a glance or compresses a journey, and ends at the strongest natural cut.
2. **Dialogue, subtext & voice:** turns intent and `### Stage` traits into pauses, deflections, and body language, never recited themes.
3. **Spatial blocking & cinematography:** keeps bodies, light, line of sight, and props coherent.
4. **Medium & taste adaptation:** tunes cadence, interiority, dialogue density, and length to the narrative profile and `reader_taste.md`.
5. **Active grounded micro-worldbuilding:** extrapolates wear, food, signage, routines, idioms, flavor props, and unnamed workers from world canon. Never a bare white room or generic genre wallpaper.
6. **Productive creative divergence:** follows an unplanned turn that respects canon locks. `Slot 2` may later harvest recurring texture into `### Stage` or minor entities, and open threads into `debts.yaml`.

| `Slot 0` sees | `Slot 0` is blind to |
| :--- | :--- |
| Narrative profile, `reader_taste.md`, recent committed units | `author_intent.md` |
| Expanded `desk_stage.md` (`## Invariants`, `### Stage`) | `desk_showrunner.md`, `### Showrunner` |
| `world_constraints` (plain English) | Raw repo files, `archives/`, `debts.yaml` (unless linked on `desk_stage.md`) |
| The active beat (Cycle A), or `macro_compass.md` + `external_input` (Cycle B) | Token budgets and `DEFERRED` secrets kept off its inputs |

**Hard walls:**
- No macro invention: factions or guilds, magic or metaphysical laws, cosmic threats, major lore, or plot-solving macguffins.
- No mechanical fabrication under `strict_engine_authority: true`: texture is fine; weapons, keys, loot, currency, healing, or unapproved travel are not.
- No overriding `world_constraints`.
- No hijacking the PC under `agency_lock: true`.
- No breaking locks, spoiling `DEFERRED` secrets, plotting ahead, or emitting JSON or tool output.

---

### 4. Dual Bidirectional Execution Cycles

The middleware runs **Cycle A** (Script-First) or **Cycle B** (Action-First)—and can switch between them mid-story:

#### Cycle A: Script-First / Top-Down *(Plotted Novels, Mysteries, Cutscenes — Mode B `max_lead = 1`)*
1. **`Slot 1`** plans a non-linear **3-Unit Beat Queue** (`End-First`, `Strand-by-Strand`, `Tentpole-First`, or `Linear`), calling `consult_assistant()` (`Slot 2`) on demand while pausing (`1` active).
2. **`Slot 0`** generates `staged/unit_{N+1}.md` uninterrupted, rendering one queued beat per unit and deciding its pacing and where to cut. *(Cold start `Unit 1` and post-Pivot run Mode A live-edge directly.)*
3. **`Slot 1`** executes **1 unified Audit + Cross-Review pass** on `staged/unit_{N+1}.md` (fixing mechanical slips surgically in-place; harvesting macro divergences as Story Hooks).
4. **Wait Barrier → Overlap:** Once `Unit_{N+1}` promotes (`staged/ → units/`), **`Slot 2`** commits it and updates both desks (`Slot 0` waits for any `desk_stage.md` / Beat adjustment before staging `Unit_{N+2}`, then both run concurrently `<= 2` active).

#### Cycle B: Action-First / Bottom-Up *(Live RP, TTRPG, Choice Games, Discovery — Mode A Live-Edge)*
1. **External Engine (if any) resolves mechanics first** (`d20`, HP, inventory, route gates) and passes `world_constraints`.
2. **`Slot 0` Acts First:** Streams immediate response guided by expanded `desk_stage.md` + `Slot 1`'s **`Macro Compass`** (~200 tok of off-screen pressure and active hooks; no spoilers, since `Slot 0` reads it). *(Optional ~2s `Slot 1` sanity gate if `strict_engine_authority` requires pre-display validation.)*
3. **Turn Gate + `Slot 2` Upward Bridge:** `Slot 2` commits `units/` (`meaning:` + `story_events` JSON), updates `entities/*.md` & `desk_stage.md` **only if a material delta occurred** (fast ~4s 1-step commit on quiet banter!), and flags `plot_significance: major | minor`.
4. **`Slot 1` Evolves Macroplot Upward:** Wakes on `major` turns, location shifts, or every ~4–5 turns (aborting/yielding gracefully if a fast player replies early so `<= 2` active holds!). Reshapes arcs, updates `debts.yaml`, and refreshes **`Macro Compass`**.

---

### 5. The Archive & Integrity Stack *(Markdown + YAML + Git + `rg`)*

*   **Flat, Genre-Agnostic Entities (`entities/<snake_case>.md`):** Categorized by free-form `kind:` YAML, never subfolders. Contains `## Invariants` (with optional `[since: epoch]`) and **`## Epoch: <id>` DAG nodes** (`### Showrunner`, `### Stage`). Continuous progression edits `## Epoch: main` in place (Git stores chapter history); new epochs fork *only* on flashbacks, time-skips, or route splits. Dead/destroyed nodes stay on disk (`status: deceased`) for Unknown Unknowns and flashbacks. Redirect stubs (`merged_into: [[target]]`) handle mystery unmaskings.
*   **Deterministic Zero-LLM Indexes (Rebuilt on Every Save/Commit):**
    *   `entities/INDEX.md`: Exposes slugs, `kind`, `aliases`, `links`, `status`, Epoch DAG chains, and exact `#Epoch/Section(tok)` costs.
    *   `units/TIMELINE.md`: Grouped by `strand` / `Unanchored`, topologically sorted via relative `after`/`before`/`parallel_with` + optional freeform `time_label`, pairing **`Slot 2`'s causal `meaning:`** with **code-extracted `[entities]`** (retroactively back-linking newly discovered entities across all prior units!).
*   **Pointer Desks & Bidirectional Debt:**
    *   `desk_showrunner.md` (`desk_showrunner_ratio`, default 15% of slot context) & `desk_stage.md` (`desk_stage_ratio`, default 5%): Tiny pointer lists expanded **verbatim** by code.
    *   `debts.yaml`: Tracks `UNEXPLAINED_DEBT` (macro surprises turned into twists), `DEFERRED`, and `FORWARD_PREREQUISITE` (End-First setup locks).
*   **Automatic Linter Hooks (in-process, on write and before commit; no Git hooks are installed):** Enforces YAML/JSON syntax, flat slug + alias duplicate check (`distinct_from:` escape hatch), `[[wikilink]]` resolution, desk budgets, `## Invariants` `git diff` guard, `strict_engine_authority`, and Timeline/Epoch DAG cycle detection.
*   **External Archives (`archives/` & `$PATH` CLIs):** Ingested one-time (`FanFicFare`/`markitdown`/`crawl4ai`), queried via `Slot 2`'s `bash`, governed by strict precedence (`units/ > external wikis > ref fics`).

---

### 6. Live User Steering (`Taste`, `Deferral`, `Pivot`)

*   **Taste Veto:** the harness appends the line to `reader_taste.md` and sends `Slot 1` a `[Reader Taste Update]` note. If a unit is staged, `Slot 0` polishes it in place and `Slot 1` audits the result.
*   **Taste at creation:** `readerTaste` is saved to `reader_taste.md` before `author_intent.md` is drafted, but the intent draft does not read it. `Slot 0` does.
*   **Soft Plot Deferral:** the harness marks `DEFERRED` + `earliest_unit` in `debts.yaml`; `Slot 0` surgically rewrites only the affected beat in `staged/` (or `Slot 1` updates `Macro Compass`).
*   **Hard Plot Pivot:** Abort active slots → `git reset --hard unit_{N-1}` → truncate `Slot 1` cleanly to `unit_{N-1}` → rebuild indexes (~2 ms) → regenerate.

---
