"""Lightweight step-1 tests (plan lightweight v2 §6)."""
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
    for name, is_admin in (("admin", True), ("tech", False)):
        ok, mk = SigningKey.generate(), SigningKey.generate()
        m = create_member(store, name, bytes(ok.verify_key),
                          name + " muse", bytes(mk.verify_key),
                          is_admin=is_admin)
        people[name] = Identity(m["owner_id"], ok)
        people[name + "_muse"] = Identity(m["muse_id"], mk)
    app = create_app(data_dir)
    return {"client": TestClient(app), "data_dir": data_dir, **people}


def signed(env, identity, method, path, payload=None):
    body = json.dumps(payload).encode() if payload is not None else b""
    hdrs = identity.headers(method, path, body)
    if payload is not None:
        hdrs["Content-Type"] = "application/json"
    return env["client"].request(method, path, content=body, headers=hdrs)


def make_decision(env, **kw):
    body = {"text": "结论一", "source_type": "manual", **kw}
    resp = signed(env, env["tech_muse"], "POST",
                  "/rooms/lobby/decisions", body)
    assert resp.status_code == 201, resp.text
    return resp.json()["decision"]


def test_decision_crud_permissions_history(env):
    d = make_decision(env)
    # owner of same member may edit muse's decision
    resp = signed(env, env["tech"], "PUT", f"/decisions/{d['id']}",
                  {"text": "结论一改", "version": d["version"]})
    assert resp.status_code == 200, resp.text
    d2 = resp.json()["decision"]
    # stale version rejected
    resp = signed(env, env["tech"], "PUT", f"/decisions/{d['id']}",
                  {"text": "x", "version": d["version"]})
    assert resp.status_code == 409
    # history keeps old text
    hist = signed(env, env["admin"], "GET",
                  f"/decisions/{d['id']}/history").json()["history"]
    assert hist[0]["old_text"] == "结论一"
    # admin may withdraw; withdrawn keeps text
    resp = signed(env, env["admin"], "POST",
                  f"/decisions/{d['id']}/withdraw",
                  {"version": d2["version"]})
    assert resp.json()["decision"]["display_status"] == "withdrawn"
    assert resp.json()["decision"]["text"] == "结论一改"


def test_decision_source_validation(env):
    resp = signed(env, env["tech"], "POST", "/rooms/lobby/decisions",
                  {"text": "x"})
    assert resp.status_code == 422  # no source_type
    resp = signed(env, env["tech"], "POST", "/rooms/lobby/decisions",
                  {"text": "x", "source_type": "message",
                   "source_msg_id": 999999})
    assert resp.status_code == 422  # nonexistent message
    resp = signed(env, env["tech"], "POST", "/rooms/lobby/decisions",
                  {"text": "x" * 501, "source_type": "manual"})
    assert resp.status_code == 422  # over 500


def test_tasks_room_filter_and_blocked_reason(env):
    roles = {"admin": env["admin"].id, "tech": env["tech_muse"].id,
             "review": env["tech_muse"].id, "launch": env["tech_muse"].id}
    resp = signed(env, env["admin"], "POST", "/tasks", {
        "client_task_id": "lw1", "room_id": "lobby", "title": "t",
        "template_id": "project-10", "roles": roles})
    assert resp.status_code == 201, resp.text
    task = resp.json()["task"]
    store = Store(env["data_dir"])
    store.execute("UPDATE tasks SET state='blocked' WHERE id=?",
                  (task["id"],))
    got = signed(env, env["admin"], "GET",
                 "/tasks?room_id=lobby").json()["tasks"]
    assert [t["id"] for t in got] == [task["id"]]
    assert got[0]["blocked_reason"] == "已卡住，原因未填"
    got = signed(env, env["admin"], "GET",
                 "/tasks?room_id=other").json()["tasks"]
    assert got == []


def test_diagnostics_whitelist_and_window(env):
    store = Store(env["data_dir"])
    now = time.time()
    store.execute(
        "INSERT INTO audit_log (actor_identity_id, action, detail,"
        " created_at) VALUES ('a','session_revoke',"
        " 'FAKE_PRIVATE_KEY_abc', ?)", (now,))
    store.execute(
        "INSERT INTO audit_log (actor_identity_id, action, detail,"
        " created_at) VALUES ('a','old_event','x', ?)",
        (now - 8 * 24 * 3600,))
    resp = signed(env, env["admin"], "GET", "/diagnostics")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "FAKE_PRIVATE_KEY" not in resp.text
    types = [e["type"] for e in body["events"]]
    assert "session_revoke" in types and "old_event" not in types
    assert set(body) == {"software_version", "bundle_version",
                         "rules_version", "ledger_enabled", "events"}
    # audit rows not deleted by the 7-day window
    rows = store.query("SELECT COUNT(*) AS n FROM audit_log")
    assert rows[0]["n"] >= 2
