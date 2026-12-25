import json
import tempfile
import threading
import time
import urllib.request
import unittest
from pathlib import Path
from unittest.mock import patch

from so_sched.api import Api, Forbidden, make_server
from so_sched.dispatch import Dispatcher
from so_sched.events import CONSUMER
from so_sched.flow import FlowRuntime, start_flow
from so_sched.llm import StubLLM
from so_sched.memory_client import Hit, MemoryUnavailable
from so_sched.models import Executor, GrantRequest
from so_sched.service import Conflict, Scheduler
from so_sched.store import Store


class Memory:
    def __init__(self):
        self.calls = []
        self.unavailable = False
        self.share = True

    def recall(self, query, *, as_member=None, task_id=None, k=10, tracks=None, sources=None):
        if self.unavailable:
            raise MemoryUnavailable("fixture")
        who = as_member.user_id
        self.calls.append((who, query, task_id, sources))
        if who == "alice" and not self.share:
            return [Hit("private", "Private", "NEVER-BROADCAST", 0.9, 3, "owner", "owner")]
        if who == "bob" and not self.share:
            return []
        return [Hit("shared", "Approved decision", "APPROVED-CONTEXT", .9, 3, "shared", "consent")]


class Launcher:
    def __init__(self):
        self.launches = []

    def launch(self, dispatch, executor, task, token):
        self.launches.append((dispatch, executor, task, token))

    def stop(self, _dispatch_id):
        pass


class EventFlowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "scheduler.db"
        self.store = Store(self.path)
        self.memory = Memory()
        self.launcher = Launcher()
        self.configure()

    def configure(self, llm=None):
        self.s = Scheduler(self.store, llm=llm, memory=self.memory)
        self.dispatcher = Dispatcher(self.s, self.launcher)
        self.flow = FlowRuntime(self.s, self.dispatcher, allow_launch=True)
        self.s.add_member("alice", "agent-a")
        self.s.add_member("bob", "agent-b")

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def graph(self):
        root = self.s.create_collection("release", by="alice")
        a = self.s.add_child(root.id, by="alice", title="Implement feature", assignee="alice")
        b = self.s.add_child(root.id, by="alice", title="Review feature", depends_on=[a.id], assignee="bob")
        ex = self.store.save_executor(Executor(owner_user_id="bob", name="reviewer", kind="http", spec={"url":"http://127.0.0.1:9876"}))
        self.s.set_run_plan(b.id, user_id="bob", plan={"kind":"executor","executor_id":ex.id,"auto":True})
        self.s.set_memory_plan(b.id, user_id="bob", plan={"sources":[{"type":"lessons"}],"k":5,"budget":1000})
        return root, a, b, ex

    def test_atomic_confirm_and_outbox_rollback(self):
        intake, _ = self.s.submit("private requirement", source_type="test", source_id="1")
        self.assertFalse(self.s.submit("duplicate", source_type="test", source_id="1")[1])
        task = self.s.split_intake(intake.id).tasks[0]
        with patch.object(self.store, "save_assignment", side_effect=RuntimeError("crash")):
            with self.assertRaises(RuntimeError):
                self.s.confirm(task.id, confirmed_by="alice", assignee="bob")
        self.assertEqual(self.store.get_task(task.id).status, "pending_confirm")
        self.assertEqual(sum(e["type"] == "requirement.received" for e in self.store.events.inspect()), 1)
        self.assertFalse(any(e["type"] == "task.assigned" for e in self.store.events.inspect()))
        self.s.confirm(task.id, confirmed_by="alice", assignee="bob")
        self.assertEqual(self.store.get_task(task.id).status, "assigned")
        self.assertIsNotNone(self.store.get_assignment(task.id, "bob"))
        self.assertEqual(sum(e["type"] == "task.assigned" for e in self.store.events.inspect()), 1)

    def test_restart_duplicate_delivery_and_context_handoff(self):
        root, a, b, ex = self.graph()
        self.s.set_collection_open(root.id, by="alice", open=False)
        self.flow.tick()
        self.assertEqual(self.store.events.ready_view(b.id)["state"], "waiting_dependencies")
        self.assertFalse(self.launcher.launches)
        with self.assertRaises(Conflict):
            self.s.claim(b.id, user_id="bob")
        self.s.claim(a.id, user_id="alice")
        self.s.complete(a.id, user_id="alice", result="PRIVATE-RESULT-DO-NOT-COPY")
        # Simulate crash after business commit but before relay.
        self.store.close()
        self.store = Store(self.path)
        self.configure()
        self.flow.tick()
        self.assertEqual(len(self.launcher.launches), 1)
        dispatch, executor, task, token = self.launcher.launches[0]
        self.assertEqual((executor.id, task.id), (ex.id,b.id))
        pack = self.dispatcher.pull(dispatch.id, token)
        self.assertEqual(pack.predecessor_task_ids, [a.id])
        self.assertEqual(pack.items[0].snippet, "APPROVED-CONTEXT")
        self.assertTrue(any(who=="bob" and "Implement feature" in query and sources==[{"type":"lessons"}]
                            for who,query,_,sources in self.memory.calls))
        # Re-delivery is unique per consumer, not a new dispatch.
        with self.store.atomic():
            self.store._db.execute("UPDATE event_outbox SET published_at=NULL")
        for _ in range(3):
            self.flow.tick()
        self.assertEqual(len(self.launcher.launches),1)
        self.dispatcher.report({"dispatch_id":dispatch.id,"task_id":b.id,"token":token,"status":"completed","summary":"reviewed"})
        self.flow.tick()
        self.assertEqual(self.store.get_task(root.id).status,"done")
        self.assertEqual(self.store.events.ready_view(b.id)["state"],"done")
        log = json.dumps(self.store.events.inspect(1000))
        self.assertNotIn("PRIVATE-RESULT-DO-NOT-COPY",log)
        self.assertNotIn("APPROVED-CONTEXT",log)
        self.assertNotIn(token,log)
        self.assertTrue(any(e["type"]=="task.ready" and e["aggregate_id"]==b.id and e["causation_id"] for e in self.store.events.inspect()))
        self.assertEqual(sum(e["type"]=="task.ready" and e["aggregate_id"]==b.id for e in self.store.events.inspect()),1)

    def test_memory_consent_and_lost_attempt_never_retries(self):
        _, a, b, _ = self.graph()
        self.s.claim(a.id,user_id="alice")
        self.s.complete(a.id,user_id="alice")
        self.memory.share=False
        self.flow.tick()
        self.assertFalse(self.launcher.launches)
        self.assertTrue(self.store.task_grants_pending(b.id,"bob"))
        self.flow.tick()
        self.assertEqual(self.store.events.ready_view(b.id)["state"],"waiting_consent")
        grant=self.store.list_grants(owner="alice")[0]
        self.store.set_grant_status(grant.id,"granted")
        self.flow.tick()
        self.assertFalse(self.launcher.launches)  # status is not ACL
        self.memory.share=True
        # Delay only for the safe preflight, never for the actual execution attempt.
        with self.store.atomic():
            self.store._db.execute("UPDATE flow_ready SET next_attempt_at=0")
        self.flow.tick()
        self.assertEqual(len(self.launcher.launches),1)
        d,*_=self.launcher.launches[0]
        self.dispatcher.clock=lambda: d.lease_until+1
        self.dispatcher.reap()
        self.flow.tick()
        self.assertEqual(self.store.get_dispatch(d.id).status,"lost")
        self.assertEqual(len(self.launcher.launches),1)

    def test_planning_is_explicit_and_graph_commit_is_atomic(self):
        llm=StubLLM(json.dumps({"needs_split":True,"reason":"two steps","subtasks":[
            {"key":"a","title":"build","description":"implement"},
            {"key":"b","title":"review","description":"check","depends_on":["a"]}]}))
        self.configure(llm)
        pending,_=self.s.submit("manual")
        wanted,_=self.s.submit("auto",created_by="alice",event_plan=True)
        self.flow.tick()
        tasks=self.store.list_tasks(intake_id=wanted.id)
        self.assertEqual(len(tasks),3)
        self.assertEqual(tasks[2].metadata["depends_on"],[tasks[1].id])
        self.assertTrue(all(t.status=="pending_confirm" for t in tasks if not t.metadata.get("container")))
        self.assertEqual(len(self.store.list_tasks(intake_id=pending.id)),0)
        self.flow.tick()
        self.assertEqual(len(llm.calls),1)
        self.assertIn("APPROVED-CONTEXT",llm.calls[0][1])
        target,_=self.s.submit("rollback graph")
        original=self.store.save_task
        def fail_third(t):
            if t.title=="review":
                raise RuntimeError("crash")
            return original(t)
        with patch.object(self.store,"save_task",side_effect=fail_third):
            with self.assertRaises(RuntimeError):
                self.s.split_intake(target.id)
        self.assertEqual(self.store.list_tasks(intake_id=target.id),[])
        self.assertFalse(any(e["intake_id"]==target.id and e["type"]=="task.created" for e in self.store.events.inspect()))

    def test_inbox_failure_rolls_back_and_deadletters(self):
        intake,_=self.s.submit("event fixture")
        self.store.events.relay()
        event=self.store.events.inspect()[0]
        def fail(e):
            self.store.events.enqueue_plan(intake.id)
            raise RuntimeError("fixture")
        for _ in range(5):
            self.store.events.consume_one(fail)
            with self.store.atomic():
                self.store._db.execute("UPDATE event_inbox SET available_at=0")
        view=self.store.events.inspect()[0]
        self.assertEqual(view["event_id"],event["event_id"])
        self.assertEqual(view["consumption"],"dead")
        self.assertEqual(view["attempts"],5)
        self.assertIsNone(self.store.events.claim_plan())

    def test_resident_api_queue(self):
        root, a, b, _ = self.graph()
        api = Api(self.s, command_executors=True, dispatcher=self.dispatcher)
        server = make_server(api, port=0, token="fixture-token")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        stop = start_flow(self.flow, interval_s=.02)
        base = f"http://127.0.0.1:{server.server_port}"
        def request(path, body=None, user="alice"):
            req = urllib.request.Request(base + path, data=json.dumps(body).encode() if body is not None else None,
                    headers={"Content-Type":"application/json","Authorization":"Bearer fixture-token","X-So-Sched-User":user})
            with urllib.request.urlopen(req, timeout=3) as response:
                return json.load(response)
        try:
            request(f"/sched/tasks/{a.id}/claim", {})
            request(f"/sched/tasks/{a.id}/complete", {"result":"finished"})
            queued = request("/sched/intakes", {"content":"needs planning","event_plan":True})
            until = time.monotonic() + 3
            while time.monotonic() < until:
                if self.launcher.launches and request(f"/sched/tasks?intake={queued['intake']['id']}")["items"]:
                    break
                time.sleep(.02)
            self.assertEqual(len(self.launcher.launches),1)
            self.assertEqual(request(f"/sched/tasks/{b.id}")["status"],"running")
            self.assertEqual(len(request(f"/sched/tasks?intake={queued['intake']['id']}")["items"]),1)
        finally:
            stop.set()
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)
            time.sleep(.05)

    def test_shared_profile_rejects_auto_plan_and_arm(self):
        api=Api(self.s,command_executors=False)
        with self.assertRaises(Forbidden):
            api.handle("POST","/sched/intakes",{},{"content":"plan","event_plan":True},"alice")
        _,_,b,ex=self.graph()
        with self.assertRaises(Forbidden):
            api.handle("POST",f"/sched/tasks/{b.id}/plan",{},{"run":{"kind":"executor","executor_id":ex.id,"auto":True}},"bob")


if __name__ == "__main__":
    unittest.main()
