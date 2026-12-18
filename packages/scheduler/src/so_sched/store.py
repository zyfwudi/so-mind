from __future__ import annotations

import json
import os
import sqlite3
import threading
from dataclasses import asdict
from pathlib import Path
from typing import Any

from .models import (
    LOCAL_TENANT,
    Assignment,
    Advice,
    Dispatch,
    Executor,
    GrantRequest,
    Intake,
    Member,
    Recommendation,
    Task,
    now_ms,
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS intakes (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  source_type TEXT NOT NULL, source_id TEXT,
  content TEXT NOT NULL, created_by TEXT, metadata TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_intake_source
  ON intakes(tenant_id, source_type, source_id) WHERE source_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  intake_id TEXT NOT NULL REFERENCES intakes(id),
  parent_task_id TEXT REFERENCES tasks(id),
  status TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
  assigned_user_id TEXT, memory_task_id TEXT,
  recommendations TEXT NOT NULL, auto_dispatch INTEGER NOT NULL,
  confirmed_by TEXT, confirmed_at INTEGER, result TEXT, reason TEXT NOT NULL,
  metadata TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_tasks_status ON tasks(tenant_id, status);
CREATE INDEX IF NOT EXISTS ix_tasks_intake ON tasks(intake_id);
CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id), assigned_to TEXT NOT NULL,
  status TEXT NOT NULL, reason TEXT NOT NULL,
  confirmed_at INTEGER, claimed_at INTEGER, pulled_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(tenant_id, task_id, assigned_to)
);
CREATE INDEX IF NOT EXISTS ix_asgn_user ON assignments(tenant_id, assigned_to, status);
CREATE TABLE IF NOT EXISTS members (
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  display_name TEXT NOT NULL, roles TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);
CREATE TABLE IF NOT EXISTS grant_requests (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id), memory_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL, needed_by TEXT NOT NULL, reason TEXT NOT NULL,
  status TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(tenant_id, task_id, memory_id, needed_by)
);
CREATE INDEX IF NOT EXISTS ix_grant_owner ON grant_requests(tenant_id, owner_user_id, status);
CREATE TABLE IF NOT EXISTS executors (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
  spec TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(tenant_id, owner_user_id, name)
);
CREATE TABLE IF NOT EXISTS dispatches (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id), executor_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL, attempt INTEGER NOT NULL, retry_of TEXT,
  status TEXT NOT NULL, outcome TEXT, token_hash TEXT, lease_until INTEGER,
  summary TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_disp_task ON dispatches(tenant_id, task_id, attempt);
CREATE INDEX IF NOT EXISTS ix_disp_open ON dispatches(tenant_id, status, lease_until);
CREATE TABLE IF NOT EXISTS advice (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id), requested_by TEXT NOT NULL,
  status TEXT NOT NULL, proposal TEXT NOT NULL, trace TEXT NOT NULL,
  llm_calls INTEGER NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_advice_task ON advice(tenant_id, task_id, created_at);
"""


def default_db_path() -> Path:
    base = os.environ.get("SO_SCHED_DB")
    if base:
        return Path(base)
    current = Path.home() / ".so-mind"
    legacy = Path.home() / ".so-memory"
    return (legacy if not current.exists() and legacy.exists() else current) / "scheduler.db"


def _dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


class Store:
    """Scheduling metadata only. Memories stay in so-mind and are never copied here."""

    def __init__(self, path: str | Path = ":memory:", tenant_id: str = LOCAL_TENANT) -> None:
        self.tenant_id = tenant_id
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        # One connection shared by the HTTP server threads; the lock serialises writers.
        self._db = sqlite3.connect(str(path), check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA foreign_keys = ON")
        self._lock = threading.RLock()
        with self._lock:
            self._db.executescript(SCHEMA)

    def close(self) -> None:
        with self._lock:
            self._db.close()

    # intakes -----------------------------------------------------------------

    def add_intake(self, intake: Intake) -> tuple[Intake, bool]:
        """Insert, or return the existing intake for the same (source_type, source_id)."""
        with self._lock:
            if intake.source_id is not None:
                row = self._db.execute(
                    "SELECT * FROM intakes WHERE tenant_id=? AND source_type=? AND source_id=?",
                    (self.tenant_id, intake.source_type, intake.source_id),
                ).fetchone()
                if row:
                    return self._intake(row), False
            self._db.execute(
                "INSERT INTO intakes VALUES (?,?,?,?,?,?,?,?)",
                (
                    intake.id,
                    self.tenant_id,
                    intake.source_type,
                    intake.source_id,
                    intake.content,
                    intake.created_by,
                    _dump(intake.metadata),
                    intake.created_at,
                ),
            )
            self._db.commit()
            return intake, True

    def get_intake(self, intake_id: str) -> Intake | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM intakes WHERE id=? AND tenant_id=?", (intake_id, self.tenant_id)
            ).fetchone()
        return self._intake(row) if row else None

    def update_intake_metadata(self, intake_id: str, patch: dict[str, Any]) -> Intake | None:
        """Merge keys into an intake's metadata under the lock; a None value removes the key."""
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM intakes WHERE id=? AND tenant_id=?", (intake_id, self.tenant_id)
            ).fetchone()
            if row is None:
                return None
            meta = json.loads(row["metadata"])
            for key, value in patch.items():
                if value is None:
                    meta.pop(key, None)
                else:
                    meta[key] = value
            self._db.execute("UPDATE intakes SET metadata=? WHERE id=?", (_dump(meta), intake_id))
            self._db.commit()
            return self._intake({**dict(row), "metadata": _dump(meta)})

    def delete_intake(self, intake_id: str) -> bool:
        """Remove an intake that never produced a task. One that did is history and stays."""
        with self._lock:
            used = self._db.execute(
                "SELECT 1 FROM tasks WHERE intake_id=? AND tenant_id=? LIMIT 1", (intake_id, self.tenant_id)
            ).fetchone()
            if used:
                return False
            cur = self._db.execute("DELETE FROM intakes WHERE id=? AND tenant_id=?", (intake_id, self.tenant_id))
            self._db.commit()
            return cur.rowcount > 0

    def split_intake_ids(self) -> set[str]:
        with self._lock:
            rows = self._db.execute("SELECT DISTINCT intake_id FROM tasks WHERE tenant_id=?", (self.tenant_id,)).fetchall()
        return {r["intake_id"] for r in rows}

    def list_intakes(self, limit: int = 100) -> list[Intake]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM intakes WHERE tenant_id=? ORDER BY created_at DESC LIMIT ?",
                (self.tenant_id, limit),
            ).fetchall()
        return [self._intake(r) for r in rows]

    # tasks -------------------------------------------------------------------

    def save_task(self, task: Task) -> Task:
        with self._lock:
            self._db.execute(
                f"INSERT OR REPLACE INTO tasks VALUES ({','.join('?' * 18)})",
                (
                    task.id,
                    self.tenant_id,
                    task.intake_id,
                    task.parent_task_id,
                    task.status,
                    task.title,
                    task.description,
                    task.assigned_user_id,
                    task.memory_task_id,
                    _dump([asdict(r) for r in task.recommendations]),
                    int(task.auto_dispatch),
                    task.confirmed_by,
                    task.confirmed_at,
                    task.result,
                    task.reason,
                    _dump(task.metadata),
                    task.created_at,
                    task.updated_at,
                ),
            )
            self._db.commit()
        return task

    def get_task(self, task_id: str) -> Task | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM tasks WHERE id=? AND tenant_id=?", (task_id, self.tenant_id)
            ).fetchone()
        return self._task(row) if row else None

    def list_tasks(
        self,
        status: str | None = None,
        parent: str | None = None,
        intake_id: str | None = None,
        limit: int = 200,
    ) -> list[Task]:
        sql, args = "SELECT * FROM tasks WHERE tenant_id=?", [self.tenant_id]
        for col, val in (("status", status), ("parent_task_id", parent), ("intake_id", intake_id)):
            if val is not None:
                sql += f" AND {col}=?"
                args.append(val)
        # rowid breaks ties: tasks added within the same millisecond keep the order they were added in.
        sql += " ORDER BY created_at ASC, rowid ASC LIMIT ?"
        args.append(limit)
        with self._lock:
            rows = self._db.execute(sql, args).fetchall()
        return [self._task(r) for r in rows]

    # assignments -------------------------------------------------------------

    def save_assignment(self, a: Assignment) -> Assignment:
        """Upsert on (task_id, assigned_to): assigning the same person twice is a no-op."""
        with self._lock:
            row = self._db.execute(
                "SELECT id FROM assignments WHERE tenant_id=? AND task_id=? AND assigned_to=?",
                (self.tenant_id, a.task_id, a.assigned_to),
            ).fetchone()
            if row:
                a.id = row["id"]
            a.updated_at = now_ms()
            self._db.execute(
                "INSERT OR REPLACE INTO assignments VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (
                    a.id,
                    self.tenant_id,
                    a.task_id,
                    a.assigned_to,
                    a.status,
                    a.reason,
                    a.confirmed_at,
                    a.claimed_at,
                    a.pulled_at,
                    a.created_at,
                    a.updated_at,
                ),
            )
            self._db.commit()
        return a

    def get_assignment(self, task_id: str, user_id: str) -> Assignment | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM assignments WHERE tenant_id=? AND task_id=? AND assigned_to=?",
                (self.tenant_id, task_id, user_id),
            ).fetchone()
        return self._assignment(row) if row else None

    def todos(self, user_id: str, statuses: tuple[str, ...] = ("assigned", "claimed")) -> list[Assignment]:
        marks = ",".join("?" for _ in statuses)
        with self._lock:
            rows = self._db.execute(
                f"SELECT * FROM assignments WHERE tenant_id=? AND assigned_to=? "
                f"AND status IN ({marks}) ORDER BY created_at ASC",
                (self.tenant_id, user_id, *statuses),
            ).fetchall()
        return [self._assignment(r) for r in rows]

    def delete_assignments(self, task_id: str) -> None:
        with self._lock:
            self._db.execute(
                "DELETE FROM assignments WHERE tenant_id=? AND task_id=?", (self.tenant_id, task_id)
            )
            self._db.commit()

    # members -----------------------------------------------------------------

    def save_member(self, m: Member) -> Member:
        with self._lock:
            self._db.execute(
                "INSERT OR REPLACE INTO members VALUES (?,?,?,?,?,?)",
                (self.tenant_id, m.user_id, m.agent_id, m.display_name, _dump(m.roles), m.created_at),
            )
            self._db.commit()
        return m

    def get_member(self, user_id: str) -> Member | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM members WHERE tenant_id=? AND user_id=?", (self.tenant_id, user_id)
            ).fetchone()
        return self._member(row) if row else None

    def list_members(self) -> list[Member]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM members WHERE tenant_id=? ORDER BY user_id", (self.tenant_id,)
            ).fetchall()
        return [self._member(r) for r in rows]

    def delete_member(self, user_id: str) -> bool:
        with self._lock:
            cur = self._db.execute(
                "DELETE FROM members WHERE tenant_id=? AND user_id=?", (self.tenant_id, user_id)
            )
            self._db.commit()
            return cur.rowcount > 0

    # grant requests ----------------------------------------------------------

    def add_grant(self, g: GrantRequest) -> tuple[GrantRequest, bool]:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM grant_requests WHERE tenant_id=? AND task_id=? AND memory_id=? "
                "AND needed_by=?",
                (self.tenant_id, g.task_id, g.memory_id, g.needed_by),
            ).fetchone()
            if row:
                return self._grant(row), False
            self._db.execute(
                "INSERT INTO grant_requests VALUES (?,?,?,?,?,?,?,?,?)",
                (
                    g.id,
                    self.tenant_id,
                    g.task_id,
                    g.memory_id,
                    g.owner_user_id,
                    g.needed_by,
                    g.reason,
                    g.status,
                    g.created_at,
                ),
            )
            self._db.commit()
            return g, True

    def list_grants(self, owner: str | None = None, status: str | None = "open") -> list[GrantRequest]:
        sql, args = "SELECT * FROM grant_requests WHERE tenant_id=?", [self.tenant_id]
        if owner is not None:
            sql += " AND owner_user_id=?"
            args.append(owner)
        if status is not None:
            sql += " AND status=?"
            args.append(status)
        sql += " ORDER BY created_at ASC"
        with self._lock:
            rows = self._db.execute(sql, args).fetchall()
        return [self._grant(r) for r in rows]

    def set_grant_status(self, grant_id: str, status: str) -> bool:
        with self._lock:
            cur = self._db.execute(
                "UPDATE grant_requests SET status=? WHERE id=? AND tenant_id=?",
                (status, grant_id, self.tenant_id),
            )
            self._db.commit()
            return cur.rowcount > 0

    # executors ---------------------------------------------------------------

    def save_executor(self, e: Executor) -> Executor:
        """Upsert on (owner, name): registering the same name again replaces its spec."""
        with self._lock:
            row = self._db.execute(
                "SELECT id, created_at FROM executors WHERE tenant_id=? AND owner_user_id=? AND name=?",
                (self.tenant_id, e.owner_user_id, e.name),
            ).fetchone()
            if row:
                e.id, e.created_at = row["id"], row["created_at"]
            self._db.execute(
                "INSERT OR REPLACE INTO executors VALUES (?,?,?,?,?,?,?)",
                (e.id, self.tenant_id, e.owner_user_id, e.name, e.kind, _dump(e.spec), e.created_at),
            )
            self._db.commit()
        return e

    def get_executor(self, executor_id: str) -> Executor | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM executors WHERE id=? AND tenant_id=?", (executor_id, self.tenant_id)
            ).fetchone()
        return self._executor(row) if row else None

    def list_executors(self, owner: str | None = None) -> list[Executor]:
        sql, args = "SELECT * FROM executors WHERE tenant_id=?", [self.tenant_id]
        if owner is not None:
            sql += " AND owner_user_id=?"
            args.append(owner)
        sql += " ORDER BY name"
        with self._lock:
            rows = self._db.execute(sql, args).fetchall()
        return [self._executor(r) for r in rows]

    def delete_executor(self, executor_id: str) -> bool:
        with self._lock:
            cur = self._db.execute(
                "DELETE FROM executors WHERE id=? AND tenant_id=?", (executor_id, self.tenant_id)
            )
            self._db.commit()
            return cur.rowcount > 0

    # dispatches --------------------------------------------------------------

    def save_dispatch(self, d: Dispatch) -> Dispatch:
        with self._lock:
            d.updated_at = now_ms()
            self._db.execute(
                f"INSERT OR REPLACE INTO dispatches VALUES ({','.join('?' * 15)})",
                (
                    d.id,
                    self.tenant_id,
                    d.task_id,
                    d.executor_id,
                    d.owner_user_id,
                    d.attempt,
                    d.retry_of,
                    d.status,
                    d.outcome,
                    d.token_hash,
                    d.lease_until,
                    d.summary,
                    d.error,
                    d.created_at,
                    d.updated_at,
                ),
            )
            self._db.commit()
        return d

    def get_dispatch(self, dispatch_id: str) -> Dispatch | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM dispatches WHERE id=? AND tenant_id=?", (dispatch_id, self.tenant_id)
            ).fetchone()
        return self._dispatch(row) if row else None

    def list_dispatches(self, task_id: str | None = None, status: str | None = None) -> list[Dispatch]:
        sql, args = "SELECT * FROM dispatches WHERE tenant_id=?", [self.tenant_id]
        for col, val in (("task_id", task_id), ("status", status)):
            if val is not None:
                sql += f" AND {col}=?"
                args.append(val)
        sql += " ORDER BY created_at ASC, attempt ASC"
        with self._lock:
            rows = self._db.execute(sql, args).fetchall()
        return [self._dispatch(r) for r in rows]

    def expired_dispatches(self, now: int) -> list[Dispatch]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM dispatches WHERE tenant_id=? AND status='running' AND lease_until<?",
                (self.tenant_id, now),
            ).fetchall()
        return [self._dispatch(r) for r in rows]

    # row mappers -------------------------------------------------------------

    # advice ------------------------------------------------------------------

    def save_advice(self, a: Advice) -> Advice:
        with self._lock:
            a.updated_at = now_ms()
            self._db.execute(
                f"INSERT OR REPLACE INTO advice VALUES ({','.join('?' * 11)})",
                (
                    a.id,
                    self.tenant_id,
                    a.task_id,
                    a.requested_by,
                    a.status,
                    _dump(a.proposal),
                    _dump(a.trace),
                    a.llm_calls,
                    a.error,
                    a.created_at,
                    a.updated_at,
                ),
            )
            self._db.commit()
        return a

    def get_advice(self, advice_id: str) -> Advice | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM advice WHERE id=? AND tenant_id=?", (advice_id, self.tenant_id)
            ).fetchone()
        return self._advice(row) if row else None

    def list_advice(self, task_id: str | None = None, status: str | None = None, limit: int = 50) -> list[Advice]:
        sql, args = "SELECT * FROM advice WHERE tenant_id=?", [self.tenant_id]
        for col, val in (("task_id", task_id), ("status", status)):
            if val is not None:
                sql += f" AND {col}=?"
                args.append(val)
        sql += " ORDER BY created_at DESC LIMIT ?"
        args.append(limit)
        with self._lock:
            rows = self._db.execute(sql, args).fetchall()
        return [self._advice(r) for r in rows]

    @staticmethod
    def _advice(r: sqlite3.Row) -> Advice:
        return Advice(
            id=r["id"],
            tenant_id=r["tenant_id"],
            task_id=r["task_id"],
            requested_by=r["requested_by"],
            status=r["status"],
            proposal=json.loads(r["proposal"]),
            trace=json.loads(r["trace"]),
            llm_calls=r["llm_calls"],
            error=r["error"],
            created_at=r["created_at"],
            updated_at=r["updated_at"],
        )

    @staticmethod
    def _intake(r: sqlite3.Row) -> Intake:
        return Intake(
            id=r["id"],
            tenant_id=r["tenant_id"],
            source_type=r["source_type"],
            source_id=r["source_id"],
            content=r["content"],
            created_by=r["created_by"],
            metadata=json.loads(r["metadata"]),
            created_at=r["created_at"],
        )

    @staticmethod
    def _task(r: sqlite3.Row) -> Task:
        return Task(
            id=r["id"],
            tenant_id=r["tenant_id"],
            intake_id=r["intake_id"],
            parent_task_id=r["parent_task_id"],
            status=r["status"],
            title=r["title"],
            description=r["description"],
            assigned_user_id=r["assigned_user_id"],
            memory_task_id=r["memory_task_id"],
            recommendations=[Recommendation(**x) for x in json.loads(r["recommendations"])],
            auto_dispatch=bool(r["auto_dispatch"]),
            confirmed_by=r["confirmed_by"],
            confirmed_at=r["confirmed_at"],
            result=r["result"],
            reason=r["reason"],
            metadata=json.loads(r["metadata"]),
            created_at=r["created_at"],
            updated_at=r["updated_at"],
        )

    @staticmethod
    def _assignment(r: sqlite3.Row) -> Assignment:
        return Assignment(
            id=r["id"],
            tenant_id=r["tenant_id"],
            task_id=r["task_id"],
            assigned_to=r["assigned_to"],
            status=r["status"],
            reason=r["reason"],
            confirmed_at=r["confirmed_at"],
            claimed_at=r["claimed_at"],
            pulled_at=r["pulled_at"],
            created_at=r["created_at"],
            updated_at=r["updated_at"],
        )

    @staticmethod
    def _member(r: sqlite3.Row) -> Member:
        return Member(
            tenant_id=r["tenant_id"],
            user_id=r["user_id"],
            agent_id=r["agent_id"],
            display_name=r["display_name"],
            roles=json.loads(r["roles"]),
            created_at=r["created_at"],
        )

    @staticmethod
    def _grant(r: sqlite3.Row) -> GrantRequest:
        return GrantRequest(
            id=r["id"],
            tenant_id=r["tenant_id"],
            task_id=r["task_id"],
            memory_id=r["memory_id"],
            owner_user_id=r["owner_user_id"],
            needed_by=r["needed_by"],
            reason=r["reason"],
            status=r["status"],
            created_at=r["created_at"],
        )

    @staticmethod
    def _executor(r: sqlite3.Row) -> Executor:
        return Executor(
            id=r["id"],
            tenant_id=r["tenant_id"],
            owner_user_id=r["owner_user_id"],
            name=r["name"],
            kind=r["kind"],
            spec=json.loads(r["spec"]),
            created_at=r["created_at"],
        )

    @staticmethod
    def _dispatch(r: sqlite3.Row) -> Dispatch:
        return Dispatch(
            id=r["id"],
            tenant_id=r["tenant_id"],
            task_id=r["task_id"],
            executor_id=r["executor_id"],
            owner_user_id=r["owner_user_id"],
            attempt=r["attempt"],
            retry_of=r["retry_of"],
            status=r["status"],
            outcome=r["outcome"],
            token_hash=r["token_hash"],
            lease_until=r["lease_until"],
            summary=r["summary"],
            error=r["error"],
            created_at=r["created_at"],
            updated_at=r["updated_at"],
        )
