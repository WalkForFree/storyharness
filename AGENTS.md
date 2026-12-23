# Story Harness — Prototype Engineering Contract

Read `docs/ARCHITECTURE.md`, `docs/ARCHIVE.md`, and `docs/ASSISTANT.md` before planning any task.

## Environment & Philosophy
- **Prototype priority:** Frictionless development and fast iteration on **native Windows** (`Bun + TypeScript`). Avoid premature optimization.
- **Inference:** Cloud `llama-server` (`-np 3 -kvu`) over HTTP/SSE (e.g., SSH tunnel to `http://127.0.0.1:8080` or configured endpoint). Active profile selected via `MODEL_PROFILE` (default `profiles/gemma4_26b.yaml`; frontier single-slot preset `profiles/freehand_frontier.yaml`). Context/desk targets derive dynamically from `GET /props` (`n_ctx`).
- **Storage:** Plain **Markdown + YAML + Git + `rg.exe`** (using Git Bash `bash.exe` — NO WSL2, NO `bwrap`).
- **Windows Path & Line-Ending Rule:** Normalize `\r\n` to `\n` on all repo text reads/writes, and always use POSIX forward slashes (`entities/elena.md`, `units/unit_01.md`) inside Markdown `[[wikilinks]]` and indexes.

## Hard Boundaries vs. Soft Guidance (FreeHand Model)
- **Hard Boundaries (always block commits):** Valid YAML/JSON syntax, resolving `[[wikilinks]]`, DAG cycle checks (units & entity epochs), required unit `meaning`, repo path containment, secret env-var stripping in `bash`, and `strict_engine_authority` when enabled.
- **Soft Guidance (`[LINT WARN]` / live meter, never block commits):** Desk token ratios, fuzzy entity name overlaps, non-flat `entities/` subfolder hints, `## Invariants` edits not yet linked to a debt, custom unit frontmatter keys (`passthrough()`), and context compaction timing.

## Hard Negative Constraints
1. **NO databases:** No SQLite, Postgres, vector DBs, or graph DBs.
2. **NO custom unseen CLIs:** Do NOT invent `storyctl`. `Slot 2` uses standard `bash` + `str_replace`.
3. **NO hardcoded genre fields:** Never require `wardrobe`, `injury`, `ammo`, `clock`, `weather`, `loc`, or `cast` in entity schemas or `states/`.
4. **NO `## History` in entity files:** Git holds entity versions; `units/TIMELINE.md` and `## Epoch:` DAGs handle story time.
5. **NO background `P2` maintenance daemons.**
6. **NO rendering/game-engine logic** inside core packages.
7. **NO Electron/SQLite imports** from `ref/Pagekin`.

## Verification Rule
- Every package must pass `bun test` and `tsc --noEmit` cleanly.