"""Local durable event transport. The business store remains authoritative.

No prompt, result text, credentials or memory contents are put on the bus. A
consumer resolves references against the current authorized business state.
"""
from __future__ import annotations

import json
import uuid
from typing import TYPE_CHECKING, Any

from .models import now_ms

if TYPE_CHECKING:
    from .store import Store

CONSUMER = "task-graph.v1"
MAX_ATTEMPTS = 5
EVENT_SCHEMA = """
CREATE TABLE IF NOT EXISTS event_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL,
  type TEXT NOT NULL, aggregate_id TEXT NOT NULL, intake_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL, payload TEXT NOT NULL,
  causation_id TEXT, occurred_at INTEGER NOT NULL, published_at INTEGER
);
CREATE INDEX IF NOT EXISTS ix_event_pending ON event_outbox(tenant_id, published_at, seq);
CREATE TABLE IF NOT EXISTS event_inbox (
  tenant_id TEXT NOT NULL, consumer TEXT NOT NULL, event_id TEXT NOT NULL REFERENCES event_outbox(event_id),
  state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL DEFAULT 0, processed_at INTEGER, last_error TEXT,
  PRIMARY KEY(tenant_id, consumer, event_id)
);
CREATE INDEX IF NOT EXISTS ix_event_inbox_pending ON event_inbox(tenant_id, consumer, state, available_at);
CREATE TABLE IF NOT EXISTS flow_ready (
  tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, intake_id TEXT NOT NULL,
  state TEXT NOT NULL, blockers TEXT NOT NULL, auto_requested INTEGER NOT NULL,
  event_id TEXT NOT NULL, updated_at INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  PRIMARY KEY(tenant_id, task_id)
);
CREATE INDEX IF NOT EXISTS ix_flow_ready ON flow_ready(tenant_id, state, auto_requested, next_attempt_at);
CREATE TABLE IF NOT EXISTS flow_plan_jobs (
  tenant_id TEXT NOT NULL, intake_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  PRIMARY KEY(tenant_id,intake_id)
);
"""


def emit(db, tenant: str, kind: str, aggregate_id: str, intake_id: str,
         payload: dict[str, Any], *, causation_id: str | None = None) -> str:
    """Must be called inside the business transaction, never after commit."""
    event_id = uuid.uuid4().hex
    db.execute(
        """INSERT INTO event_outbox(event_id,tenant_id,type,aggregate_id,intake_id,
           schema_version,payload,causation_id,occurred_at) VALUES(?,?,?,?,?,1,?,?,?)""",
        (event_id, tenant, kind, aggregate_id, intake_id, json.dumps(payload), causation_id, now_ms()),
    )
    return event_id


class EventStore:
    """One local relay and one graph consumer. No broker is required for v1."""

    def __init__(self, store: Store):
        self.store = store
        self.db = store._db
        self.tenant = store.tenant_id

    def relay(self, limit: int = 100) -> int:
        # Inbox insert and outbox acknowledgement share one SQLite transaction.
        # The unique key also makes re-delivery harmless.
        with self.store.atomic():
            rows = self.db.execute(
                "SELECT event_id FROM event_outbox WHERE tenant_id=? AND published_at IS NULL ORDER BY seq LIMIT ?",
                (self.tenant, limit),
            ).fetchall()
            for row in rows:
                self.db.execute(
                    "INSERT OR IGNORE INTO event_inbox(tenant_id,consumer,event_id) VALUES(?,?,?)",
                    (self.tenant, CONSUMER, row["event_id"]),
                )
                self.db.execute("UPDATE event_outbox SET published_at=? WHERE tenant_id=? AND event_id=?",
                                (now_ms(), self.tenant, row["event_id"]))
            return len(rows)

    def consume_one(self, handler) -> bool:
        event_id = None
        try:
            with self.store.atomic():
                event = self.db.execute(
                    """SELECT o.* FROM event_inbox i JOIN event_outbox o
                       ON o.event_id=i.event_id AND o.tenant_id=i.tenant_id
                       WHERE i.tenant_id=? AND i.consumer=? AND i.state='pending' AND i.available_at<=?
                       ORDER BY o.seq LIMIT 1""", (self.tenant, CONSUMER, now_ms()),
                ).fetchone()
                if event is None:
                    return False
                event_id = event["event_id"]
                # Handler may only change local durable state. Ack and projection
                # commit together; no model call, HTTP call or executor launch here.
                handler(dict(event))
                self.db.execute(
                    """UPDATE event_inbox SET state='done',processed_at=?,last_error=NULL
                       WHERE tenant_id=? AND consumer=? AND event_id=?""",
                    (now_ms(), self.tenant, CONSUMER, event_id),
                )
            return True
        except Exception:
            if event_id is None:
                raise
            # Handler transaction rolled back. Record only a bounded generic error
            # (exceptions may contain private data) and retry with capped backoff.
            with self.store.atomic():
                row = self.db.execute(
                    "SELECT attempts,state FROM event_inbox WHERE tenant_id=? AND consumer=? AND event_id=?",
                    (self.tenant, CONSUMER, event_id),
                ).fetchone()
                if row and row["state"] == "pending":
                    attempts = row["attempts"] + 1
                    self.db.execute(
                        """UPDATE event_inbox SET attempts=?, state=?,available_at=?,last_error=?
                           WHERE tenant_id=? AND consumer=? AND event_id=?""",
                        (attempts, "dead" if attempts >= MAX_ATTEMPTS else "pending",
                         now_ms() + min(60_000, 1000 * 2 ** (attempts - 1)), "graph projection failed",
                         self.tenant, CONSUMER, event_id),
                    )
            return True

    def ready_view(self, task_id: str) -> dict | None:
        with self.store._lock:
            row = self.db.execute(
                "SELECT * FROM flow_ready WHERE tenant_id=? AND task_id=?", (self.tenant, task_id),
            ).fetchone()
            return {**dict(row), "blockers": json.loads(row["blockers"]), "auto_requested": bool(row["auto_requested"])} if row else None

    def project(self, task, state: str, blockers: list[str], auto: bool, event_id: str) -> None:
        """Idempotent materialized view of readiness, not a second task state machine."""
        current = self.ready_view(task.id)
        if current and (current["state"], current["blockers"], current["auto_requested"]) == (state, blockers, auto):
            return
        self.db.execute(
            """INSERT INTO flow_ready(tenant_id,task_id,intake_id,state,blockers,auto_requested,event_id,updated_at)
               VALUES(?,?,?,?,?,?,?,?)
               ON CONFLICT(tenant_id,task_id) DO UPDATE SET state=excluded.state,blockers=excluded.blockers,
               auto_requested=excluded.auto_requested,event_id=excluded.event_id,updated_at=excluded.updated_at,
               next_attempt_at=0,last_error=NULL""",
            (self.tenant, task.id, task.intake_id, state, json.dumps(blockers), int(auto), event_id, now_ms()),
        )
        if state == "ready" and (current is None or current["state"] != "ready"):
            emit(self.db, self.tenant, "task.ready", task.id, task.intake_id,
                 {"task_id": task.id, "depends_on": task.metadata.get("depends_on", [])},
                 causation_id=event_id)

    def candidates(self, limit: int = 20) -> list[str]:
        with self.store._lock:
            return [r["task_id"] for r in self.db.execute(
                """SELECT task_id FROM flow_ready WHERE tenant_id=? AND state='ready' AND auto_requested=1
                   AND next_attempt_at<=? ORDER BY updated_at,task_id LIMIT ?""",
                (self.tenant, now_ms(), limit),
            )]

    def defer(self, task_id: str, reason: str) -> None:
        with self.store.atomic():
            self.db.execute(
                """UPDATE flow_ready SET next_attempt_at=?,last_error=? WHERE tenant_id=? AND task_id=?""",
                (now_ms() + 10_000, reason, self.tenant, task_id),
            )

    def seed(self) -> None:
        """Materialize old tasks on upgraded databases without re-running them."""
        with self.store.atomic():
            rows = self.db.execute(
                """SELECT DISTINCT t.intake_id FROM tasks t
                   LEFT JOIN flow_ready f ON f.tenant_id=t.tenant_id AND f.task_id=t.id
                   WHERE t.tenant_id=? AND f.task_id IS NULL""", (self.tenant,),
            ).fetchall()
            for row in rows:
                intake_id = row["intake_id"]
                emit(self.db, self.tenant, "graph.reconcile", intake_id, intake_id, {"intake_id": intake_id})

    def enqueue_plan(self, intake_id: str) -> None:
        self.db.execute("INSERT OR IGNORE INTO flow_plan_jobs(tenant_id,intake_id) VALUES(?,?)",
                        (self.tenant, intake_id))

    def claim_plan(self) -> str | None:
        # Lease the planning job; only its small DB transition is transactional.
        with self.store.atomic():
            row = self.db.execute(
                """SELECT intake_id FROM flow_plan_jobs WHERE tenant_id=? AND state='pending'
                   AND available_at<=? ORDER BY rowid LIMIT 1""", (self.tenant, now_ms()),
            ).fetchone()
            if not row:
                return None
            self.db.execute("UPDATE flow_plan_jobs SET available_at=? WHERE tenant_id=? AND intake_id=?",
                            (now_ms()+300_000, self.tenant, row["intake_id"]))
            return row["intake_id"]

    def settle_plan(self, intake_id: str, success: bool) -> None:
        with self.store.atomic():
            row = self.db.execute("SELECT state,attempts FROM flow_plan_jobs WHERE tenant_id=? AND intake_id=?",
                                  (self.tenant, intake_id)).fetchone()
            if not row or row["state"] != "pending":
                return
            attempts = row["attempts"] + (not success)
            self.db.execute(
                """UPDATE flow_plan_jobs SET state=?,attempts=?,available_at=?,last_error=?
                   WHERE tenant_id=? AND intake_id=?""",
                ("done" if success else "dead" if attempts >= MAX_ATTEMPTS else "pending", attempts,
                 now_ms() + min(60_000, 1000 * 2 ** attempts) if not success else 0,
                 None if success else "planning failed", self.tenant, intake_id),
            )

    def inspect(self, limit: int = 100) -> list[dict]:
        with self.store._lock:
            rows = self.db.execute(
                """SELECT o.*,i.state AS consumption,i.attempts,i.last_error FROM event_outbox o
                   LEFT JOIN event_inbox i ON i.tenant_id=o.tenant_id AND i.event_id=o.event_id AND i.consumer=?
                   WHERE o.tenant_id=? ORDER BY o.seq DESC LIMIT ?""", (CONSUMER, self.tenant, limit),
            ).fetchall()
            return [{**dict(r), "payload": json.loads(r["payload"])} for r in rows]
