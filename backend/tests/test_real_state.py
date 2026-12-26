"""Real-state scene-source tests: real-state plan v3 §4.1/§4.3/§5,
contract-freeze-v1 §2.3/§2.4.

Covers service-credential auth + shared failure bucket/audit + hourly
pull counter, the derived-field whitelist (negative assertions),
step_name template whitelist, default-off opt-in masking and the
owner-only opt-in endpoint, the §4.1 aggregation/attribution matrix,
admin mention derivation, and Muse self-state reports. Secrets and
keys are generated fresh per run, never stored.
"""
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
from app import real_state  # noqa: E402
from app.main import create_app  # noqa: E402
from app.store import (  # noqa: E402
    Store, create_member, create_service_credential,
)
from app.tasks import TEMPLATES  # noqa: E402

TITLE_SECRET = "task-title-must-not-leak"
SUMMARY_SECRET = "task-summary-must-not-leak"
TEXT_SECRET = "message-text-must-not-leak"
PERSONA_SECRET = "persona-text-must-not-leak"


class Identity:
    def __init__(self, identity_id, key):
        self.id = identity_id
        self.key = key

    def headers(self, method, path, body):
        ts, nonce = str(int(time.time())), uuid.uuid4().hex
        canonical = "\n".join(
            [method.upper(), path, ts, nonce,
             hashlib.sha256(body).hexdigest()]).encode()
        return {
            "X-Identity-Id": self.id, "X-Timestamp": ts, "X-Nonce": nonce,
            "X-Signature": base64.b64encode(
                self.key.sign(canonical).signature).decode(),
        }


@pytest.fixture()
def env(tmp_path):
    data_dir = str(tmp_path / "data")
    store = Store(data_dir)
    people = {}
    for name, is_admin in (("admin", True), ("member", False),
                           ("other", False)):
        owner_key, muse_key = SigningKey.generate(), SigningKey.generate()
        made = create_member(
            store, name.title(), bytes(owner_key.verify_key),
            f"{name.title()} Muse", bytes(muse_key.verify_key),
            is_admin=is_admin)
        people[name] = Identity(made["owner_id"], owner_key)
        people[f"{name}_muse"] = Identity(made["muse_id"], muse_key)
        people[f"{name}_member_id"] = made["member_id"]
    now = time.time()
    store.execute(
        "INSERT INTO rooms (id, name, created_by, created_at)"
        " VALUES ('room-dev', '项目研发', ?, ?)",
        (people["admin"].id, now))
    store.execute(
        "INSERT INTO rooms (id, name, created_by, created_at)"
        " VALUES ('room-ops', '运维', ?, ?)", (people["admin"].id, now + 1))
    for muse_name, nickname in (("admin_muse", "技术0807"),
                                ("member_muse", "审查0107")):
        store.execute(
            "INSERT INTO personas (room_id, muse_identity_id, nickname,"
            " persona_name, persona_text, updated_at)"
            " VALUES ('room-dev', ?, ?, 'role', ?, ?)",
            (people[muse_name].id, nickname, PERSONA_SECRET, now))
    store.execute("UPDATE identities SET last_seen = ?", (now,))
    credential_id, credential = create_service_credential(store)
    return {
        "client": TestClient(create_app(data_dir)), "data_dir": data_dir,
        "credential_id": credential_id, "credential": credential,
        **people,
    }


def db(env):
    return Store(env["data_dir"])


def svc_headers(env, credential=None):
    return {"Authorization": f"Bearer {credential or env['credential']}",
            "X-Service-Id": "scene"}


def get_state(env, **kw):
    return env["client"].get("/scene-source/state",
                             headers=svc_headers(env, **kw))


def snapshot(env):
    resp = get_state(env)
    assert resp.status_code == 200, resp.text
    return resp.json()


def muse_entry(env, identity, snap=None):
    snap = snapshot(env) if snap is None else snap
    return next(m for m in snap["muses"]
                if m["identity_id"] == identity.id)


def room_entry(env, identity, room_id="room-dev", snap=None):
    entry = muse_entry(env, identity, snap)
    return next((r for r in entry["rooms"] if r["room_id"] == room_id),
                None)


def signed(env, identity, method, path, payload):
    body = json.dumps(payload).encode()
    return env["client"].request(
        method, path, content=body,
        headers={**identity.headers(method, path, body),
                 "Content-Type": "application/json"})


def own_muse(env, owner):
    for name in ("admin", "member", "other"):
        if env[name] is owner:
            return env[f"{name}_muse"]
    raise AssertionError("unknown owner")


def opt_in(env, owner, enabled=True):
    muse = own_muse(env, owner)
    resp = signed(env, owner, "PUT", "/scene-source/real-state-opt-in",
                  {"muse_identity_id": muse.id, "enabled": enabled})
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"ok": True, "muse_identity_id": muse.id,
                           "enabled": enabled}
    return resp


def opt_in_rows(env):
    return [(r["muse_identity_id"], r["enabled"]) for r in db(env).query(
        "SELECT muse_identity_id, enabled FROM scene_real_state_opt_ins"
        " ORDER BY muse_identity_id")]


def self_state(env, muse, state="busy", ttl_s=900):
    return signed(env, muse, "POST", "/scene-source/self-state",
                   {"state": state, "ttl_s": ttl_s})


def insert_task(env, **overrides):
    now = time.time()
    task = {
        "id": uuid.uuid4().hex, "client_task_id": uuid.uuid4().hex,
        "room_id": "room-dev", "title": TITLE_SECRET,
        "template_id": "project-10", "step": 4, "state": "active",
        "owner_id": env["admin_muse"].id,
        "creator_id": env["admin_muse"].id,
        "escalate_to": env["admin"].id, "human": 0,
        "submitted_by": None, "role_bindings": "{}", "phase": "doer",
        "escalated_at": None, "step_started_at": now,
        "summary": SUMMARY_SECRET, "created_at": now, "updated_at": now,
    }
    task.update(overrides)
    cols = ", ".join(task)
    marks = ", ".join("?" * len(task))
    db(env).execute(f"INSERT INTO tasks ({cols}) VALUES ({marks})",
                    tuple(task.values()))
    return task["id"]


def insert_message(env, sender, room_id="room-dev", mentions=(),
                   created_at=None, text=TEXT_SECRET):
    store = db(env)
    cur = store.execute(
        "INSERT INTO messages (room_id, sender_id, client_msg_id, text,"
        " created_at) VALUES (?, ?, ?, ?, ?)",
        (room_id, sender.id, uuid.uuid4().hex, text,
         time.time() if created_at is None else created_at))
    message_id = cur.lastrowid
    for identity in mentions:
        store.execute(
            "INSERT INTO mentions (message_id, identity_id) VALUES (?, ?)",
            (message_id, identity.id))
    return message_id


def set_last_seen(env, identity, ts):
    db(env).execute("UPDATE identities SET last_seen = ? WHERE id = ?",
                    (ts, identity.id))


# ---- auth, failure bucket, pull counter -----------------------------------

def test_state_credential_auth_and_hourly_pull_counter(env):
    for headers in ({},
                    {"Authorization": "Bearer wrong",
                     "X-Service-Id": "scene"},
                    svc_headers(env, credential="svc_nope")):
        resp = env["client"].get("/scene-source/state", headers=headers)
        assert resp.status_code == 401
        assert resp.json() == {"error": "service_credential_invalid"}
    # Member signature / pass are not service credentials.
    resp = env["client"].get(
        "/scene-source/state",
        headers=env["admin"].headers("GET", "/scene-source/state", b""))
    assert resp.status_code == 401
    assert resp.json() == {"error": "service_credential_invalid"}

    for _ in range(3):
        assert get_state(env).status_code == 200
    pulls = db(env).query(
        "SELECT credential_id, pulls FROM scene_state_pull_audit")
    assert len(pulls) == 1                      # hourly aggregate row
    assert pulls[0]["credential_id"] == env["credential_id"]
    assert pulls[0]["pulls"] == 3
    audits = db(env).query(
        "SELECT detail FROM audit_log"
        " WHERE action = 'service_credential_reject'")
    assert audits and env["credential"] not in "\n".join(
        r["detail"] for r in audits)


def test_state_failures_share_rate_limit_bucket_and_audit_bound(env):
    headers = {"Authorization": "Bearer wrong", "X-Service-Id": "scene"}
    statuses = [env["client"].get("/scene-source/state",
                                  headers=headers).status_code
                for _ in range(125)]
    assert statuses[:120] == [401] * 120
    assert statuses[120:] == [429] * 5
    audits = db(env).query(
        "SELECT id FROM audit_log"
        " WHERE action = 'service_credential_reject'")
    assert len(audits) == 120
    assert get_state(env).status_code == 200     # valid cred unaffected


# ---- opt-in masking + owner-only endpoint ---------------------------------

def test_unconfirmed_muse_masked_until_owner_opts_in(env):
    insert_task(env)                                   # active, room-dev
    insert_task(env, room_id="room-ops")               # relevant, no persona
    assert self_state(env, env["admin_muse"]).status_code == 200
    insert_message(env, env["admin"], mentions=[env["admin_muse"]])
    set_last_seen(env, env["admin_muse"], time.time() - 5000)

    entry = muse_entry(env, env["admin_muse"])
    assert entry["presence"] == "online"               # fixed, not real
    assert entry["self_state"] == "idle"
    assert entry["mention"] is None
    # Persona rooms only, all none; the relevant non-persona room is
    # not even listed (its presence would leak relevance). The none
    # row shape is frozen field by field (contract §2.3): phase,
    # step_name and since_bucket all null, escalated false.
    assert entry["rooms"] == [{
        "room_id": "room-dev", "task_state": "none", "phase": None,
        "step_name": None, "escalated": False, "since_bucket": None}]

    # Admin opting in enables only admin's own Muse.
    opt_in(env, env["admin"])
    entry = muse_entry(env, env["admin_muse"])
    assert entry["self_state"] == "busy"
    assert room_entry(env, env["admin_muse"])["task_state"] == "active"
    assert room_entry(env, env["admin_muse"], "room-ops")["task_state"] \
        == "active"
    assert entry["mention"] is not None
    assert muse_entry(env, env["member_muse"])["rooms"][0]["task_state"] \
        == "none"

    # Turning it back off re-masks; both flips audited.
    opt_in(env, env["admin"], enabled=False)
    assert muse_entry(env, env["admin_muse"])["self_state"] == "idle"
    audits = db(env).query(
        "SELECT actor_identity_id, target_identity_id, detail"
        " FROM audit_log WHERE action = 'scene_real_state_opt_in'"
        " ORDER BY id")
    assert [(r["actor_identity_id"], r["target_identity_id"], r["detail"])
            for r in audits] == [
        (env["admin"].id, env["admin_muse"].id, "enabled=false->true"),
        (env["admin"].id, env["admin_muse"].id, "enabled=true->false")]


def test_opt_in_rejects_non_owner_and_bad_bodies(env):
    target = env["member_muse"].id
    # A Muse cannot enable itself (authenticated, wrong kind): 403.
    resp = signed(env, env["member_muse"], "PUT",
                  "/scene-source/real-state-opt-in",
                  {"muse_identity_id": target, "enabled": True})
    assert resp.status_code == 403
    assert resp.json() == {"error": "forbidden"}
    # Service credential is not an owner signature: 401.
    resp = env["client"].put(
        "/scene-source/real-state-opt-in",
        json={"muse_identity_id": target, "enabled": True},
        headers=svc_headers(env))
    assert resp.status_code == 401
    assert resp.json() == {"error": "unauthorized"}
    # A valid direct-session pass is not an owner signature either:
    # 401 unauthorized, never 403 (contract §2.3).
    issued = signed(env, env["member"], "POST", "/auth/session", {})
    assert issued.status_code == 201, issued.text
    resp = env["client"].put(
        "/scene-source/real-state-opt-in",
        json={"muse_identity_id": target, "enabled": True},
        headers={"Authorization": f"Bearer {issued.json()['token']}"})
    assert resp.status_code == 401
    assert resp.json() == {"error": "unauthorized"}
    # No credential at all: 401.
    resp = env["client"].put(
        "/scene-source/real-state-opt-in",
        json={"muse_identity_id": target, "enabled": True})
    assert resp.status_code == 401
    assert resp.json() == {"error": "unauthorized"}
    # Body must be exactly {muse_identity_id, enabled}: missing or
    # extra fields, a non-string / empty / over-long target id, and
    # a non-boolean enabled are all 422 invalid_request.
    for payload in ({},
                    {"enabled": True},
                    {"muse_identity_id": target},
                    {"muse_identity_id": target, "enabled": True,
                     "identity_id": target},
                    {"muse_identity_id": "", "enabled": True},
                    {"muse_identity_id": 123, "enabled": True},
                    {"muse_identity_id": None, "enabled": True},
                    {"muse_identity_id": "x" * 129, "enabled": True},
                    {"muse_identity_id": target, "enabled": "yes"},
                    {"muse_identity_id": target, "enabled": 1}):
        resp = signed(env, env["member"], "PUT",
                      "/scene-source/real-state-opt-in", payload)
        assert resp.status_code == 422, payload
        assert resp.json() == {"error": "invalid_request"}
    rejects = db(env).query(
        "SELECT detail FROM audit_log"
        " WHERE action = 'scene_opt_in_reject'")
    assert len(rejects) == 14
    assert all("source=" in r["detail"] for r in rejects)
    # Nothing got enabled by any of the rejected calls.
    assert opt_in_rows(env) == []
    # Oversize body stays 413, not remapped to an auth failure.
    big = b'{"enabled": true, "pad": "' + b"x" * (1024 * 1024) + b'"}'
    resp = env["client"].put(
        "/scene-source/real-state-opt-in", content=big,
        headers={**env["member"].headers(
            "PUT", "/scene-source/real-state-opt-in", big),
            "Content-Type": "application/json"})
    assert resp.status_code == 413


def test_opt_in_target_must_be_own_active_muse(env):
    # Member opts in their own Muse first, so every rejection below
    # can be checked against a non-empty enabled list that must not
    # change (contract §2.3 / plan §8 negative cases).
    opt_in(env, env["member"])
    before = opt_in_rows(env)
    assert before == [(env["member_muse"].id, 1)]

    def attempt(owner, target_id, enabled=True):
        return signed(env, owner, "PUT",
                      "/scene-source/real-state-opt-in",
                      {"muse_identity_id": target_id,
                       "enabled": enabled})

    # Admin cannot enable (or disable) someone else's Muse: 403.
    for enabled in (True, False):
        resp = attempt(env["admin"], env["member_muse"].id, enabled)
        assert resp.status_code == 403
        assert resp.json() == {"error": "forbidden"}
    # Another owner cannot enable a Muse that is not theirs: 403.
    resp = attempt(env["member"], env["admin_muse"].id)
    assert resp.status_code == 403
    assert resp.json() == {"error": "forbidden"}
    resp = attempt(env["other"], env["member_muse"].id, enabled=False)
    assert resp.status_code == 403
    assert resp.json() == {"error": "forbidden"}
    # Nonexistent target: 404 muse_not_found.
    resp = attempt(env["member"], "no-such-muse")
    assert resp.status_code == 404
    assert resp.json() == {"error": "muse_not_found"}
    # A non-Muse target (an owner identity) is also 404, even the
    # signer's own owner identity.
    resp = attempt(env["member"], env["member"].id)
    assert resp.status_code == 404
    assert resp.json() == {"error": "muse_not_found"}
    # A deactivated Muse is 404 for its own owner.
    db(env).execute("UPDATE identities SET active = 0 WHERE id = ?",
                    (env["other_muse"].id,))
    resp = attempt(env["other"], env["other_muse"].id)
    assert resp.status_code == 404
    assert resp.json() == {"error": "muse_not_found"}
    # Every rejection left the enabled list exactly as it was, and
    # the member Muse still reads opted-in in the snapshot.
    assert opt_in_rows(env) == before
    insert_task(env, owner_id=env["member_muse"].id)
    assert room_entry(env, env["member_muse"])["task_state"] == "active"
    rejects = db(env).query(
        "SELECT detail FROM audit_log"
        " WHERE action = 'scene_opt_in_reject'")
    assert len(rejects) == 7
    joined = "\n".join(r["detail"] for r in rejects)
    assert joined.count("reason=not_own_muse") == 4
    assert joined.count("reason=muse_not_found") == 3


def test_opt_in_auth_failures_rate_limited(env):
    body = json.dumps({"muse_identity_id": env["admin_muse"].id,
                       "enabled": True}).encode()
    headers = {**env["admin"].headers(
        "PUT", "/scene-source/real-state-opt-in", body),
        "Content-Type": "application/json"}
    headers["X-Signature"] = base64.b64encode(b"\x00" * 64).decode()
    statuses = []
    bodies = []
    for _ in range(125):
        headers["X-Nonce"] = uuid.uuid4().hex
        resp = env["client"].put("/scene-source/real-state-opt-in",
                                 content=body, headers=headers)
        statuses.append(resp.status_code)
        bodies.append(resp.json())
    assert statuses[:120] == [401] * 120
    assert bodies[0] == {"error": "unauthorized"}
    assert statuses[120:] == [429] * 5
    assert bodies[-1] == {"error": "rate_limited"}
    rejects = db(env).query(
        "SELECT id FROM audit_log"
        " WHERE action = 'scene_opt_in_reject'")
    assert len(rejects) == 120          # no per-reject audit past 429
    assert opt_in_rows(env) == []


# ---- whitelist shape --------------------------------------------------------

def test_snapshot_whitelist_shape_and_no_leaks(env):
    opt_in(env, env["admin"])
    insert_task(env, step=5)
    insert_message(env, env["admin"], mentions=[env["admin_muse"]])
    resp = get_state(env)
    assert resp.status_code == 200
    snap = resp.json()
    assert set(snap) == {"schema_version", "generated_at", "muses",
                         "admin"}
    assert snap["schema_version"] == 1
    assert set(snap["admin"]) == {"presence", "waiting_approval"}
    for muse in snap["muses"]:
        assert set(muse) == {"identity_id", "presence", "self_state",
                             "rooms", "mention"}
        for room in muse["rooms"]:
            assert set(room) == {"room_id", "task_state", "phase",
                                 "step_name", "escalated",
                                 "since_bucket"}
        if muse["mention"] is not None:
            assert set(muse["mention"]) == {"key", "age_bucket",
                                            "replied"}
    assert room_entry(env, env["admin_muse"], snap=snap)["step_name"] \
        == "代码审查"
    for leaked in (TITLE_SECRET, SUMMARY_SECRET, TEXT_SECRET,
                   PERSONA_SECRET, "title", "summary", "persona_text",
                   "last_seen", "updated_at", "submitted_by",
                   "role_bindings"):
        assert leaked not in resp.text


def test_step_name_whitelist(env):
    base = {"template_id": "project-10", "step": 1}
    names = [real_state.step_name_for({**base, "step": step})
             for step in range(1, 11)]
    assert names == [s["name"] for s in TEMPLATES["project-10"]]
    assert set(names) == real_state.STEP_NAME_WHITELIST
    assert real_state.step_name_for(
        {"template_id": None, "step": None}) is None
    assert real_state.step_name_for(
        {"template_id": "bogus-template", "step": 1}) is None
    assert real_state.step_name_for(
        {"template_id": "project-10", "step": 99}) is None
    # Integration: a non-template task still aggregates, name null.
    opt_in(env, env["admin"])
    insert_task(env, template_id=None, step=None)
    entry = room_entry(env, env["admin_muse"])
    assert entry["task_state"] == "active"
    assert entry["step_name"] is None


# ---- aggregation matrix (§4.1) ----------------------------------------------

def test_same_room_priority_and_escalated_rank(env):
    opt_in(env, env["admin"])
    now = time.time()
    insert_task(env, state="proposed", step=3, updated_at=now - 50)
    insert_task(env, state="active", step=4, updated_at=now - 40)
    reviewing = insert_task(env, state="reviewing", phase="gate", step=5,
                            updated_at=now - 30)
    entry = room_entry(env, env["admin_muse"])
    assert (entry["task_state"], entry["phase"]) == ("reviewing", "gate")

    # Escalated active ranks at blocked level, above reviewing.
    insert_task(env, state="active", step=4, escalated_at=now - 60,
                updated_at=now - 20)
    entry = room_entry(env, env["admin_muse"])
    assert entry["task_state"] == "active" and entry["escalated"] is True

    # Blocked joins the same rank; earliest updated_at wins the tie.
    insert_task(env, state="blocked", step=6, updated_at=now - 70)
    entry = room_entry(env, env["admin_muse"])
    assert entry["task_state"] == "blocked"
    assert entry["step_name"] == "测试"

    # Waiting_human beats blocked.
    insert_task(env, state="reviewing", phase="gate", step=7, human=1,
                owner_id=env["admin"].id,
                submitted_by=env["admin_muse"].id, updated_at=now - 10)
    entry = room_entry(env, env["admin_muse"])
    assert entry["task_state"] == "waiting_human"
    assert entry["step_name"] == "终审"
    assert snapshot(env)["admin"]["waiting_approval"] is True
    assert reviewing  # silence linters; id used via DB state above


def test_aggregation_tie_breakers(env):
    opt_in(env, env["admin"])
    now = time.time()
    insert_task(env, id="bbb-task", step=4, updated_at=now - 100)
    insert_task(env, id="aaa-task", step=3, updated_at=now - 100)
    # Same rank, same updated_at: task id lexicographic wins.
    assert room_entry(env, env["admin_muse"])["step_name"] == "方案与双确认"
    db(env).execute("UPDATE tasks SET updated_at = ? WHERE id = 'bbb-task'",
                    (now - 200,))
    # Earlier updated_at wins over id order.
    assert room_entry(env, env["admin_muse"])["step_name"] == "实现与自测"


def test_relevance_rules(env):
    opt_in(env, env["admin"])
    opt_in(env, env["member"])
    # Someone else's active task does not drive my clone; the
    # opted-in none row keeps the same frozen shape, since_bucket
    # null rather than the smallest bucket.
    insert_task(env, owner_id=env["member_muse"].id)
    assert room_entry(env, env["admin_muse"]) == {
        "room_id": "room-dev", "task_state": "none", "phase": None,
        "step_name": None, "escalated": False, "since_bucket": None}
    assert room_entry(env, env["member_muse"])["task_state"] == "active"
    # Active (not blocked/escalated) escalate_to me: not relevant, so
    # the non-persona room is not even listed (absent reads as none).
    insert_task(env, room_id="room-ops",
                owner_id=env["member_muse"].id,
                escalate_to=env["admin_muse"].id)
    assert room_entry(env, env["admin_muse"], "room-ops") is None
    # Blocked with escalate_to me: relevant.
    db(env).execute(
        "UPDATE tasks SET state = 'blocked' WHERE room_id = 'room-ops'")
    assert room_entry(env, env["admin_muse"], "room-ops")["task_state"] \
        == "blocked"
    # Escalated active with escalate_to me: relevant, escalated flag set.
    insert_task(env, room_id="lobby", owner_id=env["member_muse"].id,
                escalate_to=env["admin_muse"].id,
                escalated_at=time.time() - 60)
    entry = room_entry(env, env["admin_muse"], "lobby")
    assert entry["task_state"] == "active" and entry["escalated"] is True


def test_proposed_and_human_owner_rules(env):
    opt_in(env, env["admin"])
    # Proposed owned by a Muse: proposed.
    insert_task(env, state="proposed")
    assert room_entry(env, env["admin_muse"])["task_state"] == "proposed"
    # Proposed owned by admin (human): waiting_human, attributed by
    # creator when submitted_by/bindings give nothing.
    db(env).execute(
        "UPDATE tasks SET owner_id = ?, human = 1", (env["admin"].id,))
    assert room_entry(env, env["admin_muse"])["task_state"] \
        == "waiting_human"
    assert snapshot(env)["admin"]["waiting_approval"] is True
    # Human task owned by another owner: none for Muses, and it does
    # not count as admin waiting_approval (waiting only认 owner=admin).
    db(env).execute(
        "UPDATE tasks SET owner_id = ?", (env["member"].id,))
    assert room_entry(env, env["admin_muse"])["task_state"] == "none"
    assert snapshot(env)["admin"]["waiting_approval"] is False


def test_waiting_attribution_chain(env):
    opt_in(env, env["admin"])
    opt_in(env, env["member"])
    opt_in(env, env["other"])
    task_id = insert_task(
        env, state="reviewing", phase="gate", step=2, human=1,
        owner_id=env["admin"].id,
        submitted_by=env["member_muse"].id,
        creator_id=env["other_muse"].id,
        role_bindings=json.dumps(
            {"tech": env["admin_muse"].id, "admin": env["admin"].id}))
    # 1. submitted_by wins over bindings and creator.
    assert room_entry(env, env["member_muse"])["task_state"] \
        == "waiting_human"
    assert room_entry(env, env["admin_muse"])["task_state"] == "none"
    # 2. No submitted_by: non-admin-side role binding (step 2 doer=tech).
    db(env).execute("UPDATE tasks SET submitted_by = NULL WHERE id = ?",
                    (task_id,))
    assert room_entry(env, env["admin_muse"])["task_state"] \
        == "waiting_human"
    # 3. No usable binding: creator.
    db(env).execute(
        "UPDATE tasks SET role_bindings = '{}' WHERE id = ?", (task_id,))
    other_rooms = muse_entry(env, env["other_muse"])["rooms"]
    assert other_rooms[0]["task_state"] == "waiting_human"
    # 4. Nobody: no Muse waits, admin still shows waiting_approval.
    db(env).execute(
        "UPDATE tasks SET creator_id = ? WHERE id = ?",
        (env["admin"].id, task_id))
    snap = snapshot(env)
    assert snap["admin"]["waiting_approval"] is True
    for name in ("admin_muse", "member_muse", "other_muse"):
        entry = muse_entry(env, env[name], snap)
        assert all(r["task_state"] == "none" for r in entry["rooms"])


def test_reviewing_gate_and_doer_standby(env):
    opt_in(env, env["admin"])
    opt_in(env, env["member"])
    insert_task(env, state="reviewing", phase="gate", step=5,
                owner_id=env["member_muse"].id,
                submitted_by=env["admin_muse"].id)
    gate = room_entry(env, env["member_muse"])
    assert (gate["task_state"], gate["phase"]) == ("reviewing", "gate")
    doer = room_entry(env, env["admin_muse"])
    assert (doer["task_state"], doer["phase"]) == ("reviewing", "doer")


def test_presence_offline_and_self_report_online(env):
    opt_in(env, env["admin"])
    insert_task(env)
    now = time.time()
    set_last_seen(env, env["admin_muse"], now - 959)
    assert muse_entry(env, env["admin_muse"])["presence"] == "online"
    # Offline past 960s even with an active task (scene sleeps the
    # clone; the snapshot still reports the residual task state).
    set_last_seen(env, env["admin_muse"], now - 961)
    entry = muse_entry(env, env["admin_muse"])
    assert entry["presence"] == "offline"
    assert entry["rooms"][0]["task_state"] == "active"
    # A live non-idle self report counts as online.
    db(env).execute(
        "INSERT INTO scene_self_states (identity_id, state, expires_at,"
        " updated_at) VALUES (?, 'busy', ?, ?)",
        (env["admin_muse"].id, now + 600, now))
    entry = muse_entry(env, env["admin_muse"])
    assert entry["presence"] == "online"
    assert entry["self_state"] == "busy"
    # Expired report: back to idle + offline.
    db(env).execute(
        "UPDATE scene_self_states SET expires_at = ?", (now - 1,))
    entry = muse_entry(env, env["admin_muse"])
    assert entry["presence"] == "offline"
    assert entry["self_state"] == "idle"


def test_since_buckets_and_admin_presence(env):
    opt_in(env, env["admin"])
    now = time.time()
    insert_task(env, step_started_at=now - 300)
    insert_task(env, room_id="room-ops", step_started_at=now - 1800)
    insert_task(env, room_id="lobby", step_started_at=now - 7200)
    assert room_entry(env, env["admin_muse"])["since_bucket"] == "<10m"
    assert room_entry(env, env["admin_muse"], "room-ops")["since_bucket"] \
        == "10-60m"
    assert room_entry(env, env["admin_muse"], "lobby")["since_bucket"] \
        == ">60m"
    set_last_seen(env, env["admin"], now - 899)
    assert snapshot(env)["admin"]["presence"] == "online"
    set_last_seen(env, env["admin"], now - 901)
    admin = snapshot(env)["admin"]
    assert admin == {"presence": "away", "waiting_approval": False}


def test_cross_room_entries_and_order(env):
    opt_in(env, env["admin"])
    insert_task(env, room_id="room-ops", state="blocked")
    insert_task(env)  # room-dev active
    entry = muse_entry(env, env["admin_muse"])
    # Persona room + relevant room, ordered by room creation.
    assert [(r["room_id"], r["task_state"]) for r in entry["rooms"]] == [
        ("room-dev", "active"), ("room-ops", "blocked")]


# ---- mention (§4.3) -----------------------------------------------------------

def test_mention_derivation(env):
    opt_in(env, env["admin"])
    now = time.time()
    message_id = insert_message(
        env, env["admin"], mentions=[env["admin_muse"]],
        created_at=now - 120)
    mention = muse_entry(env, env["admin_muse"])["mention"]
    assert mention["age_bucket"] == "1-3m"
    assert mention["replied"] is False
    # Key is an HMAC, not a bare hash of the enumerable message id,
    # and stable across pulls.
    assert mention["key"] != hashlib.sha256(
        str(message_id).encode()).hexdigest()
    assert len(mention["key"]) == 64
    assert muse_entry(env, env["admin_muse"])["mention"]["key"] \
        == mention["key"]
    # A reply in another room does not count; same room does.
    insert_message(env, env["admin_muse"], room_id="lobby")
    assert muse_entry(env, env["admin_muse"])["mention"]["replied"] \
        is False
    insert_message(env, env["admin_muse"], room_id="room-dev")
    assert muse_entry(env, env["admin_muse"])["mention"]["replied"] \
        is True


def test_mention_window_sender_and_buckets(env):
    opt_in(env, env["admin"])
    now = time.time()
    # Non-admin sender: no summon signal.
    insert_message(env, env["member"], mentions=[env["admin_muse"]],
                   created_at=now - 30)
    assert muse_entry(env, env["admin_muse"])["mention"] is None
    # Older than 30m: signal gone.
    insert_message(env, env["admin"], mentions=[env["admin_muse"]],
                   created_at=now - 1801)
    assert muse_entry(env, env["admin_muse"])["mention"] is None
    for age, bucket in ((30, "<1m"), (300, "3-10m"), (900, "10-30m")):
        db(env).execute("DELETE FROM mentions")
        db(env).execute("DELETE FROM messages")
        insert_message(env, env["admin"], mentions=[env["admin_muse"]],
                       created_at=time.time() - age)
        mention = muse_entry(env, env["admin_muse"])["mention"]
        assert mention["age_bucket"] == bucket


def test_mention_unreplied_beats_newer_replied(env):
    opt_in(env, env["admin"])
    now = time.time()
    # Older mention in room-dev, never answered there.
    insert_message(env, env["admin"], mentions=[env["admin_muse"]],
                   created_at=now - 500)
    older = muse_entry(env, env["admin_muse"])["mention"]
    assert older["replied"] is False
    assert older["age_bucket"] == "3-10m"
    # Newer mention in room-ops, answered in that room. The summon
    # signal must stay on the older unreplied mention, not be
    # masked by the newer replied one (contract §2.3).
    insert_message(env, env["admin"], room_id="room-ops",
                   mentions=[env["admin_muse"]], created_at=now - 120)
    insert_message(env, env["admin_muse"], room_id="room-ops")
    mention = muse_entry(env, env["admin_muse"])["mention"]
    assert mention["key"] == older["key"]
    assert mention["replied"] is False
    assert mention["age_bucket"] == "3-10m"
    # Answering in room-dev too leaves no unreplied mention: the
    # latest replied one (room-ops) stands.
    insert_message(env, env["admin_muse"], room_id="room-dev")
    mention = muse_entry(env, env["admin_muse"])["mention"]
    assert mention["key"] != older["key"]
    assert mention["replied"] is True
    assert mention["age_bucket"] == "1-3m"


def test_mention_multiple_unreplied_takes_latest(env):
    opt_in(env, env["admin"])
    now = time.time()
    insert_message(env, env["admin"], mentions=[env["admin_muse"]],
                   created_at=now - 500)
    older = muse_entry(env, env["admin_muse"])["mention"]
    insert_message(env, env["admin"], room_id="room-ops",
                   mentions=[env["admin_muse"]], created_at=now - 120)
    mention = muse_entry(env, env["admin_muse"])["mention"]
    assert mention["key"] != older["key"]
    assert mention["replied"] is False
    assert mention["age_bucket"] == "1-3m"


# ---- self-state (§3.2/§2.4) ---------------------------------------------------

def test_self_state_report_and_expiry(env):
    opt_in(env, env["admin"])
    for state in ("busy", "reporting", "waiting_owner", "idle"):
        resp = self_state(env, env["admin_muse"], state=state)
        assert resp.status_code == 200, resp.text
        assert resp.json() == {"ok": True}
        assert muse_entry(env, env["admin_muse"])["self_state"] == state
    # Expiry reads idle without any cleanup job.
    assert self_state(env, env["admin_muse"], ttl_s=900).status_code == 200
    db(env).execute("UPDATE scene_self_states SET expires_at = ?",
                    (time.time() - 1,))
    assert muse_entry(env, env["admin_muse"])["self_state"] == "idle"
    row = db(env).query_one("SELECT * FROM scene_self_states")
    assert set(row.keys()) == {"identity_id", "state", "expires_at",
                               "updated_at"}


def test_self_state_rejects_non_muse_and_bad_bodies(env):
    # Owner signature: 401 unauthorized (contract §2.4).
    resp = self_state(env, env["admin"])
    assert resp.status_code == 401
    assert resp.json() == {"error": "unauthorized"}
    # Service credential: not a Muse signature either.
    resp = env["client"].post("/scene-source/self-state",
                              json={"state": "busy", "ttl_s": 60},
                              headers=svc_headers(env))
    assert resp.status_code == 401
    assert resp.json() == {"error": "unauthorized"}
    for payload in ({"state": "busy", "ttl_s": 901},
                    {"state": "busy", "ttl_s": 0},
                    {"state": "busy", "ttl_s": -5},
                    {"state": "busy", "ttl_s": "900"},
                    {"state": "busy", "ttl_s": True},
                    {"state": "sleeping", "ttl_s": 60},
                    {"state": "busy"},
                    {"state": "busy", "ttl_s": 60,
                     "identity_id": env["member_muse"].id}):
        resp = signed(env, env["admin_muse"], "POST",
                      "/scene-source/self-state", payload)
        assert resp.status_code == 422, payload
        assert resp.json() == {"error": "invalid_request"}
    rejects = db(env).query(
        "SELECT detail FROM audit_log"
        " WHERE action = 'scene_self_state_reject'")
    assert len(rejects) == 10
    joined = "\n".join(r["detail"] for r in rejects)
    assert "reason=wrong_kind" in joined
    assert "reason=auth_failed" in joined
    assert "reason=invalid_body" in joined
    assert db(env).query("SELECT identity_id FROM scene_self_states") == []


def test_self_state_auth_failures_rate_limited(env):
    body = json.dumps({"state": "busy", "ttl_s": 60}).encode()
    headers = {**env["admin_muse"].headers(
        "POST", "/scene-source/self-state", body),
        "Content-Type": "application/json"}
    headers["X-Signature"] = base64.b64encode(b"\x00" * 64).decode()
    statuses = []
    for _ in range(125):
        # Fresh nonce each time so failures are signature failures,
        # not nonce replays (either way they land in the bucket).
        headers["X-Nonce"] = uuid.uuid4().hex
        statuses.append(env["client"].post(
            "/scene-source/self-state", content=body,
            headers=headers).status_code)
    assert statuses[:120] == [401] * 120
    assert statuses[120:] == [429] * 5
    rejects = db(env).query(
        "SELECT id FROM audit_log"
        " WHERE action = 'scene_self_state_reject'")
    assert len(rejects) == 120
