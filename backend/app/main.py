"""Multi-Muse group chat backend (minimal version).

Private small-group chat API. Every request except /healthz must carry an
Ed25519 signature from a whitelisted identity (owner or Muse). See README
for the signing protocol.

Design notes:
- One process, one SQLite database (WAL), files on disk under the data dir.
- Long polling via asyncio.Event: waiters sleep, they do not busy-poll.
- All writes are retry-safe: messages dedupe on (sender, client_msg_id),
  file chunks can be re-uploaded, nonces make replays fail.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import json
import os
import re
import shutil
import time
from collections import defaultdict, deque

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from nacl.exceptions import BadSignatureError
from nacl.signing import VerifyKey
from pydantic import BaseModel, Field, ValidationError

from .store import Store, create_member, new_id

# ---- limits -------------------------------------------------------------
MAX_BODY_BYTES = 1024 * 1024          # any single request body
MAX_FILE_BYTES = 20 * 1024 * 1024     # single uploaded file
CHUNK_BYTES = 256 * 1024              # upload chunk size
MAX_TEXT_CHARS = 8000
MAX_NICKNAME_CHARS = 32
MAX_PERSONA_NAME_CHARS = 64
MAX_PERSONA_TEXT_CHARS = 4000
TIMESTAMP_WINDOW = 300                # seconds, signature freshness
ONLINE_WINDOW = 40                    # owner: seconds since last_seen => online
# Muse wake hooks are paused by the platform while the owner's Muse is
# idle (observed bursts every ~15 min with gaps up to ~14 min), so a
# 40s window flaps offline between bursts even though mentions are
# still picked up on the next burst. Give muse identities a window
# covering that cadence; owners (space polling) stay near-real-time.
MUSE_ONLINE_WINDOW = 16 * 60
RATE_LIMIT = 240                      # requests per identity per minute
ALLOWED_MIME = {
    "image/png", "image/jpeg", "image/gif", "image/webp",
    "application/pdf", "text/plain", "text/markdown", "application/zip",
}
BLOCKED_EXT = {
    ".exe", ".dll", ".so", ".dylib", ".sh", ".bat", ".cmd", ".ps1",
    ".msi", ".apk", ".com", ".scr", ".jar", ".elf", ".bin",
}


class ApiError(Exception):
    def __init__(self, status: int, detail: str):
        self.status = status
        self.detail = detail


# ---- request bodies ------------------------------------------------------
class CreateRoom(BaseModel):
    name: str = Field(min_length=1, max_length=64)


class RenameRoom(BaseModel):
    name: str = Field(min_length=1, max_length=64)


class RenameIdentity(BaseModel):
    name: str = Field(min_length=1, max_length=64)


class UsageSnapshot(BaseModel):
    used_percent: float = Field(ge=0, le=100)
    extra_percent: float | None = Field(default=None, ge=0, le=100)


class SendMessage(BaseModel):
    client_msg_id: str = Field(min_length=1, max_length=128)
    text: str = Field(default="", max_length=MAX_TEXT_CHARS)
    mentions: list[str] = Field(default_factory=list, max_length=32)
    reply_to: int | None = None
    file_id: str | None = None
    # Muse senders attach their subscription usage at send time; stored
    # as a per-message snapshot. Owner senders: ignored (never stored).
    usage: UsageSnapshot | None = None


class FileInit(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    size: int = Field(ge=1)
    sha256: str = Field(pattern=r"^[0-9a-fA-F]{64}$")
    mime: str = Field(max_length=128)


class AddMember(BaseModel):
    owner_name: str = Field(min_length=1, max_length=64)
    owner_public_key: str
    muse_name: str = Field(min_length=1, max_length=64)
    muse_public_key: str


class SummaryBody(BaseModel):
    summary: str = Field(max_length=20000)


class ReadBody(BaseModel):
    last_read_id: int = Field(ge=0)


class TransferAdminBody(BaseModel):
    target_identity_id: str | None = None
    member_id: str | None = None
    confirm: bool = False


class DeleteMessagesBody(BaseModel):
    message_ids: list[int] = Field(min_length=1, max_length=200)
    sync_archive: bool = False


class UsageStatusBody(UsageSnapshot):
    pass


class ArchiveStatusBody(BaseModel):
    count: int = Field(ge=0)
    latest_at: str | None = Field(default=None, max_length=64)
    bytes: int = Field(ge=0)
    dir_label: str = Field(default="~/workspace/group-chat-archive", max_length=128)


class SettingsBody(BaseModel):
    owner_mention_notify: bool | None = None
    auto_reply: bool | None = None
    muse_mention_notify: bool | None = None
    report_auto_reply: bool | None = None
    report_execution: bool | None = None
    report_redline: bool | None = None
    report_refusal: bool | None = None
    report_failure: bool | None = None
    daily_digest: bool | None = None


class PersonaBody(BaseModel):
    nickname: str = Field(min_length=1, max_length=MAX_NICKNAME_CHARS)
    persona_name: str = Field(default="", max_length=MAX_PERSONA_NAME_CHARS)
    persona_text: str = Field(default="", max_length=MAX_PERSONA_TEXT_CHARS)


def decode_public_key(b64: str) -> bytes:
    try:
        raw = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError):
        raise ApiError(422, "public key is not valid base64")
    if len(raw) != 32:
        raise ApiError(422, "public key must be 32 bytes (Ed25519)")
    return raw


def iso(ts: float | None) -> str | None:
    if ts is None:
        return None
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


async def read_body_limited(request: Request) -> bytes:
    """Read the request body as a stream, enforcing the size cap while
    reading so an oversize body is rejected with 413 before it has been
    buffered in full."""
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > MAX_BODY_BYTES:
        raise ApiError(413, "request body too large")
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > MAX_BODY_BYTES:
            raise ApiError(413, "request body too large")
        buf.extend(chunk)
    return bytes(buf)


def create_app(data_dir: str) -> FastAPI:
    store = Store(data_dir)
    app = FastAPI(title="multi-muse group chat", docs_url=None, redoc_url=None)
    app.state.store = store
    # Long-poll waiters register a future here and sleep on it (no busy
    # polling). Notification is thread/loop safe via call_soon_threadsafe.
    waiters: set[asyncio.Future] = set()

    def notify_new_message() -> None:
        for fut in list(waiters):
            if not fut.done():
                fut.get_loop().call_soon_threadsafe(
                    lambda f=fut: None if f.done() else f.set_result(True)
                )
    rate: dict[str, deque] = defaultdict(deque)

    @app.exception_handler(ApiError)
    async def api_error_handler(_req: Request, exc: ApiError):
        return JSONResponse({"detail": exc.detail}, status_code=exc.status)

    # ---- auth -----------------------------------------------------------
    async def authenticate(request: Request) -> dict:
        body = await read_body_limited(request)
        identity_id = request.headers.get("x-identity-id", "")
        timestamp = request.headers.get("x-timestamp", "")
        nonce = request.headers.get("x-nonce", "")
        signature_b64 = request.headers.get("x-signature", "")
        if not (identity_id and timestamp and nonce and signature_b64):
            raise ApiError(401, "missing signature headers")
        if len(nonce) > 128:
            raise ApiError(401, "nonce too long")
        try:
            ts = int(timestamp)
        except ValueError:
            raise ApiError(401, "bad timestamp")
        now = time.time()
        if abs(now - ts) > TIMESTAMP_WINDOW:
            raise ApiError(401, "timestamp outside allowed window")
        row = store.query_one(
            "SELECT i.*, m.active AS member_active FROM identities i"
            " JOIN members m ON m.id = i.member_id WHERE i.id = ?",
            (identity_id,),
        )
        if row is None or not row["active"] or not row["member_active"]:
            raise ApiError(401, "unknown or revoked identity")
        path = request.url.path
        if request.url.query:
            path = f"{path}?{request.url.query}"
        canonical = "\n".join([
            request.method.upper(),
            path,
            timestamp,
            nonce,
            hashlib.sha256(body).hexdigest(),
        ]).encode()
        try:
            signature = base64.b64decode(signature_b64, validate=True)
            VerifyKey(bytes(row["public_key"])).verify(canonical, signature)
        except (binascii.Error, ValueError, BadSignatureError):
            raise ApiError(401, "bad signature")
        # Replay protection: nonce is single-use per identity.
        try:
            store.execute(
                "INSERT INTO nonces (identity_id, nonce, expires_at)"
                " VALUES (?, ?, ?)",
                (identity_id, nonce, now + TIMESTAMP_WINDOW * 2),
            )
        except Exception:
            raise ApiError(401, "nonce replay")
        if int(now) % 64 == 0:  # occasional cleanup of expired nonces
            store.execute("DELETE FROM nonces WHERE expires_at < ?", (now,))
        # Rate limit (sliding window, per identity).
        window = rate[identity_id]
        while window and window[0] < now - 60:
            window.popleft()
        if len(window) >= RATE_LIMIT:
            raise ApiError(429, "rate limit exceeded")
        window.append(now)
        store.execute(
            "UPDATE identities SET last_seen = ? WHERE id = ?", (now, identity_id)
        )
        request.state.body = body
        return {
            "id": row["id"], "member_id": row["member_id"], "kind": row["kind"],
            "display_name": row["display_name"],
            "is_admin": bool(row["is_admin"]),
        }

    def parse_body(request: Request, model: type[BaseModel]):
        try:
            return model.model_validate_json(request.state.body or b"{}")
        except ValidationError as exc:
            raise ApiError(422, f"invalid body: {exc.errors()[0]['msg']}")

    def require_admin(identity: dict) -> None:
        if not (identity["is_admin"] and identity["kind"] == "owner"):
            raise ApiError(403, "admin only")

    def get_room(room_id: str):
        room = store.query_one("SELECT * FROM rooms WHERE id = ?", (room_id,))
        if room is None:
            raise ApiError(404, "room not found")
        return room

    def persona_dict(row) -> dict:
        return {
            "room_id": row["room_id"],
            "muse_identity_id": row["muse_identity_id"],
            "nickname": row["nickname"],
            "persona_name": row["persona_name"],
            "persona_text": row["persona_text"],
            "updated_at": iso(row["updated_at"]),
        }

    def message_dicts(rows) -> list[dict]:
        """Batch-convert message rows (mentions + display names in 3 queries
        total, not per message)."""
        rows = list(rows)
        if not rows:
            return []
        msg_ids = [r["id"] for r in rows]
        room_ids = sorted({r["room_id"] for r in rows})
        sender_ids = sorted({r["sender_id"] for r in rows})

        def placeholders(values) -> str:
            return ",".join("?" * len(values))

        mentions: dict[int, list[str]] = defaultdict(list)
        for m in store.query(
            "SELECT message_id, identity_id FROM mentions"
            f" WHERE message_id IN ({placeholders(msg_ids)})",
            tuple(msg_ids),
        ):
            mentions[m["message_id"]].append(m["identity_id"])
        nicknames = {
            (p["room_id"], p["muse_identity_id"]): p["nickname"]
            for p in store.query(
                "SELECT room_id, muse_identity_id, nickname FROM personas"
                f" WHERE room_id IN ({placeholders(room_ids)})",
                tuple(room_ids),
            )
        }
        sender_rows = {
            i["id"]: i
            for i in store.query(
                "SELECT id, display_name, kind FROM identities"
                f" WHERE id IN ({placeholders(sender_ids)})",
                tuple(sender_ids),
            )
        }
        default_names = {k: v["display_name"] for k, v in sender_rows.items()}
        return [{
            "id": r["id"], "room_id": r["room_id"],
            "sender_id": r["sender_id"],
            "sender_display_name": nicknames.get(
                (r["room_id"], r["sender_id"]),
                default_names.get(r["sender_id"], r["sender_id"])),
            "client_msg_id": r["client_msg_id"],
            "text": r["text"], "reply_to": r["reply_to"],
            "file_id": r["file_id"],
            "mentions": mentions.get(r["id"], []),
            "sender_kind": (sender_rows[r["sender_id"]]["kind"]
                            if r["sender_id"] in sender_rows else None),
            "usage": ({
                "used_percent": r["usage_used_percent"],
                "extra_percent": r["usage_extra_percent"],
                "captured_at": iso(r["usage_captured_at"]),
            } if r["usage_used_percent"] is not None else None),
            "created_at": iso(r["created_at"]),
        } for r in rows]

    def message_dict(row) -> dict:
        return message_dicts([row])[0]

    def members_list(now: float) -> list[dict]:
        """Same shape as GET /members, in 3 queries total."""
        member_rows = store.query(
            "SELECT * FROM members WHERE active = 1 ORDER BY created_at")
        identity_rows = store.query(
            "SELECT i.* FROM identities i"
            " JOIN members m ON m.id = i.member_id"
            " WHERE i.active = 1 AND m.active = 1"
            " ORDER BY i.kind DESC")  # owner before muse
        personas_by_muse: dict[str, list[dict]] = defaultdict(list)
        for p in store.query("SELECT * FROM personas ORDER BY room_id"):
            personas_by_muse[p["muse_identity_id"]].append(persona_dict(p))
        usage_by_member = {}
        for m in member_rows:
            usage = None
            if m["usage_status"]:
                try:
                    usage = json.loads(m["usage_status"])
                except (ValueError, TypeError):
                    usage = None
            usage_by_member[m["id"]] = usage
        identities_by_member: dict[str, list[dict]] = defaultdict(list)
        for i in identity_rows:
            identities_by_member[i["member_id"]].append({
                "id": i["id"], "kind": i["kind"],
                "display_name": i["display_name"],
                "personas": (personas_by_muse.get(i["id"], [])
                             if i["kind"] == "muse" else []),
                "is_admin": bool(i["is_admin"]),
                "online": bool(i["last_seen"] and now - i["last_seen"] < (
                    MUSE_ONLINE_WINDOW if i["kind"] == "muse"
                    else ONLINE_WINDOW)),
                "last_seen": iso(i["last_seen"]),
                # Latest subscription usage, Muse identities only.
                "usage": (usage_by_member.get(i["member_id"])
                          if i["kind"] == "muse" else None),
            })
        return [{"id": m["id"], "display_name": m["display_name"],
                 "usage": usage_by_member.get(m["id"]),
                 "identities": identities_by_member.get(m["id"], [])}
                for m in member_rows]

    def member_settings(member_id: str) -> dict:
        row = store.query_one(
            "SELECT owner_mention_notify, auto_reply, muse_mention_notify, report_auto_reply, report_execution, report_redline, report_refusal, report_failure, daily_digest, archive_status"
            " FROM members WHERE id = ?", (member_id,))
        archive = None
        if row and row["archive_status"]:
            try:
                archive = json.loads(row["archive_status"])
            except (ValueError, TypeError):
                archive = None
        return {
            "owner_mention_notify": bool(row["owner_mention_notify"]) if row else False,
            "auto_reply": bool(row["auto_reply"]) if row else True,
            "muse_mention_notify": bool(row["muse_mention_notify"]) if row else False,
            "report_auto_reply": bool(row["report_auto_reply"]) if row else False,
            "report_execution": bool(row["report_execution"]) if row else True,
            "report_redline": bool(row["report_redline"]) if row else True,
            "report_refusal": bool(row["report_refusal"]) if row else False,
            "report_failure": bool(row["report_failure"]) if row else True,
            "daily_digest": bool(row["daily_digest"]) if row else False,
            "archive": archive,
        }

    def update_member_settings(identity: dict, updates: dict) -> dict:
        allowed = {"owner_mention_notify", "auto_reply", "muse_mention_notify", "report_auto_reply", "report_execution", "report_redline", "report_refusal", "report_failure", "daily_digest"}
        sets = {k: (1 if v else 0) for k, v in updates.items()
                if k in allowed and v is not None}
        if sets:
            clause = ", ".join(f"{k} = ?" for k in sets)
            store.execute(
                f"UPDATE members SET {clause} WHERE id = ?",
                (*sets.values(), identity["member_id"]))
        return member_settings(identity["member_id"])

    def rooms_list(identity_id: str) -> list[dict]:
        """Same shape as GET /rooms, in 1 query."""
        rows = store.query(
            "SELECT r.id, r.name, r.summary,"
            " COALESCE((SELECT MAX(id) FROM messages"
            "           WHERE room_id = r.id), 0) AS last_message_id,"
            " (SELECT COUNT(*) FROM messages"
            "   WHERE room_id = r.id"
            "     AND id > COALESCE(rc.last_read_id, 0)"
            "     AND sender_id != ?) AS unread"
            " FROM rooms r"
            " LEFT JOIN read_cursors rc"
            "   ON rc.room_id = r.id AND rc.identity_id = ?"
            " ORDER BY r.created_at",
            (identity_id, identity_id),
        )
        return [{"id": r["id"], "name": r["name"], "summary": r["summary"],
                 "last_message_id": r["last_message_id"],
                 "unread": r["unread"]} for r in rows]

    def previews_list(rooms: list[dict], identity: dict) -> list[dict]:
        """Per-room last-message preview (home list). `mentioned` is 1 when
        there are unread messages and the last one mentions the caller or
        their paired identity."""
        my_ids = {r["id"] for r in store.query(
            "SELECT id FROM identities WHERE member_id = ? AND active = 1",
            (identity["member_id"],),
        )}
        last_ids = [r["last_message_id"] for r in rooms
                    if r["last_message_id"] > 0]
        last_by_room: dict[str, dict] = {}
        if last_ids:
            placeholders = ",".join("?" * len(last_ids))
            for msg in message_dicts(store.query(
                f"SELECT * FROM messages WHERE id IN ({placeholders})",
                tuple(last_ids),
            )):
                last_by_room[msg["room_id"]] = msg
        previews = []
        for room in rooms:
            last = last_by_room.get(room["id"])
            if last is None:
                previews.append({
                    "room_id": room["id"], "preview": "",
                    "sender_display_name": "", "last_at": None,
                    "unread": room["unread"], "mentioned": 0,
                    "last_message": None,
                })
                continue
            previews.append({
                "room_id": room["id"],
                "preview": last["text"] or ("[附件]" if last["file_id"] else ""),
                "sender_display_name": last["sender_display_name"],
                "last_at": last["created_at"],
                "unread": room["unread"],
                "mentioned": 1 if (room["unread"] > 0 and any(
                    mid in my_ids for mid in last["mentions"])) else 0,
                "last_message": {
                    "sender_id": last["sender_id"],
                    "sender_display_name": last["sender_display_name"],
                    "text": last["text"], "file_id": last["file_id"],
                    "mentions": last["mentions"],
                    "created_at": last["created_at"],
                },
            })
        return previews

    # ---- health ---------------------------------------------------------
    @app.get("/healthz")
    async def healthz():
        return {"status": "ok"}

    # ---- admin deletion -------------------------------------------------
    def cleanup_files(file_ids) -> None:
        """Delete file rows/dirs no longer referenced by any message."""
        for fid in sorted({f for f in file_ids if f}):
            ref = store.query_one(
                "SELECT COUNT(*) AS c FROM messages WHERE file_id = ?", (fid,))
            if ref and ref["c"]:
                continue
            with store.lock:
                conn = store.conn()
                conn.execute("DELETE FROM file_chunks WHERE file_id = ?", (fid,))
                conn.execute("DELETE FROM files WHERE id = ?", (fid,))
                conn.commit()
            shutil.rmtree(os.path.join(store.files_dir, fid),
                          ignore_errors=True)

    def delete_messages(identity: dict, room_id: str,
                        message_ids: list[int],
                        sync_archive: bool = False) -> dict:
        get_room(room_id)
        ids = list(dict.fromkeys(int(i) for i in message_ids))
        if not ids or len(ids) > 200 or any(i <= 0 for i in ids):
            raise ApiError(422, "message_ids must be 1-200 positive ids")
        placeholders = ",".join("?" * len(ids))
        rows = store.query(
            "SELECT id, file_id FROM messages"
            f" WHERE room_id = ? AND id IN ({placeholders})",
            (room_id, *ids))
        found = [r["id"] for r in rows]
        if not found:
            raise ApiError(404, "no such messages in this room")
        file_ids = [r["file_id"] for r in rows]
        ph = ",".join("?" * len(found))
        with store.lock:
            conn = store.conn()
            conn.execute(
                f"DELETE FROM mentions WHERE message_id IN ({ph})",
                tuple(found))
            # Replies to deleted messages keep their text, lose the quote link.
            conn.execute(
                f"UPDATE messages SET reply_to = NULL WHERE reply_to IN ({ph})",
                tuple(found))
            conn.execute(
                f"DELETE FROM messages WHERE room_id = ? AND id IN ({ph})",
                (room_id, *found))
            if sync_archive:
                # Tombstones carry ids only (no content): member archive
                # scripts delete their local copies on next sync.
                conn.executemany(
                    "INSERT INTO tombstones"
                    " (kind, room_id, message_id, created_at)"
                    " VALUES ('messages', ?, ?, ?)",
                    [(room_id, mid, time.time()) for mid in found])
            conn.execute(
                "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
                " action, detail, created_at)"
                " VALUES (?, NULL, 'messages_delete', ?, ?)",
                (identity["id"],
                 f"room {room_id} count {len(found)} ids {found}",
                 time.time()))
            conn.commit()
        cleanup_files(file_ids)
        return {"room_id": room_id, "deleted": found,
                "missing": [i for i in ids if i not in found],
                "sync_archive": sync_archive}

    def delete_room(identity: dict, room_id: str,
                    sync_archive: bool = False) -> dict:
        room = get_room(room_id)
        count = store.query_one("SELECT COUNT(*) AS c FROM rooms")["c"]
        if room_id == "lobby" or count <= 1:
            raise ApiError(400, "cannot delete the lobby / last room")
        rows = store.query(
            "SELECT id, file_id FROM messages WHERE room_id = ?", (room_id,))
        msg_ids = [r["id"] for r in rows]
        file_ids = [r["file_id"] for r in rows]
        with store.lock:
            conn = store.conn()
            if msg_ids:
                ph = ",".join("?" * len(msg_ids))
                conn.execute(
                    f"DELETE FROM mentions WHERE message_id IN ({ph})",
                    tuple(msg_ids))
            conn.execute("DELETE FROM messages WHERE room_id = ?", (room_id,))
            conn.execute("DELETE FROM personas WHERE room_id = ?", (room_id,))
            conn.execute(
                "DELETE FROM read_cursors WHERE room_id = ?", (room_id,))
            conn.execute("DELETE FROM rooms WHERE id = ?", (room_id,))
            if sync_archive:
                conn.execute(
                    "INSERT INTO tombstones"
                    " (kind, room_id, message_id, created_at)"
                    " VALUES ('room', ?, NULL, ?)",
                    (room_id, time.time()))
            conn.execute(
                "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
                " action, detail, created_at)"
                " VALUES (?, NULL, 'room_delete', ?, ?)",
                (identity["id"],
                 f"room {room_id} name {room['name']!r}"
                 f" messages {len(msg_ids)}", time.time()))
            conn.commit()
        cleanup_files(file_ids)
        return {"deleted_room": room_id, "messages_deleted": len(msg_ids),
                "sync_archive": sync_archive}

    # ---- members --------------------------------------------------------
    @app.get("/members")
    async def list_members(request: Request):
        await authenticate(request)
        return {"members": members_list(time.time())}

    # ---- bootstrap ------------------------------------------------------
    BOOTSTRAP_RECENT_LIMIT = 30

    @app.get("/bootstrap")
    async def bootstrap(request: Request):
        """One-shot first-screen payload: members + rooms + previews +
        latest messages per room, so clients pay one round trip instead
        of members/rooms/previews/messages in sequence."""
        identity = await authenticate(request)
        now = time.time()
        rooms = rooms_list(identity["id"])
        recent: dict[str, list[dict]] = {r["id"]: [] for r in rooms}
        rows = store.query(
            "SELECT * FROM ("
            " SELECT *, ROW_NUMBER() OVER"
            "   (PARTITION BY room_id ORDER BY id DESC) AS rn"
            " FROM messages"
            ") WHERE rn <= ? ORDER BY room_id, id ASC",
            (BOOTSTRAP_RECENT_LIMIT,),
        )
        for msg in message_dicts(rows):
            if msg["room_id"] in recent:
                recent[msg["room_id"]].append(msg)
        return {
            "members": members_list(now),
            "rooms": rooms,
            "previews": previews_list(rooms, identity),
            "recent": recent,
            "settings": member_settings(identity["member_id"]),
            "server_time": iso(now),
        }

    @app.get("/me/settings")
    async def get_my_settings(request: Request):
        identity = await authenticate(request)
        return {"settings": member_settings(identity["member_id"])}

    @app.put("/me/settings")
    async def put_my_settings(request: Request):
        identity = await authenticate(request)
        body = parse_body(request, SettingsBody)
        return {"settings": update_member_settings(
            identity, body.model_dump(exclude_none=True))}

    # ---- local archive sync -------------------------------------------
    @app.get("/archive/changes")
    async def archive_changes(request: Request, after_msg_id: int = 0,
                              after_tombstone_id: int = 0, limit: int = 200):
        """Incremental feed for each member's local archive script:
        all rooms' messages after the archive cursor plus delete
        tombstones (ids only) the admin opted to sync. Independent of
        the mention long-poll cursors."""
        await authenticate(request)
        limit = max(1, min(limit, 500))
        rows = store.query(
            "SELECT * FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?",
            (after_msg_id, limit))
        tombs = store.query(
            "SELECT * FROM tombstones WHERE id > ? ORDER BY id ASC LIMIT ?",
            (after_tombstone_id, limit))
        max_msg = store.query_one(
            "SELECT COALESCE(MAX(id), 0) AS m FROM messages")["m"]
        max_tomb = store.query_one(
            "SELECT COALESCE(MAX(id), 0) AS m FROM tombstones")["m"]
        rooms = {r["id"]: r["name"] for r in store.query(
            "SELECT id, name FROM rooms")}
        # file meta for attachment archiving
        file_ids = sorted({r["file_id"] for r in rows if r["file_id"]})
        files = {}
        if file_ids:
            ph = ",".join("?" * len(file_ids))
            for f in store.query(
                    f"SELECT id, name, size, sha256, mime, status"
                    f" FROM files WHERE id IN ({ph})", tuple(file_ids)):
                files[f["id"]] = dict(f)
        return {
            "messages": message_dicts(rows),
            "tombstones": [{
                "id": t["id"], "kind": t["kind"], "room_id": t["room_id"],
                "message_id": t["message_id"],
                "created_at": iso(t["created_at"]),
            } for t in tombs],
            "rooms": rooms,
            "files": files,
            "next_msg_id": (rows[-1]["id"] if len(rows) == limit
                            else max(after_msg_id, max_msg)),
            "next_tombstone_id": (tombs[-1]["id"] if len(tombs) == limit
                                  else max(after_tombstone_id, max_tomb)),
            "has_more": len(rows) == limit or len(tombs) == limit,
        }

    @app.put("/me/archive-status")
    async def put_archive_status(request: Request):
        """Archive script reports its local status so the space UI can
        show count/latest/size without reading the local filesystem."""
        identity = await authenticate(request)
        body = parse_body(request, ArchiveStatusBody)
        status = {**body.model_dump(), "reported_at": iso(time.time())}
        store.execute(
            "UPDATE members SET archive_status = ? WHERE id = ?",
            (json.dumps(status), identity["member_id"]))
        return {"archive": status}

    @app.put("/me/usage")
    async def put_my_usage(request: Request):
        """Hourly usage sync from each member's client script. Muse
        identity only; visible to the group (@ picker / member list)."""
        identity = await authenticate(request)
        if identity["kind"] != "muse":
            raise ApiError(403, "usage is reported by the Muse identity")
        body = parse_body(request, UsageStatusBody)
        status = {**body.model_dump(), "reported_at": iso(time.time())}
        store.execute(
            "UPDATE members SET usage_status = ? WHERE id = ?",
            (json.dumps(status), identity["member_id"]))
        return {"usage": status}

    @app.post("/admin/members", status_code=201)
    async def add_member(request: Request):
        identity = await authenticate(request)
        require_admin(identity)
        body = parse_body(request, AddMember)
        result = create_member(
            store, body.owner_name, decode_public_key(body.owner_public_key),
            body.muse_name, decode_public_key(body.muse_public_key),
        )
        return result

    @app.delete("/admin/members/{member_id}")
    async def remove_member(request: Request, member_id: str):
        identity = await authenticate(request)
        require_admin(identity)
        # Compat: existing thin shells only expose removemember as a
        # sensitive (native-confirm) action, so bundle v7+ deletes via
        # member_id="room:<room_id>" / "messages:<room_id>:<id,id,...>".
        # Bundle v8+ appends "|sync" when the admin ticked
        # "同步删除各人本地归档" (default unticked = no suffix).
        # Same admin check; canonical APIs are DELETE /admin/rooms/{id}
        # and POST /admin/rooms/{id}/messages/delete.
        sync_archive = member_id.endswith("|sync")
        if sync_archive:
            member_id = member_id[: -len("|sync")]
        if member_id.startswith("room:"):
            return delete_room(identity, member_id[len("room:"):],
                               sync_archive)
        if member_id.startswith("messages:"):
            rest = member_id[len("messages:"):]
            room_id, sep, id_list = rest.rpartition(":")
            if not sep or not room_id:
                raise ApiError(422, "bad messages delete target")
            try:
                ids = [int(x) for x in id_list.split(",") if x]
            except ValueError:
                raise ApiError(422, "bad message id list")
            return delete_messages(identity, room_id, ids, sync_archive)
        if member_id == identity["member_id"]:
            raise ApiError(400, "admin cannot remove themselves")
        target = store.query_one(
            "SELECT * FROM members WHERE id = ? AND active = 1", (member_id,)
        )
        if target is None:
            raise ApiError(404, "member not found")
        with store.lock:
            conn = store.conn()
            conn.execute("UPDATE members SET active = 0 WHERE id = ?", (member_id,))
            conn.execute(
                "UPDATE identities SET active = 0 WHERE member_id = ?", (member_id,)
            )
            conn.commit()
        return {"removed": member_id}

    def rename_identity(identity: dict, identity_id: str, raw_name: str) -> dict:
        name = raw_name.strip()
        if not name:
            raise ApiError(422, "display name must not be blank")
        target = store.query_one(
            "SELECT i.* FROM identities i JOIN members m ON m.id = i.member_id"
            " WHERE i.id = ? AND i.active = 1 AND m.active = 1",
            (identity_id,),
        )
        if target is None:
            raise ApiError(404, "identity not found")
        old_name = target["display_name"]
        with store.lock:
            conn = store.conn()
            conn.execute(
                "UPDATE identities SET display_name = ? WHERE id = ?",
                (name, identity_id))
            if target["kind"] == "owner":
                conn.execute(
                    "UPDATE members SET display_name = ? WHERE id = ?",
                    (name, target["member_id"]))
            conn.execute(
                "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
                " action, detail, created_at)"
                " VALUES (?, ?, 'identity_rename', ?, ?)",
                (identity["id"], identity_id,
                 f"{target['kind']} {identity_id}: {old_name!r} -> {name!r}",
                 time.time()),
            )
            conn.commit()
        return {"id": identity_id, "kind": target["kind"],
                "display_name": name, "previous_name": old_name}

    @app.put("/admin/identities/{identity_id}/name")
    async def rename_member_identity(request: Request, identity_id: str):
        identity = await authenticate(request)
        require_admin(identity)
        body = parse_body(request, RenameIdentity)
        return rename_identity(identity, identity_id, body.name)

    @app.post("/admin/transfer")
    async def transfer_admin(request: Request):
        """Transfer the single admin role to another member's owner identity."""
        identity = await authenticate(request)
        require_admin(identity)
        body = parse_body(request, TransferAdminBody)
        if body.confirm is not True:
            raise ApiError(422, "transfer requires confirm=true")
        if bool(body.target_identity_id) == bool(body.member_id):
            raise ApiError(
                422, "give exactly one of target_identity_id or member_id")
        if body.target_identity_id:
            target = store.query_one(
                "SELECT i.* FROM identities i JOIN members m ON m.id = i.member_id"
                " WHERE i.id = ? AND i.active = 1 AND m.active = 1",
                (body.target_identity_id,),
            )
            if target is None:
                raise ApiError(404, "target identity not found")
        else:
            target = store.query_one(
                "SELECT i.* FROM identities i JOIN members m ON m.id = i.member_id"
                " WHERE i.member_id = ? AND i.kind = 'owner'"
                " AND i.active = 1 AND m.active = 1",
                (body.member_id,),
            )
            if target is None:
                raise ApiError(404, "target member not found")
        if target["kind"] != "owner":
            raise ApiError(422, "admin can only transfer to an owner identity")
        if target["id"] == identity["id"]:
            raise ApiError(422, "cannot transfer admin to yourself")
        with store.lock:
            conn = store.conn()
            conn.execute("UPDATE identities SET is_admin = 0 WHERE is_admin = 1")
            conn.execute(
                "UPDATE identities SET is_admin = 1 WHERE id = ?", (target["id"],))
            conn.execute(
                "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
                " action, detail, created_at) VALUES (?, ?, 'admin_transfer', ?, ?)",
                (identity["id"], target["id"],
                 f"from {identity['id']} to {target['id']}", time.time()),
            )
            conn.commit()
        return {
            "admin_identity_id": target["id"],
            "previous_admin_identity_id": identity["id"],
        }

    # ---- personas -------------------------------------------------------
    @app.put("/admin/rooms/{room_id}/personas/{muse_identity_id}")
    async def put_persona(request: Request, room_id: str, muse_identity_id: str):
        identity = await authenticate(request)
        require_admin(identity)  # owners (incl. own Muse) may not edit; 403
        get_room(room_id)
        target = store.query_one(
            "SELECT i.* FROM identities i JOIN members m ON m.id = i.member_id"
            " WHERE i.id = ? AND i.active = 1 AND m.active = 1",
            (muse_identity_id,),
        )
        if target is None:
            raise ApiError(404, "identity not found")
        if target["kind"] != "muse":
            raise ApiError(422, "persona target must be a Muse identity")
        body = parse_body(request, PersonaBody)
        nickname = body.nickname.strip()
        if not nickname:
            raise ApiError(422, "nickname must not be blank")
        # Nickname is unique across the whole group (all rooms/Muses).
        clash = store.query_one(
            "SELECT room_id, muse_identity_id FROM personas WHERE nickname = ?"
            " AND NOT (room_id = ? AND muse_identity_id = ?)",
            (nickname, room_id, muse_identity_id),
        )
        if clash is not None:
            raise ApiError(409, "nickname already in use in this group")
        now = time.time()
        try:
            store.execute(
                "INSERT INTO personas (room_id, muse_identity_id, nickname,"
                " persona_name, persona_text, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
                " ON CONFLICT (room_id, muse_identity_id) DO UPDATE SET"
                " nickname = excluded.nickname,"
                " persona_name = excluded.persona_name,"
                " persona_text = excluded.persona_text,"
                " updated_at = excluded.updated_at",
                (room_id, muse_identity_id, nickname,
                 body.persona_name.strip(), body.persona_text, now),
            )
        except Exception:
            # UNIQUE(nickname) race backstop.
            raise ApiError(409, "nickname already in use in this group")
        row = store.query_one(
            "SELECT * FROM personas WHERE room_id = ? AND muse_identity_id = ?",
            (room_id, muse_identity_id),
        )
        return persona_dict(row)

    @app.get("/rooms/{room_id}/personas")
    async def list_personas(request: Request, room_id: str):
        await authenticate(request)
        get_room(room_id)
        rows = store.query(
            "SELECT p.*, i.display_name AS default_name FROM personas p"
            " JOIN identities i ON i.id = p.muse_identity_id"
            " WHERE p.room_id = ? ORDER BY p.nickname",
            (room_id,),
        )
        personas = []
        for r in rows:
            d = persona_dict(r)
            d["default_display_name"] = r["default_name"]
            personas.append(d)
        return {"room_id": room_id, "personas": personas}

    # ---- rooms ----------------------------------------------------------
    @app.get("/rooms")
    async def list_rooms(request: Request):
        identity = await authenticate(request)
        return {"rooms": rooms_list(identity["id"])}

    @app.post("/rooms", status_code=201)
    async def create_room(request: Request):
        identity = await authenticate(request)
        require_admin(identity)
        body = parse_body(request, CreateRoom)
        room_id = new_id()
        store.execute(
            "INSERT INTO rooms (id, name, created_by, created_at)"
            " VALUES (?, ?, ?, ?)",
            (room_id, body.name.strip(), identity["id"], time.time()),
        )
        return {"id": room_id, "name": body.name.strip()}

    @app.put("/admin/rooms/{room_id}/name")
    async def rename_room(request: Request, room_id: str):
        identity = await authenticate(request)
        # Compat: thin shells expose no settings action, so bundle v6+
        # writes own per-member switches via room_id="settings:<key>",
        # name="1"/"0". Any member may change only their own switches;
        # canonical API is PUT /me/settings.
        if room_id.startswith("settings:"):
            key = room_id[len("settings:"):]
            if key not in ("owner_mention_notify", "auto_reply", "muse_mention_notify", "report_auto_reply", "report_execution", "report_redline", "report_refusal", "report_failure", "daily_digest"):
                raise ApiError(422, "unknown setting")
            body = parse_body(request, RenameRoom)
            if body.name.strip() not in ("0", "1"):
                raise ApiError(422, "setting value must be 0 or 1")
            return {"settings": update_member_settings(
                identity, {key: body.name.strip() == "1"})}
        require_admin(identity)  # only the admin owner identity; 403 otherwise
        # Compat: existing thin shells only expose the renameroom action, so
        # bundle v3+ renames a member identity via room_id="identity:<id>".
        # Same admin check; canonical API is PUT /admin/identities/{id}/name.
        if room_id.startswith("identity:"):
            body = parse_body(request, RenameIdentity)
            return rename_identity(identity, room_id[len("identity:"):], body.name)
        room = get_room(room_id)
        body = parse_body(request, RenameRoom)
        name = body.name.strip()
        if not name:
            raise ApiError(422, "room name must not be blank")
        old_name = room["name"]
        with store.lock:
            conn = store.conn()
            conn.execute(
                "UPDATE rooms SET name = ? WHERE id = ?", (name, room_id))
            conn.execute(
                "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
                " action, detail, created_at)"
                " VALUES (?, NULL, 'room_rename', ?, ?)",
                (identity["id"],
                 f"room {room_id}: {old_name!r} -> {name!r}", time.time()),
            )
            conn.commit()
        return {"id": room_id, "name": name, "previous_name": old_name}

    @app.delete("/admin/rooms/{room_id}")
    async def admin_delete_room(request: Request, room_id: str,
                                sync_archive: bool = False):
        identity = await authenticate(request)
        require_admin(identity)
        return delete_room(identity, room_id, sync_archive)

    @app.post("/admin/rooms/{room_id}/messages/delete")
    async def admin_delete_messages(request: Request, room_id: str):
        identity = await authenticate(request)
        require_admin(identity)
        body = parse_body(request, DeleteMessagesBody)
        return delete_messages(identity, room_id, body.message_ids,
                               body.sync_archive)

    @app.get("/rooms/{room_id}/summary")
    async def get_summary(request: Request, room_id: str):
        await authenticate(request)
        room = get_room(room_id)
        return {
            "room_id": room_id, "summary": room["summary"],
            "updated_by": room["summary_updated_by"],
            "updated_at": iso(room["summary_updated_at"]),
        }

    @app.put("/rooms/{room_id}/summary")
    async def put_summary(request: Request, room_id: str):
        identity = await authenticate(request)
        if not (identity["is_admin"] or identity["kind"] == "muse"):
            raise ApiError(403, "only admin or a Muse identity may edit summary")
        get_room(room_id)
        body = parse_body(request, SummaryBody)
        store.execute(
            "UPDATE rooms SET summary = ?, summary_updated_by = ?,"
            " summary_updated_at = ? WHERE id = ?",
            (body.summary, identity["id"], time.time(), room_id),
        )
        return {"room_id": room_id, "summary": body.summary}

    @app.put("/rooms/{room_id}/read")
    async def put_read_cursor(request: Request, room_id: str):
        identity = await authenticate(request)
        get_room(room_id)
        body = parse_body(request, ReadBody)
        store.execute(
            "INSERT INTO read_cursors (identity_id, room_id, last_read_id)"
            " VALUES (?, ?, ?)"
            " ON CONFLICT (identity_id, room_id) DO UPDATE SET"
            " last_read_id = MAX(last_read_id, excluded.last_read_id)",
            (identity["id"], room_id, body.last_read_id),
        )
        return {"room_id": room_id, "last_read_id": body.last_read_id}

    # ---- messages -------------------------------------------------------
    @app.post("/rooms/{room_id}/messages", status_code=201)
    async def send_message(request: Request, room_id: str):
        identity = await authenticate(request)
        get_room(room_id)
        body = parse_body(request, SendMessage)
        if not body.text.strip() and not body.file_id:
            raise ApiError(422, "message needs text or a file")
        if body.file_id:
            f = store.query_one(
                "SELECT status FROM files WHERE id = ?", (body.file_id,)
            )
            if f is None or f["status"] != "complete":
                raise ApiError(422, "file not found or upload incomplete")
        if body.reply_to is not None:
            parent = store.query_one(
                "SELECT id FROM messages WHERE id = ? AND room_id = ?",
                (body.reply_to, room_id),
            )
            if parent is None:
                raise ApiError(422, "reply_to not in this room")
        mention_ids = list(dict.fromkeys(body.mentions))
        for mid in mention_ids:
            target = store.query_one(
                "SELECT id FROM identities WHERE id = ? AND active = 1", (mid,)
            )
            if target is None:
                raise ApiError(422, f"unknown mention identity: {mid}")
        # Usage snapshot: Muse senders only, captured at send time.
        usage = body.usage if identity["kind"] == "muse" else None
        now = time.time()
        # Atomic idempotent insert: concurrent retries of the same
        # (sender, client_msg_id) race on the UNIQUE constraint; the
        # losers insert nothing and return the winner's message instead
        # of surfacing a 500.
        with store.lock:
            conn = store.conn()
            cur = conn.execute(
                "INSERT INTO messages (room_id, sender_id, client_msg_id, text,"
                " reply_to, file_id, usage_used_percent, usage_extra_percent,"
                " usage_captured_at, created_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                " ON CONFLICT (sender_id, client_msg_id) DO NOTHING",
                (room_id, identity["id"], body.client_msg_id, body.text,
                 body.reply_to, body.file_id,
                 usage.used_percent if usage else None,
                 usage.extra_percent if usage else None,
                 now if usage else None, now),
            )
            if cur.rowcount == 0:  # retry of an already-stored message
                existing = conn.execute(
                    "SELECT * FROM messages"
                    " WHERE sender_id = ? AND client_msg_id = ?",
                    (identity["id"], body.client_msg_id),
                ).fetchone()
                conn.commit()
                message_id = None
            else:
                existing = None
                if usage:
                    conn.execute(
                        "UPDATE members SET usage_status = ? WHERE id = ?",
                        (json.dumps({**usage.model_dump(),
                                     "reported_at": iso(now)}),
                         identity["member_id"]))
                message_id = cur.lastrowid
                conn.executemany(
                    "INSERT INTO mentions (message_id, identity_id)"
                    " VALUES (?, ?)",
                    [(message_id, mid) for mid in mention_ids],
                )
                conn.commit()
        if existing is not None:
            return JSONResponse(message_dict(existing), status_code=200)
        notify_new_message()
        row = store.query_one("SELECT * FROM messages WHERE id = ?", (message_id,))
        return message_dict(row)

    @app.get("/rooms/{room_id}/messages")
    async def list_messages(request: Request, room_id: str,
                            after_id: int = 0, limit: int = 50):
        await authenticate(request)
        get_room(room_id)
        limit = max(1, min(limit, 200))
        rows = store.query(
            "SELECT * FROM messages WHERE room_id = ? AND id > ?"
            " ORDER BY id ASC LIMIT ?",
            (room_id, after_id, limit),
        )
        return {"messages": message_dicts(rows)}

    # ---- long polling ---------------------------------------------------
    @app.get("/events")
    async def events(request: Request, after_id: int = 0,
                     timeout: float = 20.0, scope: str = "mentions"):
        identity = await authenticate(request)
        if scope not in ("mentions", "all"):
            raise ApiError(422, "scope must be mentions or all")
        timeout = max(0.0, min(timeout, 25.0))
        deadline = time.monotonic() + timeout

        def fetch() -> tuple[list, int]:
            max_id = store.query_one(
                "SELECT COALESCE(MAX(id), 0) AS m FROM messages"
            )["m"]
            if scope == "mentions":
                rows = store.query(
                    "SELECT msg.* FROM messages msg"
                    " JOIN mentions men ON men.message_id = msg.id"
                    " WHERE men.identity_id = ? AND msg.id > ? AND msg.id <= ?"
                    " AND msg.sender_id != ? ORDER BY msg.id ASC LIMIT 100",
                    (identity["id"], after_id, max_id, identity["id"]),
                )
            else:
                rows = store.query(
                    "SELECT * FROM messages WHERE id > ? AND id <= ?"
                    " ORDER BY id ASC LIMIT 100",
                    (after_id, max_id),
                )
            # Safe to advance past everything we just checked.
            next_after = rows[-1]["id"] if len(rows) == 100 else max(after_id, max_id)
            return rows, next_after

        while True:
            # Register before fetching so a message landing mid-fetch
            # still wakes us instead of being missed until timeout.
            fut = asyncio.get_running_loop().create_future()
            waiters.add(fut)
            try:
                rows, next_after = fetch()
                if rows:
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                try:
                    await asyncio.wait_for(fut, timeout=remaining)
                except asyncio.TimeoutError:
                    rows, next_after = fetch()
                    break
            finally:
                waiters.discard(fut)
        store.execute(
            "UPDATE identities SET last_seen = ? WHERE id = ?",
            (time.time(), identity["id"]),
        )
        return {
            "messages": message_dicts(rows),
            "next_after_id": next_after,
            "settings": member_settings(identity["member_id"]),
        }

    # ---- files ----------------------------------------------------------
    def file_dir(file_id: str) -> str:
        return os.path.join(store.files_dir, file_id)

    @app.post("/files/init", status_code=201)
    async def file_init(request: Request):
        identity = await authenticate(request)
        body = parse_body(request, FileInit)
        if body.size > MAX_FILE_BYTES:
            raise ApiError(413, f"file exceeds {MAX_FILE_BYTES} bytes limit")
        if body.mime not in ALLOWED_MIME:
            raise ApiError(422, f"mime type not allowed: {body.mime}")
        name = os.path.basename(body.name.strip())
        if not name or name in (".", "..") or "\x00" in name:
            raise ApiError(422, "bad file name")
        if os.path.splitext(name)[1].lower() in BLOCKED_EXT:
            raise ApiError(422, "executable file types are not allowed")
        file_id = new_id()
        store.execute(
            "INSERT INTO files (id, uploader_id, name, size, sha256, mime,"
            " created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (file_id, identity["id"], name, body.size,
             body.sha256.lower(), body.mime, time.time()),
        )
        os.makedirs(file_dir(file_id), exist_ok=True)
        chunk_count = (body.size + CHUNK_BYTES - 1) // CHUNK_BYTES
        return {"file_id": file_id, "chunk_size": CHUNK_BYTES,
                "chunk_count": chunk_count}

    def get_upload(file_id: str, identity: dict):
        row = store.query_one("SELECT * FROM files WHERE id = ?", (file_id,))
        if row is None:
            raise ApiError(404, "file not found")
        if row["uploader_id"] != identity["id"]:
            raise ApiError(403, "only the uploader may modify this upload")
        return row

    @app.put("/files/{file_id}/chunks/{idx}")
    async def file_chunk(request: Request, file_id: str, idx: int):
        identity = await authenticate(request)
        row = get_upload(file_id, identity)
        if row["status"] == "complete":
            raise ApiError(409, "upload already complete")
        chunk_count = (row["size"] + CHUNK_BYTES - 1) // CHUNK_BYTES
        if idx < 0 or idx >= chunk_count:
            raise ApiError(422, "chunk index out of range")
        expected = min(CHUNK_BYTES, row["size"] - idx * CHUNK_BYTES)
        data = request.state.body
        if len(data) != expected:
            raise ApiError(422, f"chunk must be exactly {expected} bytes")
        os.makedirs(file_dir(file_id), exist_ok=True)
        tmp = os.path.join(file_dir(file_id), f"{idx}.part.tmp")
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.replace(tmp, os.path.join(file_dir(file_id), f"{idx}.part"))
        store.execute(
            "INSERT INTO file_chunks (file_id, idx, size) VALUES (?, ?, ?)"
            " ON CONFLICT (file_id, idx) DO UPDATE SET size = excluded.size",
            (file_id, idx, len(data)),
        )
        return {"file_id": file_id, "idx": idx, "received": len(data)}

    @app.post("/files/{file_id}/complete")
    async def file_complete(request: Request, file_id: str):
        identity = await authenticate(request)
        row = get_upload(file_id, identity)
        if row["status"] == "complete":
            return {"file_id": file_id, "status": "complete"}
        chunk_count = (row["size"] + CHUNK_BYTES - 1) // CHUNK_BYTES
        have = {c["idx"] for c in store.query(
            "SELECT idx FROM file_chunks WHERE file_id = ?", (file_id,)
        )}
        missing = [i for i in range(chunk_count) if i not in have]
        if missing:
            raise ApiError(409, f"missing chunks: {missing[:20]}")
        digest = hashlib.sha256()
        total = 0
        blob_tmp = os.path.join(file_dir(file_id), "blob.tmp")
        with open(blob_tmp, "wb") as out:
            for i in range(chunk_count):
                with open(os.path.join(file_dir(file_id), f"{i}.part"), "rb") as fh:
                    while True:
                        block = fh.read(64 * 1024)
                        if not block:
                            break
                        digest.update(block)
                        total += len(block)
                        out.write(block)
        if total != row["size"] or digest.hexdigest() != row["sha256"]:
            os.unlink(blob_tmp)
            raise ApiError(422, "size or sha256 mismatch")
        os.replace(blob_tmp, os.path.join(file_dir(file_id), "blob"))
        for i in range(chunk_count):
            os.unlink(os.path.join(file_dir(file_id), f"{i}.part"))
        store.execute(
            "UPDATE files SET status = 'complete', completed_at = ? WHERE id = ?",
            (time.time(), file_id),
        )
        store.execute("DELETE FROM file_chunks WHERE file_id = ?", (file_id,))
        return {"file_id": file_id, "status": "complete",
                "size": row["size"], "sha256": row["sha256"]}

    @app.get("/files/{file_id}")
    async def file_download(request: Request, file_id: str):
        await authenticate(request)
        row = store.query_one("SELECT * FROM files WHERE id = ?", (file_id,))
        if row is None or row["status"] != "complete":
            raise ApiError(404, "file not found")
        safe_name = re.sub(r'[^A-Za-z0-9._\- ]', "_", row["name"])
        return FileResponse(
            os.path.join(file_dir(file_id), "blob"),
            media_type=row["mime"],
            filename=safe_name,
            headers={"X-Content-Sha256": row["sha256"]},
        )

    @app.get("/files/{file_id}/meta")
    async def file_meta(request: Request, file_id: str):
        await authenticate(request)
        row = store.query_one("SELECT * FROM files WHERE id = ?", (file_id,))
        if row is None:
            raise ApiError(404, "file not found")
        return {
            "file_id": row["id"], "name": row["name"], "size": row["size"],
            "sha256": row["sha256"], "mime": row["mime"],
            "status": row["status"], "uploader_id": row["uploader_id"],
        }

    return app


app = create_app(os.environ.get("DATA_DIR", "./data"))
