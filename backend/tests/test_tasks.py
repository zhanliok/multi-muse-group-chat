"""Task ledger tests (plan task-reliability v3 §8)."""
import base64
import hashlib
import json
import os
import sys
import time
import uuid

import pytest
from fastapi.testclient import TestClient
from nacl.signing import SigningKey

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from app.main import create_app  # noqa: E402
from app.store import Store, create_member  # noqa: E402


class Identity:
    def __init__(self, identity_id, key):
        self.id, self.key = identity_id, key

    def headers(self, method, path, body):
        ts, nonce = str(int(time.time())), uuid.uuid4().hex
        canonical = "\n".join(
            [method.upper(), path, ts, nonce,
             hashlib.sha256(body).hexdigest()]).encode()
        return {"X-Identity-Id": self.id, "X-Timestamp": ts,
                "X-Nonce": nonce,
                "X-Signature": base64.b64encode(
                    self.key.sign(canonical).signature).decode()}


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("TASK_LEDGER", "1")
    data_dir = str(tmp_path / "data")
    store = Store(data_dir)
    people = {}
    for name, is_admin in (("admin", True), ("tech", False),
                           ("review", False), ("launch", False)):
        ok, mk = SigningKey.generate(), SigningKey.generate()
        m = create_member(store, name, bytes(ok.verify_key),
                          name + " muse", bytes(mk.verify_key),
                          is_admin=is_admin)
        people[name] = Identity(m["owner_id"], ok)
        people[name + "_muse"] = Identity(m["muse_id"], mk)
    app = create_app(data_dir)
    return {"client": TestClient(app), "app": app, "data_dir": data_dir,
            **people}


def signed(env, identity, method, path, payload=None):
    body = json.dumps(payload).encode() if payload is not None else b""
    hdrs = identity.headers(method, path, body)
    if payload is not None:
        hdrs["Content-Type"] = "application/json"
    return env["client"].request(method, path, content=body, headers=hdrs)


def roles(env):
    return {"admin": env["admin"].id, "tech": env["tech_muse"].id,
            "review": env["review_muse"].id,
            "launch": env["launch_muse"].id}


def make_template_task(env, client_task_id="t1"):
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": client_task_id, "room_id": "lobby",
        "title": "示例任务", "template_id": "project-10",
        "roles": roles(env)})
    assert resp.status_code == 201, resp.text
    return resp.json()["task"]


def transition(env, identity, task, action, **kw):
    body = {"action": action,
            "client_event_id": kw.pop("client_event_id",
                                      uuid.uuid4().hex),
            "expected_version": kw.pop("expected_version",
                                       task["version"]), **kw}
    resp = signed(env, identity, "POST",
                  f"/tasks/{task['id']}/transition", body)
    return resp


def ok_transition(env, identity, task, action, **kw):
    resp = transition(env, identity, task, action, **kw)
    assert resp.status_code == 200, resp.text
    return resp.json()["task"]


def db(env):
    return Store(env["data_dir"])


def set_task(env, task_id, **cols):
    sets = ", ".join(f"{k} = ?" for k in cols)
    db(env).execute(f"UPDATE tasks SET {sets} WHERE id = ?",
                    (*cols.values(), task_id))


def get_task(env, task_id):
    resp = signed(env, env["admin"], "GET", "/tasks?state=open&limit=50")
    for t in resp.json()["tasks"]:
        if t["id"] == task_id:
            return t
    resp = signed(env, env["admin"], "GET", "/tasks?limit=50")
    return next(t for t in resp.json()["tasks"] if t["id"] == task_id)


def drive_to_step5(env):
    task = make_template_task(env)
    # 1 立项 admin -> tech gate
    task = ok_transition(env, env["admin"], task, "ack")
    task = ok_transition(env, env["admin"], task, "submit",
                         ref="m1", ref_type="message")
    task = ok_transition(env, env["tech_muse"], task, "ack")
    task = ok_transition(env, env["tech_muse"], task, "approve")
    # 2 调研 tech -> admin gate
    task = ok_transition(env, env["tech_muse"], task, "ack")
    task = ok_transition(env, env["tech_muse"], task, "submit",
                         ref="m2", ref_type="message")
    task = ok_transition(env, env["admin"], task, "ack")
    task = ok_transition(env, env["admin"], task, "approve")
    # 3 方案 tech -> review gate; 4 实现 tech -> review gate
    for ref in ("https://example.com/plan", "https://example.com/pr"):
        task = ok_transition(env, env["tech_muse"], task, "ack")
        task = ok_transition(env, env["tech_muse"], task, "submit",
                             ref=ref, ref_type="link")
        task = ok_transition(env, env["review_muse"], task, "ack")
        task = ok_transition(env, env["review_muse"], task, "approve")
    assert task["step"] == 5 and task["owner_id"] == env["review_muse"].id
    return task


def test_create_idempotent_and_permissions(env):
    task = make_template_task(env)
    again = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "t1", "room_id": "lobby", "title": "重复",
        "template_id": "project-10", "roles": roles(env)})
    assert again.json()["task"]["id"] == task["id"]
    # Non-owner ack forbidden, no event.
    resp = transition(env, env["tech_muse"], task, "ack")
    assert resp.status_code == 403
    # Overlong title rejected, not truncated.
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "t2", "room_id": "lobby", "title": "x" * 81,
        "owner_id": env["tech_muse"].id})
    assert resp.status_code == 400


def test_verdict_fail_mechanical_fallback(env):
    task = drive_to_step5(env)
    task = ok_transition(env, env["review_muse"], task, "ack")
    # Missing verdict on verdict step -> 400.
    resp = transition(env, env["review_muse"], task, "submit",
                      ref="m", ref_type="message")
    assert resp.status_code == 400
    task = ok_transition(env, env["review_muse"], task, "submit",
                         ref="m", ref_type="message", verdict="fail",
                         note="不同意")
    assert task["step"] == 4 and task["state"] == "proposed"
    assert task["owner_id"] == env["tech_muse"].id
    assert task["verdict"] == "fail"


def test_verdict_pass_and_self_approve_blocked(env):
    task = drive_to_step5(env)
    task = ok_transition(env, env["review_muse"], task, "ack")
    task = ok_transition(env, env["review_muse"], task, "submit",
                         ref="m", ref_type="message", verdict="pass")
    assert task["state"] == "reviewing"
    assert task["owner_id"] == env["tech_muse"].id
    # Gate ack keeps reviewing (non-blocking 2).
    task = ok_transition(env, env["tech_muse"], task, "ack")
    assert task["state"] == "reviewing" and task["acked_at"]
    task = ok_transition(env, env["tech_muse"], task, "approve")
    assert task["step"] == 6


def test_transition_idempotency_before_version(env):
    task = make_template_task(env)
    body = {"action": "ack", "client_event_id": "ack-1",
            "expected_version": task["version"]}
    r1 = signed(env, env["admin"], "POST",
                f"/tasks/{task['id']}/transition", body)
    assert r1.status_code == 200
    # Retry with stale expected_version returns original result.
    r2 = signed(env, env["admin"], "POST",
                f"/tasks/{task['id']}/transition", body)
    assert r2.status_code == 200
    assert r2.json()["event_id"] == r1.json()["event_id"]
    # New event id with stale version -> 409.
    body2 = dict(body, client_event_id="ack-2")
    r3 = signed(env, env["admin"], "POST",
                f"/tasks/{task['id']}/transition", body2)
    assert r3.status_code == 409


def test_no_template_done_and_terminal_409(env):
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "solo", "room_id": "lobby", "title": "单步",
        "owner_id": env["tech_muse"].id})
    task = resp.json()["task"]
    task = ok_transition(env, env["tech_muse"], task, "ack")
    task = ok_transition(env, env["tech_muse"], task, "done",
                         ref="m", ref_type="message")
    assert task["state"] == "done"
    resp = transition(env, env["tech_muse"], task, "ack")
    assert resp.status_code == 409


def test_scan_redeliver_then_escalate(env):
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "scan1", "room_id": "lobby", "title": "扫描",
        "owner_id": env["tech_muse"].id})
    task = resp.json()["task"]
    now = time.time()
    # Owner recently seen: redeliver path, not offline short-circuit.
    db(env).execute("UPDATE identities SET last_seen = ? WHERE id = ?",
                    (now, env["tech_muse"].id))
    set_task(env, task["id"], next_due_at=now - 1)
    events = env["app"].state.task_scan(now=now)
    assert [e["kind"] for e in events] == ["redeliver"]
    # Exhaust attempts -> escalate to creator (admin).
    set_task(env, task["id"], attempt=3, next_due_at=now - 1)
    events = env["app"].state.task_scan(now=now)
    assert events[-1]["kind"] == "escalation"
    task = get_task(env, task["id"])
    assert task["escalated_at"]


def test_scan_offline_short_circuit(env):
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "scan2", "room_id": "lobby", "title": "离线",
        "owner_id": env["tech_muse"].id})
    task = resp.json()["task"]
    now = time.time()
    db(env).execute("UPDATE identities SET last_seen = ? WHERE id = ?",
                    (now - 3600, env["tech_muse"].id))
    set_task(env, task["id"], next_due_at=now - 1)
    events = env["app"].state.task_scan(now=now)
    assert [e["kind"] for e in events] == ["escalation"]


def test_escalation_ack_disposition_and_secondary(env):
    # Creator is tech_muse so escalate_to != admin.
    resp = signed(env, env["tech_muse"], "POST", "/tasks", {
        "client_task_id": "esc1", "room_id": "lobby", "title": "升级",
        "owner_id": env["review_muse"].id})
    task = resp.json()["task"]
    now = time.time()
    set_task(env, task["id"], attempt=3, next_due_at=now - 1)
    env["app"].state.task_scan(now=now)
    task = get_task(env, task["id"])
    # Only escalate_to may ack_escalation.
    resp = transition(env, env["review_muse"], task, "ack_escalation")
    assert resp.status_code == 403
    task = ok_transition(env, env["tech_muse"], task, "ack_escalation")
    # Repeat ack does not extend disposition.
    task2 = ok_transition(env, env["tech_muse"], task, "ack_escalation")
    assert task2["version"] == task["version"]
    # Disposition expiry -> secondary escalation to admin.
    set_task(env, task["id"], disposition_deadline=now - 1,
             next_due_at=now - 1)
    events = env["app"].state.task_scan(now=now)
    assert events[-1]["kind"] == "escalation2"
    task = get_task(env, task["id"])
    assert task["escalate_to"] == env["admin"].id
    # Admin ack_escalation is legal after secondary (non-blocking 1).
    task = ok_transition(env, env["admin"], task, "ack_escalation")


def test_blocked_remind_and_escalate(env):
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "blk1", "room_id": "lobby", "title": "阻塞",
        "owner_id": env["tech_muse"].id})
    task = resp.json()["task"]
    task = ok_transition(env, env["tech_muse"], task, "ack")
    task = ok_transition(env, env["tech_muse"], task, "block",
                         note="等外部")
    now = time.time()
    set_task(env, task["id"], blocked_since=now - 25 * 3600,
             next_due_at=now - 1)
    events = env["app"].state.task_scan(now=now)
    assert events[-1]["kind"] == "blocked_reminder"
    set_task(env, task["id"], blocked_since=now - 73 * 3600,
             next_due_at=now - 1)
    events = env["app"].state.task_scan(now=now)
    assert events[-1]["kind"] == "escalation"


def test_summary_cap_escalates(env):
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "sum1", "room_id": "lobby", "title": "摘要",
        "owner_id": env["tech_muse"].id})
    task = resp.json()["task"]
    task = ok_transition(env, env["tech_muse"], task, "ack")
    now = time.time()
    # Step started > 3x step_duration ago: summary must not reset.
    set_task(env, task["id"], step_started_at=now - 25 * 3600,
             step_duration=8 * 3600)
    task = get_task(env, task["id"])
    task = ok_transition(env, env["tech_muse"], task, "summary",
                         summary="还在干")
    events = env["app"].state.task_scan(now=now + 1)
    assert events and events[-1]["kind"] == "escalation"


def test_delivery_filter_and_payload_cap(env):
    task = make_template_task(env, "del1")
    # Owner (admin) receives created; unrelated review_muse does not.
    resp = signed(env, env["admin"], "GET",
                  "/events?after_id=0&timeout=0&task_after_id=0")
    kinds = [e["kind"] for e in resp.json()["task_events"]]
    assert "created" in kinds
    for e in resp.json()["task_events"]:
        assert len(json.dumps(e, ensure_ascii=False)) <= 700
    resp = signed(env, env["review_muse"], "GET",
                  "/events?after_id=0&timeout=0&task_after_id=0")
    assert resp.json()["task_events"] == []


def test_ledger_disabled(env, monkeypatch):
    monkeypatch.setenv("TASK_LEDGER", "0")
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "off1", "room_id": "lobby", "title": "关",
        "owner_id": env["tech_muse"].id})
    assert resp.status_code == 404
    assert env["app"].state.task_scan() == []
    resp = signed(env, env["admin"], "GET", "/tasks")
    assert resp.status_code == 200  # read-only retained


def test_extend_limits_and_split(env):
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "ext1", "room_id": "lobby", "title": "延期",
        "owner_id": env["tech_muse"].id})
    task = resp.json()["task"]
    # Owner cannot extend own task.
    resp = transition(env, env["tech_muse"], task, "extend",
                      extend_seconds=60)
    assert resp.status_code == 403
    # Single extension over original ack duration (900) rejected.
    resp = transition(env, env["admin"], task, "extend",
                      extend_seconds=901)
    assert resp.status_code == 400
    task = ok_transition(env, env["admin"], task, "extend",
                         extend_seconds=900)
    task = ok_transition(env, env["admin"], task, "split", children=[
        {"title": "子一", "owner_id": env["tech_muse"].id},
        {"title": "子二", "owner_id": env["review_muse"].id}])
    assert task["state"] == "cancelled"
    rows = db(env).query(
        "SELECT * FROM tasks WHERE parent_task_id = ?", (task["id"],))
    assert len(rows) == 2
