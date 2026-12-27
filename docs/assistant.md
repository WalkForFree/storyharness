# Slot 2 — The Assistant Specification

## 1. Core Identity & Harness Setup
- **Role:** Archive-agnostic researcher, bilingual prose-to-JSON translator, dual-desk curator, and two-way bridge connecting `Slot 0` (Scene Writer / Director) and `Slot 1` (Persistent Author / Showrunner).
- **Execution:** Bounded ReAct agent (`id_slot: 2`, `llama-server -np 3 -kvu`, `stream: true`, `cache_prompt: true`, `temperature: 0.2`) with a generous safety fuse (`maxSteps` from the profile's `safety.safety_max_steps`, default 25; `maxDurationMs` default 300,000; **no** stuck-loop detector).
- **Model/Gemma-4 Thinking Rules (Tool Calls):**
  - Keep thinking enabled with `reasoning_budget_tokens` from the profile's `slot2_tool_budget_tokens` (512 in `gemma4_26b.yaml`) and `reasoning_budget_message: "\n\nI have enough to act now.\n"`.
  - Replay `reasoning_content` on assistant `tool_calls` messages across steps.
  - Do **not** include instructions about how to think/reason inside tool-enabled system prompts.
  - Keep tool parameter keys strictly alphabetical (`dictsort` safety).
- **Tool Surface (2 Standard Coding-Agent Tools — Zero Custom CLIs):**
  1. **`bash(command, timeout_sec?)`** *(native Windows Git Bash `bash.exe` + `rg.exe`; `cwd` locked to repo; `timeout_sec` clamped `5–300`, default `30`; `taskkill /PID <pid> /T /F` on timeout/abort; `stdout`+`stderr` truncated at ~`2,500` chars / `80` lines; blocks raw `git commit` and `git tag`)*:
     - Reading/searching (`rg`, `sed -n`, `head`, `tail`, `cat`, `git show/log/diff`), writing small 5–15 line pointer files (`cat << 'EOF' > desk_*.md`), batching multi-file heredocs, and calling external archive/wiki CLIs in `$PATH`.
  2. **`str_replace(path, old_string, new_string)`** *(repo-contained, `\r\n` → `\n` normalized, exact single match required)*:
     - Surgical mid-file updates inside `entities/*.md`, `debts.yaml`, `units/` frontmatter, and `reader_taste.md`.

## 2. Invisible In-Process Linters & Zero-LLM Indexes
Every file-mutating tool call runs `lintRepo()` in-process (no shell `.git/hooks/pre-commit`) and appends `[LINT OK]` or `[LINT ERR: ...]` straight into the `role: "tool"` output so `Slot 2` self-corrects:
- **Syntax & Authority:** Validates YAML/JSON (`debts.yaml`, `turn_events.json`, frontmatter) and enforces `strict_engine_authority` when attached to an external engine.
- **Flat Namespace & Anti-Duplicate Gate:** Enforces flat lowercase snake_case `entities/<slug>.md` (`kind:` freeform YAML, no subfolders). Rejects duplicate names/aliases against `INDEX.md` unless `distinct_from:` is set; transparently follows `merged_into: [[target]]` redirect stubs.
- **Invariant Guard:** Inspects `git diff` on `## Invariants`—blocking silent edits/deletions unless linked to `debts.yaml` or marked `[retcon]`.
- **Desk Budget & Pointer Verification:** Confirms all `[[path#Heading]]`, `[[path#epoch/Section]]`, and `[[units/unit.md:lines]]` pointers resolve and fit local `js-tiktoken` budgets (set by `desk_showrunner_ratio` and `desk_stage_ratio`), returning exact per-item token breakdowns on overflow.
- **Temporal DAG Cycle Detection:** Checks both `units/*.md` (`after`/`before`/`parallel_with`) and `entities/*.md` (`## Epoch:` edges) for cycles and missing targets.
- **Zero-LLM Auto-Generated Indexes** *(rebuilt on commit — never before lint passes, avoiding self-collision)*:
  - `entities/INDEX.md`: Slugs, `kind`, `status`, `aliases`, `links`, Epoch DAG topology, and exact `#epoch/Section(Nt)` token sizes.
  - `units/TIMELINE.md`: Grouped by `strand` / `## Unanchored / Liminal`, topologically sorted via `relation` + freeform `time_label`, pairing `Slot 2`'s causal `meaning:` with code-extracted `[entities]` (retroactively back-linking newly discovered entities across prior units).

## 3. KV-Cache & Context Strategy
- **Within a Request:** Keep multi-step ReAct history (`reasoning_content` + `tool_calls` + `tool` outputs) alive across steps.
- **Across Requests (Ephemeral Branching Off Cached Root):** Never carry old `bash`/`rg` traces across separate tasks, and do not call `action=erase` after every request. Always start from:
  `[Static Assistant System Prompt] + [Fresh Disk Snapshot: INDEX.md + annotated desk sizes + active debts (stale >8u flagged)] + [Task]`
  `cache_prompt: true` keeps the system prompt (and unchanged snapshots) warm while dropping previous tool tails automatically. *(Reserve `POST /slots/2?action=erase` strictly for clearing giant one-off `ingest` runs.)*
- **Live Runtime Meter (KV-Safe):** Append `[meter: step=N | ctx=X/Y (Z%) | cache=W% | elapsed=Ts]` at the end of each dynamic `role: "tool"` output (setting `nearFuse` only when `step >= maxSteps - 3`). Never mutate `messages[0]`.

## 4. Runtime Jobs (+ Explicit Setup)

### Job 1 — On-Demand Investigative Researcher *(Sync — Called by `Slot 1` via `consult_assistant`)*
- Translates plain-English requests (`recall_canon`, `check_state`, `find_hooks`, `check_ripple`, `world_research`, `verbatim`) into iterative `bash` lookups:
  - Boolean/semantic `rg` intersections across `units/TIMELINE.md`.
  - Historical entity snapshots via `git show <unit_tag>:entities/<slug>.md`.
  - External sources under `archives/` or `$PATH` CLIs (enforcing Canon Precedence: `units/ > external wikis > reference fics`).
- Returns a neutral brief (`<= 150` words; exact quotes when `verbatim: true`; strictly `"Unestablished in canon"` if absent).

### Job 2 — Post-Unit Two-Way Bridge *(After Every Completed/Promoted Unit)*
Runs over `(Completed Unit + Script/Macro Compass + Cross-Review Hook Note if Cycle A)`:
- **Material-Delta Rule:**
  - **Quiet/Routine Unit (Fast Path):** Update `units/<unit>.md` frontmatter (`strand`, optional `relation`/`time_label`, causal `meaning:`), emit `turn_events.json` (`plot_significance: minor`), skip entity file edits completely.
  - **Material Delta Occurred:**
    1. **Entities (`str_replace` / `bash`):** Create recurring/state-bearing nodes (Persistence Gate — including factions/threats recurring across 2+ units), update `#Showrunner`/`#Stage` in place within the active `## Epoch:` (forking a new `## Epoch:` **only** on flashbacks, major time-skips, or route splits), and attach `[since: <epoch>]` invariants.
    2. **Debts (`debts.yaml`):** Search `units/` via `rg` before opening `UNEXPLAINED_DEBT`, resolving payoffs, or updating `FORWARD_PREREQUISITE` / `DEFERRED` items.
    3. **External Signals & Taste:** Write qualitative `story_events` JSON (`turn_events.json`, respecting `strict_engine_authority` + setting `plot_significance: major | minor` for Cycle B `Slot 1` waking) and clean conflicting rules in `reader_taste.md` inline when a veto occurs.
    4. **Dual-Desk Curation (`cat << 'EOF' >`):** Update `desk_stage.md` (Director view for `Slot 0`) and `desk_showrunner.md` (Showrunner view for `Slot 1`: evict cold cards, promote discoveries, surface 1-hop Unknown Unknowns with `sticky:` notes).
- **Deterministic Commit:** `Slot 2` leaves edits in the working tree. `apps/harness` calls `commitUnit(repoDir, unitId)` deterministically (lint → rebuild `INDEX.md`/`TIMELINE.md` → `git add` → `git commit` → `git tag`), feeding any lint error back into `Slot 2` for a repair pass if needed. On timeout/abort/exhaustion with `revertOnFailure: true`, dirty edits revert cleanly.

### Job 3 — Tool-Less Fast Audits *(Keeps `Slot 1` KV Cache Unbroken)*
- Cycle A **`1-Pass Audit`** and Cycle B optional **`turn_gate`** run on `id_slot: 2` with `chat_template_kwargs: { enable_thinking: false }`, **no `tools`**, and `json_schema` output—preventing `Slot 1` from ever losing its persistent tool-enabled KV cache.

### Explicit One-Time Setup — Archive / Story Bible Ingestion
- Supports local `.md` file, directory of `.md` files, browser-uploaded `bibleText`, or external sources converted via `FanFicFare`/`markitdown`/`crawl4ai` into `archives/<name>/`.
- When starting from a Story Bible (`bible.md`), ingestion runs **before** `Slot 1` synthesizes `author_intent.md`: treats the Bible as authoritative canon, extracts starter `entities/*.md`, planned `FORWARD_PREREQUISITE` debts, and desk pointers, refreshes indexes, and erases the Assistant slot afterward.
- Entity ingestion works section by section, one call each. Progress reads `step N/<sections>`, while the cap is `safety_max_steps` (**Continue** adds to it). The time cap is `SLOT2_INGEST_MAX_DURATION_MS`, default 600,000.

## 5. Hard Boundaries (Never Does)
- Never writes narrative prose or alters `units/`/`staged/` story body text (frontmatter only).
- Never executes raw `git commit` or `git tag` directly.
- Never invents missing lore during lookups or reconciliation.
- Never edits `author_intent.md` (Author-owned; read-only for `Slot 2` during `consult_assistant()`).
- Never vetoes creative twists (records contradictions as `debts.yaml` hooks; only `strict_engine_authority` blocks invalid game mechanics).
- Never runs background `P2` maintenance daemons or stuck-loop detectors.