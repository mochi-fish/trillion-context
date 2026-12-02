---
description: One-time setup — route Claude Code through the local trillion-context proxy
allowed-tools: Bash(trillion --version), Bash(npm install -g*trillion-context*), Bash(trillion plugin install claude*)
---

Run the native trillion-context installer for the Claude Code lane, then tell the user to restart. Steps:

1. Check the CLI: run `trillion --version`. If `trillion` is not installed, first run `npm install -g @mochi-fish/trillion-context --prefix=~/.local`.
2. Run the installer: `trillion plugin install claude`.
3. Report exactly what the installer printed. It pins `ANTHROPIC_BASE_URL` to a local proxy in settings.json (a foreign value is never overwritten — it is reported instead), sets `DISABLE_AUTO_COMPACT=1` so trillion-context owns compression, and registers the `/acp-cache` command plus the trillion MCP tools (MCP server `bili`).

Then instruct the user: **restart Claude Code** — the new environment takes effect on the next launch, and every message then flows through the local trillion-context proxy, so month-long sessions compress automatically.

Notes:
- If the installer reported a foreign `ANTHROPIC_BASE_URL` was left untouched, tell the user to unset it (or set `TRILLION_CLAUDE_UPSTREAM` to the desired upstream) and run `/trillion-setup` again.
- After restart, `/acp-cache` shows compression stats, and the `acp_status` MCP tool reports live state.
