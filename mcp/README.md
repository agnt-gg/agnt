# AGNT MCP server

Use your AGNT from Claude, Cursor, VS Code, Windsurf, Codex, Gemini CLI or any other MCP client.

Your assistant gets one connection to everything your AGNT already has: its agents, workflows, goals, memory, plugins and the accounts you connected (Gmail, Slack, GitHub, Notion and the rest). AGNT does the work with your own accounts, so your assistant never sees a credential.

## What your assistant can do

| Tool | What it does |
|---|---|
| `agnt_ask` | Hand AGNT a task. It plans it and carries it out with everything it has, or asks one of your saved agents. Conversations continue across calls. |
| `agnt_find` | Search your tools (with their input schemas), agents, workflows, goals, skills, plugins and connected accounts. |
| `agnt_call_tool` | Run one AGNT tool directly, with no AI in between. |
| `agnt_run_workflow` | Run one of your saved workflows now and get its outputs. |
| `agnt_start_goal` | Start a long-running autonomous goal: AGNT plans the tasks, runs them and checks the result. |
| `agnt_check` | Status and result of anything still running. |
| `agnt_cancel` | Stop a conversation or pause a goal. |
| `agnt_recall` | Search your past conversations, runs, outputs and memories. |

The list is the same eight tools however many tools, plugins and agents you have, so it costs your assistant very little context.

## You need

- AGNT, running: the desktop app, a self-hosted server or your AGNT cloud instance
- Node.js 20 or later
- An AGNT API key: in AGNT, open **Settings > API keys** and create one

## Set it up

**Claude Code**

```bash
claude mcp add agnt -e AGNT_API_KEY=agnt_sk_... -- npx -y @agnt-gg/mcp
```

**Claude Desktop, Cursor, Windsurf, Gemini CLI** (the `mcpServers` section of the client's MCP config)

```json
{
  "mcpServers": {
    "agnt": {
      "command": "npx",
      "args": ["-y", "@agnt-gg/mcp"],
      "env": { "AGNT_API_KEY": "agnt_sk_..." }
    }
  }
}
```

**VS Code** (`.vscode/mcp.json`)

```json
{
  "inputs": [{ "type": "promptString", "id": "agnt-key", "description": "AGNT API key", "password": true }],
  "servers": {
    "agnt": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@agnt-gg/mcp"],
      "env": { "AGNT_API_KEY": "${input:agnt-key}" }
    }
  }
}
```

**Codex CLI** (`~/.codex/config.toml`)

```toml
[mcp_servers.agnt]
command = "npx"
args = ["-y", "@agnt-gg/mcp"]
env = { AGNT_API_KEY = "agnt_sk_..." }
```

## Settings

| Variable | Default | |
|---|---|---|
| `AGNT_API_KEY` | none | Your AGNT API key. Required. |
| `AGNT_URL` | `http://localhost:3333` | Where your AGNT runs. Set it for a cloud instance or another machine. |
| `AGNT_MCP_ACCESS` | `run` | `read`, `run` or `full`, below. |

## Access levels

- **`read`**: only `agnt_find`, `agnt_check` and `agnt_recall`. Nothing runs.
- **`run`** (default): every tool. `agnt_call_tool` runs built-in, plugin and connected-app tools, but not the ones that work directly on your computer: shell, code, file, desktop and browser tools, tool and plugin authoring, tools from your other MCP servers, and plugins that run programs. `agnt_find` marks each tool `callable` or not.
- **`full`**: `agnt_call_tool` can run those too.

`agnt_ask`, `agnt_run_workflow` and `agnt_start_goal` hand the work to AGNT, which runs it with that agent's, workflow's or goal's own tools; AGNT's orchestrator can use all of them. Use `read` to switch these off.

## Long tasks

`agnt_ask` waits up to `wait_seconds` (default 50) for an answer. If AGNT is still working, it returns the `conversation_id` straight away and AGNT carries on; your assistant gets the result with `agnt_check`. Tasks for AGNT's orchestrator also appear in the AGNT app as a conversation. Clients that show progress see each tool AGNT starts.

## Development

From the repository root:

```bash
npx vitest run mcp/test
```

`npx @agnt-gg/mcp --help` lists the settings.
