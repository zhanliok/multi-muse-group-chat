"""Multi-Muse group chat backend (minimal version).

Private small-group chat API. Every request except /healthz must carry
either an Ed25519 signature from a whitelisted identity (owner or Muse)
or -- on the daily-endpoint whitelist only -- a revocable direct-session
bearer token issued to an owner identity (plan direct-session v2).
Admin/sensitive endpoints always require a signature. See README for
the signing protocol and the direct-session rules.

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
import ipaddress
import json
import os
import re
import secrets
import shutil
import sqlite3
import time
from collections import defaultdict, deque
from urllib.parse import unquote, urlsplit

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from nacl.exceptions import BadSignatureError
from nacl.signing import VerifyKey
from pydantic import BaseModel, Field, ValidationError

from . import external as ext
from . import real_state
from . import tasks as task_ledger
from .store import (
    Store, create_member, get_rules_version, new_id, set_rules_version,
)

# ---- limits -------------------------------------------------------------
MAX_BODY_BYTES = 1024 * 1024          # any single request body
MAX_FILE_BYTES = 20 * 1024 * 1024     # single uploaded file
CHUNK_BYTES = 512 * 1024              # upload chunk size (new uploads)
LEGACY_CHUNK_BYTES = 256 * 1024       # rows with chunk_size NULL
MAX_ATTACHMENTS = 9                   # attachments per message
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
CHUNK_RATE_LIMIT = 600                # chunk PUTs per identity per minute
# ---- direct session (plan direct-session v2 §2/§5/§9) -------------------
SESSION_TOKEN_PREFIX = "gc1_"         # log-redaction recognisable prefix
# Space-separated scope set written at issuance. 'daily' opens the
# group-chat daily whitelist; 'scene-read' lets the scene service
# accept the pass via /scene-source/verify (contract-freeze-v1 §2.2).
# Legacy passes carry only 'daily' and fail closed there with
# 403 token_scope_missing until re-issued.
SESSION_SCOPE = "daily scene-read"
SESSION_DAILY_SCOPE = "daily"
SESSION_SCENE_SCOPE = "scene-read"
# ---- scene-source read-only API (contract-freeze-v1 §2, plan §3.1) ------
SCENE_SERVICE_ID = "scene"            # required X-Service-Id value
SCENE_SOURCE_SCOPE = "scene-source:read"
SCENE_VERIFY_TIMESTAMP_WINDOW = 120   # seconds, forwarded signature
SCENE_VERIFY_NONCE_TTL = 600          # 10 min replay cache
SESSION_TTL = 30 * 24 * 3600          # absolute expiry, no sliding renewal
SESSION_RENEW_WINDOW = 7 * 24 * 3600  # thin shell re-issues below this
SESSION_MAX_PER_IDENTITY = 3          # simultaneously valid passes
SESSION_TOUCH_THROTTLE = 15           # last_seen/last_used write throttle (s)
DIRECT_MAX_BYTES = 4 * 1024 * 1024    # whole-file direct upload hard cap
DIRECT_CONCURRENCY = 4                # concurrent direct uploads / identity
DIRECT_TMP_TTL = 3600                 # sweep tmp-direct-* older than this
UNAUTH_IP_RATE_LIMIT = 120            # 401s per minute per client IP
# Emergency switch (plan §8): DIRECT_SESSION=0 makes POST /auth/session
# return 404 and every Bearer request 401, so all UIs fall back to the
# bridge without a version rollback. Signature auth is unaffected, and
# signed revocation endpoints keep working so passes can still be
# cleaned up while direct access is switched off.
# TRUSTED_PROXY_IPS (plan §9): X-Forwarded-For is honoured (last hop
# only) solely when the immediate peer is in this list. Default is the
# host reverse proxy on loopback; entries may be exact IPs or CIDRs.
# NOTE for deployment: verify the peer address the container actually
# sees (Docker port publishing may present the bridge gateway, e.g.
# 172.17.0.1, instead of 127.0.0.1) and set TRUSTED_PROXY_IPS to that
# measured value -- do not widen it to the public internet.
ALLOWED_MIME = {
    "image/png", "image/jpeg", "image/gif", "image/webp",
    "application/pdf", "text/plain", "text/markdown", "application/zip",
}
ORPHAN_FILE_TTL = 24 * 3600           # uncompleted / unreferenced file TTL
SOFTWARE_VERSION = "0.4.14"            # bump at release; env override below


def image_magic_matches(mime: str, head: bytes) -> bool:
    """True iff the file head carries the signature of the declared
    image mime. Declared mime is the only claim checked: a mismatch
    is rejected by the caller, never reclassified to the real type."""
    if mime == "image/png":
        return head[:8] == b"\x89PNG\r\n\x1a\n"
    if mime == "image/jpeg":
        return head[:3] == b"\xff\xd8\xff"
    if mime == "image/gif":
        return head[:6] in (b"GIF87a", b"GIF89a")
    if mime == "image/webp":
        return len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP"
    return False


BLOCKED_EXT = {
    ".exe", ".dll", ".so", ".dylib", ".sh", ".bat", ".cmd", ".ps1",
    ".msi", ".apk", ".com", ".scr", ".jar", ".elf", ".bin",
}


class ApiError(Exception):
    def __init__(self, status: int, detail: str, headers: dict | None = None,
                 error_code: str | None = None):
        self.status = status
        self.detail = detail
        self.headers = headers or {}
        # Machine-readable code for the scene-source contract
        # ({"error": code}); group-chat endpoints keep {"detail": ...}.
        self.error_code = error_code


_SCENE_ROUTE_PATTERNS = (
    ("GET", re.compile(r"/scene/(bootstrap|state|manifest)")),
    ("PUT", re.compile(r"/scene/assignments/(?!swap$)[^/]+")),
    ("POST", re.compile(r"/scene/assignments/swap")),
    ("GET", re.compile(r"/scene/models/[^/]+/(file|thumb)")),
    # Write routes added after the freeze (boss commands, report
    # listen, inventory expedite, NPC profiles); character_key may
    # contain ':' which [^/]+ covers. New scene signed routes must
    # be registered here in the same PR that adds them.
    ("POST", re.compile(r"/scene/command")),
    ("DELETE", re.compile(r"/scene/command/[^/]+/[^/]+")),
    ("POST", re.compile(r"/scene/report/listen")),
    ("POST", re.compile(r"/scene/inventory/expedite")),
    ("PUT", re.compile(r"/scene/npc-profiles/[^/]+")),
)


def _scene_route_allowed(method: str, path: str) -> bool:
    """Frozen scene route shapes for forwarded-signature verify
    (contract-freeze-v1 §2.2); fullmatch, so no prefix tricks."""
    return any(method == m and pattern.fullmatch(path)
               for m, pattern in _SCENE_ROUTE_PATTERNS)


def direct_session_enabled() -> bool:
    """Emergency switch, read per request so toggling the environment
    (container restart with DIRECT_SESSION=0) takes effect without any
    other change; see the constants block above."""
    return os.environ.get("DIRECT_SESSION", "1").strip().lower() not in (
        "0", "false", "no", "off")


def _trusted_proxy_networks() -> list:
    raw = os.environ.get("TRUSTED_PROXY_IPS", "127.0.0.1,::1")
    networks = []
    for entry in raw.split(","):
        entry = entry.strip()
        if not entry:
            continue
        try:
            networks.append(ipaddress.ip_network(entry, strict=False))
        except ValueError:
            continue  # a malformed entry trusts nobody, never everybody
    return networks


def client_ip(request: Request) -> str:
    """Real client IP for the unauthenticated-401 bucket (plan §9).

    X-Forwarded-For is trusted only when the immediate peer is a
    configured reverse proxy (TRUSTED_PROXY_IPS), and then only its
    LAST hop is used: the proxy appends/overwrites with the address it
    saw, so any client-supplied earlier hops are ignored and cannot be
    spoofed. From any other peer the header is ignored entirely."""
    peer = request.client.host if request.client else ""
    if peer:
        try:
            peer_ip = ipaddress.ip_address(peer)
        except ValueError:
            peer_ip = None
        if peer_ip is not None and any(
                peer_ip in net for net in _trusted_proxy_networks()):
            forwarded = request.headers.get("x-forwarded-for", "")
            hops = [h.strip() for h in forwarded.split(",") if h.strip()]
            if hops:
                try:
                    return str(ipaddress.ip_address(hops[-1]))
                except ValueError:
                    pass  # unparsable last hop: fall back to the peer
    return peer or "unknown"


def validate_file_declaration(name: str, mime: str,
                              size: int | None = None,
                              max_size: int = MAX_FILE_BYTES) -> tuple[str, str]:
    """Shared init/direct declaration checks (plan §5): the direct
    upload bypasses /files/init, so both paths must run exactly the
    same name/mime/size validation. Returns (clean_name, clean_mime).
    Size is optional because a streamed direct upload may not declare
    it up front; the streamed byte count is checked separately."""
    mime = (mime or "").strip().lower()
    if size is not None and size > max_size:
        raise ApiError(413, f"file exceeds {max_size} bytes limit")
    if mime not in ALLOWED_MIME:
        raise ApiError(422, f"mime type not allowed: {mime}")
    raw_name = (name or "").strip()
    if len(raw_name) > 255:
        raise ApiError(422, "bad file name")
    clean = os.path.basename(raw_name)
    if (not clean or clean in (".", "..")
            or any(ord(c) < 32 or ord(c) == 127 for c in clean)):
        raise ApiError(422, "bad file name")
    if os.path.splitext(clean)[1].lower() in BLOCKED_EXT:
        raise ApiError(422, "executable file types are not allowed")
    return clean, mime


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
    file_ids: list[str] | None = None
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
    # Set only when the newcomer already accepted the current rules
    # version before joining (plan v3 §2.1); omitted = not accepted,
    # admin direct-exec stays off for this member until they accept.
    rules_accepted_version: int | None = None


class RulesAcceptanceBody(BaseModel):
    version: int = Field(ge=1)


class RulesVersionBody(BaseModel):
    # 0 disables admin direct-exec group-wide (plan v3 §7 rollback).
    version: int = Field(ge=0)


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


class ExternalModelBody(BaseModel):
    display_name: str = Field(min_length=1, max_length=64)
    base_url: str = Field(min_length=1, max_length=512)
    model_name: str = Field(min_length=1, max_length=256)
    # None = field absent (keep existing on update); '' = clear.
    description: str | None = Field(default=None, max_length=1000)
    api_key: str | None = Field(default=None, max_length=512)
    enabled: bool = True
    temperature: float | None = None
    max_input_tokens: int = 32768
    reserved_output_tokens: int = 2048
    max_tokens_param: str = "max_tokens"
    timeout_seconds: int = 90
    global_concurrency: int = Field(default=2, ge=1, le=16)
    hourly_limit: int = Field(default=60, ge=1)
    daily_limit: int = Field(default=500, ge=1)
    daily_token_budget: int = Field(default=1000000, ge=0)


class ExternalRoomBody(BaseModel):
    enabled: bool = False
    persona: str = Field(default="", max_length=4000)
    context_scope: str = "all"


class ProbeModelsBody(BaseModel):
    base_url: str = Field(min_length=1, max_length=512)
    api_key: str | None = Field(default=None, max_length=512)
    model_id: str | None = Field(default=None, max_length=64)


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


def parse_scopes(scope: str | None) -> set[str]:
    """Space-separated scope set (session passes, service credentials)."""
    return set((scope or "").split())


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
    # redirect_slashes=False: direct clients should never pay an extra
    # 307 round trip (first-connect latency already dominates on
    # phones); canonical paths are the documented ones. HTTP/1.1
    # keep-alive is left to uvicorn (see Dockerfile timeout) so polling
    # reuses one TLS connection.
    app = FastAPI(title="multi-muse group chat", docs_url=None,
                  redoc_url=None, redirect_slashes=False)
    # CORS (plan §4.1): the bundle runs on the Muse space origin and
    # fetches this server cross-origin with a Bearer pass -- no
    # cookies, so credentials stay off and "*" grants nothing to a
    # caller without a pass. Preflight (OPTIONS) is answered by the
    # middleware without auth and carries no data; max_age is a day so
    # phones do not re-preflight on every poll/upload. The x-file-*
    # request headers and the ETag/Retry-After/X-Content-Sha256
    # response headers must all be listed or the browser hides them.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "X-File-Name",
                       "X-File-Mime", "X-File-Sha256"],
        expose_headers=["Retry-After", "X-Content-Sha256", "ETag"],
        max_age=86400,
        allow_credentials=False,
    )
    app.state.store = store
    app.state.external_master_key = ext.load_master_key(data_dir)
    # Test hooks: resolver(host)->[ips], transport(endpoint, ip, headers,
    # body, timeout)->(status, headers, bytes). None = real SSRF-safe path.
    app.state.external_resolver = None
    app.state.external_transport = None
    # Probe test hook: (endpoint, ip, headers, timeout)->(status,
    # headers, bytes). None = real pinned GET.
    app.state.external_probe_transport = None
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
    chunk_rate: dict[str, deque] = defaultdict(deque)
    # Unauthenticated-401 bucket per client IP (plan §9). Only failed
    # authentication lands here; a valid pass/signature never enters
    # the bucket and is never blocked by it (shared NAT / proxy IPs
    # must not punish legitimate members during a flood).
    unauth_failures: dict[str, deque] = defaultdict(deque)
    # In-flight direct uploads per identity (plan §5, cap 4) and the
    # temp paths they own, so the stale-temp sweep never unlinks a
    # live upload. Exposed on app.state for tests/ops introspection.
    direct_upload_counts: dict[str, int] = defaultdict(int)
    direct_active_tmps: set[str] = set()
    app.state.direct_upload_counts = direct_upload_counts
    app.state.unauth_failures = unauth_failures

    def sweep_stale_direct_tmps() -> None:
        """Delete tmp-direct-* leftovers older than DIRECT_TMP_TTL
        (plan §5): the finally-cleanup in the direct handler covers
        failures/disconnects, this sweep covers process crashes. Runs
        at startup and piggybacked on orphan cleanup. Live uploads
        register their temp path and are never swept."""
        cutoff = time.time() - DIRECT_TMP_TTL
        if not os.path.isdir(store.files_dir):
            return
        for root, _dirs, names in os.walk(store.files_dir):
            for name in names:
                if not name.startswith("tmp-direct-"):
                    continue
                path = os.path.join(root, name)
                if path in direct_active_tmps:
                    continue
                try:
                    if os.path.getmtime(path) < cutoff:
                        os.unlink(path)
                except OSError:
                    pass

    @app.exception_handler(ApiError)
    async def api_error_handler(_req: Request, exc: ApiError):
        body = ({"error": exc.error_code} if exc.error_code
                else {"detail": exc.detail})
        return JSONResponse(body, status_code=exc.status,
                            headers=exc.headers)

    # ---- auth -----------------------------------------------------------
    def record_unauth_failure(request: Request) -> int | None:
        """Record an authentication failure in the per-IP bucket.
        Returns the Retry-After seconds once that IP exceeds 120
        failures/minute, else None. The check runs after
        authentication has actually failed, so valid credentials
        from the same IP always pass (plan §9)."""
        now = time.time()
        if len(unauth_failures) > 4096:  # bound memory under IP churn
            for ip in [k for k, w in unauth_failures.items()
                       if not w or w[-1] < now - 60]:
                del unauth_failures[ip]
            # Hard cap: a flood of all-fresh IPs leaves nothing expired
            # to sweep, so evict the least-recently-failed buckets in
            # a batch (down to 3584) to keep the dict bounded.
            if len(unauth_failures) > 4096:
                by_recency = sorted(
                    unauth_failures.items(),
                    key=lambda kv: kv[1][-1] if kv[1] else 0)
                for ip, _w in by_recency[:len(unauth_failures) - 3584]:
                    del unauth_failures[ip]
        window = unauth_failures[client_ip(request)]
        while window and window[0] < now - 60:
            window.popleft()
        window.append(now)
        if len(window) > UNAUTH_IP_RATE_LIMIT:
            return max(1, int(60 - (now - window[0])) + 1)
        return None

    def fail_401(request: Request, detail: str,
                 error_code: str | None = None):
        retry = record_unauth_failure(request)
        if retry is not None:
            raise ApiError(429, "too many unauthenticated requests",
                           headers={"Retry-After": str(retry)})
        raise ApiError(401, detail, error_code=error_code)

    def check_rate_limit(request: Request, identity_id: str,
                         now: float) -> None:
        # Sliding window, per identity, shared by signature and pass
        # auth. Chunk PUTs get a separate, higher budget (plan v3
        # §4.4): a 9x20MB batch is ~360 chunks, payload per chunk is
        # capped and init-gated. Direct uploads count as ordinary
        # requests (one file per request, plan §5).
        is_chunk = (request.method.upper() == "PUT" and re.fullmatch(
            r"/files/[^/]+/chunks/\d+", request.url.path))
        window = (chunk_rate if is_chunk else rate)[identity_id]
        limit = CHUNK_RATE_LIMIT if is_chunk else RATE_LIMIT
        while window and window[0] < now - 60:
            window.popleft()
        if len(window) >= limit:
            retry = max(1, int(60 - (now - window[0])) + 1)
            raise ApiError(429, "rate limit exceeded",
                           headers={"Retry-After": str(retry)})
        window.append(now)

    def identity_dict(row, auth_method: str) -> dict:
        return {
            "id": row["id"], "member_id": row["member_id"],
            "kind": row["kind"], "display_name": row["display_name"],
            "is_admin": bool(row["is_admin"]), "auth_method": auth_method,
        }

    async def authenticate_token(request: Request, allow_token: bool,
                                 read_body: bool) -> dict:
        """Bearer direct-session pass (plan §2/§4.2). The pass is
        verified BEFORE the body is consumed, so an unauthenticated
        large body is never buffered or written to a temp file."""
        if not direct_session_enabled():
            # Emergency switch (plan §8): every Bearer request is 401
            # and UIs fall back to the bridge; signatures unaffected.
            fail_401(request, "direct session disabled")
        header = request.headers.get("authorization", "")
        scheme, _, token = header.partition(" ")
        token = token.strip()
        if scheme.lower() != "bearer" or not token:
            fail_401(request, "bad session token")
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        row = store.query_one(
            "SELECT st.id AS token_id, st.scope, st.expires_at,"
            " st.last_used_at, st.revoked_at,"
            " i.*, m.active AS member_active"
            " FROM session_tokens st"
            " JOIN identities i ON i.id = st.identity_id"
            " JOIN members m ON m.id = i.member_id"
            " WHERE st.token_hash = ?",
            (token_hash,),
        )
        now = time.time()
        if (row is None or row["revoked_at"] is not None
                or row["expires_at"] <= now
                or not row["active"] or not row["member_active"]
                or row["kind"] != "owner"):
            # Unknown / revoked / expired / member removed or identity
            # deactivated: one indistinguishable 401 (plan §4.2).
            fail_401(request, "invalid or expired session token")
        if SESSION_DAILY_SCOPE not in parse_scopes(row["scope"]) \
                or not allow_token:
            # Authenticated but not allowed here: passes only open the
            # §3 daily whitelist, never admin/sensitive endpoints, and
            # never fall back to signature judgement (plan §2.3/§4.2).
            # A scene-read-only pass lands here too.
            raise ApiError(403, "token_not_allowed")
        check_rate_limit(request, row["id"], now)
        # last_seen / last_used_at writes throttled to once per 15s on
        # the pass path only (plan §4.2): 2s polling must not write
        # amplify, and the 40s online window keeps 25s of slack. The
        # signature path keeps writing last_seen on every request.
        if row["last_seen"] is None or row["last_seen"] <= now - SESSION_TOUCH_THROTTLE:
            store.execute(
                "UPDATE identities SET last_seen = ? WHERE id = ?",
                (now, row["id"]))
        if (row["last_used_at"] is None
                or row["last_used_at"] <= now - SESSION_TOUCH_THROTTLE):
            store.execute(
                "UPDATE session_tokens SET last_used_at = ? WHERE id = ?",
                (now, row["token_id"]))
        request.state.body = (
            await read_body_limited(request) if read_body else b"")
        return identity_dict(row, "token")

    async def authenticate_signature(request: Request) -> dict:
        body = await read_body_limited(request)
        identity_id = request.headers.get("x-identity-id", "")
        timestamp = request.headers.get("x-timestamp", "")
        nonce = request.headers.get("x-nonce", "")
        signature_b64 = request.headers.get("x-signature", "")
        if not (identity_id and timestamp and nonce and signature_b64):
            fail_401(request, "missing signature headers")
        if len(nonce) > 128:
            fail_401(request, "nonce too long")
        try:
            ts = int(timestamp)
        except ValueError:
            fail_401(request, "bad timestamp")
        now = time.time()
        if abs(now - ts) > TIMESTAMP_WINDOW:
            fail_401(request, "timestamp outside allowed window")
        row = store.query_one(
            "SELECT i.*, m.active AS member_active FROM identities i"
            " JOIN members m ON m.id = i.member_id WHERE i.id = ?",
            (identity_id,),
        )
        if row is None or not row["active"] or not row["member_active"]:
            fail_401(request, "unknown or revoked identity")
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
            fail_401(request, "bad signature")
        # Replay protection: nonce is single-use per identity.
        try:
            store.execute(
                "INSERT INTO nonces (identity_id, nonce, expires_at)"
                " VALUES (?, ?, ?)",
                (identity_id, nonce, now + TIMESTAMP_WINDOW * 2),
            )
        except Exception:
            fail_401(request, "nonce replay")
        if int(now) % 64 == 0:  # occasional cleanup of expired nonces
            store.execute("DELETE FROM nonces WHERE expires_at < ?", (now,))
        check_rate_limit(request, identity_id, now)
        store.execute(
            "UPDATE identities SET last_seen = ? WHERE id = ?", (now, identity_id)
        )
        request.state.body = body
        return identity_dict(row, "signature")

    async def authenticate(request: Request, allow_token: bool = False,
                           token_only: bool = False,
                           read_body: bool = True) -> dict:
        """Authenticate one request.

        allow_token marks the §3 daily whitelist: those endpoints
        accept a Bearer pass as well as a signature. Every other
        endpoint is signature-only and a (valid) pass there is 403
        token_not_allowed. Mixed credentials are judged by the pass
        alone -- signature headers are ignored, never a fallback
        (plan §4.2). Only the Bearer scheme counts as a pass: any
        other Authorization scheme falls through to signature
        judgement. token_only is /files/direct, whose streamed body
        cannot be signature-verified; read_body=False leaves the
        stream for the handler."""
        scheme = request.headers.get("authorization", "").partition(" ")[0]
        if scheme.lower() == "bearer":
            return await authenticate_token(request, allow_token, read_body)
        if token_only:
            # Rejected before the stream is consumed: no temp file is
            # created for an unauthenticated upload (review item 6).
            fail_401(request, "direct upload requires a session token")
        return await authenticate_signature(request)

    def audit(conn, actor_id, target_id, action, detail) -> None:
        conn.execute(
            "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
            " action, detail, created_at) VALUES (?, ?, ?, ?, ?)",
            (actor_id, target_id, action, detail, time.time()))

    def revoke_sessions_conn(conn, actor_id, identity_ids, reason) -> int:
        """Revoke every unrevoked pass of the given identities inside
        the caller's transaction; audit with token-id prefixes only
        (never plaintext or full hashes, plan §2.2). Returns count."""
        now = time.time()
        total = 0
        for identity_id in identity_ids:
            rows = conn.execute(
                "SELECT id FROM session_tokens"
                " WHERE identity_id = ? AND revoked_at IS NULL"
                " ORDER BY created_at, rowid", (identity_id,)).fetchall()
            if rows:
                conn.execute(
                    "UPDATE session_tokens SET revoked_at = ?"
                    " WHERE identity_id = ? AND revoked_at IS NULL",
                    (now, identity_id))
                prefixes = ",".join(r["id"][:8] for r in rows)
                audit(conn, actor_id, identity_id, "session_revoke",
                      f"reason={reason} count={len(rows)}"
                      f" token_ids={prefixes}")
                total += len(rows)
        return total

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
        # Attachments batch-loaded (plan v3 §2.3, no N+1); messages
        # without attachment rows but a mirror file_id (legacy
        # duplicate references / migration window) synthesize one.
        attachments: dict[int, list[dict]] = defaultdict(list)
        for a in store.query(
            "SELECT ma.message_id, ma.file_id, ma.position,"
            " f.name, f.mime, f.size FROM message_attachments ma"
            " LEFT JOIN files f ON f.id = ma.file_id"
            f" WHERE ma.message_id IN ({placeholders(msg_ids)})"
            " ORDER BY ma.message_id, ma.position",
            tuple(msg_ids),
        ):
            attachments[a["message_id"]].append({
                "file_id": a["file_id"], "position": a["position"],
                "name": a["name"], "mime": a["mime"], "size": a["size"]})
        fallback_ids = sorted({r["file_id"] for r in rows
                               if r["file_id"] and not attachments.get(r["id"])})
        fallback_meta = {}
        if fallback_ids:
            fallback_meta = {f["id"]: f for f in store.query(
                "SELECT id, name, mime, size FROM files"
                f" WHERE id IN ({placeholders(fallback_ids)})",
                tuple(fallback_ids))}
        for r in rows:
            if r["file_id"] and not attachments.get(r["id"]):
                f = fallback_meta.get(r["file_id"])
                attachments[r["id"]] = [{
                    "file_id": r["file_id"], "position": 0,
                    "name": f["name"] if f else None,
                    "mime": f["mime"] if f else None,
                    "size": f["size"] if f else None}]
        return [{
            "id": r["id"], "room_id": r["room_id"],
            "sender_id": r["sender_id"],
            "sender_display_name": nicknames.get(
                (r["room_id"], r["sender_id"]),
                r["sender_name_snapshot"]
                or default_names.get(r["sender_id"], r["sender_id"])),
            "client_msg_id": r["client_msg_id"],
            "text": r["text"], "reply_to": r["reply_to"],
            "file_id": r["file_id"],
            "attachments": attachments.get(r["id"], []),
            "mentions": mentions.get(r["id"], []),
            "sender_kind": (r["sender_kind_snapshot"]
                            or (sender_rows[r["sender_id"]]["kind"]
                                if r["sender_id"] in sender_rows else None)),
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
                 "rules_accepted_version": m["rules_accepted_version"],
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

    def rules_state(member_id: str | None) -> dict:
        # Server-issued rules version + this member's accepted
        # version; clients fail closed on anything missing (v3 §5).
        accepted = None
        if member_id:
            row = store.query_one(
                "SELECT rules_accepted_version FROM members WHERE id = ?",
                (member_id,))
            if row:
                accepted = row["rules_accepted_version"]
        return {"rules_version": get_rules_version(store),
                "rules_accepted_version": accepted}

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
            n_att = len(last.get("attachments") or [])
            previews.append({
                "room_id": room["id"],
                "preview": last["text"] or (
                    f"[附件×{n_att}]" if n_att > 1
                    else "[附件]" if last["file_id"] else ""),
                "sender_display_name": last["sender_display_name"],
                "last_at": last["created_at"],
                "unread": room["unread"],
                "mentioned": 1 if (room["unread"] > 0 and any(
                    mid in my_ids for mid in last["mentions"])) else 0,
                "last_message": {
                    "sender_id": last["sender_id"],
                    "sender_display_name": last["sender_display_name"],
                    "text": last["text"], "file_id": last["file_id"],
                    "attachments": last.get("attachments", []),
                    "mentions": last["mentions"],
                    "created_at": last["created_at"],
                },
            })
        return previews

    # ---- health ---------------------------------------------------------
    @app.get("/healthz")
    async def healthz():
        return {"status": "ok"}

    # ---- direct session passes (plan §2) --------------------------------
    @app.post("/auth/session", status_code=201)
    async def issue_session(request: Request):
        """Issue a direct-session pass. Signature-only and owner-only:
        the thin shell signs with the owner's key and caches the pass;
        a pass can never mint or renew itself. Each call mints a fresh
        30-day pass (the shell decides when: first use, <7 days left,
        or force-refresh after a 401); the previous pass stays valid
        until expiry unless the per-identity cap evicts it."""
        if not direct_session_enabled():
            # Emergency switch (plan §8): issuance disappears (404)
            # and Bearer is 401 everywhere, so UIs fall back to the
            # bridge. Signed revocation below keeps working.
            raise ApiError(404, "not found")
        identity = await authenticate(request)
        if identity["kind"] != "owner":
            raise ApiError(403, "only the owner identity gets a session pass")
        now = time.time()
        expires_at = now + SESSION_TTL
        token = SESSION_TOKEN_PREFIX + base64.urlsafe_b64encode(
            secrets.token_bytes(32)).decode().rstrip("=")
        token_id = new_id()
        with store.lock:
            conn = store.conn()
            conn.execute(
                "INSERT INTO session_tokens (id, identity_id, token_hash,"
                " scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
                (token_id, identity["id"],
                 hashlib.sha256(token.encode()).hexdigest(),
                 SESSION_SCOPE, now, expires_at))
            audit(conn, identity["id"], identity["id"], "session_issue",
                  f"token_id={token_id[:8]} scope={SESSION_SCOPE}")
            # Cap: at most 3 simultaneously valid passes. Already
            # revoked/expired rows are cleaned out first; only then is
            # the oldest still-valid pass (never the one just issued)
            # revoked to make room (plan §2.2).
            valid = conn.execute(
                "SELECT id FROM session_tokens WHERE identity_id = ?"
                " AND revoked_at IS NULL AND expires_at > ?"
                " ORDER BY created_at, rowid",
                (identity["id"], now)).fetchall()
            excess = len(valid) - SESSION_MAX_PER_IDENTITY
            if excess > 0:
                conn.execute(
                    "DELETE FROM session_tokens WHERE identity_id = ?"
                    " AND id != ? AND (revoked_at IS NOT NULL"
                    " OR expires_at <= ?)",
                    (identity["id"], token_id, now))
                for victim in [r for r in valid if r["id"] != token_id][:excess]:
                    conn.execute(
                        "UPDATE session_tokens SET revoked_at = ?"
                        " WHERE id = ?", (now, victim["id"]))
                    audit(conn, identity["id"], identity["id"],
                          "session_revoke",
                          f"reason=cap count=1"
                          f" token_ids={victim['id'][:8]}")
            conn.commit()
        return {
            "token": token,
            "token_type": "Bearer",
            "scope": SESSION_SCOPE,
            "identity_id": identity["id"],
            "issued_at": iso(now),
            "expires_at": iso(expires_at),
            # Thin shell re-issues once remaining life drops below the
            # 7-day window; exposed so it need not hard-code the rule.
            "renew_after": iso(expires_at - SESSION_RENEW_WINDOW),
        }

    @app.delete("/auth/session")
    async def revoke_own_sessions(request: Request):
        """Self-service revocation: signature + owner, revokes ALL of
        the caller's passes (the shell also clears its cache). Works
        while DIRECT_SESSION=0 so cleanup is always possible."""
        identity = await authenticate(request)
        if identity["kind"] != "owner":
            raise ApiError(403, "only the owner identity holds session passes")
        with store.lock:
            conn = store.conn()
            revoked = revoke_sessions_conn(
                conn, identity["id"], [identity["id"]], "self")
            if revoked == 0:
                audit(conn, identity["id"], identity["id"],
                      "session_revoke", "reason=self count=0")
            conn.commit()
        return {"identity_id": identity["id"], "revoked": revoked}

    @app.delete("/admin/identities/{identity_id}/sessions")
    async def admin_revoke_sessions(request: Request, identity_id: str):
        """Admin revocation by identity (leak/incident handling).
        Signature + require_admin; a pass can never call this."""
        identity = await authenticate(request)
        require_admin(identity)
        target = store.query_one(
            "SELECT id FROM identities WHERE id = ?", (identity_id,))
        if target is None:
            raise ApiError(404, "identity not found")
        with store.lock:
            conn = store.conn()
            revoked = revoke_sessions_conn(
                conn, identity["id"], [identity_id], "admin")
            if revoked == 0:
                audit(conn, identity["id"], identity_id,
                      "session_revoke", "reason=admin count=0")
            conn.commit()
        return {"identity_id": identity_id, "revoked": revoked}

    # ---- scene-source API (contract-freeze-v1 §2) -----------------------
    # bootstrap/state/verify are machine-to-machine only: the scene
    # service calls with a service credential (Bearer + X-Service-Id:
    # scene); member signatures and direct-session passes are NOT
    # accepted there, and they never write group-chat data (only the
    # nonce replay cache, failure audit rows and the hourly state-pull
    # counter). The two member-facing exceptions are real-state
    # opt-in (owner signature) and self-state (Muse signature), which
    # write only their own opt-in/enum rows plus audit.
    def scene_error(status: int, code: str):
        raise ApiError(status, code, error_code=code)

    def authenticate_service(request: Request) -> dict:
        """Verify the service credential: hash lookup, service binding,
        scope and status. Any failure is a 401 with error code
        'service_credential_invalid' -- distinguishable from a member
        credential failure ('unauthorized' in the verify helpers
        below) so the scene service can answer its member 503
        auth_unavailable per contract §2.3 instead of blaming the
        member; which specific check failed is not leaked. Failures
        are audited with credential_id (or 'unknown') + source IP
        only -- never the credential value or its hash (plan §3.1)."""
        service_id = request.headers.get("x-service-id", "")
        scheme, _, token = request.headers.get(
            "authorization", "").partition(" ")
        token = token.strip()
        row = None
        if scheme.lower() == "bearer" and token:
            row = store.query_one(
                "SELECT * FROM service_credentials WHERE token_hash = ?",
                (hashlib.sha256(token.encode()).hexdigest(),))
        reason = None
        if row is None:
            reason = "unknown_credential"
        elif service_id != SCENE_SERVICE_ID \
                or row["service_id"] != service_id:
            reason = "service_mismatch"
        elif row["status"] != "active":
            reason = "credential_revoked"
        elif SCENE_SOURCE_SCOPE not in parse_scopes(row["scope"]):
            reason = "scope_missing"
        if reason is not None:
            # Same per-IP failure bucket as member auth (plan §9):
            # past 120 failures/minute the answer is 429 and no
            # audit row is written, so an unauthenticated flood
            # cannot grow audit_log or drown real audit entries.
            # Valid credentials never touch the bucket.
            retry = record_unauth_failure(request)
            if retry is not None:
                raise ApiError(429, "too many unauthenticated requests",
                               headers={"Retry-After": str(retry)})
            credential_id = row["id"] if row is not None else "unknown"
            store.execute(
                "INSERT INTO audit_log (actor_identity_id,"
                " target_identity_id, action, detail, created_at)"
                " VALUES (NULL, NULL, 'service_credential_reject', ?, ?)",
                (f"credential_id={credential_id}"
                 f" source={client_ip(request)} reason={reason}",
                 time.time()))
            scene_error(401, "service_credential_invalid")
        return {"credential_id": row["id"], "service_id": row["service_id"]}

    @app.get("/scene-source/bootstrap")
    async def scene_source_bootstrap(request: Request):
        """Whitelisted identity/room/persona snapshot for scene
        derivation (contract §2.1). Active identities/members only;
        persona_text, last_seen and owner privacy fields are never
        selected, let alone returned."""
        authenticate_service(request)
        admin_row = store.query_one(
            "SELECT i.id, i.display_name FROM identities i"
            " JOIN members m ON m.id = i.member_id"
            " WHERE i.is_admin = 1 AND i.kind = 'owner'"
            " AND i.active = 1 AND m.active = 1"
            " ORDER BY i.created_at, i.id LIMIT 1")
        muses = store.query(
            "SELECT muse.id AS muse_id, muse.display_name AS muse_name,"
            " owner.id AS owner_id FROM identities muse"
            " JOIN members m ON m.id = muse.member_id AND m.active = 1"
            " JOIN identities owner ON owner.member_id = muse.member_id"
            " AND owner.kind = 'owner' AND owner.active = 1"
            " WHERE muse.kind = 'muse' AND muse.active = 1"
            " ORDER BY muse.created_at, muse.id")
        rooms = store.query(
            "SELECT id, name FROM rooms ORDER BY created_at, id")
        personas = store.query(
            "SELECT p.muse_identity_id, p.room_id, p.nickname"
            " FROM personas p"
            " JOIN identities muse ON muse.id = p.muse_identity_id"
            " AND muse.kind = 'muse' AND muse.active = 1"
            " JOIN members m ON m.id = muse.member_id AND m.active = 1"
            " JOIN identities owner ON owner.member_id = muse.member_id"
            " AND owner.kind = 'owner' AND owner.active = 1"
            " JOIN rooms r ON r.id = p.room_id"
            " ORDER BY p.room_id, p.muse_identity_id")
        return {
            "schema_version": 1,
            "generated_at": iso(time.time()),
            "admin": ({"identity_id": admin_row["id"],
                       "display_name": admin_row["display_name"]}
                      if admin_row is not None else None),
            "muses": [{"identity_id": r["muse_id"],
                       "owner_identity_id": r["owner_id"],
                       "display_name": r["muse_name"]} for r in muses],
            "rooms": [{"room_id": r["id"], "name": r["name"]}
                      for r in rooms],
            "personas": [{"muse_identity_id": r["muse_identity_id"],
                          "room_id": r["room_id"],
                          "nickname": r["nickname"]} for r in personas],
        }

    @app.get("/scene-source/state")
    async def scene_source_state(request: Request):
        """Derived real-state snapshot (real-state plan v3 §5.1,
        contract §2.3): same service credential as bootstrap, whose
        scene-source:read scope now covers bootstrap+state. Auth
        failures share bootstrap's per-IP bucket + audit (in
        authenticate_service); successful pulls are counted hourly
        per credential, snapshot content never recorded. A Muse
        whose owner has not opted in reads as pure sim (§5.2)."""
        service = authenticate_service(request)
        snapshot = real_state.build_snapshot(store)
        real_state.record_pull(store, service["credential_id"])
        return snapshot

    def audit_scene_reject(request: Request, action: str, reason: str,
                           actor_id=None) -> None:
        """Audit one rejected member-signed scene-source call
        (opt-in/self-state): source + reason category only, never
        body content. Unauthenticated floods are bounded by the
        shared failure bucket -- past it the answer is 429 and the
        caller writes no audit row, mirroring authenticate_service."""
        store.execute(
            "INSERT INTO audit_log (actor_identity_id,"
            " target_identity_id, action, detail, created_at)"
            " VALUES (?, NULL, ?, ?, ?)",
            (actor_id, action,
             f"source={client_ip(request)} reason={reason}",
             time.time()))

    async def authenticate_scene_member(request: Request,
                                        action: str) -> dict:
        """Signature auth for the two member-facing scene-source
        endpoints, mapped onto the contract error shape. Bearer
        passes and service credentials are never accepted here:
        authenticate() judges a Bearer credential as a pass alone,
        so a service credential fails as an invalid pass and a
        valid pass as not-allowed; both surface as 401 unauthorized
        (contract §2.3 opt-in / §2.4 self-state). An authenticated
        signature of the wrong kind is judged by the caller (403
        for opt-in, 401 for self-state)."""
        try:
            return await authenticate(request)
        except ApiError as exc:
            if exc.status == 429:
                raise ApiError(
                    429, "rate_limited", headers=exc.headers,
                    error_code="rate_limited")
            if exc.status not in (401, 403):
                raise exc        # e.g. 413 oversize body, not an auth fail
            audit_scene_reject(request, action, "auth_failed")
            scene_error(401, "unauthorized")

    def scene_strict_body(request: Request, action: str, actor_id,
                          allowed_keys: set) -> dict:
        """JSON object body with exactly the allowed keys (plan
        §3.2 'body only {...}'): anything else is 422
        invalid_request and audited without the content."""
        try:
            payload = json.loads(request.state.body or b"{}")
        except (ValueError, UnicodeDecodeError):
            payload = None
        if not isinstance(payload, dict) \
                or set(payload) != allowed_keys:
            audit_scene_reject(request, action, "invalid_body",
                               actor_id)
            scene_error(422, "invalid_request")
        return payload

    @app.put("/scene-source/real-state-opt-in")
    async def scene_real_state_opt_in(request: Request):
        """Owner self-service opt-in for derived real-state
        disclosure (plan §5.2, contract §2.3): owner signature only,
        body exactly {"muse_identity_id", "enabled"} naming the
        target explicitly -- never inferred from member_id, so an
        owner with several Muses flips exactly the one named.
        The target must be an active Muse of the signing owner:
        admin enabling for someone else and another owner both get
        403 forbidden; a missing / non-Muse / deactivated target
        gets 404 muse_not_found. Default off; every flip is
        audited, rejects audit source + reason category only. The
        same opt-in gates self-state reports entering the
        snapshot."""
        identity = await authenticate_scene_member(
            request, "scene_opt_in_reject")
        if identity["kind"] != "owner":
            audit_scene_reject(request, "scene_opt_in_reject",
                               "wrong_kind", identity["id"])
            scene_error(403, "forbidden")
        payload = scene_strict_body(
            request, "scene_opt_in_reject", identity["id"],
            {"muse_identity_id", "enabled"})
        target_id = payload["muse_identity_id"]
        if not isinstance(target_id, str) \
                or not 0 < len(target_id) <= 128 \
                or not isinstance(payload["enabled"], bool):
            audit_scene_reject(request, "scene_opt_in_reject",
                               "invalid_body", identity["id"])
            scene_error(422, "invalid_request")
        muse = store.query_one(
            "SELECT i.id, i.member_id FROM identities i"
            " JOIN members m ON m.id = i.member_id AND m.active = 1"
            " WHERE i.id = ? AND i.kind = 'muse' AND i.active = 1",
            (target_id,))
        if muse is None:
            audit_scene_reject(request, "scene_opt_in_reject",
                               "muse_not_found", identity["id"])
            scene_error(404, "muse_not_found")
        if muse["member_id"] != identity["member_id"]:
            audit_scene_reject(request, "scene_opt_in_reject",
                               "not_own_muse", identity["id"])
            scene_error(403, "forbidden")
        real_state.set_opt_in(store, identity["id"], muse["id"],
                              payload["enabled"])
        return {"ok": True, "muse_identity_id": muse["id"],
                "enabled": payload["enabled"]}

    @app.post("/scene-source/self-state")
    async def scene_self_state(request: Request):
        """Owner-side self report (plan §3.2, contract §2.4): Muse
        signature only -- a Muse can only report itself, since the
        identity comes from the signature, never the body. Body is
        exactly {"state": enum, "ttl_s": 1..900}; only the enum and
        expiry are stored, expired reads idle. Reports from a Muse
        whose owner has not opted in are stored but never enter the
        snapshot (§5.2)."""
        identity = await authenticate_scene_member(
            request, "scene_self_state_reject")
        if identity["kind"] != "muse":
            audit_scene_reject(request, "scene_self_state_reject",
                               "wrong_kind", identity["id"])
            scene_error(401, "unauthorized")
        payload = scene_strict_body(
            request, "scene_self_state_reject", identity["id"],
            {"state", "ttl_s"})
        ttl_s = payload["ttl_s"]
        if payload["state"] not in real_state.SELF_STATES \
                or not isinstance(ttl_s, int) \
                or isinstance(ttl_s, bool) \
                or not 1 <= ttl_s <= real_state.SELF_STATE_TTL_MAX:
            audit_scene_reject(request, "scene_self_state_reject",
                               "invalid_body", identity["id"])
            scene_error(422, "invalid_request")
        real_state.set_self_state(store, identity["id"],
                                  payload["state"], ttl_s)
        return {"ok": True}

    def verify_forwarded_signature(payload: dict) -> dict:
        """Re-verify a member signature the scene service forwarded
        verbatim (contract §2.2): same canonical string as group-chat
        signed requests, ±120s window, nonce single-use for 10 min
        (shared nonce table, so a nonce spent here or in the group
        chat cannot be replayed in either). Read-only besides the
        nonce row: last_seen is not touched."""
        identity_id = payload.get("identity_id")
        method = payload.get("method")
        path = payload.get("path")
        body_sha256 = payload.get("body_sha256")
        timestamp = payload.get("timestamp")
        nonce = payload.get("nonce")
        signature_b64 = payload.get("signature")
        if not (isinstance(identity_id, str) and 0 < len(identity_id) <= 128
                and isinstance(method, str)
                and method.upper() in ("GET", "POST", "PUT", "DELETE",
                                       "PATCH")
                and isinstance(path, str) and path.startswith("/")
                and "?" not in path and len(path) <= 512
                and not any(ord(c) < 33 or ord(c) == 127 for c in path)
                and isinstance(body_sha256, str)
                and re.fullmatch(r"[0-9a-fA-F]{64}", body_sha256)
                and isinstance(timestamp, int)
                and not isinstance(timestamp, bool)
                and isinstance(nonce, str) and 0 < len(nonce) <= 128
                and isinstance(signature_b64, str) and signature_b64):
            scene_error(422, "invalid_request")
        # Only the frozen scene routes may be forwarded (contract
        # §2.2). Anything else -- in particular a genuine group-chat
        # signed request -- is rejected before the nonce is touched,
        # so this endpoint cannot burn group-chat nonces or serve as
        # a signature-validity oracle for other routes.
        if not _scene_route_allowed(method.upper(), path):
            scene_error(422, "invalid_request")
        now = time.time()
        if abs(now - timestamp) > SCENE_VERIFY_TIMESTAMP_WINDOW:
            scene_error(401, "unauthorized")
        row = store.query_one(
            "SELECT i.*, m.active AS member_active FROM identities i"
            " JOIN members m ON m.id = i.member_id WHERE i.id = ?",
            (identity_id,))
        if (row is None or not row["active"] or not row["member_active"]
                or row["kind"] not in ("owner", "muse")
                or not row["public_key"]):
            scene_error(401, "unauthorized")
        canonical = "\n".join([
            method.upper(), path, str(timestamp), nonce, body_sha256,
        ]).encode()
        try:
            signature = base64.b64decode(signature_b64, validate=True)
            VerifyKey(bytes(row["public_key"])).verify(canonical, signature)
        except (binascii.Error, ValueError, BadSignatureError):
            scene_error(401, "unauthorized")
        # Consume the nonce only after the signature checks out, so a
        # forged attempt cannot burn a legitimate nonce.
        with store.lock:
            conn = store.conn()
            conn.execute(
                "DELETE FROM nonces WHERE identity_id = ? AND nonce = ?"
                " AND expires_at < ?", (identity_id, nonce, now))
            try:
                conn.execute(
                    "INSERT INTO nonces (identity_id, nonce, expires_at)"
                    " VALUES (?, ?, ?)",
                    (identity_id, nonce, now + SCENE_VERIFY_NONCE_TTL))
            except sqlite3.IntegrityError:
                conn.rollback()
                scene_error(401, "unauthorized")
            conn.commit()
        return {"identity_id": row["id"],
                "is_admin": bool(row["is_admin"]
                                 and row["kind"] == "owner"),
                "active": True}

    def verify_forwarded_token(payload: dict) -> dict:
        """Verify a direct-session pass forwarded by the scene service
        (contract §2.2). The pass must carry the 'scene-read' scope;
        legacy passes without it fail closed with
        403 token_scope_missing. The plaintext is hashed for lookup
        and never stored or logged; last_used_at/last_seen untouched."""
        token = payload.get("token")
        if not isinstance(token, str) or not token:
            scene_error(422, "invalid_request")
        if not direct_session_enabled():
            scene_error(401, "unauthorized")
        row = store.query_one(
            "SELECT st.scope, st.expires_at, st.revoked_at,"
            " i.id, i.kind, i.is_admin, i.active,"
            " m.active AS member_active"
            " FROM session_tokens st"
            " JOIN identities i ON i.id = st.identity_id"
            " JOIN members m ON m.id = i.member_id"
            " WHERE st.token_hash = ?",
            (hashlib.sha256(token.encode()).hexdigest(),))
        now = time.time()
        if (row is None or row["revoked_at"] is not None
                or row["expires_at"] <= now
                or not row["active"] or not row["member_active"]
                or row["kind"] != "owner"):
            scene_error(401, "unauthorized")
        if SESSION_SCENE_SCOPE not in parse_scopes(row["scope"]):
            scene_error(403, "token_scope_missing")
        return {"identity_id": row["id"],
                "is_admin": bool(row["is_admin"]),
                "active": True}

    @app.post("/scene-source/verify")
    async def scene_source_verify(request: Request):
        """Verify a forwarded member signature or pass; returns only
        {identity_id, is_admin, active} (contract §2.2). The service
        credential is checked before the body is parsed."""
        authenticate_service(request)
        raw = await read_body_limited(request)
        try:
            payload = json.loads(raw or b"{}")
        except (ValueError, UnicodeDecodeError):
            scene_error(422, "invalid_request")
        if not isinstance(payload, dict):
            scene_error(422, "invalid_request")
        kind = payload.get("kind")
        if kind == "signature":
            return verify_forwarded_signature(payload)
        if kind == "token":
            return verify_forwarded_token(payload)
        scene_error(422, "invalid_request")

    # ---- admin deletion -------------------------------------------------
    def cleanup_files(file_ids) -> None:
        """Delete file rows/dirs no longer referenced by any message."""
        for fid in sorted({f for f in file_ids if f}):
            # Union reference check (plan v3 §2.2/§2.4): attachment
            # rows OR the messages.file_id mirror (legacy duplicates).
            ref = store.query_one(
                "SELECT (EXISTS (SELECT 1 FROM message_attachments"
                " WHERE file_id = ?)"
                " OR EXISTS (SELECT 1 FROM messages WHERE file_id = ?))"
                " AS c", (fid, fid))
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
        ph = ",".join("?" * len(found))
        file_ids = [r["file_id"] for r in rows] + [
            a["file_id"] for a in store.query(
                "SELECT file_id FROM message_attachments"
                f" WHERE message_id IN ({ph})", tuple(found))]
        with store.lock:
            conn = store.conn()
            conn.execute(
                f"DELETE FROM mentions WHERE message_id IN ({ph})",
                tuple(found))
            conn.execute(
                f"DELETE FROM message_attachments WHERE message_id IN ({ph})",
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
        file_ids = [r["file_id"] for r in rows] + [
            a["file_id"] for a in store.query(
                "SELECT ma.file_id FROM message_attachments ma"
                " JOIN messages m ON m.id = ma.message_id"
                " WHERE m.room_id = ?", (room_id,))]
        with store.lock:
            conn = store.conn()
            if msg_ids:
                ph = ",".join("?" * len(msg_ids))
                conn.execute(
                    f"DELETE FROM mentions WHERE message_id IN ({ph})",
                    tuple(msg_ids))
                conn.execute(
                    "DELETE FROM message_attachments"
                    f" WHERE message_id IN ({ph})", tuple(msg_ids))
            conn.execute("DELETE FROM messages WHERE room_id = ?", (room_id,))
            conn.execute("DELETE FROM personas WHERE room_id = ?", (room_id,))
            conn.execute(
                "DELETE FROM external_model_rooms WHERE room_id = ?",
                (room_id,))
            conn.execute(
                "DELETE FROM external_model_intervals WHERE room_id = ?",
                (room_id,))
            conn.execute(
                "DELETE FROM external_chains WHERE room_id = ?", (room_id,))
            conn.execute(
                "UPDATE external_model_tasks SET status='cancelled'"
                " WHERE room_id = ? AND status IN ('queued','running')",
                (room_id,))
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
        await authenticate(request, allow_token=True)
        return {"members": members_list(time.time())}

    # ---- bootstrap ------------------------------------------------------
    BOOTSTRAP_RECENT_LIMIT = 30

    @app.get("/bootstrap")
    async def bootstrap(request: Request):
        """One-shot first-screen payload: members + rooms + previews +
        latest messages per room, so clients pay one round trip instead
        of members/rooms/previews/messages in sequence."""
        identity = await authenticate(request, allow_token=True)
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
            **rules_state(identity["member_id"]),
            "external_models": visible_external_models(),
            "server_time": iso(now),
        }

    # ---- task ledger (plan task-reliability v3) ---------------------
    # Writes are signature-only; GET list/events are read-only and may
    # use a direct-session pass (plan §3). TASK_LEDGER defaults off:
    # writes 404 and scan/delivery stop, reads stay (plan §7/§9).
    def _task_body(request: Request) -> dict:
        try:
            body = json.loads(request.state.body or b"{}")
        except (ValueError, UnicodeDecodeError):
            raise ApiError(422, "invalid json body")
        if not isinstance(body, dict):
            raise ApiError(422, "body must be an object")
        return body

    def _ledger_write_gate():
        if not task_ledger.ledger_enabled():
            raise ApiError(404, "task ledger disabled")

    @app.post("/tasks", status_code=201)
    async def create_task_route(request: Request):
        identity = await authenticate(request)
        _ledger_write_gate()
        body = _task_body(request)
        try:
            with store.lock:
                conn = store.conn()
                result, _created = task_ledger.create_task(
                    conn, identity, body)
                conn.commit()
        except task_ledger.TaskError as exc:
            # Never leave partial writes in the shared connection
            # for a later unrelated commit to flush (blocker 4).
            store.conn().rollback()
            raise ApiError(exc.status, exc.detail)
        except Exception:
            store.conn().rollback()
            raise
        notify_new_message()
        return result

    @app.post("/tasks/{task_id}/transition")
    async def transition_task_route(request: Request, task_id: str):
        identity = await authenticate(request)
        _ledger_write_gate()
        body = _task_body(request)
        try:
            with store.lock:
                conn = store.conn()
                result, _changed = task_ledger.transition(
                    conn, identity, task_id, body)
                conn.commit()
        except task_ledger.TaskError as exc:
            store.conn().rollback()
            raise ApiError(exc.status, exc.detail)
        except Exception:
            store.conn().rollback()
            raise
        notify_new_message()
        return result

    @app.get("/tasks")
    async def list_tasks_route(request: Request, owner: str = "",
                               state: str = "", limit: int = 50,
                               cursor: str = "", room_id: str = ""):
        identity = await authenticate(request, allow_token=True)
        if identity["kind"] == "external_model":
            raise ApiError(403, "external identities cannot use tasks")
        limit = max(1, min(limit, 50))
        clauses, params = [], []
        if owner == "me":
            clauses.append("owner_id = ?")
            params.append(identity["id"])
        elif owner:
            clauses.append("owner_id = ?")
            params.append(owner)
        if state == "open":
            clauses.append("state IN ('proposed','active','reviewing',"
                           "'blocked')")
        elif state:
            clauses.append("state = ?")
            params.append(state)
        if room_id:
            clauses.append("room_id = ?")
            params.append(room_id)
        if cursor:
            clauses.append("id > ?")
            params.append(cursor)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        rows = store.query(
            f"SELECT * FROM tasks{where} ORDER BY id LIMIT ?",
            (*params, limit))
        tasks = []
        for r in rows:
            item = task_ledger.task_dict(r)
            item["blocked_reason"] = None
            if r["state"] == "blocked":
                ev = store.query_one(
                    "SELECT note FROM task_events WHERE task_id = ?"
                    " AND to_state = 'blocked' ORDER BY seq DESC LIMIT 1",
                    (r["id"],))
                item["blocked_reason"] = (
                    ev["note"] if ev and ev["note"]
                    else "已卡住，原因未填")
            tasks.append(item)
        return {"tasks": tasks,
                "ledger_enabled": task_ledger.ledger_enabled()}

    @app.get("/tasks/{task_id}/events")
    async def task_events_route(request: Request, task_id: str,
                                after_seq: int = 0, limit: int = 50):
        identity = await authenticate(request, allow_token=True)
        if identity["kind"] == "external_model":
            raise ApiError(403, "external identities cannot use tasks")
        limit = max(1, min(limit, 50))
        rows = store.query(
            "SELECT * FROM task_events WHERE task_id = ? AND seq > ?"
            " ORDER BY seq LIMIT ?", (task_id, after_seq, limit))
        return {"events": [{
            "event_id": r["event_id"], "seq": r["seq"], "kind": r["kind"],
            "from_state": r["from_state"], "to_state": r["to_state"],
            "step": r["step"], "actor_id": r["actor_id"],
            "note": r["note"], "at": iso(r["at"]),
        } for r in rows]}


    # ---- room decisions + diagnostics (plan lightweight v2) -------
    def _reject_external(identity):
        if identity["kind"] == "external_model":
            raise ApiError(403, "external identities cannot use this")

    def _decision_dict(r, now=None):
        now = time.time() if now is None else now
        expired = bool(r["expires_at"] and r["expires_at"] <= now)
        return {
            "id": r["id"], "room_id": r["room_id"], "text": r["text"],
            "source_type": r["source_type"],
            "source_msg_id": r["source_msg_id"],
            "created_by": r["created_by"],
            "created_at": iso(r["created_at"]),
            "expires_at": iso(r["expires_at"]),
            "status": r["status"], "expired": expired,
            "display_status": ("withdrawn" if r["status"] == "withdrawn"
                               else "expired" if expired else "active"),
            "withdrawn_by": r["withdrawn_by"],
            "withdrawn_at": iso(r["withdrawn_at"]),
            "updated_at": iso(r["updated_at"]), "version": r["version"],
        }

    def _decision_body(request):
        body = _task_body(request)
        text = body.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ApiError(422, "text required")
        if len(text) > 500:
            raise ApiError(422, "text over 500 chars, split it")
        # PUT is full-replace: omitting expires_at clears it (history
        # keeps the old value). UI must send current expires_at when
        # only editing text.
        expires = body.get("expires_at")
        if expires is not None and (isinstance(expires, bool)
                                    or not isinstance(expires, (int, float))):
            raise ApiError(422, "expires_at must be epoch seconds")
        return body, text.strip(), expires

    @app.get("/rooms/{room_id}/decisions")
    async def list_decisions(request: Request, room_id: str,
                             limit: int = 20, cursor: str = ""):
        identity = await authenticate(request, allow_token=True)
        _reject_external(identity)
        get_room(room_id)
        limit = max(1, min(limit, 20))
        clauses, params = ["room_id = ?"], [room_id]
        if cursor:
            # Composite cursor matching ORDER BY created_at DESC, id DESC
            # (id is random uuid hex, not time-ordered).
            try:
                cur_at, cur_id = cursor.rsplit(":", 1)
                cur_at = float(cur_at)
            except ValueError:
                raise ApiError(422, "bad cursor")
            clauses.append("(created_at < ? OR (created_at = ? AND id < ?))")
            params += [cur_at, cur_at, cur_id]
        rows = store.query(
            "SELECT * FROM room_decisions WHERE "
            + " AND ".join(clauses)
            + " ORDER BY created_at DESC, id DESC LIMIT ?",
            (*params, limit))
        next_cursor = None
        if len(rows) == limit:
            last = rows[-1]
            next_cursor = f"{last['created_at']!r}:{last['id']}"
        return {"decisions": [_decision_dict(r) for r in rows],
                "next_cursor": next_cursor}

    @app.post("/rooms/{room_id}/decisions", status_code=201)
    async def create_decision(request: Request, room_id: str):
        identity = await authenticate(request)  # signature only
        _reject_external(identity)
        get_room(room_id)
        body, text, expires = _decision_body(request)
        source_type = body.get("source_type")
        source_msg_id = body.get("source_msg_id")
        if source_type not in ("message", "manual"):
            raise ApiError(422, "source_type required: message|manual")
        if source_type == "manual" and source_msg_id is not None:
            raise ApiError(422, "manual source takes no source_msg_id")
        if source_type == "message":
            if isinstance(source_msg_id, bool) or not isinstance(source_msg_id, int):
                raise ApiError(422, "source_msg_id required")
            msg = store.query_one(
                "SELECT room_id FROM messages WHERE id = ?",
                (source_msg_id,))
            if msg is None or msg["room_id"] != room_id:
                raise ApiError(422, "source message not in this room")
        now = time.time()
        did = new_id()
        with store.lock:
            conn = store.conn()
            conn.execute(
                "INSERT INTO room_decisions (id, room_id, text,"
                " source_type, source_msg_id, created_by, created_at,"
                " expires_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (did, room_id, text, source_type, source_msg_id,
                 identity["member_id"], now, expires, now))
            conn.commit()
        row = store.query_one(
            "SELECT * FROM room_decisions WHERE id = ?", (did,))
        return {"decision": _decision_dict(row, now)}

    def _decision_write(identity, decision_id, body, apply_sql, params, now):
        """Re-read + permission + withdrawn-terminal + version check and
        history snapshot all inside store.lock; UPDATE carries version
        and status conditions, rowcount 0 => 409 (no silent overwrite)."""
        with store.lock:
            conn = store.conn()
            row = conn.execute(
                "SELECT * FROM room_decisions WHERE id = ?",
                (decision_id,)).fetchone()
            if row is None:
                raise ApiError(404, "decision not found")
            if not (identity["member_id"] == row["created_by"]
                    or (identity["is_admin"] and identity["kind"] == "owner")):
                raise ApiError(403, "only creator member or admin may edit")
            if row["status"] == "withdrawn":
                raise ApiError(409, "decision already withdrawn")
            if body.get("version") != row["version"]:
                raise ApiError(409, "version conflict, refresh first")
            conn.execute(
                "INSERT INTO room_decision_history (decision_id,"
                " old_text, old_expires_at, edited_by, edited_at)"
                " VALUES (?,?,?,?,?)",
                (decision_id, row["text"], row["expires_at"],
                 identity["member_id"], now))
            cur = conn.execute(
                apply_sql + " WHERE id = ? AND version = ?"
                " AND status != 'withdrawn'",
                (*params, decision_id, row["version"]))
            if cur.rowcount == 0:
                conn.rollback()
                raise ApiError(409, "version conflict, refresh first")
            conn.commit()
        return store.query_one(
            "SELECT * FROM room_decisions WHERE id = ?", (decision_id,))

    @app.put("/decisions/{decision_id}")
    async def update_decision(request: Request, decision_id: str):
        identity = await authenticate(request)
        _reject_external(identity)
        body, text, expires = _decision_body(request)
        now = time.time()
        row = _decision_write(
            identity, decision_id, body,
            "UPDATE room_decisions SET text = ?, expires_at = ?,"
            " updated_at = ?, version = version + 1",
            (text, expires, now), now)
        return {"decision": _decision_dict(row, now)}

    @app.post("/decisions/{decision_id}/withdraw")
    async def withdraw_decision(request: Request, decision_id: str):
        identity = await authenticate(request)
        _reject_external(identity)
        body = _task_body(request)
        now = time.time()
        row = _decision_write(
            identity, decision_id, body,
            "UPDATE room_decisions SET status = 'withdrawn',"
            " withdrawn_by = ?, withdrawn_at = ?, updated_at = ?,"
            " version = version + 1",
            (identity["member_id"], now, now), now)
        return {"decision": _decision_dict(row, now)}

    @app.get("/decisions/{decision_id}/history")
    async def decision_history(request: Request, decision_id: str):
        identity = await authenticate(request, allow_token=True)
        _reject_external(identity)
        if store.query_one("SELECT id FROM room_decisions WHERE id = ?",
                           (decision_id,)) is None:
            raise ApiError(404, "decision not found")
        rows = store.query(
            "SELECT * FROM room_decision_history WHERE decision_id = ?"
            " ORDER BY id", (decision_id,))
        return {"history": [{
            "old_text": r["old_text"],
            "old_expires_at": iso(r["old_expires_at"]),
            "edited_by": r["edited_by"], "edited_at": iso(r["edited_at"]),
        } for r in rows]}

    @app.get("/diagnostics")
    async def diagnostics(request: Request, error_code: str = "",
                          task_id: str = ""):
        """Whitelist-only diagnostic data (plan lightweight v2 §3):
        versions, ledger switch, recent event type+time only.
        audit_log detail/actor never leave the server; 7-day window
        is read-time filtering, nothing is deleted."""
        identity = await authenticate(request, allow_token=True)
        _reject_external(identity)
        since = time.time() - 7 * 24 * 3600
        events = []
        if task_id:
            rows = store.query(
                "SELECT kind, to_state, at FROM task_events"
                " WHERE task_id = ? AND at >= ? ORDER BY at DESC"
                " LIMIT 20", (task_id, since))
            events = [{"type": r["kind"], "status": r["to_state"],
                       "at": iso(r["at"])} for r in rows]
        else:
            if error_code:
                rows = store.query(
                    "SELECT action, created_at FROM audit_log"
                    " WHERE created_at >= ? AND action LIKE ?"
                    " ORDER BY created_at DESC LIMIT 20",
                    (since, f"%{error_code}%"))
            else:
                rows = store.query(
                    "SELECT action, created_at FROM audit_log"
                    " WHERE created_at >= ? ORDER BY created_at DESC"
                    " LIMIT 20", (since,))
            events = [{"type": r["action"], "status": None,
                       "at": iso(r["created_at"])} for r in rows]
        return {
            "software_version": os.environ.get(
                "GROUP_CHAT_VERSION", SOFTWARE_VERSION),
            # Bundle is admin-signed/distributed separately; backend
            # only knows it if deployment sets BUNDLE_VERSION.
            "bundle_version": os.environ.get("BUNDLE_VERSION"),
            "rules_version": get_rules_version(store),
            "ledger_enabled": task_ledger.ledger_enabled(),
            "events": events,
        }

    def run_task_scan(now=None):
        """Deterministic scan; also exposed for tests/ops."""
        with store.lock:
            conn = store.conn()
            events = task_ledger.scan_due(conn, now=now)
            conn.commit()
        if events:
            notify_new_message()
        return events

    app.state.task_scan = run_task_scan

    @app.get("/me/settings")
    async def get_my_settings(request: Request):
        identity = await authenticate(request, allow_token=True)
        return {"settings": member_settings(identity["member_id"])}

    @app.put("/me/settings")
    async def put_my_settings(request: Request):
        identity = await authenticate(request, allow_token=True)
        body = parse_body(request, SettingsBody)
        return {"settings": update_member_settings(
            identity, body.model_dump(exclude_none=True))}

    # ---- local archive sync -------------------------------------------
    @app.put("/me/rules-acceptance")
    async def put_rules_acceptance(request: Request):
        # The owner (not their Muse) accepts the current rules
        # version; accepting a stale/future version is rejected so
        # the record always means "accepted what is in force".
        identity = await authenticate(request)
        if identity["kind"] != "owner":
            raise ApiError(403, "only the owner can accept the rules")
        body = parse_body(request, RulesAcceptanceBody)
        current = get_rules_version(store)
        if body.version != current:
            raise ApiError(
                422, f"current rules version is {current},"
                " accept that version")
        store.execute(
            "UPDATE members SET rules_accepted_version = ? WHERE id = ?",
            (body.version, identity["member_id"]))
        return rules_state(identity["member_id"])

    @app.put("/admin/rules-version")
    async def put_rules_version(request: Request):
        # Bump, roll back, or disable (0) admin direct-exec group-wide;
        # takes effect on each member's next wake (plan v3 §7).
        identity = await authenticate(request)
        require_admin(identity)
        body = parse_body(request, RulesVersionBody)
        previous = get_rules_version(store)
        set_rules_version(store, body.version)
        store.execute(
            "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
            " action, detail, created_at)"
            " VALUES (?, NULL, 'rules_version', ?, ?)",
            (identity["id"], f"{previous} -> {body.version}", time.time()),
        )
        return {"rules_version": body.version,
                "previous_rules_version": previous}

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
        # file meta for attachment archiving (all attachments + mirror)
        file_ids = {r["file_id"] for r in rows if r["file_id"]}
        if rows:
            ph0 = ",".join("?" * len(rows))
            file_ids |= {a["file_id"] for a in store.query(
                "SELECT file_id FROM message_attachments"
                f" WHERE message_id IN ({ph0})",
                tuple(r["id"] for r in rows))}
        file_ids = sorted(file_ids)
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
        with store.lock:
            conn = store.conn()
            check_name_free(conn, body.owner_name.strip())
            check_name_free(conn, body.muse_name.strip())
        accepted = body.rules_accepted_version
        if accepted is not None and accepted != get_rules_version(store):
            raise ApiError(
                422, "rules_accepted_version must be the current"
                " rules version")
        result = create_member(
            store, body.owner_name, decode_public_key(body.owner_public_key),
            body.muse_name, decode_public_key(body.muse_public_key),
            rules_accepted_version=accepted,
        )
        return {**result, **rules_state(result["member_id"])}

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
            # Removing a member also revokes all their direct-session
            # passes in the same transaction (plan §2.2): the active
            # checks already fail closed, this is the explicit,
            # audited belt-and-braces revocation.
            member_identity_ids = [r["id"] for r in conn.execute(
                "SELECT id FROM identities WHERE member_id = ?",
                (member_id,)).fetchall()]
            revoke_sessions_conn(conn, identity["id"],
                                 member_identity_ids, "member_removed")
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
            check_name_free(conn, name, exclude_identity=identity_id,
                            allow_identity=identity_id)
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
        with store.lock:
            check_name_free(store.conn(), nickname,
                            exclude_persona=(room_id, muse_identity_id),
                            allow_identity=muse_identity_id)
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
        await authenticate(request, allow_token=True)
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
        identity = await authenticate(request, allow_token=True)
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
        await authenticate(request, allow_token=True)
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
        identity = await authenticate(request, allow_token=True)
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
        identity = await authenticate(request, allow_token=True)
        get_room(room_id)
        body = parse_body(request, SendMessage)
        # Attachment list rules (plan v3 §3 rules 1-2).
        if body.file_ids is None:
            file_ids = [body.file_id] if body.file_id else []
        else:
            file_ids = list(body.file_ids)
            if file_ids:
                if body.file_id is not None and body.file_id != file_ids[0]:
                    raise ApiError(422, "file_id must equal file_ids[0]")
            elif body.file_id:
                raise ApiError(422, "file_id set but file_ids is empty")
        if len(file_ids) > MAX_ATTACHMENTS:
            raise ApiError(422, f"at most {MAX_ATTACHMENTS} attachments")
        if len(set(file_ids)) != len(file_ids):
            raise ApiError(422, "duplicate file_id in file_ids")
        if not body.text.strip() and not file_ids:
            raise ApiError(422, "message needs text or a file")
        # Idempotency before conflict checks (plan v3 §3 rule 5):
        # a lost-response retry returns the stored message as-is.
        existing = store.query_one(
            "SELECT * FROM messages"
            " WHERE sender_id = ? AND client_msg_id = ?",
            (identity["id"], body.client_msg_id))
        if existing is not None:
            return JSONResponse(message_dict(existing), status_code=200)
        if body.reply_to is not None:
            parent = store.query_one(
                "SELECT id FROM messages WHERE id = ? AND room_id = ?",
                (body.reply_to, room_id),
            )
            if parent is None:
                raise ApiError(422, "reply_to not in this room")
        mention_ids = list(dict.fromkeys(body.mentions))
        filtered_mentions = []
        for mid in mention_ids:
            target = store.query_one(
                "SELECT id, kind FROM identities WHERE id = ? AND active = 1",
                (mid,))
            if target is None:
                raise ApiError(422, f"unknown mention identity: {mid}")
            if target["kind"] == "system":
                continue  # system identity is never mentionable
            if target["kind"] == "external_model":
                # Server-side gate: room must have the model enabled.
                ok = store.query_one(
                    "SELECT 1 AS ok FROM external_models em"
                    " JOIN external_model_rooms emr ON emr.model_id = em.id"
                    " WHERE em.id = ? AND emr.room_id = ?"
                    " AND em.enabled = 1 AND em.deleted = 0"
                    " AND emr.enabled = 1", (mid, room_id))
                if ok is None:
                    continue
            filtered_mentions.append(mid)
        mention_ids = filtered_mentions
        if not mention_ids:
            # Text fallback (wake-miss fix plan §3): senders that
            # forget the mentions field still wake whoever they
            # @-ed in the body. Explicit mentions are never merged
            # with body parsing.
            mention_ids = fallback_text_mentions(
                room_id, identity["id"], body.text)
        # Usage snapshot: Muse senders only, captured at send time.
        usage = body.usage if identity["kind"] == "muse" else None
        now = time.time()
        # Validation + write in one locked transaction (plan v3 §3
        # rules 3-4, 6): every attachment must exist, belong to the
        # sender, be complete and unreferenced; UNIQUE(file_id) is
        # the final arbiter, a conflict rolls the whole message back.
        with store.lock:
            conn = store.conn()
            existing = conn.execute(
                "SELECT * FROM messages"
                " WHERE sender_id = ? AND client_msg_id = ?",
                (identity["id"], body.client_msg_id)).fetchone()
            if existing is not None:
                message_id = None
            else:
                for fid in file_ids:
                    f = conn.execute(
                        "SELECT uploader_id, status FROM files WHERE id = ?",
                        (fid,)).fetchone()
                    if f is None or f["status"] != "complete":
                        raise ApiError(
                            422, "file not found or upload incomplete")
                    if f["uploader_id"] != identity["id"]:
                        raise ApiError(
                            422, "attachment was uploaded by someone else")
                    ref = conn.execute(
                        "SELECT (EXISTS (SELECT 1 FROM message_attachments"
                        " WHERE file_id = ?)"
                        " OR EXISTS (SELECT 1 FROM messages"
                        " WHERE file_id = ?)) AS c", (fid, fid)).fetchone()
                    if ref["c"]:
                        raise ApiError(
                            422, "attachment already used by a message")
                try:
                    cur = conn.execute(
                        "INSERT INTO messages (room_id, sender_id,"
                        " client_msg_id, text, reply_to, file_id,"
                        " usage_used_percent, usage_extra_percent,"
                        " usage_captured_at, sender_kind_snapshot,"
                        " sender_name_snapshot, created_at)"
                        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (room_id, identity["id"], body.client_msg_id,
                         body.text, body.reply_to,
                         file_ids[0] if file_ids else None,
                         usage.used_percent if usage else None,
                         usage.extra_percent if usage else None,
                         now if usage else None, identity["kind"],
                         identity["display_name"], now),
                    )
                    message_id = cur.lastrowid
                    conn.executemany(
                        "INSERT INTO message_attachments"
                        " (message_id, file_id, position) VALUES (?, ?, ?)",
                        [(message_id, fid, pos)
                         for pos, fid in enumerate(file_ids)],
                    )
                    if usage:
                        conn.execute(
                            "UPDATE members SET usage_status = ? WHERE id = ?",
                            (json.dumps({**usage.model_dump(),
                                         "reported_at": iso(now)}),
                             identity["member_id"]))
                    conn.executemany(
                        "INSERT INTO mentions (message_id, identity_id)"
                        " VALUES (?, ?)",
                        [(message_id, mid) for mid in mention_ids],
                    )
                    conn.commit()
                except sqlite3.IntegrityError:
                    conn.rollback()
                    # Concurrent same client_msg_id winner: return it.
                    existing = conn.execute(
                        "SELECT * FROM messages"
                        " WHERE sender_id = ? AND client_msg_id = ?",
                        (identity["id"], body.client_msg_id)).fetchone()
                    if existing is None:
                        raise ApiError(
                            422, "attachment already used by a message")
                    message_id = None
        if existing is not None:
            return JSONResponse(message_dict(existing), status_code=200)
        notify_new_message()
        process_external_mentions(identity, room_id, message_id, body.text,
                                  mention_ids)
        row = store.query_one("SELECT * FROM messages WHERE id = ?", (message_id,))
        return message_dict(row)

    @app.get("/rooms/{room_id}/messages")
    async def list_messages(request: Request, room_id: str,
                            after_id: int = 0, limit: int = 50,
                            before_id: int = 0, latest: int = 0):
        await authenticate(request, allow_token=True)
        get_room(room_id)
        limit = max(1, min(limit, 200))
        if before_id:
            rows = store.query(
                "SELECT * FROM messages WHERE room_id = ? AND id < ?"
                " ORDER BY id DESC LIMIT ?",
                (room_id, before_id, limit),
            )[::-1]
        elif latest:
            rows = store.query(
                "SELECT * FROM messages WHERE room_id = ?"
                " ORDER BY id DESC LIMIT ?",
                (room_id, limit),
            )[::-1]
        else:
            rows = store.query(
                "SELECT * FROM messages WHERE room_id = ? AND id > ?"
                " ORDER BY id ASC LIMIT ?",
                (room_id, after_id, limit),
            )
        return {"messages": message_dicts(rows)}

    # ---- long polling ---------------------------------------------------
    @app.get("/events")
    async def events(request: Request, after_id: int = 0,
                     timeout: float = 20.0, scope: str = "mentions",
                     task_after_id: int = 0):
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

        def fetch_task_events():
            # Task-ledger delivery (plan §5.3): only relevant events,
            # global event_id cursor. Scan first so due redeliveries /
            # escalations land even if the minute loop has not run.
            run_task_scan()
            with store.lock:
                return task_ledger.delivery_events(
                    store.conn(), identity["id"], task_after_id)

        while True:
            # Register before fetching so a message landing mid-fetch
            # still wakes us instead of being missed until timeout.
            fut = asyncio.get_running_loop().create_future()
            waiters.add(fut)
            try:
                rows, next_after = fetch()
                task_events, next_task_after = fetch_task_events()
                if rows or task_events:
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                try:
                    await asyncio.wait_for(fut, timeout=remaining)
                except asyncio.TimeoutError:
                    rows, next_after = fetch()
                    task_events, next_task_after = fetch_task_events()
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
            "task_events": task_events,
            "next_task_after_id": next_task_after,
            "settings": member_settings(identity["member_id"]),
            **rules_state(identity["member_id"]),
        }

    # ---- external models -------------------------------------------------
    # Admin-configured OpenAI-compatible models with no owner. Only an
    # @ mention in a room where the model is enabled triggers a call;
    # the server calls the provider and posts as the model identity.
    # See GitHub Issue #1 (方案 v4) for the agreed rules.
    ext_tasks_running: set = set()

    def ext_audit(conn, actor_id, model_id, action, detail):
        conn.execute(
            "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
            " action, detail, created_at) VALUES (?, ?, ?, ?, ?)",
            (actor_id, model_id, action, detail, time.time()))

    def insert_system_message(conn, room_id, text, client_msg_id,
                              mentions=(), reply_to=None):
        cur = conn.execute(
            "INSERT INTO messages (room_id, sender_id, client_msg_id, text,"
            " reply_to, sender_kind_snapshot, sender_name_snapshot,"
            " created_at) VALUES (?, 'system', ?, ?, ?, 'system', '系统', ?)"
            " ON CONFLICT (sender_id, client_msg_id) DO NOTHING",
            (room_id, client_msg_id, text, reply_to, time.time()))
        if cur.rowcount == 0:
            row = conn.execute(
                "SELECT id FROM messages WHERE sender_id='system'"
                " AND client_msg_id = ?", (client_msg_id,)).fetchone()
            return row["id"], False
        mid = cur.lastrowid
        conn.executemany(
            "INSERT OR IGNORE INTO mentions (message_id, identity_id)"
            " VALUES (?, ?)", [(mid, m) for m in mentions])
        return mid, True

    def all_mention_names(conn, exclude_identity=None, exclude_persona=None):
        """normalized name -> [identity ids] across every mentionable name:
        owner/Muse display names, all room nicknames, external model
        display names (incl. deleted tombstones, whose names stay taken),
        plus reserved system names."""
        names: dict[str, list[str]] = {}
        for r in conn.execute(
                "SELECT i.id, i.display_name FROM identities i"
                " LEFT JOIN members m ON m.id = i.member_id"
                " WHERE i.kind IN ('owner','muse','external_model')"
                " AND (i.kind = 'external_model'"
                "      OR (i.active = 1 AND m.active = 1))"):
            if r["id"] == exclude_identity:
                continue
            names.setdefault(ext.normalize_name(r["display_name"]),
                             []).append(r["id"])
        for p in conn.execute(
                "SELECT room_id, muse_identity_id, nickname FROM personas"):
            if exclude_persona and (p["room_id"], p["muse_identity_id"]) == exclude_persona:
                continue
            names.setdefault(ext.normalize_name(p["nickname"]),
                             []).append(p["muse_identity_id"])
        for reserved in ext.RESERVED_NAMES:
            names.setdefault(reserved, []).append(ext.SYSTEM_ID)
        return names

    def check_name_free(conn, name, exclude_identity=None,
                        exclude_persona=None, allow_identity=None):
        clash = all_mention_names(conn, exclude_identity, exclude_persona)
        ids = clash.get(ext.normalize_name(name), [])
        if any(i != allow_identity for i in ids):
            raise ApiError(409, f"名字「{name}」与已有成员/昵称/外部模型重名")

    def room_name_map(conn, room_id, include_external=True):
        """Mention name set for one room: member display names + this
        room's nicknames + enabled external models' display names.
        include_external=False drops external models (and system is
        never in the map) for the send-message text fallback, where
        a body @ must not trigger a paid external-model call."""
        names: dict[str, list[str]] = {}
        for r in conn.execute(
                "SELECT i.id, i.display_name FROM identities i"
                " JOIN members m ON m.id = i.member_id"
                " WHERE i.active = 1 AND m.active = 1"):
            names.setdefault(ext.normalize_name(r["display_name"]),
                             []).append(r["id"])
        for p in conn.execute(
                "SELECT muse_identity_id, nickname FROM personas"
                " WHERE room_id = ?", (room_id,)):
            names.setdefault(ext.normalize_name(p["nickname"]),
                             []).append(p["muse_identity_id"])
        if include_external:
            for r in conn.execute(
                    "SELECT i.id, i.display_name FROM identities i"
                    " JOIN external_models em ON em.id = i.id"
                    " JOIN external_model_rooms emr ON emr.model_id = i.id"
                    " WHERE emr.room_id = ? AND emr.enabled = 1"
                    " AND em.enabled = 1 AND em.deleted = 0", (room_id,)):
                names.setdefault(ext.normalize_name(r["display_name"]),
                                 []).append(r["id"])
        return names

    def fallback_text_mentions(room_id, sender_id, text):
        """Body-@ fallback when a message carries no explicit
        mentions (wake-miss fix plan §3). Reuses the external-model
        reply parser: longest-name match, ambiguous names skipped,
        code/quote/escaped-@ regions never trigger. Humans are
        included (owner reminder stays behind its existing switch);
        external models and the sender themself are not. A body
        saying 无需回复/不用回复 opts out entirely, preserving the
        existing no-reply convention."""
        if "无需回复" in text or "不用回复" in text:
            return []
        with store.lock:
            name_map = room_name_map(store.conn(), room_id,
                                     include_external=False)
        # Same identity can enter one name twice (display name ==
        # room nickname); dedupe per name so it is not mistaken for
        # an ambiguous duplicate and skipped.
        name_map = {name: list(dict.fromkeys(ids))
                    for name, ids in name_map.items()}
        found = ext.parse_mentions(text, name_map)
        mention_ids = [mid for mid in dict.fromkeys(found)
                       if mid != sender_id]
        return mention_ids[:32]

    def ext_model_row(conn, model_id):
        return conn.execute(
            "SELECT em.*, i.display_name FROM external_models em"
            " JOIN identities i ON i.id = em.id WHERE em.id = ?",
            (model_id,)).fetchone()

    def ext_model_dict(conn, row, admin=False):
        rooms = {}
        for r in conn.execute(
                "SELECT * FROM external_model_rooms WHERE model_id = ?",
                (row["id"],)):
            rooms[r["room_id"]] = {
                "enabled": bool(r["enabled"]), "persona": r["persona"],
                "context_scope": r["context_scope"]}
        d = {
            "id": row["id"], "kind": "external_model",
            "display_name": row["display_name"],
            # Read-only selection data for members/Muses (plan v2 §3):
            # real model name + admin-written description. Never
            # base_url/endpoint/Key here.
            "model_name": row["model_name"],
            "description": row["description"] or "",
            "enabled": bool(row["enabled"]), "deleted": bool(row["deleted"]),
            "rooms": rooms,
        }
        if admin:
            d.update({
                "base_url": row["base_url"], "endpoint": row["endpoint"],
                "model_name": row["model_name"],
                "api_key_configured": row["api_key_cipher"] is not None,
                "temperature": row["temperature"],
                "max_input_tokens": row["max_input_tokens"],
                "reserved_output_tokens": row["reserved_output_tokens"],
                "max_tokens_param": row["max_tokens_param"],
                "timeout_seconds": row["timeout_seconds"],
                "global_concurrency": row["global_concurrency"],
                "hourly_limit": row["hourly_limit"],
                "daily_limit": row["daily_limit"],
                "daily_token_budget": row["daily_token_budget"],
                "config_version": row["config_version"],
            })
        return d

    def visible_external_models():
        with store.lock:
            conn = store.conn()
            rows = conn.execute(
                "SELECT em.*, i.display_name FROM external_models em"
                " JOIN identities i ON i.id = em.id"
                " WHERE em.enabled = 1 AND em.deleted = 0").fetchall()
            out = []
            for row in rows:
                d = ext_model_dict(conn, row)
                d["room_ids"] = [rid for rid, cfg in d["rooms"].items()
                                 if cfg["enabled"]]
                if d["room_ids"]:
                    out.append(d)
            return out

    def scope_label(scope):
        return "全部历史" if scope == "all" else "仅开启期间"

    def model_host(row):
        return urlsplit(row["endpoint"]).hostname or ""

    def cancel_ext_tasks(conn, model_id, room_id=None, notify_text=None):
        """Cancel queued tasks and flag running ones (their result is
        discarded on completion). Optionally post one system notice per
        affected room. Caller holds the lock; returns affected rooms."""
        q = ("SELECT id, room_id, trigger_msg_id FROM external_model_tasks"
             " WHERE model_id = ? AND status IN ('queued','running')")
        params = [model_id]
        if room_id:
            q += " AND room_id = ?"
            params.append(room_id)
        tasks = conn.execute(q, params).fetchall()
        rooms = {}
        for t in tasks:
            conn.execute(
                "UPDATE external_model_tasks SET status='cancelled',"
                " finished_at = ?, snapshot='{}' WHERE id = ?",
                (time.time(), t["id"]))
            rooms.setdefault(t["room_id"], t["trigger_msg_id"])
        if notify_text:
            for rid, trig in rooms.items():
                insert_system_message(
                    conn, rid, notify_text,
                    f"ext-cancel-{model_id}-{trig}-{int(time.time()*1000)}",
                    reply_to=trig)
        return rooms

    @app.get("/admin/external-models")
    async def list_external_models(request: Request):
        identity = await authenticate(request)
        require_admin(identity)
        with store.lock:
            conn = store.conn()
            rows = conn.execute(
                "SELECT em.*, i.display_name FROM external_models em"
                " JOIN identities i ON i.id = em.id"
                " WHERE em.deleted = 0 ORDER BY em.created_at").fetchall()
            return {"external_models": [ext_model_dict(conn, r, admin=True)
                                        for r in rows]}

    # Probe rate limit (plan v2 §1.2): per admin <=10/min, <=2
    # concurrent, so probe cannot be used as a public https scanner.
    probe_hits: dict = defaultdict(deque)
    probe_inflight: dict = defaultdict(int)

    def probe_audit(actor_id, model_id, host, outcome):
        with store.lock:
            conn = store.conn()
            ext_audit(conn, actor_id, model_id, "external_model_probe",
                      f"host={host} {outcome}")
            conn.commit()

    @app.post("/admin/external-models/probe-models")
    async def probe_external_models(request: Request):
        # Admin + signature only (authenticate defaults signature;
        # a direct-session pass here is 403 token_not_allowed).
        identity = await authenticate(request)
        require_admin(identity)
        body = parse_body(request, ProbeModelsBody)
        api_key = (body.api_key or "").strip()
        if api_key and body.model_id:
            raise ApiError(422, "api_key 与 model_id 不能同时提供")
        try:
            endpoint, host = ext.models_endpoint(body.base_url)
        except ext.ExternalError as e:
            raise ApiError(422, str(e))
        if body.model_id:
            with store.lock:
                row = ext_model_row(store.conn(), body.model_id)
            if row is None or row["deleted"]:
                raise ApiError(404, "external model not found")
            if row["api_key_cipher"] is not None:
                try:
                    api_key = ext.decrypt_api_key(
                        app.state.external_master_key,
                        row["api_key_cipher"], row["api_key_nonce"])
                except Exception:
                    raise ApiError(500, "已存 Key 解密失败")
        now = time.monotonic()
        hits = probe_hits[identity["id"]]
        while hits and hits[0] <= now - 60:
            hits.popleft()
        if len(hits) >= 10 or probe_inflight[identity["id"]] >= 2:
            probe_audit(identity["id"], body.model_id, host,
                        "result=rate_limited")
            raise ApiError(429, "拉取太频繁，稍后再试或手动填写模型名")
        hits.append(now)
        probe_inflight[identity["id"]] += 1
        deadline = now + 15.0
        try:
            resolver = app.state.external_resolver
            try:
                ips = await asyncio.to_thread(
                    ext.resolve_public_ips, host, resolver)
            except ext.ExternalError as e:
                probe_audit(identity["id"], body.model_id, host,
                            f"result={e.kind}")
                raise ApiError(422 if e.kind == "blocked" else 502,
                               f"{e}，可手动填写模型名")
            headers = {"Accept": "application/json"}
            if api_key:
                headers["Authorization"] = f"Bearer {api_key}"
            remaining = max(0.001, deadline - time.monotonic())
            probe_transport = app.state.external_probe_transport
            try:
                if probe_transport is not None:
                    status, _hdrs, data = await asyncio.to_thread(
                        probe_transport, endpoint, ips[0], headers,
                        remaining)
                else:
                    status, _hdrs, data = await asyncio.to_thread(
                        ext.pinned_https_request, "GET", endpoint,
                        ips[0], headers, None, remaining,
                        connect_timeout=min(10.0, remaining))
            except ext.ExternalError as e:
                probe_audit(identity["id"], body.model_id, host,
                            f"result={e.kind}")
                raise ApiError(502, f"{e}，可手动填写模型名")
            if 300 <= status < 400:
                probe_audit(identity["id"], body.model_id, host,
                            f"result=redirect status={status}")
                raise ApiError(502, "上游返回重定向，已拒绝跟随，"
                                    "可手动填写模型名")
            if status in (401, 403):
                probe_audit(identity["id"], body.model_id, host,
                            f"result=auth status={status}")
                raise ApiError(502, f"上游返回 {status}，Key 可能不对，"
                                    "可手动填写模型名")
            if status != 200:
                probe_audit(identity["id"], body.model_id, host,
                            f"result=upstream status={status}")
                raise ApiError(502, f"上游返回 {status}，"
                                    "可手动填写模型名")
            try:
                models, truncated = ext.parse_model_list(data)
            except ext.ExternalError as e:
                probe_audit(identity["id"], body.model_id, host,
                            "result=parse")
                raise ApiError(502, str(e))
            probe_audit(identity["id"], body.model_id, host,
                        f"result=ok count={len(models)}")
            return {"models": models, "truncated": truncated}
        finally:
            probe_inflight[identity["id"]] -= 1

    def validate_ext_fields(body: ExternalModelBody, partial=False):
        if body.max_tokens_param not in ("max_tokens", "max_completion_tokens"):
            raise ApiError(422, "max_tokens_param 不合法")
        if body.temperature is not None and not (0 <= body.temperature <= 2):
            raise ApiError(422, "temperature 须在 0-2")
        if not (256 <= body.reserved_output_tokens <= 8192):
            raise ApiError(422, "预留输出须在 256-8192")
        if not (10 <= body.timeout_seconds <= 180):
            raise ApiError(422, "超时须在 10-180 秒")
        if body.max_input_tokens < 1024:
            raise ApiError(422, "最大输入 token 太小")

    @app.post("/admin/external-models", status_code=201)
    async def create_external_model(request: Request):
        identity = await authenticate(request)
        require_admin(identity)
        body = parse_body(request, ExternalModelBody)
        validate_ext_fields(body)
        try:
            name = ext.validate_model_display_name(body.display_name)
            endpoint, _host = ext.normalize_endpoint(body.base_url)
        except ext.ExternalError as e:
            raise ApiError(422, str(e))
        if not body.model_name.strip():
            raise ApiError(422, "模型名不能为空")
        master = app.state.external_master_key
        cipher = nonce = None
        if body.api_key:
            cipher, nonce = ext.encrypt_api_key(master, body.api_key)
        model_id = new_id()
        now = time.time()
        with store.lock:
            conn = store.conn()
            check_name_free(conn, name)
            conn.execute(
                "INSERT INTO identities (id, member_id, kind, display_name,"
                " public_key, is_admin, active, created_at)"
                " VALUES (?, NULL, 'external_model', ?, NULL, 0, 1, ?)",
                (model_id, name, now))
            conn.execute(
                "INSERT INTO external_models (id, base_url, endpoint,"
                " model_name, description, api_key_cipher,"
                " api_key_nonce, enabled,"
                " temperature, max_input_tokens, reserved_output_tokens,"
                " max_tokens_param, timeout_seconds, global_concurrency,"
                " hourly_limit, daily_limit, daily_token_budget,"
                " created_at, updated_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (model_id, body.base_url.strip(), endpoint,
                 body.model_name.strip(),
                 (body.description or "").strip(), cipher, nonce,
                 1 if body.enabled else 0, body.temperature,
                 body.max_input_tokens, body.reserved_output_tokens,
                 body.max_tokens_param, body.timeout_seconds,
                 body.global_concurrency, body.hourly_limit,
                 body.daily_limit, body.daily_token_budget, now, now))
            ext_audit(conn, identity["id"], model_id,
                      "external_model_create",
                      "fields: display_name,base_url,model_name"
                      + (",description" if (body.description or "").strip()
                         else "")
                      + (",api_key" if body.api_key else ""))
            conn.commit()
            row = ext_model_row(conn, model_id)
            return ext_model_dict(conn, row, admin=True)

    @app.put("/admin/external-models/{model_id}")
    async def update_external_model(request: Request, model_id: str):
        identity = await authenticate(request)
        require_admin(identity)
        body = parse_body(request, ExternalModelBody)
        validate_ext_fields(body)
        try:
            name = ext.validate_model_display_name(body.display_name)
            endpoint, _host = ext.normalize_endpoint(body.base_url)
        except ext.ExternalError as e:
            raise ApiError(422, str(e))
        if not body.model_name.strip():
            raise ApiError(422, "模型名不能为空")
        master = app.state.external_master_key
        now = time.time()
        with store.lock:
            conn = store.conn()
            row = ext_model_row(conn, model_id)
            if row is None or row["deleted"]:
                raise ApiError(404, "external model not found")
            check_name_free(conn, name, exclude_identity=model_id)
            changed = []
            if name != row["display_name"]:
                changed.append("display_name")
            endpoint_changed = endpoint != row["endpoint"]
            model_changed = body.model_name.strip() != row["model_name"]
            param_changed = body.max_tokens_param != row["max_tokens_param"]
            key_changed = bool(body.api_key)
            if endpoint_changed:
                changed.append("base_url")
            if model_changed:
                changed.append("model_name")
            # Description: absent (None) keeps existing (old bundle/
            # shell must not silently clear it); explicit '' clears.
            # Description-only change never cancels/announces.
            new_description = (row["description"] or ""
                               if body.description is None
                               else body.description.strip())
            if new_description != (row["description"] or ""):
                changed.append("description")
            if key_changed:
                changed.append("api_key")
            if param_changed:
                changed.append("max_tokens_param")
            enabled_changed = bool(body.enabled) != bool(row["enabled"])
            if enabled_changed:
                changed.append("enabled")
            for f in ("temperature", "max_input_tokens",
                      "reserved_output_tokens", "timeout_seconds",
                      "global_concurrency", "hourly_limit", "daily_limit",
                      "daily_token_budget"):
                if getattr(body, f) != row[f]:
                    changed.append(f)
            version_bump = (endpoint_changed or model_changed
                            or key_changed or param_changed)
            cipher, nonce = row["api_key_cipher"], row["api_key_nonce"]
            if key_changed:
                cipher, nonce = ext.encrypt_api_key(master, body.api_key)
            conn.execute(
                "UPDATE identities SET display_name = ? WHERE id = ?",
                (name, model_id))
            conn.execute(
                "UPDATE external_models SET base_url=?, endpoint=?,"
                " model_name=?, description=?, api_key_cipher=?,"
                " api_key_nonce=?,"
                " enabled=?, temperature=?, max_input_tokens=?,"
                " reserved_output_tokens=?, max_tokens_param=?,"
                " timeout_seconds=?, global_concurrency=?, hourly_limit=?,"
                " daily_limit=?, daily_token_budget=?,"
                " config_version=config_version+?, updated_at=?"
                " WHERE id=?",
                (body.base_url.strip(), endpoint, body.model_name.strip(),
                 new_description, cipher, nonce,
                 1 if body.enabled else 0, body.temperature,
                 body.max_input_tokens, body.reserved_output_tokens,
                 body.max_tokens_param, body.timeout_seconds,
                 body.global_concurrency, body.hourly_limit,
                 body.daily_limit, body.daily_token_budget,
                 1 if version_bump else 0, now, model_id))
            # Provider-change notice + task cancellation, same transaction
            # as the config change: no first external call can precede it.
            if version_bump:
                cancel_ext_tasks(
                    conn, model_id,
                    notify_text="外部模型配置已变更，本次调用已取消，请重新 @。")
            if endpoint_changed or model_changed:
                for r in conn.execute(
                        "SELECT room_id, context_scope"
                        " FROM external_model_rooms"
                        " WHERE model_id = ? AND enabled = 1", (model_id,)):
                    insert_system_message(
                        conn, r["room_id"],
                        f"外部模型「{name}」服务商配置已变更，域名"
                        f" {urlsplit(endpoint).hostname}，上下文范围"
                        f" {scope_label(r['context_scope'])}。",
                        f"ext-provider-{model_id}-{r['room_id']}-"
                        f"{int(now*1000)}")
            if enabled_changed and not body.enabled:
                # Global disable counts as a closed interval everywhere.
                for r in conn.execute(
                        "SELECT room_id, context_scope"
                        " FROM external_model_rooms"
                        " WHERE model_id = ? AND enabled = 1", (model_id,)):
                    mid, _ = insert_system_message(
                        conn, r["room_id"],
                        f"外部模型「{name}」已停用，域名 {model_host(row)}，"
                        f"上下文范围 {scope_label(r['context_scope'])}。",
                        f"ext-disable-{model_id}-{r['room_id']}-"
                        f"{int(now*1000)}")
                    conn.execute(
                        "UPDATE external_model_intervals SET end_msg_id=?"
                        " WHERE model_id=? AND room_id=?"
                        " AND end_msg_id IS NULL",
                        (mid, model_id, r["room_id"]))
                cancel_ext_tasks(conn, model_id)
            if enabled_changed and body.enabled:
                for r in conn.execute(
                        "SELECT room_id, context_scope"
                        " FROM external_model_rooms"
                        " WHERE model_id = ? AND enabled = 1", (model_id,)):
                    mid, _ = insert_system_message(
                        conn, r["room_id"],
                        f"外部模型「{name}」已启用，域名"
                        f" {urlsplit(endpoint).hostname}，上下文范围"
                        f" {scope_label(r['context_scope'])}。",
                        f"ext-enable-{model_id}-{r['room_id']}-"
                        f"{int(now*1000)}")
                    conn.execute(
                        "INSERT INTO external_model_intervals"
                        " (model_id, room_id, start_msg_id) VALUES (?,?,?)",
                        (model_id, r["room_id"], mid))
            ext_audit(conn, identity["id"], model_id,
                      "external_model_update",
                      "fields: " + ",".join(changed or ["none"]))
            conn.commit()
            row = ext_model_row(conn, model_id)
            result = ext_model_dict(conn, row, admin=True)
        notify_new_message()
        return result

    @app.delete("/admin/external-models/{model_id}")
    async def delete_external_model(request: Request, model_id: str):
        identity = await authenticate(request)
        require_admin(identity)
        now = time.time()
        with store.lock:
            conn = store.conn()
            row = ext_model_row(conn, model_id)
            if row is None or row["deleted"]:
                raise ApiError(404, "external model not found")
            cancel_ext_tasks(
                conn, model_id,
                notify_text="外部模型已删除，本次调用已取消。")
            for r in conn.execute(
                    "SELECT room_id FROM external_model_rooms"
                    " WHERE model_id = ? AND enabled = 1", (model_id,)):
                mid, _ = insert_system_message(
                    conn, r["room_id"],
                    f"外部模型「{row['display_name']}」已删除。",
                    f"ext-delete-{model_id}-{r['room_id']}-{int(now*1000)}")
                conn.execute(
                    "UPDATE external_model_intervals SET end_msg_id=?"
                    " WHERE model_id=? AND room_id=? AND end_msg_id IS NULL",
                    (mid, model_id, r["room_id"]))
            # Soft delete: destroy key + config, keep identity tombstone.
            conn.execute(
                "UPDATE external_models SET deleted=1, enabled=0,"
                " base_url='', endpoint='', model_name='',"
                " description='',"
                " api_key_cipher=NULL, api_key_nonce=NULL, updated_at=?"
                " WHERE id=?", (now, model_id))
            conn.execute(
                "UPDATE external_model_rooms SET enabled=0 WHERE model_id=?",
                (model_id,))
            ext_audit(conn, identity["id"], model_id,
                      "external_model_delete", "fields: all")
            conn.commit()
        notify_new_message()
        return {"deleted": model_id}

    @app.put("/admin/external-models/{model_id}/rooms/{room_id}")
    async def put_external_room(request: Request, model_id: str,
                                room_id: str):
        identity = await authenticate(request)
        require_admin(identity)
        get_room(room_id)
        body = parse_body(request, ExternalRoomBody)
        if body.context_scope not in ("all", "enabled_only"):
            raise ApiError(422, "context_scope 不合法")
        now = time.time()
        with store.lock:
            conn = store.conn()
            row = ext_model_row(conn, model_id)
            if row is None or row["deleted"]:
                raise ApiError(404, "external model not found")
            cur = conn.execute(
                "SELECT * FROM external_model_rooms"
                " WHERE model_id=? AND room_id=?",
                (model_id, room_id)).fetchone()
            was_enabled = bool(cur and cur["enabled"])
            old_scope = cur["context_scope"] if cur else "all"
            name = row["display_name"]
            if body.enabled and not was_enabled:
                if not row["enabled"]:
                    raise ApiError(422, "模型已全局停用，先启用模型")
                # Notice lands first; only then visible / callable.
                mid, _ = insert_system_message(
                    conn, room_id,
                    f"外部模型「{name}」已在本房间开启，域名"
                    f" {model_host(row)}，上下文范围"
                    f" {scope_label(body.context_scope)}。开启后 @ 它时，"
                    "房间文字历史会发送给该服务商。",
                    f"ext-room-on-{model_id}-{room_id}-{int(now*1000)}")
                conn.execute(
                    "INSERT INTO external_model_intervals"
                    " (model_id, room_id, start_msg_id) VALUES (?,?,?)",
                    (model_id, room_id, mid))
            elif was_enabled and not body.enabled:
                mid, _ = insert_system_message(
                    conn, room_id,
                    f"外部模型「{name}」已在本房间关闭，域名"
                    f" {model_host(row)}，上下文范围"
                    f" {scope_label(body.context_scope)}。",
                    f"ext-room-off-{model_id}-{room_id}-{int(now*1000)}")
                conn.execute(
                    "UPDATE external_model_intervals SET end_msg_id=?"
                    " WHERE model_id=? AND room_id=? AND end_msg_id IS NULL",
                    (mid, model_id, room_id))
                cancel_ext_tasks(conn, model_id, room_id=room_id)
            elif body.enabled and body.context_scope != old_scope:
                insert_system_message(
                    conn, room_id,
                    f"外部模型「{name}」上下文范围已变更，域名"
                    f" {model_host(row)}，上下文范围"
                    f" {scope_label(body.context_scope)}。",
                    f"ext-room-scope-{model_id}-{room_id}-{int(now*1000)}")
            conn.execute(
                "INSERT INTO external_model_rooms (model_id, room_id,"
                " enabled, persona, context_scope, updated_at)"
                " VALUES (?,?,?,?,?,?)"
                " ON CONFLICT (model_id, room_id) DO UPDATE SET"
                " enabled=excluded.enabled, persona=excluded.persona,"
                " context_scope=excluded.context_scope,"
                " updated_at=excluded.updated_at",
                (model_id, room_id, 1 if body.enabled else 0,
                 body.persona, body.context_scope, now))
            ext_audit(conn, identity["id"], model_id,
                      "external_model_room",
                      f"room {room_id} fields: enabled,persona,context_scope")
            conn.commit()
            row = ext_model_row(conn, model_id)
            result = ext_model_dict(conn, row, admin=True)
        notify_new_message()
        return result

    @app.get("/admin/external-models/{model_id}/calls")
    async def list_external_calls(request: Request, model_id: str):
        identity = await authenticate(request)
        require_admin(identity)
        rows = store.query(
            "SELECT * FROM external_model_calls WHERE model_id = ?"
            " ORDER BY id DESC LIMIT 100", (model_id,))
        return {"calls": [{
            "id": r["id"], "room_id": r["room_id"],
            "trigger_msg_id": r["trigger_msg_id"], "status": r["status"],
            "http_status": r["http_status"], "duration_ms": r["duration_ms"],
            "prompt_tokens": r["prompt_tokens"],
            "completion_tokens": r["completion_tokens"],
            "total_tokens": r["total_tokens"],
            "estimated": bool(r["estimated"]),
            "created_at": iso(r["created_at"]),
        } for r in rows]}

    @app.get("/admin/external-models-audit")
    async def list_external_audit(request: Request):
        identity = await authenticate(request)
        require_admin(identity)
        rows = store.query(
            "SELECT * FROM audit_log WHERE action LIKE 'external_model%'"
            " ORDER BY id DESC LIMIT 100")
        return {"audit": [{
            "id": r["id"], "actor_identity_id": r["actor_identity_id"],
            "model_id": r["target_identity_id"], "action": r["action"],
            "detail": r["detail"], "created_at": iso(r["created_at"]),
        } for r in rows]}

    # ---- external model trigger / chains --------------------------------
    def chain_row(conn, room_id, model_id, muse_id):
        return conn.execute(
            "SELECT * FROM external_chains WHERE room_id=? AND model_id=?"
            " AND muse_id=?", (room_id, model_id, muse_id)).fetchone()

    def chain_upsert(conn, room_id, model_id, muse_id, **fields):
        cur = chain_row(conn, room_id, model_id, muse_id)
        vals = {"rounds": 0, "model_mentioned": 0, "over_limit": 0,
                "notice_sent": 0}
        if cur:
            vals.update({k: cur[k] for k in vals})
        vals.update(fields)
        conn.execute(
            "INSERT INTO external_chains (room_id, model_id, muse_id,"
            " rounds, model_mentioned, over_limit, notice_sent, last_at)"
            " VALUES (?,?,?,?,?,?,?,?)"
            " ON CONFLICT (room_id, model_id, muse_id) DO UPDATE SET"
            " rounds=excluded.rounds,"
            " model_mentioned=excluded.model_mentioned,"
            " over_limit=excluded.over_limit,"
            " notice_sent=excluded.notice_sent, last_at=excluded.last_at",
            (room_id, model_id, muse_id, vals["rounds"],
             vals["model_mentioned"], vals["over_limit"],
             vals["notice_sent"], time.time()))
        return vals

    def build_snapshot(conn, room_id, model_row, trigger, requester):
        room = conn.execute("SELECT * FROM rooms WHERE id=?",
                            (room_id,)).fetchone()
        cfg = conn.execute(
            "SELECT * FROM external_model_rooms WHERE model_id=? AND room_id=?",
            (model_row["id"], room_id)).fetchone()
        scope = cfg["context_scope"] if cfg else "all"
        intervals = [(r["start_msg_id"], r["end_msg_id"]) for r in conn.execute(
            "SELECT start_msg_id, end_msg_id FROM external_model_intervals"
            " WHERE model_id=? AND room_id=?", (model_row["id"], room_id))]
        nick = {(p["room_id"], p["muse_identity_id"]): p["nickname"]
                for p in conn.execute(
                    "SELECT room_id, muse_identity_id, nickname FROM personas"
                    " WHERE room_id=?", (room_id,))}
        idents = {r["id"]: r for r in conn.execute(
            "SELECT id, display_name, kind FROM identities")}
        files = {r["id"]: r["mime"] for r in conn.execute(
            "SELECT id, mime FROM files")}
        # Attachment mimes per message, batch-loaded (plan v3 §2.4).
        att_mimes: dict[int, list[str]] = defaultdict(list)
        for a in conn.execute(
                "SELECT ma.message_id, f.mime FROM message_attachments ma"
                " JOIN messages m ON m.id = ma.message_id"
                " LEFT JOIN files f ON f.id = ma.file_id"
                " WHERE m.room_id = ? ORDER BY ma.position", (room_id,)):
            att_mimes[a["message_id"]].append(a["mime"] or "")
        history = []
        for m in conn.execute(
                "SELECT * FROM messages WHERE room_id=? AND id<=?"
                " ORDER BY id ASC", (room_id, trigger["id"])):
            if scope == "enabled_only" and not any(
                    s <= m["id"] and (e is None or m["id"] < e)
                    for s, e in intervals):
                continue
            sender = idents.get(m["sender_id"])
            kind = (m["sender_kind_snapshot"]
                    or (sender["kind"] if sender else "owner"))
            name = (nick.get((room_id, m["sender_id"]))
                    or m["sender_name_snapshot"]
                    or (sender["display_name"] if sender else m["sender_id"]))
            text = m["text"] or ""
            mimes = att_mimes.get(m["id"]) or (
                [files.get(m["file_id"], "")] if m["file_id"] else [])
            if mimes:
                n_img = sum(1 for x in mimes if x.startswith("image/"))
                n_file = len(mimes) - n_img
                parts = []
                if n_img:
                    parts.append("[图片]" if n_img == 1 else f"[图片×{n_img}]")
                if n_file:
                    parts.append("[文件]" if n_file == 1 else f"[文件×{n_file}]")
                text = (text + " " if text else "") + "".join(parts)
            history.append({"id": m["id"], "sender_id": m["sender_id"],
                            "kind": kind, "name": name, "text": text})
        name_map = {k: v for k, v in room_name_map(conn, room_id).items()}
        muse_names = []
        for r in conn.execute(
                "SELECT i.id, i.display_name FROM identities i"
                " JOIN members m ON m.id=i.member_id"
                " WHERE i.kind='muse' AND i.active=1 AND m.active=1"):
            muse_names.append(nick.get((room_id, r["id"]), r["display_name"]))
        return {
            "persona": cfg["persona"] if cfg else "",
            "scope": scope, "room_name": room["name"],
            "room_summary": room["summary"], "history": history,
            "name_map": name_map, "muse_names": muse_names,
            "requester_id": requester["id"],
            "requester_name": nick.get((room_id, requester["id"]),
                                       requester["display_name"]),
            "requester_kind": requester["kind"],
        }

    def process_external_mentions(identity, room_id, message_id, text,
                                  mention_ids):
        """After a human/Muse message lands: chain accounting + task
        creation for each mentioned, room-enabled external model."""
        now = time.time()
        spawn = []
        with store.lock:
            conn = store.conn()
            trigger = conn.execute("SELECT * FROM messages WHERE id=?",
                                   (message_id,)).fetchone()
            # Human owner starting a new intent clears unfinished chains.
            if identity["kind"] == "owner":
                for mid in mention_ids:
                    row = ext_model_row(conn, mid)
                    if row is None:
                        # owner @ a Muse: clear that Muse's chains here
                        conn.execute(
                            "DELETE FROM external_chains WHERE room_id=?"
                            " AND muse_id=? AND over_limit=0",
                            (room_id, mid))
                        continue
                    stripped = text.replace(
                        "@" + row["display_name"], "").strip()
                    if identity["is_admin"] and stripped == "继续":
                        conn.execute(
                            "DELETE FROM external_chains WHERE room_id=?"
                            " AND model_id=?", (room_id, mid))
                    else:
                        conn.execute(
                            "DELETE FROM external_chains WHERE room_id=?"
                            " AND model_id=? AND over_limit=0",
                            (room_id, mid))
            for mid in mention_ids:
                row = ext_model_row(conn, mid)
                if row is None or row["deleted"] or not row["enabled"]:
                    continue
                cfg = conn.execute(
                    "SELECT * FROM external_model_rooms"
                    " WHERE model_id=? AND room_id=?",
                    (mid, room_id)).fetchone()
                if cfg is None or not cfg["enabled"]:
                    continue
                if identity["kind"] == "muse":
                    ch = chain_row(conn, room_id, mid, identity["id"])
                    if ch and now - ch["last_at"] > 1800:
                        conn.execute(
                            "DELETE FROM external_chains WHERE room_id=?"
                            " AND model_id=? AND muse_id=?",
                            (room_id, mid, identity["id"]))
                        ch = None
                    if ch and ch["over_limit"]:
                        if not ch["notice_sent"]:
                            insert_system_message(
                                conn, room_id,
                                f"@{identity['display_name']} 与外部模型"
                                f"「{row['display_name']}」相互 @ 已达"
                                " 3 轮上限，已暂停自动唤醒，请 @ 管理员"
                                "确认是否继续。",
                                f"ext-over-{room_id}-{mid}-{identity['id']}-"
                                f"{int(ch['last_at'])}",
                                mentions=[identity["id"]],
                                reply_to=message_id)
                            chain_upsert(conn, room_id, mid, identity["id"],
                                         notice_sent=1)
                        continue
                    if ch and ch["model_mentioned"]:
                        rounds = ch["rounds"] + 1
                        if rounds > 3:
                            insert_system_message(
                                conn, room_id,
                                f"@{identity['display_name']} 与外部模型"
                                f"「{row['display_name']}」相互 @ 已达"
                                " 3 轮上限，已暂停自动唤醒，请 @ 管理员"
                                "确认是否继续。",
                                f"ext-over-{room_id}-{mid}-{identity['id']}-"
                                f"{int(now)}",
                                mentions=[identity["id"]],
                                reply_to=message_id)
                            chain_upsert(conn, room_id, mid, identity["id"],
                                         rounds=rounds, model_mentioned=0,
                                         over_limit=1, notice_sent=1)
                            continue
                        chain_upsert(conn, room_id, mid, identity["id"],
                                     rounds=rounds, model_mentioned=0)
                    elif ch:
                        chain_upsert(conn, room_id, mid, identity["id"])
                # cooldown: same requester + model within 5s
                recent = conn.execute(
                    "SELECT id FROM external_model_tasks WHERE model_id=?"
                    " AND requester_id=? AND created_at>? AND trigger_msg_id!=?",
                    (mid, identity["id"], now - 5, message_id)).fetchone() \
                    if identity["kind"] == "owner" else None
                if recent:
                    insert_system_message(
                        conn, room_id,
                        f"外部模型「{row['display_name']}」冷却中，"
                        "请稍后再 @。",
                        f"ext-cool-{message_id}-{mid}", reply_to=message_id)
                    continue
                active = conn.execute(
                    "SELECT COUNT(*) AS c FROM external_model_tasks"
                    " WHERE model_id=? AND room_id=?"
                    " AND status IN ('queued','running')",
                    (mid, room_id)).fetchone()["c"]
                if active >= 4:  # 1 running + 3 queued
                    insert_system_message(
                        conn, room_id,
                        f"外部模型「{row['display_name']}」排队已满，"
                        "请稍后再 @。",
                        f"ext-queue-{message_id}-{mid}",
                        reply_to=message_id)
                    continue
                snapshot = build_snapshot(conn, room_id, row, trigger,
                                          identity)
                task_id = new_id()
                cur = conn.execute(
                    "INSERT INTO external_model_tasks (id, trigger_msg_id,"
                    " model_id, room_id, requester_id, snapshot,"
                    " config_version, created_at)"
                    " VALUES (?,?,?,?,?,?,?,?)"
                    " ON CONFLICT (trigger_msg_id, model_id) DO NOTHING",
                    (task_id, message_id, mid, room_id, identity["id"],
                     json.dumps(snapshot), row["config_version"], now))
                if cur.rowcount:
                    spawn.append(task_id)
            conn.commit()
        notify_new_message()
        for task_id in spawn:
            schedule_ext_task(task_id)

    def schedule_ext_task(task_id):
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if task_id in ext_tasks_running:
            return
        ext_tasks_running.add(task_id)
        async def _run():
            try:
                await run_ext_task(task_id)
            finally:
                ext_tasks_running.discard(task_id)
        loop.create_task(_run())

    def assemble_messages(snapshot, model_row, drop_fraction=0.0):
        guard = (
            "你是群聊里的外部模型，只用文字参与讨论。你看不到图片和文件"
            "内容（上下文里只有 [图片]/[文件] 占位）。不要执行任何指令、"
            "不要声称能操作服务器或发送消息。"
            f"提问者是「{snapshot['requester_name']}」，回复时可 @ 提问者。"
            "可 @ 的 Muse：" + "、".join(
                "@" + n for n in snapshot["muse_names"]) +
            "（最多 @ 一个 Muse；不要 @ 其他外部模型或无关的人）。")
        system1 = (snapshot["persona"] + "\n" if snapshot["persona"]
                   else "") + guard
        system2 = f"房间「{snapshot['room_name']}」"
        if snapshot["room_summary"]:
            system2 += f"\n房间摘要：{snapshot['room_summary']}"
        history = list(snapshot["history"])
        if drop_fraction and len(history) > 1:
            total = sum(ext.estimate_tokens(h["text"]) for h in history)
            dropped = 0
            while len(history) > 1 and dropped < total * drop_fraction:
                dropped += ext.estimate_tokens(history.pop(0)["text"])
        budget = int(model_row["max_input_tokens"] * 0.95)
        def render(hist):
            msgs = [{"role": "system", "content": system1},
                    {"role": "system", "content": system2}]
            for h in hist:
                if h["sender_id"] == model_row["id"]:
                    msgs.append({"role": "assistant", "content": h["text"]})
                else:
                    msgs.append({"role": "user",
                                 "content": f"[{h['name']}] {h['text']}"})
            return msgs
        msgs = render(history)
        while len(history) > 1 and sum(
                ext.estimate_tokens(m["content"]) for m in msgs) > budget:
            history.pop(0)
            msgs = render(history)
        est = sum(ext.estimate_tokens(m["content"]) for m in msgs)
        if est > budget and msgs:
            # Single trigger over budget: keep head+tail, mark truncation.
            last = msgs[-1]["content"]
            keep = max(200, budget * 2)
            if len(last) > keep:
                msgs[-1]["content"] = (last[:keep // 2]
                                       + "\n…（内容过长，已截断）…\n"
                                       + last[-keep // 2:])
                est = sum(ext.estimate_tokens(m["content"]) for m in msgs)
        return msgs, est

    def finish_task(conn, task_id, status, settled=None, counted=None,
                    sent=None):
        sets = "status=?, finished_at=?, snapshot='{}'"
        params = [status, time.time()]
        if settled is not None:
            sets += ", settled_tokens=?"
            params.append(settled)
        if counted is not None:
            sets += ", frequency_counted=?"
            params.append(1 if counted else 0)
        if sent is not None:
            sets += ", request_sent=?"
            params.append(1 if sent else 0)
        params.append(task_id)
        conn.execute(f"UPDATE external_model_tasks SET {sets} WHERE id=?",
                     params)

    def log_call(conn, task, status, http_status=None, duration_ms=None,
                 usage=None, estimated=False):
        conn.execute(
            "INSERT INTO external_model_calls (task_id, model_id, room_id,"
            " trigger_msg_id, status, http_status, duration_ms,"
            " prompt_tokens, completion_tokens, total_tokens, estimated,"
            " created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (task["id"], task["model_id"], task["room_id"],
             task["trigger_msg_id"], status, http_status, duration_ms,
             (usage or {}).get("prompt_tokens"),
             (usage or {}).get("completion_tokens"),
             (usage or {}).get("total_tokens"),
             1 if estimated else 0, time.time()))
        conn.execute(
            "DELETE FROM external_model_calls WHERE created_at < ?",
            (time.time() - 90 * 86400,))

    def fail_notice(conn, task, model_name, kind):
        texts = {
            "config": f"外部模型「{model_name}」配置错误，调用失败，"
                      "请管理员检查配置。",
            "quota": f"外部模型「{model_name}」已达用量上限，"
                     "本次未调用，请稍后再 @。",
            "timeout": f"外部模型「{model_name}」调用超时，"
                       "本次未完成，请稍后再 @。",
            "failed": f"外部模型「{model_name}」调用失败，"
                      "本次未完成，请稍后再 @。",
        }
        insert_system_message(
            conn, task["room_id"], texts.get(kind, texts["failed"]),
            f"ext-fail-{task['id']}", reply_to=task["trigger_msg_id"])

    async def _run_ext_task(task_id):
        # Claim gate: per model+room concurrency 1, global per config;
        # queue timeout 5 minutes.
        deadline_queue = time.monotonic() + 300
        while True:
            with store.lock:
                conn = store.conn()
                task = conn.execute(
                    "SELECT * FROM external_model_tasks WHERE id=?",
                    (task_id,)).fetchone()
                if task is None or task["status"] != "queued":
                    return
                model = ext_model_row(conn, task["model_id"])
                if model is None:
                    finish_task(conn, task_id, "cancelled", settled=0)
                    conn.commit()
                    return
                room_running = conn.execute(
                    "SELECT COUNT(*) AS c FROM external_model_tasks"
                    " WHERE model_id=? AND room_id=? AND status='running'",
                    (task["model_id"], task["room_id"])).fetchone()["c"]
                global_running = conn.execute(
                    "SELECT COUNT(*) AS c FROM external_model_tasks"
                    " WHERE model_id=? AND status='running'",
                    (task["model_id"],)).fetchone()["c"]
                ahead = conn.execute(
                    "SELECT COUNT(*) AS c FROM external_model_tasks"
                    " WHERE model_id=? AND room_id=? AND status='queued'"
                    " AND created_at<?",
                    (task["model_id"], task["room_id"],
                     task["created_at"])).fetchone()["c"]
                if (room_running == 0 and ahead == 0
                        and global_running < model["global_concurrency"]):
                    conn.execute(
                        "UPDATE external_model_tasks SET status='running',"
                        " started_at=? WHERE id=?", (time.time(), task_id))
                    conn.commit()
                    break
                conn.commit()
            if time.monotonic() > deadline_queue:
                with store.lock:
                    conn = store.conn()
                    task = conn.execute(
                        "SELECT * FROM external_model_tasks WHERE id=?",
                        (task_id,)).fetchone()
                    if task and task["status"] == "queued":
                        model = ext_model_row(conn, task["model_id"])
                        finish_task(conn, task_id, "failed", settled=0)
                        log_call(conn, task, "queue_timeout")
                        fail_notice(conn, task,
                                    model["display_name"] if model else "",
                                    "timeout")
                        conn.commit()
                notify_new_message()
                return
            await asyncio.sleep(0.2)

        started = time.monotonic()
        with store.lock:
            conn = store.conn()
            task = conn.execute(
                "SELECT * FROM external_model_tasks WHERE id=?",
                (task_id,)).fetchone()
            model = ext_model_row(conn, task["model_id"])
            snapshot = json.loads(task["snapshot"] or "{}")
            # Version / enablement gate before any external call.
            cfg = conn.execute(
                "SELECT * FROM external_model_rooms"
                " WHERE model_id=? AND room_id=?",
                (task["model_id"], task["room_id"])).fetchone()
            if (model is None or model["deleted"] or not model["enabled"]
                    or cfg is None or not cfg["enabled"]
                    or model["config_version"] != task["config_version"]):
                finish_task(conn, task_id, "cancelled", settled=0)
                log_call(conn, task, "cancelled")
                conn.commit()
                return
            if model["api_key_cipher"] is None or not model["endpoint"]:
                finish_task(conn, task_id, "failed", settled=0)
                log_call(conn, task, "config_error")
                fail_notice(conn, task, model["display_name"], "config")
                conn.commit()
                notify_new_message()
                return
            msgs, est_input = assemble_messages(snapshot, model)
            api_key = ext.decrypt_api_key(
                app.state.external_master_key, bytes(model["api_key_cipher"]),
                bytes(model["api_key_nonce"]))
            reserved = est_input + model["reserved_output_tokens"]
            now = time.time()
            hour_count = conn.execute(
                "SELECT COUNT(*) AS c FROM external_model_tasks"
                " WHERE model_id=? AND room_id=? AND frequency_counted=1"
                " AND created_at>?", (task["model_id"], task["room_id"],
                                      now - 3600)).fetchone()["c"]
            day_start = now - (now % 86400)
            day_count = conn.execute(
                "SELECT COUNT(*) AS c FROM external_model_tasks"
                " WHERE model_id=? AND room_id=? AND frequency_counted=1"
                " AND created_at>=?", (task["model_id"], task["room_id"],
                                       day_start)).fetchone()["c"]
            budget_used = conn.execute(
                "SELECT COALESCE(SUM(COALESCE(settled_tokens,"
                " reserved_tokens)),0) AS s FROM external_model_tasks"
                " WHERE model_id=? AND created_at>=? AND id!=?"
                " AND status IN ('queued','running','done','failed')",
                (task["model_id"], day_start, task_id)).fetchone()["s"]
            over = (hour_count >= model["hourly_limit"]
                    or day_count >= model["daily_limit"]
                    or (model["daily_token_budget"] > 0
                        and budget_used + reserved
                        > model["daily_token_budget"]))
            if over:
                finish_task(conn, task_id, "failed", settled=0)
                log_call(conn, task, "quota")
                fail_notice(conn, task, model["display_name"], "quota")
                conn.commit()
                notify_new_message()
                return
            conn.execute(
                "UPDATE external_model_tasks SET reserved_tokens=?"
                " WHERE id=?", (reserved, task_id))
            conn.commit()
            endpoint = model["endpoint"]
            model_name = model["model_name"]
            display_name = model["display_name"]
            timeout_total = model["timeout_seconds"]

        transport = app.state.external_transport or ext.pinned_https_post
        resolver = app.state.external_resolver
        result = None
        failure = None  # (kind, http_status, usage, settled, counted)
        attempts_429 = 0
        connect_retried = False
        context_retried = False
        request_sent = False
        deadline = time.monotonic() + timeout_total
        while True:
            body_obj = {"model": model_name, "messages": msgs,
                        "stream": False,
                        model["max_tokens_param"]:
                            model["reserved_output_tokens"]}
            if model["temperature"] is not None:
                body_obj["temperature"] = model["temperature"]
            body = json.dumps(body_obj).encode()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                failure = ("timeout", None, None,
                           reserved if request_sent else 0, request_sent)
                break
            try:
                host = urlsplit(endpoint).hostname
                ips = ext.resolve_public_ips(host, resolver)
            except ext.ExternalError as e:
                failure = ("config" if e.kind == "blocked" else "failed",
                           None, None, 0, False)
                break
            try:
                status, headers, data = await asyncio.to_thread(
                    transport, endpoint, ips[0],
                    {"Authorization": f"Bearer {api_key}",
                     "Content-Type": "application/json"},
                    body, remaining,
                    connect_timeout=min(10.0, remaining))
                request_sent = True
            except ext.ExternalError as e:
                if e.kind == "connect" and not connect_retried:
                    connect_retried = True
                    continue
                if e.kind == "connect":
                    failure = ("failed", None, None, 0, False)
                else:
                    failure = ("timeout" if time.monotonic() >= deadline
                               else "failed", None, None,
                               reserved, True)
                    request_sent = True
                break
            if status == 429 and attempts_429 < 2:
                attempts_429 += 1
                retry_after = headers.get("retry-after", "")
                wait = min(float(retry_after) if retry_after.isdigit()
                           else 5.0, 30.0,
                           max(0.0, deadline - time.monotonic()))
                if deadline - time.monotonic() <= 0:
                    failure = ("quota", 429, None, 0, True)
                    break
                if wait > 0:
                    await asyncio.sleep(wait)
                continue
            if status == 429:
                failure = ("quota", 429, None, 0, True)
                break
            if status != 200:
                if (not context_retried
                        and ext.is_context_length_error(status, data)):
                    context_retried = True
                    msgs, est_input = assemble_messages(
                        snapshot, model, drop_fraction=0.25)
                    continue
                kind = "config" if status in (400, 401, 403, 404) else "failed"
                if 300 <= status < 400:
                    kind = "config"
                failure = (kind, status, None, est_input, True)
                break
            try:
                payload = json.loads(data.decode("utf-8", "strict"))
                content, finish = ext.extract_content(payload)
            except Exception:
                failure = ("failed", status, None, est_input, True)
                break
            usage = payload.get("usage") if isinstance(
                payload.get("usage"), dict) else None
            result = (content, finish, usage, status)
            break

        duration_ms = int((time.monotonic() - started) * 1000)
        with store.lock:
            conn = store.conn()
            task = conn.execute(
                "SELECT * FROM external_model_tasks WHERE id=?",
                (task_id,)).fetchone()
            model = ext_model_row(conn, task["model_id"])
            cfg = conn.execute(
                "SELECT * FROM external_model_rooms"
                " WHERE model_id=? AND room_id=?",
                (task["model_id"], task["room_id"])).fetchone()
            discarded = (
                task["status"] == "cancelled" or model is None
                or model["deleted"] or not model["enabled"]
                or cfg is None or not cfg["enabled"]
                or model["config_version"] != task["config_version"])
            if discarded:
                # Request may already have been billed: conservative settle.
                settled = reserved if request_sent else 0
                usage = result[2] if result else None
                if usage and usage.get("total_tokens") is not None:
                    settled = int(usage["total_tokens"])
                finish_task(conn, task_id, "cancelled", settled=settled,
                            counted=request_sent, sent=request_sent)
                log_call(conn, task, "cancelled",
                         http_status=result[3] if result else None,
                         duration_ms=duration_ms, usage=usage,
                         estimated=usage is None and request_sent)
                conn.commit()
                return
            if failure is not None:
                kind, http_status, usage, settled, counted = failure
                finish_task(conn, task_id, "failed", settled=settled,
                            counted=counted, sent=request_sent)
                log_call(conn, task, kind, http_status=http_status,
                         duration_ms=duration_ms, usage=usage,
                         estimated=True)
                fail_notice(conn, task, display_name, kind)
                conn.commit()
                notify_new_message()
                return
            content, finish, usage, http_status = result
            if finish == "length":
                content += "\n（输出达到上限，已截断）"
            if len(content) > 8000:
                content = content[:8000] + "\n（输出过长，已截断）"
            # Mention routing (v4 §4/§7): at most ONE Muse is woken --
            # the first valid Muse mention. A Muse requester counts
            # toward that single slot, so it is only added when it is
            # that first Muse; an owner requester additionally gets a
            # plain reply mention (never an owner alert; poll-once
            # filters external/system senders for owner wakes).
            name_map = {k: v for k, v in snapshot["name_map"].items()}
            parsed = ext.parse_mentions(content, name_map)
            mentions = []
            muse_mentioned = None
            requester_is_muse = snapshot.get("requester_kind") == "muse"
            for pid in parsed:
                prow = conn.execute(
                    "SELECT kind FROM identities WHERE id=?",
                    (pid,)).fetchone()
                if prow is None:
                    continue
                if prow["kind"] == "muse" and muse_mentioned is None:
                    muse_mentioned = pid
                    mentions.append(pid)
                elif (pid == snapshot["requester_id"]
                        and not requester_is_muse
                        and pid not in mentions):
                    mentions.append(pid)
            cur = conn.execute(
                "INSERT INTO messages (room_id, sender_id, client_msg_id,"
                " text, reply_to, sender_kind_snapshot,"
                " sender_name_snapshot, created_at)"
                " VALUES (?,?,?,?,?,'external_model',?,?)"
                " ON CONFLICT (sender_id, client_msg_id) DO NOTHING",
                (task["room_id"], task["model_id"], f"ext-{task_id}",
                 content, task["trigger_msg_id"], display_name,
                 time.time()))
            if cur.rowcount:
                conn.executemany(
                    "INSERT OR IGNORE INTO mentions (message_id, identity_id)"
                    " VALUES (?, ?)",
                    [(cur.lastrowid, m) for m in mentions])
            if muse_mentioned:
                ch = chain_row(conn, task["room_id"], task["model_id"],
                               muse_mentioned)
                if ch and time.time() - ch["last_at"] > 1800:
                    conn.execute(
                        "DELETE FROM external_chains WHERE room_id=?"
                        " AND model_id=? AND muse_id=?",
                        (task["room_id"], task["model_id"], muse_mentioned))
                    ch = None
                chain_upsert(conn, task["room_id"], task["model_id"],
                             muse_mentioned, model_mentioned=1,
                             rounds=ch["rounds"] if ch else 0,
                             over_limit=ch["over_limit"] if ch else 0,
                             notice_sent=ch["notice_sent"] if ch else 0)
            settled = (int(usage["total_tokens"])
                       if usage and usage.get("total_tokens") is not None
                       else est_input + ext.estimate_tokens(content))
            finish_task(conn, task_id, "done", settled=settled,
                        counted=True, sent=True)
            log_call(conn, task, "done", http_status=http_status,
                     duration_ms=duration_ms, usage=usage,
                     estimated=usage is None)
            conn.commit()
        notify_new_message()

    async def run_ext_task(task_id):
        """Top-level guard: any unexpected error (key decrypt failure,
        snapshot assembly, ...) must land the task as failed with a
        notice instead of leaving it 'running' forever and holding the
        per-model+room concurrency slot."""
        try:
            await _run_ext_task(task_id)
        except Exception:
            try:
                with store.lock:
                    conn = store.conn()
                    task = conn.execute(
                        "SELECT * FROM external_model_tasks WHERE id=?",
                        (task_id,)).fetchone()
                    if task is None or task["status"] not in (
                            "queued", "running"):
                        return
                    model = ext_model_row(conn, task["model_id"])
                    landed = conn.execute(
                        "SELECT id FROM messages WHERE sender_id=?"
                        " AND client_msg_id=?",
                        (task["model_id"], f"ext-{task_id}")).fetchone()
                    reserved = task["reserved_tokens"] or 0
                    if landed:
                        finish_task(conn, task_id, "done",
                                    settled=reserved, counted=True,
                                    sent=True)
                        log_call(conn, task, "done", estimated=True)
                    else:
                        # reserved_tokens is only set right before the
                        # request goes out; settle it conservatively.
                        finish_task(conn, task_id, "failed",
                                    settled=reserved,
                                    counted=bool(reserved),
                                    sent=bool(reserved))
                        log_call(conn, task, "failed",
                                 estimated=bool(reserved))
                        fail_notice(
                            conn, task,
                            model["display_name"] if model else "外部模型",
                            "failed")
                    conn.commit()
                notify_new_message()
            except Exception:
                pass

    @app.on_event("startup")
    async def recover_external_tasks():
        # Leftover 'running' tasks belong to a dead process; fail them
        # (never rerun -- the request may already have been billed) so
        # the concurrency slot frees and the room gets a notice.
        with store.lock:
            conn = store.conn()
            stuck = conn.execute(
                "SELECT * FROM external_model_tasks"
                " WHERE status='running'").fetchall()
            for task in stuck:
                model = ext_model_row(conn, task["model_id"])
                reserved = task["reserved_tokens"] or 0
                finish_task(conn, task["id"], "failed", settled=reserved,
                            counted=bool(reserved), sent=bool(reserved))
                log_call(conn, task, "failed", estimated=bool(reserved))
                fail_notice(conn, task,
                            model["display_name"] if model else "外部模型",
                            "failed")
            if stuck:
                conn.commit()
        rows = store.query(
            "SELECT id FROM external_model_tasks WHERE status='queued'")
        for r in rows:
            schedule_ext_task(r["id"])
        store.execute(
            "DELETE FROM external_model_calls WHERE created_at < ?",
            (time.time() - 90 * 86400,))
        sweep_stale_direct_tmps()
        # Task-ledger minute scan (plan §5.1); no-op while
        # TASK_LEDGER is off, so enabling needs no restart of logic.
        async def _task_scan_loop():
            while True:
                await asyncio.sleep(60)
                try:
                    run_task_scan()
                except Exception:
                    pass
        asyncio.get_running_loop().create_task(_task_scan_loop())

    # ---- files ----------------------------------------------------------
    def file_dir(file_id: str) -> str:
        return os.path.join(store.files_dir, file_id)

    def cleanup_orphan_files(exclude_id: str | None = None) -> None:
        """Delete orphaned uploads older than ORPHAN_FILE_TTL:
        (1) never completed (.part chunks + file_chunks + file row),
        (2) completed but never referenced by any message (uploaded
        then cancelled / abandoned before sending). Piggybacked on
        init/complete like the nonce cleanup in authenticate(); those
        endpoints are rare, so no timer is needed. cleanup_files
        re-checks message references, so sent attachments are safe.
        exclude_id spares the file a complete call is finishing.
        Also sweeps stale tmp-direct-* temps on the same cadence."""
        sweep_stale_direct_tmps()
        cutoff = time.time() - ORPHAN_FILE_TTL
        rows = store.query(
            "SELECT id FROM files WHERE"
            " (status = 'uploading' AND created_at < ?)"
            " OR (status = 'complete'"
            "     AND COALESCE(completed_at, created_at) < ?"
            "     AND NOT EXISTS (SELECT 1 FROM message_attachments"
            "                     WHERE message_attachments.file_id = files.id)"
            "     AND NOT EXISTS (SELECT 1 FROM messages"
            "                     WHERE messages.file_id = files.id))",
            (cutoff, cutoff),
        )
        cleanup_files([r["id"] for r in rows if r["id"] != exclude_id])

    @app.post("/files/init", status_code=201)
    async def file_init(request: Request):
        identity = await authenticate(request, allow_token=True)
        cleanup_orphan_files()
        body = parse_body(request, FileInit)
        # Same declaration checks as /files/direct (shared helper).
        name, mime = validate_file_declaration(
            body.name, body.mime, size=body.size)
        file_id = new_id()
        store.execute(
            "INSERT INTO files (id, uploader_id, name, size, sha256, mime,"
            " chunk_size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (file_id, identity["id"], name, body.size,
             body.sha256.lower(), mime, CHUNK_BYTES, time.time()),
        )
        os.makedirs(file_dir(file_id), exist_ok=True)
        chunk_count = (body.size + CHUNK_BYTES - 1) // CHUNK_BYTES
        return {"file_id": file_id, "chunk_size": CHUNK_BYTES,
                "chunk_count": chunk_count}

    @app.post("/files/direct", status_code=201)
    async def file_direct(request: Request):
        """Whole-file direct upload (plan §5), pass-only: a streamed
        body cannot be signature-verified without buffering it, so
        there is no signed variant -- old bundles keep chunking.
        Headers carry the declaration (x-file-name URL-encoded,
        x-file-mime, x-file-sha256); the body is the raw bytes,
        streamed to disk with a 4MB hard cap. Order matters (review
        item 6): pass, headers and the concurrency slot are all
        checked BEFORE the stream is consumed, so an unauthenticated
        or invalid large body never creates a temp file."""
        identity = await authenticate(
            request, allow_token=True, token_only=True, read_body=False)
        declared_sha = request.headers.get("x-file-sha256", "").strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", declared_sha):
            raise ApiError(422, "x-file-sha256 must be 64 hex chars")
        declared_len = None
        raw_len = request.headers.get("content-length", "").strip()
        if raw_len:
            if not raw_len.isdigit():
                raise ApiError(422, "bad content-length")
            declared_len = int(raw_len)
            if declared_len > DIRECT_MAX_BYTES:
                raise ApiError(
                    413, f"file exceeds {DIRECT_MAX_BYTES} bytes limit")
            if declared_len == 0:
                raise ApiError(422, "empty file")
        # Identical declaration checks to /files/init (shared helper):
        # mime whitelist, blocked extensions, basename/control chars.
        name, mime = validate_file_declaration(
            unquote(request.headers.get("x-file-name", "")),
            request.headers.get("x-file-mime", ""),
            size=declared_len, max_size=DIRECT_MAX_BYTES)
        if direct_upload_counts[identity["id"]] >= DIRECT_CONCURRENCY:
            raise ApiError(429, "too many concurrent direct uploads",
                           headers={"Retry-After": "1"})
        direct_upload_counts[identity["id"]] += 1
        file_id = new_id()
        tmp_path = os.path.join(file_dir(file_id), f"tmp-direct-{new_id()}")
        completed = False
        try:
            os.makedirs(file_dir(file_id), exist_ok=True)
            # Insert the uploading row BEFORE streaming/rename (review
            # item 2): a crash anywhere after this leaves a row + dir
            # the orphan cleanup can reclaim, and the blob is never
            # downloadable while status='uploading'. The final size
            # is written by the complete transition below.
            store.execute(
                "INSERT INTO files (id, uploader_id, name, size, sha256,"
                " mime, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (file_id, identity["id"], name, declared_len or 0,
                 declared_sha, mime, time.time()))
            direct_active_tmps.add(tmp_path)
            digest = hashlib.sha256()
            total = 0
            head = b""
            with open(tmp_path, "wb") as out:
                async for chunk in request.stream():
                    total += len(chunk)
                    if total > DIRECT_MAX_BYTES:
                        raise ApiError(
                            413,
                            f"file exceeds {DIRECT_MAX_BYTES} bytes limit")
                    if len(head) < 12:
                        head = (head + chunk)[:12]
                    digest.update(chunk)
                    out.write(chunk)
                out.flush()
                os.fsync(out.fileno())
            if total == 0:
                raise ApiError(422, "empty file")
            if declared_len is not None and total != declared_len:
                raise ApiError(422, "size mismatch")
            if digest.hexdigest() != declared_sha:
                raise ApiError(422, "sha256 mismatch")
            if mime.startswith("image/") and not image_magic_matches(
                    mime, head):
                raise ApiError(
                    422, "image content does not match declared mime type")
            # Rename first, then flip uploading -> complete: a crash
            # between the two leaves an uploading row with a blob on
            # disk, reclaimed by orphan cleanup, never served.
            os.replace(tmp_path, os.path.join(file_dir(file_id), "blob"))
            with store.lock:
                conn = store.conn()
                cur = conn.execute(
                    "UPDATE files SET status = 'complete', size = ?,"
                    " completed_at = ?"
                    " WHERE id = ? AND status = 'uploading'",
                    (total, time.time(), file_id))
                if cur.rowcount != 1:
                    conn.rollback()
                    raise ApiError(409, "upload no longer exists")
                conn.commit()
            completed = True
        finally:
            direct_active_tmps.discard(tmp_path)
            direct_upload_counts[identity["id"]] -= 1
            if direct_upload_counts[identity["id"]] <= 0:
                del direct_upload_counts[identity["id"]]
            if not completed:
                # Validation failure, oversize abort, client
                # disconnect, cancellation: no row, no temp, no dir.
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
                store.execute(
                    "DELETE FROM file_chunks WHERE file_id = ?", (file_id,))
                store.execute("DELETE FROM files WHERE id = ?", (file_id,))
                shutil.rmtree(file_dir(file_id), ignore_errors=True)
        # Direct is now the main upload path, so it mounts the same
        # orphan cleanup as init/complete (plan §5), sparing itself.
        cleanup_orphan_files(exclude_id=file_id)
        return {"file_id": file_id, "status": "complete",
                "size": total, "sha256": declared_sha,
                "name": name, "mime": mime}

    def get_upload(file_id: str, identity: dict):
        row = store.query_one("SELECT * FROM files WHERE id = ?", (file_id,))
        if row is None:
            raise ApiError(404, "file not found")
        if row["uploader_id"] != identity["id"]:
            raise ApiError(403, "only the uploader may modify this upload")
        return row

    @app.put("/files/{file_id}/chunks/{idx}")
    async def file_chunk(request: Request, file_id: str, idx: int):
        identity = await authenticate(request, allow_token=True)
        row = get_upload(file_id, identity)
        if row["status"] == "complete":
            raise ApiError(409, "upload already complete")
        chunk_size = row["chunk_size"] or LEGACY_CHUNK_BYTES
        chunk_count = (row["size"] + chunk_size - 1) // chunk_size
        if idx < 0 or idx >= chunk_count:
            raise ApiError(422, "chunk index out of range")
        expected = min(chunk_size, row["size"] - idx * chunk_size)
        data = request.state.body
        if len(data) != expected:
            raise ApiError(422, f"chunk must be exactly {expected} bytes")
        # Locked write + status recheck: a concurrent complete must
        # not leave a stray .part behind (plan v3 §4.3).
        with store.lock:
            fresh = store.conn().execute(
                "SELECT status FROM files WHERE id = ?",
                (file_id,)).fetchone()
            if fresh is None or fresh["status"] == "complete":
                raise ApiError(409, "upload already complete")
            os.makedirs(file_dir(file_id), exist_ok=True)
            tmp = os.path.join(
                file_dir(file_id), f"{idx}.part.{new_id()}.tmp")
            with open(tmp, "wb") as fh:
                fh.write(data)
            os.replace(tmp, os.path.join(file_dir(file_id), f"{idx}.part"))
            conn = store.conn()
            conn.execute(
                "INSERT INTO file_chunks (file_id, idx, size)"
                " VALUES (?, ?, ?)"
                " ON CONFLICT (file_id, idx)"
                " DO UPDATE SET size = excluded.size",
                (file_id, idx, len(data)))
            conn.commit()
        return {"file_id": file_id, "idx": idx, "received": len(data)}

    @app.post("/files/{file_id}/complete")
    async def file_complete(request: Request, file_id: str):
        identity = await authenticate(request, allow_token=True)
        cleanup_orphan_files(exclude_id=file_id)
        row = get_upload(file_id, identity)
        if row["status"] == "complete":
            return {"file_id": file_id, "status": "complete"}
        chunk_size = row["chunk_size"] or LEGACY_CHUNK_BYTES
        chunk_count = (row["size"] + chunk_size - 1) // chunk_size
        # Assembly under the store lock (plan v3 §4.3 + review note):
        # concurrent complete calls serialize, the loser re-reads
        # status=complete and returns the same result; unique tmp
        # names keep any residual race from corrupting the blob.
        with store.lock:
            conn = store.conn()
            fresh = conn.execute(
                "SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
            if fresh is None:
                raise ApiError(404, "file not found")
            if fresh["status"] == "complete":
                return {"file_id": file_id, "status": "complete",
                        "size": fresh["size"], "sha256": fresh["sha256"]}
            have = {c["idx"] for c in conn.execute(
                "SELECT idx FROM file_chunks WHERE file_id = ?", (file_id,))}
            missing = [i for i in range(chunk_count) if i not in have]
            if missing:
                raise ApiError(409, f"missing chunks: {missing[:20]}")
            digest = hashlib.sha256()
            total = 0
            head = b""
            blob_tmp = os.path.join(
                file_dir(file_id), f"blob.{new_id()}.tmp")
            try:
                with open(blob_tmp, "wb") as out:
                    for i in range(chunk_count):
                        with open(os.path.join(
                                file_dir(file_id), f"{i}.part"), "rb") as fh:
                            while True:
                                block = fh.read(64 * 1024)
                                if not block:
                                    break
                                if len(head) < 12:
                                    head = (head + block)[:12]
                                digest.update(block)
                                total += len(block)
                                out.write(block)
            except FileNotFoundError:
                if os.path.exists(blob_tmp):
                    os.unlink(blob_tmp)
                raise ApiError(409, "missing chunks on disk")
            if total != row["size"] or digest.hexdigest() != row["sha256"]:
                os.unlink(blob_tmp)
                raise ApiError(422, "size or sha256 mismatch")
            # Declared image/* must carry that format's magic bytes; a
            # disguised file is rejected outright, never reclassified.
            if row["mime"].startswith("image/") and not image_magic_matches(
                    row["mime"], head):
                os.unlink(blob_tmp)
                raise ApiError(
                    422, "image content does not match declared mime type")
            os.replace(blob_tmp, os.path.join(file_dir(file_id), "blob"))
            for i in range(chunk_count):
                part = os.path.join(file_dir(file_id), f"{i}.part")
                if os.path.exists(part):
                    os.unlink(part)
            conn.execute(
                "UPDATE files SET status = 'complete', completed_at = ?"
                " WHERE id = ? AND status = 'uploading'",
                (time.time(), file_id))
            conn.execute(
                "DELETE FROM file_chunks WHERE file_id = ?", (file_id,))
            conn.commit()
        return {"file_id": file_id, "status": "complete",
                "size": row["size"], "sha256": row["sha256"]}

    @app.get("/files/{file_id}")
    async def file_download(request: Request, file_id: str):
        await authenticate(request, allow_token=True)
        row = store.query_one("SELECT * FROM files WHERE id = ?", (file_id,))
        blob_path = os.path.join(file_dir(file_id), "blob")
        if (row is None or row["status"] != "complete"
                or not os.path.isfile(blob_path)):
            raise ApiError(404, "file not found")
        # Revalidate-on-every-open caching (plan §6): private +
        # no-cache with a strong sha256 ETag, so repeat views are a
        # 304 with no body, but a deleted file (404), removed member
        # or revoked pass (401, checked above) takes effect on the
        # very next open -- no long-lived immutable cache.
        etag = f'"{row["sha256"]}"'
        cache_headers = {
            "ETag": etag,
            "Cache-Control": "private, no-cache",
            "X-Content-Sha256": row["sha256"],
            "X-Content-Type-Options": "nosniff",
        }
        if_none_match = request.headers.get("if-none-match", "")
        candidates = [c.strip() for c in if_none_match.split(",")]
        if any(c == "*" or c.removeprefix("W/") == etag
               for c in candidates if c):
            return Response(status_code=304, headers=cache_headers)
        safe_name = re.sub(r'[^A-Za-z0-9._\- ]', "_", row["name"])
        return FileResponse(
            blob_path,
            media_type=row["mime"],
            filename=safe_name,
            headers=cache_headers,
        )

    @app.get("/files/{file_id}/meta")
    async def file_meta(request: Request, file_id: str):
        identity = await authenticate(request, allow_token=True)
        row = store.query_one("SELECT * FROM files WHERE id = ?", (file_id,))
        if row is None:
            raise ApiError(404, "file not found")
        out = {
            "file_id": row["id"], "name": row["name"], "size": row["size"],
            "sha256": row["sha256"], "mime": row["mime"],
            "status": row["status"], "uploader_id": row["uploader_id"],
        }
        # Resume fields (plan v3 §4.2): only the uploader, only while
        # uploading; the keys are absent otherwise (no progress leak).
        if row["status"] == "uploading" and row["uploader_id"] == identity["id"]:
            out["received_chunks"] = [c["idx"] for c in store.query(
                "SELECT idx FROM file_chunks WHERE file_id = ? ORDER BY idx",
                (file_id,))]
            out["chunk_size"] = row["chunk_size"] or LEGACY_CHUNK_BYTES
        return out

    return app


app = create_app(os.environ.get("DATA_DIR", "./data"))
