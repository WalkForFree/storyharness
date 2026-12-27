# Story Harness

A headless story engine over a plain Markdown + YAML + Git archive, with a web viewer and an MCP server. Design notes are in [`docs/`](docs/).

| Part | What it is |
| :--- | :--- |
| `apps/harness` | The engine and HTTP API (port 3000) |
| `apps/web` | Live viewer and inspector (port 5173) |
| `apps/mcp` | stdio MCP server that drives the harness from a chat UI |
| `packages/` | `llm` (slots, scheduler), `repo` (archive, linter, Git), `shared` (schemas) |

## Requirements

- [Bun](https://bun.sh)
- Git, with `user.name` and `user.email` set (on Windows, Git Bash)
- [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) on `PATH`
- A `llama-server` endpoint

## Run

```bash
bun install
bun run dev:harness   # terminal 1
bun run dev:web       # terminal 2, then open http://127.0.0.1:5173
```

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `LLAMA_SERVER_URL` | `http://127.0.0.1:8080` | Model endpoint |
| `MODEL_PROFILE` | `profiles/gemma4_26b.yaml` | Model profile |
| `STORIES_ROOT` | `./stories` | Where story archives are kept |
| `PORT`, `HOST` | `3000`, `127.0.0.1` | Harness address |

Recent `llama-server` builds listen on port 9931 by default, so pass `--port 8080` or set `LLAMA_SERVER_URL`.

## Web viewer

- `?story=<id>` opens a story directly.
- Generations started elsewhere (such as through MCP) stream into the reader.
- **New story** and **Resume** on Home open the Genesis dialog. It has no reader taste field; put preferences in the premise, or add them in the Taste panel afterwards.

## MCP

The server is stdio only. It needs the harness running; the web app is needed to open `viewer_url` links.

```json
{
  "mcpServers": {
    "story": {
      "command": "bun",
      "args": ["C:/path/to/storyharness/apps/mcp/src/index.ts"],
      "env": { "HARNESS_URL": "http://127.0.0.1:3000", "WEB_URL": "http://127.0.0.1:5173" },
      "timeout_ms": 600000
    }
  }
}
```

Tools: `story_open`, `story_create`, `story_read`, `story_search`, `story_write_next`, `story_steer`. `MCP_WRITE_TIMEOUT_MS` (180000) and `MCP_CREATE_TIMEOUT_MS` (900000) set how long the server waits on the harness.

**llama.cpp built-in UI:** save the JSON as `mcp.json` and start `llama-server` with `--mcp-servers-config mcp.json` (experimental; keep the server on `127.0.0.1`). `timeout_ms` matters there because its default is 30 seconds. MCP processes run on the `llama-server` machine.

**Other stdio clients** (Claude Desktop, LM Studio, Cursor): use the same `mcpServers` block, without `timeout_ms` if the client rejects it.

**Sharing the model:** the harness exposes `/v1/chat/completions` and `/v1/models`. Chat UIs that accept an OpenAI base URL can use `http://127.0.0.1:3000/v1` so their requests are queued with story work. With `-np 4` or more, chat gets its own slot; otherwise it shares the Assistant's.

The harness has no authentication. Do not expose it to the internet.

## Check

```bash
bun run test
bun run typecheck
```
