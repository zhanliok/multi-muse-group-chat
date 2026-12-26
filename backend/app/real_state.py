"""Derived real-state snapshot for the 3D scene (real-state plan v3,
contract-freeze-v1 §2.3/§2.4).

GET /scene-source/state returns only the whitelisted derived enums:
presence, self_state, per-room aggregated task_state/phase/step_name/
escalated/since_bucket, the admin mention picked unreplied-first
(HMAC key + age bucket + replied), and admin
presence/waiting_approval. Task titles,
summaries, message text, persona_text, raw last_seen/updated_at and
mention ids/text are never selected into the snapshot.

A Muse's real state is disclosed only after their owner opted in
(scene_real_state_opt_ins, default off for everyone, plan §5.2);
unconfirmed Muses read as presence=online, every persona room none,
self_state=idle, mention=null -- indistinguishable from pure sim.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import time

from .tasks import TEMPLATES

# last_seen older than this (and no live non-idle self report) reads
# offline; matches the group-chat Muse online window (plan §2/§4.1).
PRESENCE_OFFLINE_SECONDS = 960
ADMIN_PRESENCE_SECONDS = 15 * 60     # boss in office vs back to suite
MENTION_WINDOW_SECONDS = 30 * 60     # admin summon signal lifetime
SELF_STATE_TTL_MAX = 900
SELF_STATES = ("busy", "reporting", "waiting_owner", "idle")
OPEN_STATES = ("proposed", "active", "reviewing", "blocked")

# Template step names allowed to leave the server (plan §5.1). Kept as
# an explicit list, not derived from TEMPLATES, so adding a template
# step later does not silently widen the disclosure whitelist.
STEP_NAME_WHITELIST = frozenset({
    "立项", "调研与细节确认", "方案与双确认", "实现与自测", "代码审查",
    "测试", "终审", "批准上线", "上线与通知三方更新", "验收",
})

# Aggregation priority (plan §4.1): lower wins. Escalated tasks rank at
# the blocked level whatever their state; waiting_human is derived,
# never a stored state.
_RANK = {"waiting_human": 0, "blocked": 1, "reviewing": 2,
         "active": 3, "proposed": 4, "none": 5}

_MENTION_SECRET_KEY = "scene_mention_hmac_secret"


def _iso(ts: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def step_name_for(task) -> str | None:
    """Whitelisted template step name, else None (plan §5.1): a
    template-less task, an unknown template_id/step in the DB, or a
    step name outside the frozen list all read as null."""
    template = TEMPLATES.get(task["template_id"] or "")
    step = task["step"]
    if not template or not isinstance(step, int) \
            or not 1 <= step <= len(template):
        return None
    name = template[step - 1]["name"]
    return name if name in STEP_NAME_WHITELIST else None


def _since_bucket(task, now: float) -> str:
    """Age of the current step (plan §4.1: step_started_at basis;
    updated_at/created_at only as null fallbacks), bucketed so the
    raw timestamp never leaves."""
    basis = task["step_started_at"] or task["updated_at"] \
        or task["created_at"]
    age = now - basis
    if age < 600:
        return "<10m"
    if age < 3600:
        return "10-60m"
    return ">60m"


def _age_bucket(age: float) -> str:
    if age < 60:
        return "<1m"
    if age < 180:
        return "1-3m"
    if age < 600:
        return "3-10m"
    return "10-30m"


def _is_active_muse(identities: dict, identity_id) -> bool:
    row = identities.get(identity_id or "")
    return bool(row and row["kind"] == "muse" and row["active"]
                and row["member_active"])


def _step_def(task):
    template = TEMPLATES.get(task["template_id"] or "")
    step = task["step"]
    if not template or not isinstance(step, int) \
            or not 1 <= step <= len(template):
        return None
    return template[step - 1]


def waiting_attribution(task, identities: dict, admin_id) -> str | None:
    """Which Muse waits on the admin for a waiting_human task
    (plan §4.1 chain): submitted_by, then the current step's
    non-admin-side role binding (doer side first), then creator.
    Each candidate must be an active Muse; none -> None (the task
    only drives admin.waiting_approval)."""
    if _is_active_muse(identities, task["submitted_by"]):
        return task["submitted_by"]
    sdef = _step_def(task)
    if sdef is not None:
        try:
            bindings = json.loads(task["role_bindings"] or "{}")
        except (ValueError, TypeError):
            bindings = {}
        if isinstance(bindings, dict):
            for role in (sdef["doer"], sdef["gate"]):
                if role == "admin":
                    continue
                bound = bindings.get(role)
                if _is_active_muse(identities, bound):
                    return bound
    if _is_active_muse(identities, task["creator_id"]):
        return task["creator_id"]
    return None


def _relevant(task, identities: dict, admin_id) -> dict:
    """Muse relevance for one open task (plan §4.1): returns
    {muse_id: (derived_task_state, phase_override|None)}.

    Relevant iff owner is that Muse, or the task is waiting_human
    (human=1 and owner=admin -- other owners' human tasks read as
    none) attributed to that Muse, or it is blocked/escalated with
    escalate_to=that Muse. While reviewing, the doer side
    (submitted_by) is also relevant with phase 'doer' so its clone
    stands by at its desk while the gate side meets (plan §4.1);
    the gate side is the owner and carries the stored phase."""
    escalated = task["escalated_at"] is not None
    waiting = bool(task["human"]) and admin_id is not None \
        and task["owner_id"] == admin_id
    derived = "waiting_human" if waiting else task["state"]
    out: dict[str, tuple[str, str | None]] = {}
    if _is_active_muse(identities, task["owner_id"]):
        out[task["owner_id"]] = (derived, None)
    if waiting:
        attributed = waiting_attribution(task, identities, admin_id)
        if attributed is not None:
            out.setdefault(attributed, (derived, None))
    if (task["state"] == "blocked" or escalated) \
            and _is_active_muse(identities, task["escalate_to"]):
        out.setdefault(task["escalate_to"], (derived, None))
    if task["state"] == "reviewing" and not waiting \
            and _is_active_muse(identities, task["submitted_by"]):
        out.setdefault(task["submitted_by"], ("reviewing", "doer"))
    return out


def _none_room(room_id: str) -> dict:
    # Contract §2.3 frozen none-row shape: phase/step_name/
    # since_bucket all null, escalated false -- the smallest bucket
    # must not impersonate a task.
    return {"room_id": room_id, "task_state": "none", "phase": None,
            "step_name": None, "escalated": False,
            "since_bucket": None}


def _mention_secret(conn) -> bytes:
    """Server-only HMAC key for mention dedupe keys, generated once
    and kept in server_settings; never returned. Independent of the
    service credential, so credential rotation does not change keys
    (the client then never replays a report for rotation alone).
    Caller must hold store.lock."""
    row = conn.execute(
        "SELECT value FROM server_settings WHERE key = ?",
        (_MENTION_SECRET_KEY,)).fetchone()
    if row is None:
        secret = secrets.token_hex(32)
        conn.execute(
            "INSERT OR IGNORE INTO server_settings (key, value)"
            " VALUES (?, ?)", (_MENTION_SECRET_KEY, secret))
        conn.commit()
        row = conn.execute(
            "SELECT value FROM server_settings WHERE key = ?",
            (_MENTION_SECRET_KEY,)).fetchone()
    return bytes.fromhex(row["value"])


def build_snapshot(store, now: float | None = None) -> dict:
    """The §5.1 derived snapshot. Reads under one lock so a pull is
    a consistent cut; only whitelisted columns are selected."""
    now = time.time() if now is None else now
    with store.lock:
        conn = store.conn()
        admin_row = conn.execute(
            "SELECT i.id, i.last_seen FROM identities i"
            " JOIN members m ON m.id = i.member_id"
            " WHERE i.is_admin = 1 AND i.kind = 'owner'"
            " AND i.active = 1 AND m.active = 1"
            " ORDER BY i.created_at, i.id LIMIT 1").fetchone()
        admin_id = admin_row["id"] if admin_row else None
        muse_rows = conn.execute(
            "SELECT muse.id AS muse_id, muse.last_seen FROM identities muse"
            " JOIN members m ON m.id = muse.member_id AND m.active = 1"
            " JOIN identities owner ON owner.member_id = muse.member_id"
            " AND owner.kind = 'owner' AND owner.active = 1"
            " WHERE muse.kind = 'muse' AND muse.active = 1"
            " ORDER BY muse.created_at, muse.id").fetchall()
        identities = {
            r["id"]: r for r in conn.execute(
                "SELECT i.id, i.kind, i.active, i.last_seen,"
                " COALESCE(m.active, 0) AS member_active"
                " FROM identities i"
                " LEFT JOIN members m ON m.id = i.member_id").fetchall()
        }
        room_order = {
            r["id"]: idx for idx, r in enumerate(conn.execute(
                "SELECT id FROM rooms ORDER BY created_at, id").fetchall())
        }
        persona_rooms: dict[str, list[str]] = {}
        for r in conn.execute(
                "SELECT p.muse_identity_id, p.room_id FROM personas p"
                " JOIN identities muse ON muse.id = p.muse_identity_id"
                " AND muse.kind = 'muse' AND muse.active = 1"
                " JOIN members m ON m.id = muse.member_id AND m.active = 1"
                " JOIN identities owner ON owner.member_id = muse.member_id"
                " AND owner.kind = 'owner' AND owner.active = 1"
                " JOIN rooms rm ON rm.id = p.room_id").fetchall():
            persona_rooms.setdefault(r["muse_identity_id"], []) \
                .append(r["room_id"])
        opt_ins = {
            r["muse_identity_id"]: bool(r["enabled"])
            for r in conn.execute(
                "SELECT muse_identity_id, enabled"
                " FROM scene_real_state_opt_ins").fetchall()
        }
        self_states = {
            r["identity_id"]: r for r in conn.execute(
                "SELECT identity_id, state, expires_at"
                " FROM scene_self_states").fetchall()
        }
        tasks = conn.execute(
            "SELECT id, room_id, template_id, step, state, owner_id,"
            " creator_id, escalate_to, human, submitted_by,"
            " role_bindings, phase, escalated_at, step_started_at,"
            " updated_at, created_at FROM tasks"
            " WHERE state IN ('proposed','active','reviewing','blocked')"
        ).fetchall()

        # Per Muse, per room: pick one relevant task by priority,
        # then earliest updated_at, then task id lexicographic
        # (plan §4.1, stable and reproducible).
        best: dict[str, dict[str, tuple]] = {}
        waiting_approval = False
        for task in tasks:
            if task["human"] and admin_id is not None \
                    and task["owner_id"] == admin_id:
                waiting_approval = True
            for muse_id, (derived, phase_override) in _relevant(
                    task, identities, admin_id).items():
                rank = _RANK[derived]
                if task["escalated_at"] is not None:
                    rank = min(rank, _RANK["blocked"])
                key = (rank, task["updated_at"], task["id"])
                rooms_best = best.setdefault(muse_id, {})
                current = rooms_best.get(task["room_id"])
                if current is None or key < current[0]:
                    phase = phase_override or task["phase"]
                    rooms_best[task["room_id"]] = (key, {
                        "room_id": task["room_id"],
                        "task_state": derived,
                        "phase": phase if phase in ("doer", "gate")
                        else None,
                        "step_name": step_name_for(task),
                        "escalated": task["escalated_at"] is not None,
                        "since_bucket": _since_bucket(task, now),
                    })

        # Admin mention per opted-in Muse inside the window,
        # unreplied first (contract §2.3): the latest unreplied
        # mention wins over any newer replied one, so a summon the
        # Muse has not answered yet is never masked by a later
        # answered mention; with none unreplied, the latest replied
        # one stands. replied = the Muse has spoken in the same
        # room after the mention.
        mentions: dict[str, dict] = {}
        enabled_ids = [r["muse_id"] for r in muse_rows
                       if opt_ins.get(r["muse_id"])]
        if admin_id is not None and enabled_ids:
            placeholders = ",".join("?" * len(enabled_ids))
            rows = conn.execute(
                "SELECT mt.identity_id AS muse_id, msg.id AS message_id,"
                " msg.created_at,"
                " EXISTS (SELECT 1 FROM messages reply"
                "  WHERE reply.room_id = msg.room_id"
                "  AND reply.sender_id = mt.identity_id"
                "  AND reply.id > msg.id) AS replied"
                " FROM mentions mt"
                " JOIN messages msg ON msg.id = mt.message_id"
                f" WHERE mt.identity_id IN ({placeholders})"
                " AND msg.sender_id = ? AND msg.created_at > ?"
                " ORDER BY msg.created_at DESC, msg.id DESC",
                (*enabled_ids, admin_id,
                 now - MENTION_WINDOW_SECONDS)).fetchall()
            picked: dict[str, object] = {}
            for r in rows:
                # Rows arrive newest first: the first row per Muse
                # is the latest overall (the replied fallback); a
                # later unreplied row replaces a replied pick, and
                # the first unreplied row met is the latest
                # unreplied, after which nothing replaces it.
                current = picked.get(r["muse_id"])
                if current is None or (current["replied"]
                                       and not r["replied"]):
                    picked[r["muse_id"]] = r
            if picked:
                secret = _mention_secret(conn)
                for muse_id, r in picked.items():
                    mentions[muse_id] = {
                        "key": hmac.new(
                            secret, str(r["message_id"]).encode(),
                            hashlib.sha256).hexdigest(),
                        "age_bucket": _age_bucket(now - r["created_at"]),
                        "replied": bool(r["replied"]),
                    }

    muses = []
    for row in muse_rows:
        muse_id = row["muse_id"]
        own_persona_rooms = sorted(
            persona_rooms.get(muse_id, []),
            key=lambda rid: room_order.get(rid, len(room_order)))
        if not opt_ins.get(muse_id):
            # Unconfirmed (plan §5.2): fixed online/idle, persona
            # rooms all none, no mention -- relevant-task rooms are
            # not even listed, their presence would leak relevance.
            muses.append({
                "identity_id": muse_id,
                "presence": "online",
                "self_state": "idle",
                "rooms": [_none_room(rid) for rid in own_persona_rooms],
                "mention": None,
            })
            continue
        self_row = self_states.get(muse_id)
        self_state = "idle"
        if self_row is not None and self_row["expires_at"] > now \
                and self_row["state"] in SELF_STATES:
            self_state = self_row["state"]
        last_seen = row["last_seen"]
        online = (last_seen is not None
                  and now - last_seen <= PRESENCE_OFFLINE_SECONDS) \
            or self_state != "idle"
        aggregated = best.get(muse_id, {})
        room_ids = sorted(
            set(own_persona_rooms) | set(aggregated),
            key=lambda rid: room_order.get(rid, len(room_order)))
        muses.append({
            "identity_id": muse_id,
            "presence": "online" if online else "offline",
            "self_state": self_state,
            "rooms": [aggregated[rid][1] if rid in aggregated
                      else _none_room(rid) for rid in room_ids],
            "mention": mentions.get(muse_id),
        })

    admin_online = bool(
        admin_row is not None and admin_row["last_seen"] is not None
        and now - admin_row["last_seen"] <= ADMIN_PRESENCE_SECONDS)
    return {
        "schema_version": 1,
        "generated_at": _iso(now),
        "muses": muses,
        "admin": {
            "presence": "online" if admin_online else "away",
            "waiting_approval": waiting_approval,
        },
    }


def record_pull(store, credential_id: str,
                now: float | None = None) -> None:
    """Hourly-aggregated success counter (contract §2.3): one row
    per hour per credential, no snapshot content."""
    now = time.time() if now is None else now
    hour_start = now - (now % 3600)
    store.execute(
        "INSERT INTO scene_state_pull_audit"
        " (hour_start, credential_id, pulls, last_pull_at)"
        " VALUES (?, ?, 1, ?)"
        " ON CONFLICT(hour_start, credential_id) DO UPDATE SET"
        " pulls = pulls + 1, last_pull_at = excluded.last_pull_at",
        (hour_start, credential_id, now))


def set_opt_in(store, owner_id: str, muse_id: str, enabled: bool,
               now: float | None = None) -> bool:
    """Flip one Muse's opt-in and audit it (plan §5.2). Returns the
    previous value (False when no row existed)."""
    now = time.time() if now is None else now
    with store.lock:
        conn = store.conn()
        row = conn.execute(
            "SELECT enabled FROM scene_real_state_opt_ins"
            " WHERE muse_identity_id = ?", (muse_id,)).fetchone()
        previous = bool(row["enabled"]) if row else False
        conn.execute(
            "INSERT INTO scene_real_state_opt_ins"
            " (muse_identity_id, enabled, updated_by, updated_at)"
            " VALUES (?, ?, ?, ?)"
            " ON CONFLICT(muse_identity_id) DO UPDATE SET"
            " enabled = excluded.enabled,"
            " updated_by = excluded.updated_by,"
            " updated_at = excluded.updated_at",
            (muse_id, 1 if enabled else 0, owner_id, now))
        conn.execute(
            "INSERT INTO audit_log (actor_identity_id,"
            " target_identity_id, action, detail, created_at)"
            " VALUES (?, ?, 'scene_real_state_opt_in', ?, ?)",
            (owner_id, muse_id,
             f"enabled={str(previous).lower()}->{str(enabled).lower()}",
             now))
        conn.commit()
    return previous


def set_self_state(store, muse_id: str, state: str, ttl_s: int,
                   now: float | None = None) -> None:
    """Store one enum self report with its expiry (plan §3.2); the
    snapshot reads expired rows as idle."""
    now = time.time() if now is None else now
    store.execute(
        "INSERT INTO scene_self_states"
        " (identity_id, state, expires_at, updated_at) VALUES (?, ?, ?, ?)"
        " ON CONFLICT(identity_id) DO UPDATE SET"
        " state = excluded.state, expires_at = excluded.expires_at,"
        " updated_at = excluded.updated_at",
        (muse_id, state, now + ttl_s, now))
