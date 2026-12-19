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
        # Hard cap 600 including acked (plan §1/§8.1, blocker 3).
        assert len(json.dumps(e, ensure_ascii=False)) <= 600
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


def test_payload_oversize_rejected_at_write(env):
    # Write-time budget check (v0.4.7 non-blocking 1): max-length
    # fields whose wake payload would exceed 600 chars are refused
    # with 400 at create, leaving no task/event rows, instead of
    # being silently dropped at delivery.
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "big1", "room_id": "lobby",
        "title": "题" * 80, "summary": "摘" * 200,
        "ref": "r" * 200, "ref_type": "link",
        "owner_id": env["tech_muse"].id})
    assert resp.status_code == 400, resp.text
    assert db(env).query(
        "SELECT * FROM tasks WHERE client_task_id = 'big1'") == []
    # A transition that would push the payload over budget is also
    # refused and rolled back (summary unchanged).
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "big2", "room_id": "lobby",
        "title": "题" * 40, "summary": "摘" * 100,
        "ref": "r" * 50, "ref_type": "link",
        "owner_id": env["tech_muse"].id})
    assert resp.status_code == 201, resp.text
    task = resp.json()["task"]
    resp = transition(env, env["admin"], task, "summary",
                      summary="摘" * 200, note="注" * 200)
    assert resp.status_code == 400, resp.text
    row = db(env).query("SELECT summary FROM tasks WHERE id = ?",
                        (task["id"],))[0]
    assert row["summary"] == "摘" * 100


def test_payload_oversize_legacy_refused_and_audited(env):
    # Legacy oversize rows (written before the budget check):
    # generation must fail, not truncate (plan §1/§8.3, blocker 3);
    # delivery skips + audits.
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "big1", "room_id": "lobby",
        "title": "题", "summary": "摘",
        "owner_id": env["tech_muse"].id})
    assert resp.status_code == 201, resp.text
    task = resp.json()["task"]
    from app import tasks as task_ledger
    conn = db(env).conn()
    conn.execute(
        "UPDATE tasks SET title = ?, summary = ?, ref = ? WHERE id = ?",
        ("题" * 80, "摘" * 200, "r" * 200, task["id"]))
    conn.execute(
        "UPDATE task_events SET payload_snapshot = NULL"
        " WHERE task_id = ?", (task["id"],))
    conn.commit()
    task = conn.execute("SELECT * FROM tasks WHERE client_task_id = ?",
                        ("big1",)).fetchone()
    event = conn.execute(
        "SELECT * FROM task_events WHERE task_id = ?",
        (task["id"],)).fetchone()
    with pytest.raises(task_ledger.TaskError):
        task_ledger.wake_payload(task, event)
    resp = signed(env, env["tech_muse"], "GET",
                  "/events?after_id=0&timeout=0&task_after_id=0")
    assert resp.json()["task_events"] == []
    rows = db(env).query(
        "SELECT * FROM audit_log WHERE action = 'task_payload_oversize'")
    assert len(rows) == 1


def test_split_failure_leaves_no_children(env):
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "splitfail", "room_id": "lobby",
        "title": "拆分失败", "template_id": "project-10",
        "roles": roles(env)})
    task = resp.json()["task"]
    # Second child step out of range -> 400, not 500 (blocker 4).
    resp = transition(env, env["admin"], task, "split", children=[
        {"title": "子一", "step": 2},
        {"title": "子二", "step": 99}])
    assert resp.status_code == 400
    # Invalid owner on second child likewise.
    resp = transition(env, env["admin"], task, "split", children=[
        {"title": "子一", "step": 2},
        {"title": "子二", "owner_id": "no-such-identity"}])
    assert resp.status_code == 400
    rows = db(env).query(
        "SELECT * FROM tasks WHERE parent_task_id = ?", (task["id"],))
    assert rows == []
    parent = get_task(env, task["id"])
    assert parent["state"] == "proposed"
    assert parent["version"] == task["version"]
    # A later unrelated commit must not resurrect partial children.
    ok_transition(env, env["admin"], parent, "summary", summary="推进")
    rows = db(env).query(
        "SELECT * FROM tasks WHERE parent_task_id = ?", (task["id"],))
    assert rows == []


def test_self_approve_forbidden(env):
    task = drive_to_step5(env)
    task = ok_transition(env, env["review_muse"], task, "ack")
    task = ok_transition(env, env["review_muse"], task, "submit",
                         ref="m", ref_type="message", verdict="pass")
    # Hand the gate back to the submitter: self-approve must 403
    # and落 no event (blocker 6).
    task = ok_transition(env, env["admin"], task, "reassign",
                         new_owner_id=env["review_muse"].id)
    assert task["state"] == "reviewing"
    resp = transition(env, env["review_muse"], task, "approve")
    assert resp.status_code == 403
    assert get_task(env, task["id"])["version"] == task["version"]


def test_human_step_reminds_never_escalates(env):
    resp = signed(env, env["tech_muse"], "POST", "/tasks", {
        "client_task_id": "human1", "room_id": "lobby",
        "title": "人类步", "owner_id": env["admin"].id})
    task = resp.json()["task"]
    now = time.time()
    set_task(env, task["id"], next_due_at=now - 1)
    events = env["app"].state.task_scan(now=now)
    assert [e["kind"] for e in events] == ["reminder"]
    task = get_task(env, task["id"])
    assert not task["escalated_at"]
    # Daily repeat, still no escalation.
    set_task(env, task["id"], next_due_at=now + 24 * 3600 - 1)
    events = env["app"].state.task_scan(now=now + 24 * 3600)
    assert [e["kind"] for e in events] == ["reminder"]
    assert not get_task(env, task["id"])["escalated_at"]


def test_escalation_unacked_secondary_and_admin_repeat(env):
    resp = signed(env, env["tech_muse"], "POST", "/tasks", {
        "client_task_id": "esc2", "room_id": "lobby", "title": "二级",
        "owner_id": env["review_muse"].id})
    task = resp.json()["task"]
    now = time.time()
    set_task(env, task["id"], attempt=3, next_due_at=now - 1)
    env["app"].state.task_scan(now=now)
    # Unacked 30m -> secondary escalation to admin (blocker 6).
    set_task(env, task["id"], next_due_at=now + 1800 - 1)
    events = env["app"].state.task_scan(now=now + 1800)
    assert events[-1]["kind"] == "escalation2"
    assert get_task(env, task["id"])["escalate_to"] == env["admin"].id
    # Admin unacked -> 24h repeat reminder, repeatedly.
    set_task(env, task["id"], next_due_at=now + 3600 - 1)
    events = env["app"].state.task_scan(now=now + 3600)
    assert events[-1]["kind"] == "escalation_reminder"
    set_task(env, task["id"], next_due_at=now + 3600 + 24 * 3600 - 1)
    events = env["app"].state.task_scan(now=now + 3600 + 24 * 3600)
    assert events[-1]["kind"] == "escalation_reminder"


def test_escalation_to_admin_delivered_and_ackable(env):
    # escalate_to is the admin owner identity: the escalation event
    # is delivered to that identity and ack_escalation succeeds
    # with the owner signature (blocker 2 backend half).
    resp = signed(env, env["tech_muse"], "POST", "/tasks", {
        "client_task_id": "escadmin", "room_id": "lobby",
        "title": "升级给管理员", "owner_id": env["review_muse"].id,
        "escalate_to": env["admin"].id})
    task = resp.json()["task"]
    now = time.time()
    set_task(env, task["id"], attempt=3, next_due_at=now - 1)
    env["app"].state.task_scan(now=now)
    resp = signed(env, env["admin"], "GET",
                  "/events?after_id=0&timeout=0&task_after_id=0")
    kinds = [e["kind"] for e in resp.json()["task_events"]]
    assert "escalation" in kinds
    task = get_task(env, task["id"])
    task = ok_transition(env, env["admin"], task, "ack_escalation")
    assert task["disposition_deadline"]


def test_ref_type_and_permission_rejections(env):
    task = drive_to_step5(env)
    task = ok_transition(env, env["review_muse"], task, "ack")
    # ref_type outside the allowed set / bogus value -> 400.
    resp = transition(env, env["review_muse"], task, "submit",
                      ref="m", ref_type="file", verdict="pass")
    assert resp.status_code == 400
    resp = transition(env, env["review_muse"], task, "submit",
                      ref="m", ref_type="bogus", verdict="pass")
    assert resp.status_code == 400
    # reassign / cancel by an unrelated member -> 403, no event.
    resp = transition(env, env["launch_muse"], task, "reassign",
                      new_owner_id=env["launch_muse"].id)
    assert resp.status_code == 403
    resp = transition(env, env["launch_muse"], task, "cancel",
                      note="越权")
    assert resp.status_code == 403
    assert get_task(env, task["id"])["version"] == task["version"]
    # create_task ref_type validation (review item 7).
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "badref", "room_id": "lobby", "title": "x",
        "owner_id": env["tech_muse"].id, "ref": "r",
        "ref_type": "bogus"})
    assert resp.status_code == 400
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "badnote", "room_id": "lobby", "title": "x",
        "owner_id": env["tech_muse"].id, "note": "n" * 201})
    assert resp.status_code == 400


def test_scan_double_instance_no_double_attempt(env):
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "dbl1", "room_id": "lobby", "title": "双扫",
        "owner_id": env["tech_muse"].id})
    task = resp.json()["task"]
    now = time.time()
    db(env).execute("UPDATE identities SET last_seen = ? WHERE id = ?",
                    (now, env["tech_muse"].id))
    set_task(env, task["id"], next_due_at=now - 1)
    from app import tasks as task_ledger
    conn = db(env).conn()
    stale = conn.execute("SELECT * FROM tasks WHERE id = ?",
                         (task["id"],)).fetchone()
    first = task_ledger._scan_one(conn, stale, now)
    conn.commit()
    assert first["kind"] == "redeliver"
    # Same stale row claimed by a second instance: version moved,
    # claim fails, attempt is not double-burned (blocker 6).
    second = task_ledger._scan_one(conn, stale, now)
    conn.commit()
    assert second is None
    assert get_task(env, task["id"])["attempt"] == 1
    # Restart-style rescan at the same instant: nothing due.
    assert env["app"].state.task_scan(now=now) == []
    assert get_task(env, task["id"])["attempt"] == 1
