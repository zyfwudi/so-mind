# SoMind Scheduler — event-driven collaboration

SoMind is a user-centered context and memory-chain orchestrator, not an LLM
gateway or a replacement for the agent's native execution loop. The scheduler
coordinates the task graph; a task's memory plan controls context recall from
the existing Agent facade. The event flow connects them durably.

## Local first slice

```text
Requirement / existing scheduler API / executor callback
                     |
        task / intake / dispatch / grant state
                     |  same SQLite transaction
                 Outbox
                     |  local relay, atomic delivery
               Consumer Inbox
                     |  current task graph + dependency and consent checks
                 Ready view
                     |
          authorized task + registered executor
                     |  pull context through Agent facade as assignee
              existing Dispatcher / Runner
                     |
           completion -> next task event
```

The visible Inbox still shows requirements awaiting analysis and people awaiting
task confirmation. The event Inbox is a separate durable consumer ledger.
Neither replaces the other. Outbox rows carry event IDs, tenant, type, aggregate
ID, intake ID (correlation), optional causation ID, version and references; they
never carry prompts, raw results, memory text or executor credentials.

## Use it

The existing CLI and HTTP API work without starting the event loop. State
changes still record events; the loop catches up after restart. Existing
manually configured tasks are never automatically launched merely by upgrading.

```sh
cd packages/scheduler
# Normal SoMind Agent service and memory settings apply; no new provider or credentials.
# The event loop is off unless explicitly started in the trusted local profile.
PYTHONPATH=src python -m so_sched.cli --db ./scheduler.db serve --event-flow
```

The Agent facade is configured with the existing `SO_MIND_API` and
`SO_MIND_SCHEDULER_TOKEN` when available. Native agents continue to use their
own provider. A planner may use the existing optional scheduler LLM configuration;
no new inference routing is introduced.

In another terminal, use the same database and your registered SoMind member:

```sh
export PYTHONPATH=src
python -m so_sched.cli --db ./scheduler.db --user alice intake "Implement and review a feature" --event-plan
python -m so_sched.cli --db ./scheduler.db tasks
# After reviewing proposed tasks, confirm each assignment.
python -m so_sched.cli --db ./scheduler.db --user alice confirm TASK_ID --assignee alice
# Register an executor through the existing UI/CLI, then explicitly arm a task.
python -m so_sched.cli --db ./scheduler.db --user alice flow-arm TASK_ID --executor EXECUTOR_ID
# Inspect references and delivery status in the local event journal.
python -m so_sched.cli --db ./scheduler.db events --limit 100
# Revoke permission to start a future attempt (does not stop an existing run).
python -m so_sched.cli --db ./scheduler.db --user alice flow-disarm TASK_ID
```

The Panel Inbox has **Queue automatic planning**, and the task workflow's
digital-employee node has an opt-in for automatic execution. The task graph
shows projected readiness and deferral reasons. The service must be started
with `--event-flow` (or `SO_SCHED_EVENT_FLOW=1`); saving a plan on its own
does not start the loop. The HTTP equivalents are:

- `POST /sched/intakes` with `event_plan: true` — queue planning as the acting
  member; use existing optional memory recall and bounded planner. A planner
  failure falls back to a human-confirmed unsplit task per existing behavior.
- `POST /sched/tasks/{id}/plan` with
  `{"run":{"kind":"executor","executor_id":"...","auto":true}}` — explicit
  permission from the assignee, not a model suggestion.
- `GET /sched/tasks/{id}` — optional `flow` projection; older clients can
  ignore it. The authoritative task and assignment remain the source of truth.

The graph consumer never calls tools, LLMs or the memory service in a transaction.
It reevaluates current graph state; missing, cancelled or rejected prerequisites
block instead of silently proceeding. The planning and handoff workers are
separate resident loops. Only registered, non-interactive executors owned by
the assignee may be armed. Before the first automatic launch the worker checks
dependencies, existing dispatch attempts, current consent, and pulls the
assignee's memory chain. The Dispatcher revalidates authorization and reserves
the dispatch + task state atomically, then starts the executor outside the
transaction. Native agent Runner pulls again at execution (memory outage fails
closed on an armed task); HTTP/command executors use their existing scoped pull
endpoint. There is **no automatic retry after any execution attempt**, including
lost or failed attempts. Decide manually after checking external effects.

The Context Chain includes references to completed prerequisites and their
titles as relevance hints to the authorized recall, and applies the task's
configured sources and token budget. It does not implicitly copy upstream
private result text or grant new access. A result must already be captured and
shared through the Agent facade to be found by downstream recall. Automatic
semantic result capture into the Memory Graph is a later slice; avoid silently
writing under another user's identity. Existing manual memory pulls remain
available.

## Delivery guarantees and boundaries

- State and corresponding outbox records use the same SQLite transaction.
  Graph creation, assignment transitions and dispatch settlement update related
  rows atomically. External planning / launch / recall is outside that transaction.
- Local relay inserts the consumer ledger entry and marks the outbox delivered
  atomically. Unique (tenant, consumer, event ID) prevents duplicate processing.
- Inbox projection and ack commit together, rollback together; capped backoff
  and dead state for repeatedly failing projections. Planning jobs are durable,
  bounded-retry with a reclaim delay. Task graph creation rechecks under the
  write transaction. Inspect dead events via CLI; no automatic replay of tools.
- A readiness notification has a causation ID; events are not event sourcing.
  The task database is authoritative and projection is eventually consistent.
  Local single-node SQLite only, not a distributed broker or exactly-once external
  execution guarantee. If a process dies after reserving a dispatch but before
  launch or receipt, lease expiry records it as lost; the system does not guess
  whether the external side effect happened.
- No shared-cloud automatic planning/launch, no arbitrary event injection API,
  cross-tenant delivery or new model gateway. Legacy local identity remains a
  trusted machine boundary; do not expose the API to untrusted users.
- Event retention, durable timers, arbitrary event subscriptions, semantic
  Memory Graph writeback and distributed executor fencing remain follow-on work.

## Regression tests

```sh
PYTHONPATH=src python -m unittest discover -s tests -v
```

Tests use temporary SQLite databases, a deterministic planner, a mock
permission-aware MemoryClient and a recording launcher (no live model, no real
external executor). They cover state/event rollback, plan dedupe, dependency
gating, restart and redelivery, context pull, consent, uncertain attempts and
dead-letter handling.
