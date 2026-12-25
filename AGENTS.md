# AGENTS.md — SoMind engineering contract

This is the canonical repository guidance for coding agents. Read the closest package instructions if present, then the actual source and tests. [README.md](README.md) is the human-facing product overview, not an implementation contract.

## 1. Goal and boundaries

SoMind is a model-independent memory kernel plus an agent-facing memory facade. The longer-term **Agent Brain** vision is to let multiple execution environments consume permission-checked context under a common contract.

- Treat code as the source of truth. Do not implement a roadmap item, invent an API, or report a feature as shipped merely because it appears in a design.
- `packages/mem` owns storage, indexing, retrieval, graph, fusion, scoring, forgetting, provenance and primitive memory types. It must not depend on `@so-mind/agent`, orchestration, identities/role policy, a specific model gateway, or an LLM prompt.
- `packages/agent` owns identity, authorization, session capture, model-assisted distillation, profiles, lessons, knowledge ingestion, source scoping, context assembly and integration adapters.
- The local Python scheduler is a consumer of the facade, not a privileged second memory engine. It must not query memory tables directly or invent another ACL evaluator.
- The scheduler contains a local prototype and the proxy implements a local OpenAI Chat Completions and Anthropic Messages HTTP shell. The React/Vite panel is a frontend HTTP consumer for memory and scheduler APIs; it does not decide authorization. The `packages/coding-agents` adapter integrates Claude Code and Codex via their native hooks and MCP stdio tools. It must never configure their model provider, extract credentials, or route model traffic. It calls the local memory facade only. The benchmark package remains a placeholder. Do not assume a distributed scheduler or benchmark suite exists. Hook adapters and the local playground HTTP service do exist in the agent package.

## 2. Locate the code before changing it

| Concern | First place to read |
| --- | --- |
| Kernel public API, indexing, recall | `packages/mem/src/index.ts`, `memory.ts` |
| Storage and database backends | `packages/mem/src/storage/`, `shared/sqlite-*.ts`, `postgres/` |
| FTS, vector, graph, fusion and query routing | `packages/mem/src/search/`, `rag/`, `graph/`, `hybrid/` |
| Layer/track, provenance, forgetting | `packages/mem/src/layers.ts`, `track.ts`, `layered/`, `lesson/`, `forget/` |
| Agent API and managed construction | `packages/agent/src/index.ts`, `factory.ts`, `agent-memory.ts`, `agent-memory/` |
| Authorization / storage prefilter | `packages/agent/src/acl.ts`, `agent-memory/core.ts`, `agent-memory/recall.ts`; `packages/mem/src/principals.ts` |
| Beliefs, extraction validation, prompts | `packages/agent/src/beliefs.ts`, `distill/`, `distill-llm.ts`, `agent-memory/beliefs.ts` |
| Source selection and context | `packages/agent/src/agent-memory/source-scope.ts`, `assemble-context.ts`, `render-injection.ts`, `unified.ts` |
| Model configuration | `packages/agent/src/gateway/config.ts`, `env.ts`; lane-specific `chat/`, `embedding/`, `rerank/` |
| Knowledge and integration | `packages/agent/src/knowledge/`, `hooks/`, `playground/` |
| Coding clients and native hooks/MCP | `packages/coding-agents/src/`, `packages/agent/src/hooks/` |
| Scheduler API, state and task planning | `packages/scheduler/src/so_sched/api.py`, `service.py`, `store.py`, `states.py`, `plan.py`, `planner.py` |
| Context pull, matching and dispatch | `packages/scheduler/src/so_sched/memory_client.py`, `pull.py`, `recommender.py`, `dispatch.py`, `runner.py` |

Paths in a package-scoped row are relative to that package's `src/`. Inspect exported signatures, storage schemas, and actual call sites before editing.

## 3. Non-negotiable memory invariants

- **Layer and track are orthogonal.** Episodic L0 is evidence, L1 is a belief or distilled fact with history, L2 is a projection. Preserve raw evidence; derived memories carry valid `sourceIds`. Knowledge is an independent source, not a conversation layer. Do not silently constrain recall to L1/L2 or suppress undistilled/knowledge results.
- **Model proposes; deterministic code decides.** Treat model output, tool results, and imported content as untrusted data. Validate proposed actions, target IDs, immutable facet keys, source references, bounds and evidence trust before persistence. Low-trust evidence must not rewrite trusted beliefs. Keep model calls in the agent facade and preserve deterministic local paths.
- **Use the right retrieval layer.** Keep indexing, weighted rank fusion, graph expansion and forgetting in the kernel. Explain where a hit came from; preserve fallback behavior when an optional vector route is disabled or unavailable. Never install a synthetic embedder to make a vectorless run look healthy.
- **Pack only readable data.** A source list may constrain recall, never authorize access. Deduplicate before token packing; respect the budget and stable/dynamic injection separation. Reference and expansion paths must recheck authorization before returning underlying text.
- **Forget deliberately.** Preserve provenance and tombstones, keep audit reasons, and respect configured deletion guards. Do not revive soft-deleted rows on replay. Validate transactional rollback, idempotence and race behavior when altering data mutations.

## 4. Authorization and trust

- Read policy belongs in `decideRead`; write policy belongs in `authorizeWrite`. Storage principal labels are a coarse **superset** prefilter, not the final decision. Preserve the invariant: an allowed row is not excluded by the prefilter; a returned row passes final ACL.
- Strict `private` and `task` grants must retain their semantics. Require matching, nonempty task IDs for task grants. Session narrowing cannot expand a grant. Do not infer a principal or task from arbitrary user-supplied text.
- For ID-based access, keep unauthorized and nonexistent results indistinguishable at the untrusted boundary. Apply the same checks to drill-down, graph/parent expansion, exports, deletion and sharing; do not leak contents in error messages, counts or explanations beyond the caller's authorization.
- Existing trusted local/legacy paths include `scope: 'none'` (bypass) and no-role single-machine writes. Never expose them to untrusted network callers. Untagged legacy rows have compatibility behavior; new private data should be explicitly owned and marked private. Remote identity, role and task claims must be authenticated server-side.
- The intended distributed consent model is owner-approved, task-scoped, and revocable. The current role matrix has broader local admin capabilities; do not claim an owner-only distributed consent service has shipped.
- Keep credentials in environment variables or explicitly injected trusted config, not persistent settings, prompts, logs, samples, readme screenshots or Git. The scheduler credential and playground credential must remain distinct. Never forward service credentials into executors.
- Restrict repository/file access to the requested task. No permission expansion, silent escalation, or new network exposure as a side effect of a refactor.

## 5. Configuration and compatibility

- Gateway config is centralized in `resolveGatewayConfig()`. Common `baseUrl`, `token`, `relayPath` and per-lane `proxyPath`, `model`, `timeoutMs` belong there. Retain direct constructors, explicit lane overrides and legacy environment aliases. Prefer `SO_MIND_GATEWAY_BASE_URL` / `SO_MIND_GATEWAY_TOKEN`.
- Precedence: explicit lane options and shared code config > environment > persisted chat settings > defaults. Do not persist gateway secrets. Preserve opt-in/out behavior and vectorless operation.
- Maintain public ESM/CJS exports, declaration builds and existing APIs. Follow current TypeScript strictness, local conventions, import extensions and error classes. Avoid broad new dependencies, unrelated reformatting or hidden breaking changes.
- Do not turn a placeholder backend into a fake success; return/throw an honest unsupported result where implementation is absent.

## 6. Build, test, and review

- Use Python >=3.10 for scheduler; check with `PYTHONPATH=src python3 -m so_sched.cli --help` from its package. Use Node >=22.5 for the TypeScript kernel, pnpm 9, and build `@so-mind/mem` before `@so-mind/agent`.
- The current development snapshot does not track a workspace manifest or original regression tests. For local workspace builds, follow the [README quickstart](README.md#quickstart); if the manifest has since been added, use it. Do not claim full monorepo or regression-suite success while packages/tests are absent.
- Run package `build` and `typecheck` for affected packages; run real test suites when present. Use isolated temp DBs, public entry points, fake fetch or loopback in tests. Do not use real credentials, live production gateways or the user's personal memory store for tests.
- For ACL changes, test owner/non-owner, private/team/task/restricted, missing IDs, session narrowing, prefilter superset and final filtering. For storage changes, test rollback, replay, close/reopen, and deletion. For gateway changes, test config precedence, disabled lanes and failure/degradation.
- Before proposing a commit, inspect the actual diff, scan for credentials and internal identifiers, and report build/test results precisely. Limit the changes to the requested scope; no generated builds, screenshots, logs, databases or raw memory should be committed.
- If a requirement cannot be verified, identify the exact missing dependency, data, or test. Do not fabricate results. Update README status when a public capability actually changes.

## 7. Scheduler and future distributed workflow contracts

When evolving the local scheduler or implementing distributed orchestration, preserve the separation between a reusable context recipe, its task-specific snapshot, a permission-checked pull, and an execution attempt. A task plan does not confer visibility. Resolve authorization at pull time; validate state transitions deterministically, retain reasons, use explicit human consent, and treat lease expiry as uncertainty rather than proof an executor has stopped. Enforce write concurrency at the execution boundary. Do not equate a model recommendation with authorization or a successful dispatch.

## Naming and migration

The proxy serves a trusted local agent: do not expose its unauthenticated endpoint to untrusted networks or callers. Keep session/workspace tags out of upstream headers, including legacy aliases.

Use SoMind / `so-mind` and `@so-mind/*` for new code, `SO_MIND_*` for configuration. Preserve old environment aliases and existing legacy store paths; never move a database or generate another identity merely because of the rename. Both preview headers must enforce the same read-only restriction.

## Coding Agent compatibility

Keep model inference and authentication in the native client. `coding-agents` only handles native hook events and local MCP memory tools; it must not read provider credentials, set a base URL/provider, forward model traffic, or require the legacy proxy. Explicitly disable model lanes in this adapter. Reuse the Agent facade for recall, private capture, redaction, deduplication, session scoping and deterministic distillation. Never infer authorization from workspace or session tags. Host settings are generated for review/merge, never overwritten. Test through actual CLI stdio, temp SQLite, and a fake gateway verifying zero model requests.


## Event-driven collaboration branch

SoMind's core is user-centered context/memory chain assembly and cross-agent
handoff. Task Graph is authoritative for dependency decisions; event transport
is responsible for reliable wakeup, not new model inference or access rights.
Use reference-only transactional outbox, consumer idempotence, and atomic
local projection/ack. Keep LLM, memory and executor calls outside DB transactions.
A graph event cannot authorize a command. Auto execution requires explicit
assignee opt-in to their registered executor, trusted local profile, current
dependencies and consent, and no previous attempt. Lost execution requires
human reconciliation. A memory reference or grant status is not an ACL grant;
all recall goes through the existing Agent facade as the assignee.
