# SoMind Coding Agents

**One memory, many agents. Their own models.**

SoMind is a memory integration, not an inference provider. Claude Code and Codex
continue to communicate directly with their existing model providers using their existing
login, API credentials, subscription, configuration, tools and permission policies.
This package never changes a model provider, intercepts model API traffic, or starts an
inference proxy. No model API key is required by this adapter.

```mermaid
flowchart LR
  C[Claude Code] -->|Native inference| A[Claude provider]
  X[Codex] -->|Native inference| B[Codex provider]
  C -->|Native hooks + MCP stdio| S[SoMind Coding Agents]
  X -->|Native hooks + MCP stdio| S
  S --> F[Agent memory facade]
  F --> M[Memory kernel and SQLite]
```

## 1. Build

From the SoMind repository, with Node >=22.5 and pnpm 9 (see the root README for
workspace setup):

```sh
pnpm build:mem
pnpm build:agent
pnpm build:coding-agents
```

Use the absolute path to `packages/coding-agents/dist/cli.js` below as
`/path/to/so-mind/packages/coding-agents/dist/cli.js`. On Windows use your actual Windows
path in quotes. No Proxy process or listening port is needed.

All components can point to one existing local memory directory with `--store-dir`.
If omitted, the adapter uses SoMind's standard global storage path
(`SO_MIND_DIR` or `~/.so-mind`). Passing `--workspace` explicitly selects a project
for recall ranking and capture tagging; otherwise the facade derives a key from the
working directory. The MCP host's process cwd may differ from the hook cwd; use the
same explicit workspace when registering both for one project. Workspace is metadata,
not a permission grant. The identity and access checks remain in AgentMemory.

## 2. Native Codex or Claude MCP (manual memory)

Run in the project you want to use. The clients configure and launch the local MCP
stdio process themselves. Use the same store path for both clients:

```sh
codex mcp add somind -- node "/path/to/so-mind/packages/coding-agents/dist/cli.js" mcp --store-dir "/path/to/memory" --workspace my-project
claude mcp add --transport stdio somind -- node "/path/to/so-mind/packages/coding-agents/dist/cli.js" mcp --store-dir "/path/to/memory" --workspace my-project
```

Check `codex mcp list` or `claude mcp list` and restart the native session if necessary.
Then ask the client to use SoMind to look up a previous architectural decision, or
explicitly ask it to remember a fact.

| MCP tool | Behavior |
| --- | --- |
| memory_recall | Search current user's readable memories, favouring the workspace; excludes raw session evidence |
| memory_get | Get a readable memory by id; optional `include_evidence: true` expands ACL-checked original L0 evidence |
| memory_remember | Write a user-approved private L0 note; redact and deduplicate via AgentMemory; not an authoritative model-derived belief |

The stdio service implements the initialize/tools/list/tools/call JSON-RPC handshake
for MCP versions 2024-11-05 through 2025-11-25. It exposes no network listener,
sampling, privileged role/visibility changes, deletion, or task execution. It is
intended for local, trusted clients, not multi-tenant hosting.

## 3. Native Hooks (automatic context, optional capture)

Generate the native hook configuration without modifying any client settings:

```sh
node "/path/to/so-mind/packages/coding-agents/dist/cli.js" config codex --store-dir "/path/to/memory" --workspace my-project
node "/path/to/so-mind/packages/coding-agents/dist/cli.js" config claude --store-dir "/path/to/memory" --workspace my-project
```

Merge the printed `hooks` object into the target client's existing configuration, not
overwriting unrelated hooks. For Codex use `$CODEX_HOME/hooks.json` (normally
`~/.codex/hooks.json`) or trusted project `.codex/hooks.json`. For Claude Code use
`~/.claude/settings.json` or project `.claude/settings.local.json`. Use project-specific
configuration when a fixed workspace label is selected; otherwise omit the label for
global dynamic project detection. Review and approve hooks using the client's native
trust flow. Support depends on installed client version.

Append `--capture` to the **config** command if you want automatic conversation
capture. The generated Stop and Interrupt hooks are included only when capture is
explicitly enabled. The default does not retain prompts or answers.

| Native event | Behavior |
| --- | --- |
| SessionStart | Reset session's injection fingerprints, load memory context, return `additionalContext` |
| UserPromptSubmit | Query-aware recall, session-aware deduplication, return `additionalContext`; optionally stage the redacted prompt |
| Stop (opt-in) | Match the pending prompt to the native session/turn, capture redacted Q/A into private L0, run local deterministic distillation (a topic gist, not semantic fact extraction) |
| Interrupt / Claude StopFailure | Discard the pending prompt; no failed answer capture |
| SessionEnd | Clear injection fingerprints; pending prompt removed when its event id is available; expired pending files pruned on next capture |

Codex supplies a native `turn_id`; Claude Code normally exposes a session id, so a
single pending prompt slot is used per native Claude session. Native session ids are
hashed and namespaced by client before being passed to the facade. No transcript
file, tool input/output, model credentials or underlying provider log is read.
The optional prompt staging is redacted and time-limited (12 hours, pruned on next
capture); an atomic claim avoids double capture on repeated Stop. If a host crashes,
a hook misses its event, or another Stop hook continues the task, this best-effort
pairing is not a guarantee of final native transcript completeness. Hooks only add
context, never return block/approve/continue decisions. Missing context or a memory
failure does not intentionally stop the agent.

## 4. Boundaries and migration

The adapter explicitly disables embedding, chat and remote reranking, even when
the host environment has API keys or gateway settings. Recall and deterministic
distillation use the local facade. Other separately configured SoMind services
may still have their own optional model-backed memory processing; the coding integration
does not invoke those model lanes or pass host credentials to them.

The previous experimental model-provider launcher is removed. If you configured
a temporary `so_mind` model provider using that example, launch your client normally
and restore its original provider if you changed the default. Do not point the client
base URL at SoMind. The historical, independent proxy package remains separate from
this integration and is not required.

## 5. Verification

After building, run:

```sh
node --test packages/coding-agents/test/integration.test.mjs
```

The fixture tests launch the built CLI, emulate native hook payloads and exercise a
real local SQLite memory store, validate MCP stdio discovery/read/write, and assert
that a fake model gateway receives zero requests even under a gateway-configured
host environment. They do not run a live model or establish exact compatibility
with every version of either native client. No subagent transcript parsing or scheduler
delegation is enabled.

Native references:
- [Codex hooks](https://developers.openai.com/codex/hooks) and [Codex MCP](https://developers.openai.com/codex/mcp)
- [Claude Code hooks](https://code.claude.com/docs/en/hooks) and [Claude Code MCP](https://code.claude.com/docs/en/mcp)
- [MCP tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
