"""Server task ledger (plan task-reliability v3).

Deterministic reliability layer: tasks + append-only task_events,
explicit ack, redelivery/escalation scanning, idempotent transitions.
No model involvement: the scanner is pure SQL + rules, wake payloads
are compact (<=600 chars, hard cap). TASK_LEDGER defaults OFF; the
rollout order (guardrail v2 first, all three report versions, then
TASK_LEDGER=1) is plan §7 -- enabling is a deployment decision, not
a code default.
"""
from __future__ import annotations

import json
import os
import time
import uuid

OPEN_STATES = ("proposed", "active", "reviewing", "blocked")
TERMINAL_STATES = ("done", "cancelled")
PAYLOAD_MAX_CHARS = 600
OFFLINE_STALE_SECONDS = 600          # owner last_seen older => offline
ESCALATION_ACK_SECONDS = 1800        # escalate_to must ack in 30m
DISPOSITION_SECONDS = 4 * 3600       # acked escalation disposition cap
ADMIN_REMIND_SECONDS = 24 * 3600     # admin repeat-reminder cap
BLOCKED_REMIND_SECONDS = 24 * 3600
BLOCKED_ESCALATE_SECONDS = 72 * 3600
HUMAN_ACK_SECONDS = 4 * 3600
HUMAN_STEP_SECONDS = 24 * 3600
REDELIVER_BACKOFF = (30 * 60, 60 * 60, 0)  # after redelivery 1/2/3

# Built-in template "project-10" (plan §6). Times in seconds.
# doer/gate: (ack, step). evidence: allowed ref_type set.
def _step(name, doer, gate, doer_t, gate_t, evidence, reject_to,
          human=False, verdict=False):
    return {"name": name, "doer": doer, "gate": gate,
            "doer_ack": doer_t[0], "doer_step": doer_t[1],
            "gate_ack": gate_t[0], "gate_step": gate_t[1],
            "evidence": evidence, "reject_to": reject_to,
            "human": human, "verdict": verdict}

H = 3600
TEMPLATES = {
    "project-10": [
        _step("立项", "admin", "tech", (4*H, 24*H), (900, H),
              ("message",), 1, human=True),
        _step("调研与细节确认", "tech", "admin", (900, 8*H), (4*H, 24*H),
              ("message", "link"), 2),
        _step("方案与双确认", "tech", "review", (900, 8*H), (900, H),
              ("link", "file"), 3),
        _step("实现与自测", "tech", "review", (900, 8*H), (900, H),
              ("link",), 4),
        _step("代码审查", "review", "tech", (900, H), (900, H),
              ("link", "message"), 4, verdict=True),
        _step("测试", "review", "launch", (900, H), (900, H),
              ("link", "message"), 4, verdict=True),
        _step("终审", "launch", "admin", (900, H), (4*H, 24*H),
              ("message", "link"), 4, verdict=True),
        _step("批准上线", "admin", "launch", (4*H, 24*H), (900, H),
              ("message",), 7, human=True),
        _step("上线与通知三方更新", "launch", "admin", (900, 8*H),
              (4*H, 24*H), ("message", "link"), 9),
        _step("验收", "admin", "tech", (4*H, 24*H), (900, H),
              ("message",), 4, human=True),
    ],
}
ROLES = ("admin", "tech", "review", "launch")


class TaskError(Exception):
    def __init__(self, status: int, detail: str):
        self.status = status
        self.detail = detail


def ledger_enabled() -> bool:
    """Default OFF (plan §7 rollout order); read per call."""
    return os.environ.get("TASK_LEDGER", "0").strip().lower() in (
        "1", "true", "yes", "on")


def _iso(ts):
    if ts is None:
        return None
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def _check_len(value, limit, field):
    if value is not None and len(value) > limit:
        raise TaskError(400, f"{field} too long (max {limit})")


def _identity(conn, identity_id):
    if not identity_id:
        return None
    return conn.execute(
        "SELECT i.*, m.active AS member_active FROM identities i"
        " LEFT JOIN members m ON m.id = i.member_id WHERE i.id = ?",
        (identity_id,)).fetchone()


def _require_member_identity(conn, identity_id, field):
    row = _identity(conn, identity_id)
    if (row is None or row["kind"] not in ("owner", "muse")
            or not row["active"] or not row["member_active"]):
        raise TaskError(400, f"{field} is not a valid member identity")
    return row


def _is_human(conn, identity_id) -> bool:
    row = _identity(conn, identity_id)
    return bool(row and row["kind"] == "owner")


def _admin_identity_id(conn):
    row = conn.execute(
        "SELECT id FROM identities WHERE is_admin = 1 AND kind = 'owner'"
        " AND active = 1 ORDER BY created_at LIMIT 1").fetchone()
    return row["id"] if row else None


def _is_admin(conn, identity_id) -> bool:
    row = _identity(conn, identity_id)
    return bool(row and row["is_admin"] and row["kind"] == "owner")


def task_dict(row) -> dict:
    sdef = _step_def(row)
    return {
        "id": row["id"], "room_id": row["room_id"], "title": row["title"],
        "template_id": row["template_id"], "step": row["step"],
        "step_name": sdef["name"] if sdef else None,
        "state": row["state"], "owner_id": row["owner_id"],
        "creator_id": row["creator_id"], "escalate_to": row["escalate_to"],
        "parent_task_id": row["parent_task_id"], "human": bool(row["human"]),
        "summary": row["summary"], "ref": row["ref"],
        "ref_type": row["ref_type"], "verdict": row["verdict"],
        "attempt": row["attempt"], "version": row["version"],
        "ack_deadline": _iso(row["ack_deadline"]),
        "step_deadline": _iso(row["step_deadline"]),
        "next_due_at": _iso(row["next_due_at"]),
        "acked_at": _iso(row["acked_at"]),
        "escalated_at": _iso(row["escalated_at"]),
        "disposition_deadline": _iso(row["disposition_deadline"]),
        "blocked_since": _iso(row["blocked_since"]),
        "created_at": _iso(row["created_at"]),
        "updated_at": _iso(row["updated_at"]),
        "closed_at": _iso(row["closed_at"]),
    }


def _step_def(task):
    if not task["template_id"]:
        return None
    return TEMPLATES[task["template_id"]][task["step"] - 1]


def _role_identity(task, role):
    bindings = json.loads(task["role_bindings"] or "{}")
    return bindings.get(role)


def _recipients(task, kind):
    """Delivery filter (plan §5.3), snapshot at event time."""
    out = {task["owner_id"]}
    if kind in ("escalation", "escalation2", "escalation_reminder"):
        out.add(task["escalate_to"])
    if kind == "blocked_reminder":
        # Plan §4: blocked reminder goes to creator (owner always
        # receives own-task events); escalate_to only on escalation.
        out.add(task["creator_id"])
    if task["state"] in TERMINAL_STATES or kind in (
            "escalation", "escalation2"):
        out.add(task["creator_id"])
    return sorted(x for x in out if x)


def _payload_snapshot(task) -> dict:
    """Wake-payload fields frozen at event time (review item 5):
    delivery must describe the task as it was when the event
    happened, not whatever state it reached by delivery time."""
    return {
        "state": task["state"], "step": task["step"],
        "owner_id": task["owner_id"], "version": task["version"],
        "title": task["title"], "summary": task["summary"] or "",
        "ref": task["ref"] or "", "room_id": task["room_id"],
        "acked": task["acked_at"] is not None,
    }


def wake_payload(task, event) -> dict:
    """Compact wake payload, hard cap 600 chars (plan §1/§8.1).
    Oversize is refused, never truncated (plan §1 超长拒绝不截断);
    the caller audits the refusal. Every delivered field, acked
    included, counts against the cap."""
    snap = None
    raw = event["payload_snapshot"] if "payload_snapshot" in event.keys() \
        else None
    if raw:
        try:
            snap = json.loads(raw)
        except ValueError:
            snap = None
    if not snap:
        snap = _payload_snapshot(task)
    payload = _wake_payload_dict(task["id"], event["event_id"],
                                 event["kind"], event["note"], snap)
    if len(json.dumps(payload, ensure_ascii=False)) > PAYLOAD_MAX_CHARS:
        raise TaskError(500, "task wake payload exceeds 600 chars")
    return payload


def _wake_payload_dict(task_id, event_id, kind, note, snap) -> dict:
    return {
        "type": "task_event", "task_id": task_id,
        "event_id": event_id, "kind": kind,
        "state": snap["state"], "step": snap["step"],
        "owner_id": snap["owner_id"], "version": snap["version"],
        "title": snap["title"], "summary": snap["summary"],
        "note": note or "", "ref": snap["ref"],
        "room_id": snap["room_id"], "acked": bool(snap["acked"]),
    }


def _check_payload_budget(task, kind, note):
    """Write-time budget check (v0.4.7 non-blocking 1): reject a
    create/transition whose wake payload would exceed the 600-char
    cap BEFORE the event is written, so the caller can shorten
    title/summary/note/ref instead of the event being silently
    dropped (audited) at delivery time. event_id is not assigned
    yet; a 12-digit placeholder keeps the check conservative."""
    payload = _wake_payload_dict(task["id"], 999999999999, kind, note,
                                 _payload_snapshot(task))
    if len(json.dumps(payload, ensure_ascii=False)) > PAYLOAD_MAX_CHARS:
        raise TaskError(
            400, "task wake payload exceeds 600 chars; "
                 "shorten title/summary/note/ref")


def _insert_event(conn, task, kind, from_state, actor_id,
                  client_event_id, note, now, result=None,
                  validate_payload=True):
    if validate_payload:
        _check_payload_budget(task, kind, note)
    seq = conn.execute(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM task_events"
        " WHERE task_id = ?", (task["id"],)).fetchone()["s"]
    recipients = _recipients(task, kind)
    cur = conn.execute(
        "INSERT INTO task_events (task_id, seq, kind, from_state,"
        " to_state, step, actor_id, client_event_id, note, recipients,"
        " payload_snapshot, result_json, at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (task["id"], seq, kind, from_state, task["state"], task["step"],
         actor_id, client_event_id, note, json.dumps(recipients),
         json.dumps(_payload_snapshot(task), ensure_ascii=False),
         json.dumps(result, ensure_ascii=False) if result else None, now))
    event = conn.execute("SELECT * FROM task_events WHERE event_id = ?",
                         (cur.lastrowid,)).fetchone()
    return event


def _notify(task, event):
    return {
        "kind": event["kind"],
        "room_id": task["room_id"],
        "client_msg_id": f"task-{task['id']}-{event['event_id']}",
        "text": (f"[任务] {task['title']}：{event['kind']}"
                 f"（{task['state']}"
                 + (f" 第{task['step']}步" if task["step"] else "")
                 + "）")[:200],
        "mentions": [task["owner_id"]] if task["owner_id"] else [],
    }


def _result(conn, task_id, event):
    task = conn.execute("SELECT * FROM tasks WHERE id = ?",
                        (task_id,)).fetchone()
    return {"task": task_dict(task), "event_id": event["event_id"],
            "notify": _notify(task, event)}


def _enter_step(conn, task_id, step_no, now, verdict=None):
    """Enter a template step (or fallback): proposed, owner=doer."""
    task = conn.execute("SELECT * FROM tasks WHERE id = ?",
                        (task_id,)).fetchone()
    sdef = TEMPLATES[task["template_id"]][step_no - 1]
    owner = _role_identity(task, sdef["doer"])
    human = _is_human(conn, owner)
    ack_dur = HUMAN_ACK_SECONDS if human else sdef["doer_ack"]
    step_dur = HUMAN_STEP_SECONDS if human else sdef["doer_step"]
    conn.execute(
        "UPDATE tasks SET step = ?, state = 'proposed', owner_id = ?,"
        " human = ?, phase = 'doer', ack_duration = ?, step_duration = ?,"
        " ack_deadline = ?, step_deadline = NULL, next_due_at = ?,"
        " acked_at = NULL, submitted_by = NULL, verdict = ?,"
        " attempt = 0, escalated_at = NULL, escalation_level = 0,"
        " escalation_acked_at = NULL, disposition_deadline = NULL,"
        " blocked_since = NULL, blocked_offset = 0, blocked_total = 0,"
        " extension_total = 0,"
        " reminder_stage = 0, step_started_at = ?, last_progress_at = ?,"
        " updated_at = ? WHERE id = ?",
        (step_no, owner, 1 if human else 0, ack_dur, step_dur,
         now + ack_dur, now + ack_dur, verdict, now, now, now, task_id))


def create_task(conn, actor, body, now=None):
    now = now or time.time()
    if actor["kind"] not in ("owner", "muse"):
        raise TaskError(403, "external identities cannot use tasks")
    _check_len(body.get("title"), 80, "title")
    _check_len(body.get("summary"), 200, "summary")
    _check_len(body.get("ref"), 200, "ref")
    _check_len(body.get("note"), 200, "note")
    if body.get("ref_type") is not None and body["ref_type"] not in (
            "message", "file", "link"):
        raise TaskError(400, "bad ref_type")
    if body.get("ref") and not body.get("ref_type"):
        raise TaskError(400, "ref_type required with ref")
    if not body.get("title"):
        raise TaskError(400, "title required")
    if not body.get("client_task_id"):
        raise TaskError(400, "client_task_id required")
    existing = conn.execute(
        "SELECT * FROM tasks WHERE creator_id = ? AND client_task_id = ?",
        (actor["id"], body["client_task_id"])).fetchone()
    if existing:  # create idempotency (plan §5.5)
        event = conn.execute(
            "SELECT * FROM task_events WHERE task_id = ? ORDER BY seq"
            " LIMIT 1", (existing["id"],)).fetchone()
        return _result(conn, existing["id"], event), False
    room = conn.execute("SELECT id FROM rooms WHERE id = ?",
                        (body.get("room_id"),)).fetchone()
    if room is None:
        raise TaskError(400, "room not found")
    template_id = body.get("template_id")
    roles = body.get("roles") or {}
    if template_id:
        if template_id not in TEMPLATES:
            raise TaskError(400, "unknown template")
        for role in ROLES:
            _require_member_identity(conn, roles.get(role), f"roles.{role}")
        owner = None  # set by _enter_step
    else:
        owner = _require_member_identity(
            conn, body.get("owner_id"), "owner_id")["id"]
    creator = actor["id"]
    escalate_to = body.get("escalate_to") or creator
    _require_member_identity(conn, escalate_to, "escalate_to")
    task_id = uuid.uuid4().hex
    human = _is_human(conn, owner) if owner else 0
    ack_dur = HUMAN_ACK_SECONDS if human else 900
    step_dur = HUMAN_STEP_SECONDS if human else 8 * H
    conn.execute(
        "INSERT INTO tasks (id, client_task_id, room_id, title,"
        " template_id, step, state, owner_id, creator_id, escalate_to,"
        " parent_task_id, human, summary, ref, ref_type, role_bindings,"
        " phase, ack_duration, step_duration, ack_deadline,"
        " next_due_at, step_started_at, last_progress_at, version,"
        " created_at, updated_at) VALUES"
        " (?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, ?,"
        "  'doer', ?, ?, ?, ?, ?, ?, 1, ?, ?)",
        (task_id, body["client_task_id"], body["room_id"], body["title"],
         template_id, 1 if template_id else None, owner or creator,
         creator, escalate_to, body.get("parent_task_id"),
         1 if human else 0, body.get("summary"), body.get("ref"),
         body.get("ref_type"), json.dumps(roles), ack_dur, step_dur,
         now + ack_dur, now + ack_dur, now, now, now, now))
    if template_id:
        _enter_step(conn, task_id, 1, now)
    task = conn.execute("SELECT * FROM tasks WHERE id = ?",
                        (task_id,)).fetchone()
    event = _insert_event(conn, task, "created", None, actor["id"],
                          f"create-{body['client_task_id']}",
                          body.get("note"), now)
    result = _result(conn, task_id, event)
    conn.execute("UPDATE task_events SET result_json = ?"
                 " WHERE event_id = ?",
                 (json.dumps(result, ensure_ascii=False),
                  event["event_id"]))
    return result, True


def _validate_ref(task, body, required=True):
    ref, ref_type = body.get("ref"), body.get("ref_type")
    _check_len(ref, 200, "ref")
    if required and not ref:
        raise TaskError(400, "ref required")
    sdef = _step_def(task)
    if ref and sdef and ref_type not in sdef["evidence"]:
        raise TaskError(400, "ref_type not allowed for this step")
    if ref and ref_type not in ("message", "file", "link"):
        raise TaskError(400, "bad ref_type")
    return ref, ref_type


def transition(conn, actor, task_id, body, now=None):
    now = now or time.time()
    if actor["kind"] not in ("owner", "muse"):
        raise TaskError(403, "external identities cannot use tasks")
    action = body.get("action")
    client_event_id = body.get("client_event_id")
    if not action or not client_event_id:
        raise TaskError(400, "action and client_event_id required")
    _check_len(body.get("note"), 200, "note")
    _check_len(body.get("summary"), 200, "summary")
    task = conn.execute("SELECT * FROM tasks WHERE id = ?",
                        (task_id,)).fetchone()
    if task is None:
        raise TaskError(404, "task not found")
    # Idempotency BEFORE version check (plan §5.5).
    prior = conn.execute(
        "SELECT * FROM task_events WHERE task_id = ?"
        " AND client_event_id = ?", (task_id, client_event_id)).fetchone()
    if prior and prior["result_json"]:
        return json.loads(prior["result_json"]), False
    if body.get("expected_version") != task["version"]:
        raise TaskError(409, "version conflict")
    if task["state"] in TERMINAL_STATES:
        raise TaskError(409, "task is terminal")
    from_state = task["state"]
    actor_id = actor["id"]
    is_owner = actor_id == task["owner_id"]
    is_creator = actor_id == task["creator_id"]
    is_admin = _is_admin(conn, actor_id)
    sdef = _step_def(task)
    note = body.get("note")

    def forbid(cond):
        if not cond:
            raise TaskError(403, f"not allowed to {action}")

    def need(cond, status=409, msg="illegal transition"):
        if not cond:
            raise TaskError(status, msg)

    updates = {}
    kind = action
    if action == "ack":
        forbid(is_owner)
        if task["state"] == "proposed":
            updates = {"state": "active", "acked_at": now, "attempt": 0,
                       "step_deadline": task["step_started_at"]
                       + task["step_duration"],
                       "next_due_at": task["step_started_at"]
                       + task["step_duration"]}
        elif task["state"] == "reviewing" and task["acked_at"] is None:
            # Gate ack (non-blocking 2): state unchanged.
            updates = {"acked_at": now, "attempt": 0,
                       "next_due_at": task["step_deadline"]}
        else:
            raise TaskError(409, "nothing to ack")
    elif action == "submit":
        forbid(is_owner)
        need(task["state"] == "active" and sdef is not None)
        ref, ref_type = _validate_ref(task, body)
        verdict = body.get("verdict")
        if sdef["verdict"]:
            if verdict not in ("pass", "fail"):
                raise TaskError(400, "verdict required on verdict step")
        elif verdict is not None:
            raise TaskError(400, "verdict not allowed on this step")
        if verdict == "fail":
            need(bool(note), 400, "note required for fail verdict")
            _apply(conn, task, {"ref": ref, "ref_type": ref_type}, now)
            _enter_step(conn, task_id, sdef["reject_to"], now,
                        verdict="fail")
            kind = "submit_fail"
        else:
            gate = _role_identity(task, sdef["gate"])
            human = _is_human(conn, gate)
            ack_dur = HUMAN_ACK_SECONDS if human else sdef["gate_ack"]
            step_dur = HUMAN_STEP_SECONDS if human else sdef["gate_step"]
            updates = {
                "state": "reviewing", "owner_id": gate,
                "human": 1 if human else 0, "phase": "gate",
                "ack_duration": ack_dur, "step_duration": step_dur,
                "ack_deadline": now + ack_dur,
                "step_deadline": now + step_dur,
                "next_due_at": now + ack_dur, "acked_at": None,
                "submitted_by": actor_id, "verdict": verdict,
                "ref": ref, "ref_type": ref_type, "attempt": 0,
                "reminder_stage": 0, "step_started_at": now,
                "last_progress_at": now, "extension_total": 0,
                "blocked_total": 0,
            }
    elif action in ("approve", "reject"):
        forbid(is_owner)
        need(task["state"] == "reviewing")
        if actor_id == task["submitted_by"]:
            raise TaskError(403, "cannot approve/reject own submit")
        if action == "reject":
            need(bool(note), 400, "note required for reject")
            _enter_step(conn, task_id, sdef["reject_to"], now)
        elif task["step"] >= len(TEMPLATES[task["template_id"]]):
            # Final approve still requires ref (plan §4, review
            # item 7): the submit ref is the doer's evidence, the
            # approve ref is the gate's acceptance evidence.
            ref, ref_type = _validate_ref(task, body)
            updates = {"state": "done", "closed_at": now,
                       "next_due_at": None,
                       "ref": ref, "ref_type": ref_type}
        else:
            _enter_step(conn, task_id, task["step"] + 1, now)
    elif action == "done":
        forbid(is_owner)
        need(task["state"] == "active" and sdef is None,
             msg="done only for template-less single-step tasks")
        ref, ref_type = _validate_ref(task, body)
        updates = {"state": "done", "closed_at": now, "next_due_at": None,
                   "ref": ref, "ref_type": ref_type}
    elif action == "block":
        forbid(is_owner)
        need(task["state"] == "active")
        need(bool(note), 400, "note required for block")
        updates = {"state": "blocked", "blocked_since": now,
                   "blocked_offset": 0,
                   "next_due_at": now + BLOCKED_REMIND_SECONDS,
                   "reminder_stage": 0}
    elif action == "unblock":
        forbid(is_owner)
        need(task["state"] == "blocked")
        blocked_for = now - (task["blocked_since"] or now)
        deadline = (task["step_deadline"] or now) + blocked_for
        updates = {"state": "active", "blocked_since": None,
                   "blocked_offset": 0,
                   "blocked_total": task["blocked_total"] + blocked_for,
                   "step_deadline": deadline, "next_due_at": deadline,
                   "reminder_stage": 0}
    elif action == "cancel":
        forbid(is_creator or is_admin)
        need(bool(note), 400, "note required for cancel")
        updates = {"state": "cancelled", "closed_at": now,
                   "next_due_at": None}
    elif action == "reassign":
        forbid(is_creator or is_admin
               or actor_id == task["escalate_to"])
        new_owner = _require_member_identity(
            conn, body.get("new_owner_id"), "new_owner_id")["id"]
        human = _is_human(conn, new_owner)
        # Durations follow the new owner's kind and the current
        # phase (review item 1): a human inheriting a Muse step (or
        # vice versa) must not ack into an already-expired deadline.
        if human:
            ack_dur, step_dur = HUMAN_ACK_SECONDS, HUMAN_STEP_SECONDS
        elif sdef is not None:
            phase = task["phase"] or "doer"
            ack_dur = sdef[f"{phase}_ack"]
            step_dur = sdef[f"{phase}_step"]
        else:
            ack_dur, step_dur = 900, 8 * H
        updates = {"state": "proposed", "owner_id": new_owner,
                   "human": 1 if human else 0, "acked_at": None,
                   "attempt": 0, "ack_duration": ack_dur,
                   "step_duration": step_dur,
                   "ack_deadline": now + ack_dur,
                   "step_deadline": now + step_dur,
                   "next_due_at": now + ack_dur, "escalated_at": None,
                   "escalation_level": 0, "escalation_acked_at": None,
                   "disposition_deadline": None, "blocked_since": None,
                   "blocked_offset": 0,
                   "step_started_at": now, "last_progress_at": now,
                   "reminder_stage": 0, "extension_total": 0}
        if task["state"] == "reviewing":
            # 口径 (review item 1): reassign during reviewing keeps
            # reviewing -- the gate work is unchanged, only its
            # holder changes; plan §4 proposed is for doer steps.
            updates["state"] = "reviewing"
    elif action == "split":
        forbid(is_creator or is_admin)
        children = body.get("children") or []
        need(1 <= len(children) <= 20, 400, "children required")
        # Validate EVERY child before writing any (review blocker 4):
        # a mid-split failure must leave no orphan children and the
        # parent untouched. The route also rolls back on TaskError.
        prepared, seen_client_ids = [], set()
        for child in children:
            if not isinstance(child, dict):
                raise TaskError(400, "child must be an object")
            template_id = child.get("template_id", task["template_id"])
            roles = child.get("roles") or json.loads(
                task["role_bindings"] or "{}")
            step_no = child.get("step") or task["step"]
            _check_len(child.get("title") or task["title"], 80, "title")
            _check_len(child.get("summary"), 200, "summary")
            if template_id:
                if template_id not in TEMPLATES:
                    raise TaskError(400, "unknown template")
                for role in ROLES:
                    _require_member_identity(
                        conn, roles.get(role), f"roles.{role}")
                if (not isinstance(step_no, int)
                        or isinstance(step_no, bool)
                        or not 1 <= step_no <= len(TEMPLATES[template_id])):
                    raise TaskError(400, "child step out of range")
            elif child.get("step") is not None:
                raise TaskError(400, "step requires a template")
            if child.get("owner_id"):
                _require_member_identity(
                    conn, child["owner_id"], "owner_id")
            elif not template_id:
                _require_member_identity(
                    conn, task["owner_id"], "owner_id")
            client_task_id = child.get("client_task_id") or (
                f"split-{task_id}-{uuid.uuid4().hex[:8]}")
            if client_task_id in seen_client_ids:
                raise TaskError(400, "duplicate child client_task_id")
            seen_client_ids.add(client_task_id)
            if conn.execute(
                    "SELECT 1 FROM tasks WHERE creator_id = ?"
                    " AND client_task_id = ?",
                    (actor_id, client_task_id)).fetchone():
                raise TaskError(400, "child client_task_id already used")
            prepared.append((child, template_id, roles, step_no,
                             client_task_id))
        child_ids = []
        for child, template_id, roles, step_no, client_task_id in prepared:
            child_body = {
                "client_task_id": client_task_id,
                "room_id": task["room_id"],
                "title": child.get("title") or task["title"],
                "template_id": template_id,
                "roles": roles,
                "owner_id": child.get("owner_id") or task["owner_id"],
                "escalate_to": task["escalate_to"],
                "parent_task_id": task_id,
                "summary": child.get("summary"),
            }
            res, _ = create_task(conn, actor, child_body, now=now)
            child_ids.append(res["task"]["id"])
            if template_id and step_no != 1:
                _enter_step(conn, res["task"]["id"], step_no, now)
        updates = {"state": "cancelled", "closed_at": now,
                   "next_due_at": None}
        note = note or ("split into " + ",".join(child_ids))[:200]
    elif action == "extend":
        forbid(is_creator or is_admin)
        seconds = body.get("extend_seconds")
        need(isinstance(seconds, (int, float)) and seconds > 0,
             400, "extend_seconds required")
        original = (task["ack_duration"]
                    if task["acked_at"] is None else task["step_duration"])
        if seconds > original:
            raise TaskError(400, "single extension exceeds original")
        if task["extension_total"] + seconds > 2 * original:
            raise TaskError(400, "cumulative extension exceeds 2x")
        updates = {"extension_total": task["extension_total"] + seconds}
        if task["state"] == "blocked":
            # Threshold offset only (review item 3): blocked_since
            # stays exact so unblock/blocked_total accounting and
            # the summary 3x cap keep one consistent clock.
            updates["blocked_offset"] = task["blocked_offset"] + seconds
            updates["next_due_at"] = (task["next_due_at"] or now) + seconds
        elif task["acked_at"] is None:
            updates["ack_deadline"] = (task["ack_deadline"] or now) + seconds
            updates["next_due_at"] = updates["ack_deadline"]
        else:
            updates["step_deadline"] = (task["step_deadline"] or now) + seconds
            updates["next_due_at"] = updates["step_deadline"]
            updates["reminder_stage"] = 0
        if task["disposition_deadline"]:
            # Acked escalation: extend is a disposition (plan §4).
            updates["disposition_deadline"] = None
            updates["escalated_at"] = None
            updates["escalation_level"] = 0
            updates["escalation_acked_at"] = None
        elif task["escalated_at"] is not None:
            # Unacked escalation (review item 2): extend is NOT a
            # disposition; the escalation ack window keeps its
            # original scan due time, deadlines move underneath it.
            updates["next_due_at"] = task["next_due_at"]
    elif action == "summary":
        forbid(is_owner or is_creator)
        summary = body.get("summary")
        need(summary is not None, 400, "summary required")
        # Only acked work counts as progress (review item 4): a
        # proposed-stage summary must not move last_progress_at and
        # thereby push the post-ack escalation point.
        updates = {"summary": summary}
        if task["acked_at"] is not None:
            updates["last_progress_at"] = now
        if task["acked_at"] is not None and task["state"] in (
                "active", "reviewing"):
            cap = (task["step_started_at"] + 3 * task["step_duration"]
                   + task["extension_total"] + task["blocked_total"])
            if now < cap:  # summary reset, capped (plan §5.1 R3)
                updates["step_deadline"] = now + task["step_duration"]
                updates["next_due_at"] = updates["step_deadline"]
                updates["reminder_stage"] = 0
            else:
                updates["next_due_at"] = now  # scan escalates
    elif action == "ack_escalation":
        forbid(actor_id == task["escalate_to"])
        need(task["escalated_at"] is not None, msg="no escalation to ack")
        if task["escalation_acked_at"] is not None:
            # Repeat ack: idempotent, never extends disposition (R2).
            event = conn.execute(
                "SELECT * FROM task_events WHERE task_id = ?"
                " ORDER BY seq DESC LIMIT 1", (task_id,)).fetchone()
            return _result(conn, task_id, event), False
        updates = {"escalation_acked_at": now,
                   "disposition_deadline": now + DISPOSITION_SECONDS,
                   "next_due_at": now + DISPOSITION_SECONDS}
    else:
        raise TaskError(400, f"unknown action {action}")
    if updates:
        _apply(conn, task, updates, now)
    conn.execute(
        "UPDATE tasks SET version = version + 1, updated_at = ?"
        " WHERE id = ?", (now, task_id))
    task = conn.execute("SELECT * FROM tasks WHERE id = ?",
                        (task_id,)).fetchone()
    event = _insert_event(conn, task, kind, from_state, actor_id,
                          client_event_id, note, now)
    result = _result(conn, task_id, event)
    conn.execute("UPDATE task_events SET result_json = ?"
                 " WHERE event_id = ?",
                 (json.dumps(result, ensure_ascii=False),
                  event["event_id"]))
    return result, True


def _apply(conn, task, updates, now):
    cols = ", ".join(f"{k} = ?" for k in updates)
    conn.execute(f"UPDATE tasks SET {cols}, updated_at = ? WHERE id = ?",
                 (*updates.values(), now, task["id"]))


def _escalate(conn, task, now, level=1):
    admin_id = _admin_identity_id(conn)
    updates = {"escalated_at": now, "escalation_level": level,
               "escalation_acked_at": None, "disposition_deadline": None}
    if level == 2 and admin_id:
        updates["escalate_to"] = admin_id
    if level == 2 or (admin_id and task["escalate_to"] == admin_id
                      and level == 1 and task["escalation_level"] >= 1):
        updates["next_due_at"] = now + ADMIN_REMIND_SECONDS
    elif level == 1 and admin_id and task["escalate_to"] == admin_id:
        # escalate_to is admin: skip secondary, ack window then 24h.
        updates["next_due_at"] = now + ESCALATION_ACK_SECONDS
    else:
        updates["next_due_at"] = now + ESCALATION_ACK_SECONDS
    _apply(conn, task, updates, now)
    conn.execute("UPDATE tasks SET version = version + 1 WHERE id = ?",
                 (task["id"],))
    task = conn.execute("SELECT * FROM tasks WHERE id = ?",
                        (task["id"],)).fetchone()
    kind = "escalation" if level == 1 else "escalation2"
    # Scanner events skip the write-time budget check: a legacy
    # oversize task must not wedge the scan; delivery audits it.
    return _insert_event(conn, task, kind, task["state"], "system",
                         f"scan-{task['id']}-{task['version']}-{kind}",
                         None, now, validate_payload=False)


def _scan_one(conn, task, now):
    """One due task; returns event or None. Atomic claim via version."""
    claimed = conn.execute(
        "UPDATE tasks SET next_due_at = ? WHERE id = ? AND version = ?",
        (now + 3600, task["id"], task["version"]))
    if claimed.rowcount == 0:
        return None
    task = conn.execute("SELECT * FROM tasks WHERE id = ?",
                        (task["id"],)).fetchone()

    def emit(kind, updates):
        _apply(conn, task, updates, now)
        conn.execute(
            "UPDATE tasks SET version = version + 1 WHERE id = ?",
            (task["id"],))
        fresh = conn.execute("SELECT * FROM tasks WHERE id = ?",
                             (task["id"],)).fetchone()
        return _insert_event(
            conn, fresh, kind, fresh["state"], "system",
            f"scan-{task['id']}-{fresh['version']}-{kind}", None, now,
            validate_payload=False)

    # Escalation chain first.
    if task["escalated_at"] is not None:
        admin_id = _admin_identity_id(conn)
        if task["escalation_acked_at"] is None:
            if task["escalation_level"] >= 2 or (
                    admin_id and task["escalate_to"] == admin_id
                    and now - task["escalated_at"]
                    >= ESCALATION_ACK_SECONDS):
                return emit("escalation_reminder",
                            {"next_due_at": now + ADMIN_REMIND_SECONDS})
            return _escalate(conn, task, now, level=2)
        if (task["disposition_deadline"]
                and now >= task["disposition_deadline"]):
            if task["escalation_level"] >= 2 or (
                    admin_id and task["escalate_to"] == admin_id):
                return emit("escalation_reminder",
                            {"next_due_at": now + ADMIN_REMIND_SECONDS})
            return _escalate(conn, task, now, level=2)
        return None
    if task["state"] == "blocked":
        since = task["blocked_since"] or now
        offset = task["blocked_offset"] or 0
        if now - since >= BLOCKED_ESCALATE_SECONDS + offset:
            return _escalate(conn, task, now)
        return emit("blocked_reminder",
                    {"next_due_at": since + BLOCKED_ESCALATE_SECONDS
                     + offset,
                     "reminder_stage": 1})
    human = bool(task["human"]) or _is_human(conn, task["owner_id"])
    if task["acked_at"] is None:
        if human:  # remind only, daily cap (plan §5.2)
            return emit("reminder",
                        {"next_due_at": now + ADMIN_REMIND_SECONDS})
        owner = _identity(conn, task["owner_id"])
        last_seen = owner["last_seen"] if owner else None
        if task["attempt"] == 0 and (
                last_seen is None or now - last_seen > OFFLINE_STALE_SECONDS):
            return _escalate(conn, task, now)  # offline short-circuit
        if task["attempt"] >= 3:
            return _escalate(conn, task, now)
        attempt = task["attempt"] + 1
        backoff = REDELIVER_BACKOFF[attempt - 1]
        event = emit("redeliver",
                     {"attempt": attempt,
                      "next_due_at": now + backoff if backoff else now})
        if attempt >= 3:
            fresh = conn.execute("SELECT * FROM tasks WHERE id = ?",
                                 (task["id"],)).fetchone()
            return _escalate(conn, fresh, now)
        return event
    # Acked, awaiting progress.
    if human:
        return emit("reminder",
                    {"next_due_at": now + ADMIN_REMIND_SECONDS})
    cap = (task["step_started_at"] + 3 * task["step_duration"]
           + task["extension_total"] + task["blocked_total"])
    escalate_at = min(
        cap,
        max(task["step_started_at"] + 2 * task["step_duration"]
            + task["extension_total"],
            (task["last_progress_at"] or task["step_started_at"])
            + task["step_duration"]))
    if now >= escalate_at:
        return _escalate(conn, task, now)
    return emit("reminder", {"next_due_at": escalate_at,
                             "reminder_stage": 1})


def scan_due(conn, now=None, limit=100):
    """Minute-level deterministic scan (plan §5.1)."""
    if not ledger_enabled():
        return []
    now = now or time.time()
    rows = conn.execute(
        "SELECT * FROM tasks WHERE state IN"
        " ('proposed','active','reviewing','blocked')"
        " AND next_due_at IS NOT NULL AND next_due_at <= ?"
        " ORDER BY next_due_at LIMIT ?", (now, limit)).fetchall()
    events = []
    for row in rows:
        event = _scan_one(conn, row, now)
        if event is not None:
            events.append(event)
    return events


def delivery_events(conn, identity_id, after_event_id, limit=50):
    """Task events relevant to one identity (plan §5.3)."""
    if not ledger_enabled():
        return [], after_event_id
    rows = conn.execute(
        "SELECT e.*, t.title, t.summary, t.ref, t.room_id, t.owner_id,"
        " t.state, t.step, t.version FROM task_events e"
        " JOIN tasks t ON t.id = e.task_id"
        " WHERE e.event_id > ? ORDER BY e.event_id LIMIT ?",
        (after_event_id, limit * 4)).fetchall()
    out, next_after = [], after_event_id
    for row in rows:
        next_after = row["event_id"]
        if identity_id not in json.loads(row["recipients"] or "[]"):
            continue
        task = conn.execute("SELECT * FROM tasks WHERE id = ?",
                            (row["task_id"],)).fetchone()
        try:
            payload = wake_payload(task, row)
        except TaskError:
            # Oversize: refuse generation and audit (plan §1/§8.1).
            # The cursor still advances past this event so one bad
            # payload cannot wedge delivery for everyone behind it.
            conn.execute(
                "INSERT INTO audit_log (actor_identity_id,"
                " target_identity_id, action, detail, created_at)"
                " VALUES (?, ?, 'task_payload_oversize', ?, ?)",
                ("system", identity_id,
                 f"task={row['task_id']} event={row['event_id']}"
                 f" kind={row['kind']}", time.time()))
            conn.commit()
            continue
        out.append(payload)
        if len(out) >= limit:
            break
    return out, next_after
