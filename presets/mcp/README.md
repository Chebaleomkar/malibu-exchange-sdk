# Zero-key MCP presets (`malibu-exchange-mcp`)

Ready-to-paste configs that add the read-only
[`malibu-exchange-mcp`](../../mcp/malibu-exchange-mcp/README.md) server to a
coding agent. The server needs **no API key, wallet key or account**: it only
calls public `GET` endpoints and verifies Ed25519 receipts offline.

## 1. Build once

```bash
git clone https://github.com/MalibuAI/malibu-exchange-sdk.git
cd malibu-exchange-sdk/mcp/malibu-exchange-mcp
npm ci && npm run build
echo "$(pwd)/bin/malibu-exchange-mcp.mjs"   # the path to paste below
```

In every file below, replace `/absolute/path/to/mcp/malibu-exchange-mcp/bin/malibu-exchange-mcp.mjs`
with the path printed above.

## 2. Pick your client

| Client | File | Where it goes |
| --- | --- | --- |
| Claude Code | [`claude-code.mcp.json`](claude-code.mcp.json) | `<project>/.mcp.json`, or run `claude mcp add malibu-exchange -- node /absolute/path/to/.../malibu-exchange-mcp.mjs` |
| Claude Desktop | [`claude-desktop.json`](claude-desktop.json) | Merge into `claude_desktop_config.json` (Settings → Developer → Edit Config), then restart |
| Cursor | [`cursor.mcp.json`](cursor.mcp.json) | `~/.cursor/mcp.json` (global) or `<project>/.cursor/mcp.json` |
| OpenCode | [`opencode.json`](opencode.json) | Merge the `mcp` block into `opencode.json` (project) or `~/.config/opencode/opencode.json` |
| Codex CLI | [`codex.config.toml`](codex.config.toml) | Append to `~/.codex/config.toml` |
| Cline | [`cline.mcp.json`](cline.mcp.json) | Cline → MCP Servers → Configure → `cline_mcp_settings.json` |
| Native Code | [`native-code.mcp.json`](native-code.mcp.json) | `native-code.exe app mcp.add --input native-code.mcp.json`, or Settings → MCP → Add server (stdio) |

If a file already has an `mcpServers` (or `mcp`) block, add the
`malibu-exchange` entry to it rather than replacing the file.

## 3. Optional environment

All optional; none are secrets.

| Variable | Default | Effect |
| --- | --- | --- |
| `MALIBU_EXCHANGE_BASE_URL` | `https://exchange.malibu.tech` | Point at another deployment |
| `MALIBU_EXCHANGE_TIMEOUT_MS` | `15000` | Per-request timeout, including body download |
| `MALIBU_EXCHANGE_MAX_RESPONSE_BYTES` | `4194304` (4 MiB) | Larger responses fail fast with a clear error |

Most clients accept an `"env": { ... }` object next to `command`/`args`.

## 4. Try it

- "List the active Malibu Exchange models and their best all-in prices."
- "Compare live offers for `deepseek-v4.1-flash-1214`."
- "Show the verification verdict for the cheapest offer."
- "Verify this receipt bundle offline."
