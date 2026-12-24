# SoMind Coding Agents

**One memory, multiple coding agents.** Use the same SoMind memory store from Claude Code
and Codex without changing their tool implementations or their native conversation formats.

```mermaid
flowchart LR
  C[Claude Code] -->|Messages| P[SoMind Proxy]
  X[Codex CLI] -->|Responses HTTP/SSE| P
  P -->|assembleContext / expand / capture| A[Agent facade]
  A --> M[Memory kernel: L0 / L1 / L2, knowledge]
  P -->|native wire protocol| U[Configured model upstream]
```

## Quick start

Install the upstream CLI separately and build the workspace packages in dependency order.
See the root README for the workspace setup. Start one trusted local SoMind proxy:

```sh
pnpm --filter @so-mind/mem build
pnpm --filter @so-mind/agent build
pnpm --filter @so-mind/proxy build
pnpm --filter @so-mind/coding-agents build

node packages/proxy/dist/cli.js start --port 8788
```

Use the existing Anthropic or OpenAI API credential (or an API key for your configured
compatible upstream). The proxy forwards the original credential; it does not create,
extract, exchange or convert login/subscription credentials. Configure `--anthropic-url`
and `--openai-url` on the proxy as needed, using the upstream origin (without the trailing
`/v1` for a standard API path). Do not point the upstream back at SoMind.

From the project you want to work in, invoke the built CLI (use an absolute
path to the SoMind checkout if you are in another project):

```sh
# Existing ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN must be set.
node /path/to/so-mind/packages/coding-agents/dist/cli.js claude -- -p "Review the architecture"
# Existing OPENAI_API_KEY must be set.
node /path/to/so-mind/packages/coding-agents/dist/cli.js codex -- exec "Review the architecture"

# Interactive use, shared workspace, optional durable capture session on resume:
node /path/to/so-mind/packages/coding-agents/dist/cli.js codex --session my-task -- resume
node /path/to/so-mind/packages/coding-agents/dist/cli.js claude --session my-task -- --continue
```

The launcher assigns a namespaced SoMind session per invocation and derives the workspace
with the Agent facade's `resolveWorkspace`. It forwards all arguments after `--`, inherits
the terminal, and checks the local proxy before starting. It does not edit
`~/.claude/settings.json`, `~/.codex/config.toml`, repos, auth files or the parent environment.
Use `--workspace` when targeting a different working directory and reuse `--session` explicitly
when resuming the same capture session. The launcher session is a process-level tag, not a
guarantee of individual native thread/subagent identity; do not share it across unrelated
concurrent tasks. These tags are recall/capture metadata, not authentication or an ACL grant.

## Manual configuration (including Windows shell wrappers)

Claude Code uses the existing Messages API interface; configure in the current shell:

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8788"
$env:ANTHROPIC_CUSTOM_HEADERS = "x-so-mind-client: claude`nx-so-mind-session: claude:my-task`nx-so-mind-workspace: my-project"
claude
```

For Codex, add the following **example** custom provider to your user config
(or supply the equivalent `-c` overrides). Select a model available on your upstream.
Keep the secret in OPENAI_API_KEY, not in TOML.

```toml
model_provider = "so_mind"

[model_providers.so_mind]
name = "SoMind"
base_url = "http://127.0.0.1:8788/v1"
wire_api = "responses"
env_key = "OPENAI_API_KEY"
requires_openai_auth = false
supports_websockets = false

[model_providers.so_mind.http_headers]
"x-so-mind-session" = "codex:my-task"
"x-so-mind-workspace" = "my-project"
```

Use distinct session headers per task, or omit the session tag when it cannot be reliably
assigned (idle session distillation then cannot group that conversation). On Windows, if
the installed client is only an npm `.cmd` shim, use the manual instructions above:
the launcher deliberately does not invoke a shell or interpolate user-controlled arguments.
Do not combine the launcher with provider overrides that bypass the proxy. Managed client
policies are not overridden.

## Wire compatibility

| Endpoint | Behavior |
| --- | --- |
| POST /v1/messages | Claude Messages, memory injection + successful final-answer capture |
| POST /v1/responses | Native typed Responses input/output, memory injection + final-answer capture |
| POST /v1/chat/completions | Existing Chat Completions path |
| POST /v1/messages/count_tokens | Anthropic upstream passthrough (counts the submitted body, not injected memory) |
| POST /v1/responses/compact, /v1/responses/input_tokens | OpenAI upstream passthrough; no additional recall or capture |
| GET /v1/models, /v1/models/:id | OpenAI by default; Anthropic when its version/client header is present |
| HEAD /api/hello | Local connection probe |

Claude and Codex keep ownership of tool calls, permissions, reasoning, context window
compaction and transcript state. No tool execution by the proxy. The Responses adapter
preserves all original items and instructions; it adds the durable context in a developer
item at the input prefix and relevant context immediately before the latest actual user
message. It does not rewrite tool results, reasoning items, encrypted contents, IDs,
model settings or streaming events. Claude Messages uses its native system and text blocks;
tool-result order is preserved. This layout aims to minimize prefix churn, not guarantee
upstream cache hits. A true user/assistant pair is captured from the **original** input and
successful final response, not injected memory, reasoning, tool arguments or tool results.
Capture is bounded and best-effort; incomplete/error/tool-call turns are not learned.
As with the existing proxy, the Agent facade owns redaction, deduplication, scopes, L0 capture
and later idle-session distillation/promotion. Recall/assembly errors fail open to the original
model body. Session/task identity is never inferred from model content.

**Scope:** native stateless HTTP/SSE only. Requests that use `previous_response_id` or
`conversation` forward unchanged without recall or capture because server-managed history
could otherwise duplicate context. WebSocket, subscription OAuth, hosted/managed clients,
provider-specific signed protocols and native thread-level/subagent attribution are not
implemented by this launcher. Real gateway model capabilities and token-count differences
must be validated with the user's selected upstream. This is a local integration, not a
multi-tenant inference server. Do not expose the unauthenticated proxy to other users or
untrusted networks. Choose upstreams you trust to receive recalled content. Memory
capture is on when using the existing proxy; use a dedicated test store for experiments.

## Compatibility references

- [Claude Code gateway connection](https://code.claude.com/docs/en/llm-gateway-connect)
- [Claude Code gateway protocol](https://code.claude.com/docs/en/llm-gateway-protocol)
- [Codex configuration reference](https://developers.openai.com/codex/config-reference)
- [Responses streaming](https://developers.openai.com/api/docs/guides/streaming-responses)
- [Responses conversation state](https://developers.openai.com/api/docs/guides/conversation-state)

Run after building both packages:
```sh
node --test packages/proxy/test/coding-compat.node.mjs packages/coding-agents/test/launch.test.mjs
```
