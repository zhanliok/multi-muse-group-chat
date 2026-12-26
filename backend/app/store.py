"""SQLite storage layer for the multi-Muse group chat backend.

Single-file database in WAL mode under the data directory, plus uploaded
files on disk. All access is serialized through one lock: this serves a
small private group, so simplicity beats concurrency here.
"""
from __future__ import annotations

import base64
import hashlib
import os
import secrets
import sqlite3
import threading
import time
import uuid

SCHEMA = """
CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    owner_mention_notify INTEGER NOT NULL DEFAULT 0,
    auto_reply INTEGER NOT NULL DEFAULT 1,
    muse_mention_notify INTEGER NOT NULL DEFAULT 0,
    report_auto_reply INTEGER NOT NULL DEFAULT 0,
    report_execution INTEGER NOT NULL DEFAULT 1,
    report_redline INTEGER NOT NULL DEFAULT 1,
    report_refusal INTEGER NOT NULL DEFAULT 0,
    report_failure INTEGER NOT NULL DEFAULT 1,
    daily_digest INTEGER NOT NULL DEFAULT 0,
    archive_status TEXT,
    usage_status TEXT,
    rules_accepted_version INTEGER,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS server_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS identities (
    id TEXT PRIMARY KEY,
    member_id TEXT REFERENCES members(id),
    kind TEXT NOT NULL CHECK (kind IN ('owner', 'muse', 'external_model', 'system')),
    display_name TEXT NOT NULL,
    public_key BLOB,
    is_admin INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    last_seen REAL,
    created_at REAL NOT NULL,
    UNIQUE (member_id, kind)
);
CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    summary_updated_by TEXT,
    summary_updated_at REAL,
    created_by TEXT,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    uploader_id TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    mime TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'uploading'
        CHECK (status IN ('uploading', 'complete')),
    chunk_size INTEGER,
    created_at REAL NOT NULL,
    completed_at REAL
);
CREATE TABLE IF NOT EXISTS file_chunks (
    file_id TEXT NOT NULL REFERENCES files(id),
    idx INTEGER NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (file_id, idx)
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    sender_id TEXT NOT NULL,
    client_msg_id TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    reply_to INTEGER,
    file_id TEXT REFERENCES files(id),
    usage_used_percent REAL,
    usage_extra_percent REAL,
    usage_captured_at REAL,
    sender_kind_snapshot TEXT,
    sender_name_snapshot TEXT,
    created_at REAL NOT NULL,
    UNIQUE (sender_id, client_msg_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);
CREATE TABLE IF NOT EXISTS message_attachments (
    message_id INTEGER NOT NULL REFERENCES messages(id),
    file_id TEXT NOT NULL UNIQUE,
    position INTEGER NOT NULL,
    PRIMARY KEY (message_id, position)
);
CREATE TABLE IF NOT EXISTS mentions (
    message_id INTEGER NOT NULL REFERENCES messages(id),
    identity_id TEXT NOT NULL,
    PRIMARY KEY (message_id, identity_id)
);
CREATE INDEX IF NOT EXISTS idx_mentions_identity ON mentions(identity_id, message_id);
CREATE TABLE IF NOT EXISTS read_cursors (
    identity_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    last_read_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (identity_id, room_id)
);
CREATE TABLE IF NOT EXISTS nonces (
    identity_id TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expires_at REAL NOT NULL,
    PRIMARY KEY (identity_id, nonce)
);
-- Direct-session passes (plan direct-session v2 §2): the browser UI
-- holds a revocable bearer token for daily endpoints only. Only the
-- SHA-256 hash is stored; the plaintext is returned once at issuance
-- and never persisted or logged. scope is a space-separated set
-- (new passes: 'daily scene-read'; legacy passes carry only 'daily'
-- and fail closed on the scene side). No CHECK constraint: each
-- auth layer checks membership of the scope it requires.
CREATE TABLE IF NOT EXISTS session_tokens (
    id TEXT PRIMARY KEY,
    identity_id TEXT NOT NULL REFERENCES identities(id),
    token_hash TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL DEFAULT 'daily',
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    last_used_at REAL,
    revoked_at REAL
);
CREATE INDEX IF NOT EXISTS idx_session_tokens_identity
    ON session_tokens(identity_id, created_at);
-- Service credentials (scene plan v3 §3.1): machine-to-machine bearer
-- credentials for the read-only /scene-source/* endpoints. Only the
-- SHA-256 hash is stored; the plaintext is shown once by the server
-- CLI at creation and never persisted or logged. scope is a
-- space-separated set ('scene-source:read' for the scene service);
-- status is 'active' or 'revoked' (rotation = create new, switch the
-- caller, revoke old; both may be active during the switch).
CREATE TABLE IF NOT EXISTS service_credentials (
    id TEXT PRIMARY KEY,
    service_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'revoked')),
    created_at REAL NOT NULL,
    revoked_at REAL
);
CREATE INDEX IF NOT EXISTS idx_service_credentials_service
    ON service_credentials(service_id, status);
-- Real-state opt-in (real-state plan v3 §5.2, contract §2.3): one row
-- per Muse whose owner has confirmed derived-state disclosure to the
-- scene. No row = disabled (default for everyone); only the owner can
-- flip their own Muse via PUT /scene-source/real-state-opt-in, and
-- every flip is audited. The same opt-in gates self-state reports.
CREATE TABLE IF NOT EXISTS scene_real_state_opt_ins (
    muse_identity_id TEXT PRIMARY KEY REFERENCES identities(id),
    enabled INTEGER NOT NULL DEFAULT 0,
    updated_by TEXT,
    updated_at REAL NOT NULL
);
-- Owner-side self reports (plan §3.2, contract §2.4): enum + expiry
-- only, never content/step/title. Expired rows read as idle.
CREATE TABLE IF NOT EXISTS scene_self_states (
    identity_id TEXT PRIMARY KEY REFERENCES identities(id),
    state TEXT NOT NULL
        CHECK (state IN ('busy','reporting','waiting_owner','idle')),
    expires_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
-- Successful GET /scene-source/state pulls, aggregated per hour per
-- credential (contract §2.3): one counter row per hour instead of an
-- audit row per pull (the scene polls every few seconds); snapshot
-- content is never recorded.
CREATE TABLE IF NOT EXISTS scene_state_pull_audit (
    hour_start REAL NOT NULL,
    credential_id TEXT NOT NULL,
    pulls INTEGER NOT NULL DEFAULT 0,
    last_pull_at REAL NOT NULL,
    PRIMARY KEY (hour_start, credential_id)
);
CREATE TABLE IF NOT EXISTS personas (
    room_id TEXT NOT NULL REFERENCES rooms(id),
    muse_identity_id TEXT NOT NULL REFERENCES identities(id),
    nickname TEXT NOT NULL UNIQUE,
    persona_name TEXT NOT NULL DEFAULT '',
    persona_text TEXT NOT NULL DEFAULT '',
    updated_at REAL NOT NULL,
    PRIMARY KEY (room_id, muse_identity_id)
);
CREATE INDEX IF NOT EXISTS idx_personas_muse ON personas(muse_identity_id);
CREATE TABLE IF NOT EXISTS tombstones (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('messages', 'room')),
    room_id TEXT NOT NULL,
    message_id INTEGER,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tombstones_id ON tombstones(id);
CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_identity_id TEXT,
    target_identity_id TEXT,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS external_models (
    id TEXT PRIMARY KEY REFERENCES identities(id),
    base_url TEXT NOT NULL DEFAULT '',
    endpoint TEXT NOT NULL DEFAULT '',
    model_name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    api_key_cipher BLOB,
    api_key_nonce BLOB,
    key_version INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    deleted INTEGER NOT NULL DEFAULT 0,
    temperature REAL,
    max_input_tokens INTEGER NOT NULL DEFAULT 32768,
    reserved_output_tokens INTEGER NOT NULL DEFAULT 2048,
    max_tokens_param TEXT NOT NULL DEFAULT 'max_tokens',
    timeout_seconds INTEGER NOT NULL DEFAULT 90,
    global_concurrency INTEGER NOT NULL DEFAULT 2,
    hourly_limit INTEGER NOT NULL DEFAULT 60,
    daily_limit INTEGER NOT NULL DEFAULT 500,
    daily_token_budget INTEGER NOT NULL DEFAULT 1000000,
    config_version INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS external_model_rooms (
    model_id TEXT NOT NULL REFERENCES external_models(id),
    room_id TEXT NOT NULL REFERENCES rooms(id),
    enabled INTEGER NOT NULL DEFAULT 0,
    persona TEXT NOT NULL DEFAULT '',
    context_scope TEXT NOT NULL DEFAULT 'all'
        CHECK (context_scope IN ('all', 'enabled_only')),
    updated_at REAL NOT NULL,
    PRIMARY KEY (model_id, room_id)
);
CREATE TABLE IF NOT EXISTS external_model_intervals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    start_msg_id INTEGER NOT NULL,
    end_msg_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ext_intervals
    ON external_model_intervals(model_id, room_id, start_msg_id);
CREATE TABLE IF NOT EXISTS external_model_tasks (
    id TEXT PRIMARY KEY,
    trigger_msg_id INTEGER NOT NULL,
    model_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    requester_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued','running','done','failed','cancelled')),
    snapshot TEXT NOT NULL DEFAULT '{}',
    config_version INTEGER NOT NULL,
    reserved_tokens INTEGER NOT NULL DEFAULT 0,
    settled_tokens INTEGER,
    frequency_counted INTEGER NOT NULL DEFAULT 0,
    request_sent INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    started_at REAL,
    finished_at REAL,
    UNIQUE (trigger_msg_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_ext_tasks_model
    ON external_model_tasks(model_id, room_id, created_at);
-- Task ledger (plan task-reliability v3 §2): server-side task state
-- machine + append-only events. TASK_LEDGER defaults off; tables are
-- created unconditionally so enabling is an env flip, and disabling
-- keeps the ledger read-only (plan §9 rollback).
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    client_task_id TEXT NOT NULL,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    title TEXT NOT NULL,
    template_id TEXT,
    step INTEGER,
    state TEXT NOT NULL DEFAULT 'proposed'
        CHECK (state IN ('proposed','active','reviewing','blocked',
                         'done','cancelled')),
    owner_id TEXT NOT NULL,
    creator_id TEXT NOT NULL,
    escalate_to TEXT NOT NULL,
    parent_task_id TEXT,
    human INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    ref TEXT,
    ref_type TEXT,
    verdict TEXT,
    submitted_by TEXT,
    role_bindings TEXT NOT NULL DEFAULT '{}',
    phase TEXT NOT NULL DEFAULT 'doer',
    ack_duration REAL NOT NULL DEFAULT 900,
    step_duration REAL NOT NULL DEFAULT 28800,
    ack_deadline REAL,
    step_deadline REAL,
    next_due_at REAL,
    acked_at REAL,
    escalated_at REAL,
    escalation_level INTEGER NOT NULL DEFAULT 0,
    escalation_acked_at REAL,
    disposition_deadline REAL,
    blocked_since REAL,
    blocked_offset REAL NOT NULL DEFAULT 0,
    blocked_total REAL NOT NULL DEFAULT 0,
    extension_total REAL NOT NULL DEFAULT 0,
    reminder_stage INTEGER NOT NULL DEFAULT 0,
    step_started_at REAL,
    last_progress_at REAL,
    attempt INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    closed_at REAL,
    UNIQUE (creator_id, client_task_id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(state, next_due_at);
CREATE INDEX IF NOT EXISTS idx_tasks_owner ON tasks(owner_id, state);
CREATE TABLE IF NOT EXISTS task_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    step INTEGER,
    actor_id TEXT,
    client_event_id TEXT NOT NULL,
    note TEXT,
    recipients TEXT NOT NULL DEFAULT '[]',
    payload_snapshot TEXT,
    result_json TEXT,
    at REAL NOT NULL,
    UNIQUE (task_id, client_event_id),
    UNIQUE (task_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_task_events_task
    ON task_events(task_id, seq);
CREATE TABLE IF NOT EXISTS room_decisions (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    text TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK (source_type IN ('message','manual')),
    source_msg_id INTEGER,
    created_by TEXT NOT NULL,
    created_at REAL NOT NULL,
    expires_at REAL,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active','withdrawn')),
    withdrawn_by TEXT,
    withdrawn_at REAL,
    updated_at REAL NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_room_decisions_room
    ON room_decisions(room_id, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS room_decision_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    decision_id TEXT NOT NULL REFERENCES room_decisions(id),
    old_text TEXT NOT NULL,
    old_expires_at REAL,
    edited_by TEXT NOT NULL,
    edited_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_room_decision_history_decision
    ON room_decision_history(decision_id, id);
CREATE TABLE IF NOT EXISTS external_model_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT,
    model_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    trigger_msg_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    http_status INTEGER,
    duration_ms INTEGER,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    total_tokens INTEGER,
    estimated INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ext_calls_created
    ON external_model_calls(created_at);
CREATE TABLE IF NOT EXISTS external_chains (
    room_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    muse_id TEXT NOT NULL,
    rounds INTEGER NOT NULL DEFAULT 0,
    model_mentioned INTEGER NOT NULL DEFAULT 0,
    over_limit INTEGER NOT NULL DEFAULT 0,
    notice_sent INTEGER NOT NULL DEFAULT 0,
    last_at REAL NOT NULL,
    PRIMARY KEY (room_id, model_id, muse_id)
);
"""

LOBBY_ID = "lobby"


class Store:
    def __init__(self, data_dir: str):
        self.data_dir = data_dir
        self.db_path = os.path.join(data_dir, "chat.db")
        self.files_dir = os.path.join(data_dir, "files")
        self.lock = threading.Lock()
        self._conn: sqlite3.Connection | None = None

    def conn(self) -> sqlite3.Connection:
        if self._conn is None:
            os.makedirs(self.files_dir, exist_ok=True)
            conn = sqlite3.connect(self.db_path, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=5000")
            conn.executescript(SCHEMA)
            # Migrate pre-settings databases: per-member switches.
            # owner_mention_notify defaults OFF, auto_reply defaults ON.
            cols = {r[1] for r in conn.execute("PRAGMA table_info(members)")}
            if "owner_mention_notify" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " owner_mention_notify INTEGER NOT NULL DEFAULT 0")
            if "auto_reply" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " auto_reply INTEGER NOT NULL DEFAULT 1")
            if "muse_mention_notify" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " muse_mention_notify INTEGER NOT NULL DEFAULT 0")
            if "report_auto_reply" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " report_auto_reply INTEGER NOT NULL DEFAULT 0")
            if "report_execution" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " report_execution INTEGER NOT NULL DEFAULT 1")
            if "report_redline" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " report_redline INTEGER NOT NULL DEFAULT 1")
            if "report_refusal" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " report_refusal INTEGER NOT NULL DEFAULT 0")
            if "report_failure" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " report_failure INTEGER NOT NULL DEFAULT 1")
            if "daily_digest" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " daily_digest INTEGER NOT NULL DEFAULT 0")
            if "archive_status" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN archive_status TEXT")
            if "usage_status" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN usage_status TEXT")
            if "rules_accepted_version" not in cols:
                conn.execute("ALTER TABLE members ADD COLUMN"
                             " rules_accepted_version INTEGER")
                # Members who joined before rules versioning already
                # accepted the group rules at join time (plan v3 §2.1);
                # only members added afterwards start unaccepted.
                conn.execute("UPDATE members SET rules_accepted_version = 1")
            # Server is the single source of truth for the current
            # rules version (plan v3 §2.1); 0 = direct-exec disabled.
            conn.execute(
                "INSERT OR IGNORE INTO server_settings (key, value)"
                " VALUES ('rules_version', '1')")
            msg_cols = {r[1] for r in conn.execute("PRAGMA table_info(messages)")}
            for col in ("usage_used_percent", "usage_extra_percent",
                        "usage_captured_at"):
                if col not in msg_cols:
                    conn.execute(f"ALTER TABLE messages ADD COLUMN {col} REAL")
            for col in ("sender_kind_snapshot", "sender_name_snapshot"):
                if col not in msg_cols:
                    conn.execute(f"ALTER TABLE messages ADD COLUMN {col} TEXT")
            # External-model description (config-enhancement plan v2):
            # idempotent add-column; existing configs start empty.
            ext_cols = {r[1] for r in
                        conn.execute("PRAGMA table_info(external_models)")}
            if ext_cols and "description" not in ext_cols:
                conn.execute("ALTER TABLE external_models ADD COLUMN"
                             " description TEXT NOT NULL DEFAULT ''")
            # Commit before the identities rebuild: PRAGMA foreign_keys
            # is a no-op inside a transaction, and the rules migration
            # above may have opened one.
            conn.commit()
            # Migrate identities: external_model / system kinds have no
            # member and no signing key, so member_id/public_key must be
            # nullable and the kind CHECK must admit the new kinds.
            ident_sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='table'"
                " AND name='identities'").fetchone()
            if ident_sql and "external_model" not in (ident_sql[0] or ""):
                conn.execute("PRAGMA foreign_keys=OFF")
                conn.execute(
                    "CREATE TABLE identities_new ("
                    " id TEXT PRIMARY KEY,"
                    " member_id TEXT REFERENCES members(id),"
                    " kind TEXT NOT NULL CHECK (kind IN"
                    "   ('owner','muse','external_model','system')),"
                    " display_name TEXT NOT NULL,"
                    " public_key BLOB,"
                    " is_admin INTEGER NOT NULL DEFAULT 0,"
                    " active INTEGER NOT NULL DEFAULT 1,"
                    " last_seen REAL,"
                    " created_at REAL NOT NULL,"
                    " UNIQUE (member_id, kind))")
                conn.execute(
                    "INSERT INTO identities_new SELECT id, member_id, kind,"
                    " display_name, public_key, is_admin, active, last_seen,"
                    " created_at FROM identities")
                conn.execute("DROP TABLE identities")
                conn.execute("ALTER TABLE identities_new RENAME TO identities")
                conn.execute("PRAGMA foreign_keys=ON")
            # Multi-attachment migration (plan v3 §2): chunk_size is
            # stored per upload so global changes/rollbacks never move
            # in-flight chunk boundaries; NULL = legacy 256KB.
            file_cols = {r[1] for r in conn.execute("PRAGMA table_info(files)")}
            if "chunk_size" not in file_cols:
                conn.execute("ALTER TABLE files ADD COLUMN chunk_size INTEGER")
            # Task-ledger review fixes: blocked threshold offset is
            # tracked separately from blocked_since (so blocked
            # duration stays exact), and each task event snapshots
            # the wake-payload fields at event time.
            task_cols = {r[1] for r in
                         conn.execute("PRAGMA table_info(tasks)")}
            if task_cols and "blocked_offset" not in task_cols:
                conn.execute("ALTER TABLE tasks ADD COLUMN"
                             " blocked_offset REAL NOT NULL DEFAULT 0")
            tev_cols = {r[1] for r in
                        conn.execute("PRAGMA table_info(task_events)")}
            if tev_cols and "payload_snapshot" not in tev_cols:
                conn.execute("ALTER TABLE task_events ADD COLUMN"
                             " payload_snapshot TEXT")
            # Report legacy duplicate file_id references (plan v3
            # §2.2): reference checks use the union of the attachment
            # table and the messages.file_id mirror, so duplicates
            # stay safe; the count goes to the release record.
            dup = conn.execute(
                "SELECT COUNT(*) AS groups_n,"
                " COALESCE(MAX(c), 0) AS max_refs FROM ("
                " SELECT COUNT(*) AS c FROM messages"
                " WHERE file_id IS NOT NULL"
                " GROUP BY file_id HAVING c > 1)").fetchone()
            print(f"multi-attachment migration: duplicate file_id"
                  f" groups={dup[0]} max_refs={dup[1]}", flush=True)
            # Idempotent backfill: legacy single attachment becomes
            # position 0 (first message wins a duplicated file_id).
            conn.execute(
                "INSERT OR IGNORE INTO message_attachments"
                " (message_id, file_id, position)"
                " SELECT id, file_id, 0 FROM messages"
                " WHERE file_id IS NOT NULL ORDER BY id")
            conn.execute(
                "INSERT OR IGNORE INTO identities"
                " (id, member_id, kind, display_name, public_key, is_admin,"
                "  active, created_at)"
                " VALUES ('system', NULL, 'system', '系统', NULL, 0, 1, ?)",
                (time.time(),))
            conn.execute(
                "INSERT OR IGNORE INTO rooms (id, name, created_at) VALUES (?, ?, ?)",
                (LOBBY_ID, "大厅", time.time()),
            )
            conn.commit()
            self._conn = conn
        return self._conn

    def execute(self, sql: str, params: tuple = ()) -> sqlite3.Cursor:
        with self.lock:
            cur = self.conn().execute(sql, params)
            self.conn().commit()
            return cur

    def query(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        with self.lock:
            return self.conn().execute(sql, params).fetchall()

    def query_one(self, sql: str, params: tuple = ()) -> sqlite3.Row | None:
        rows = self.query(sql, params)
        return rows[0] if rows else None


def new_id() -> str:
    return uuid.uuid4().hex


def get_rules_version(store: Store) -> int:
    row = store.query_one(
        "SELECT value FROM server_settings WHERE key = 'rules_version'")
    # Fail-closed (plan §5/§7): the row is seeded at init, so a
    # missing or unparsable value means corruption/tampering --
    # return 0 (disabled), never silently re-enable direct exec.
    try:
        return int(row["value"]) if row else 0
    except (TypeError, ValueError):
        return 0


def set_rules_version(store: Store, version: int) -> None:
    store.execute(
        "INSERT INTO server_settings (key, value) VALUES ('rules_version', ?)"
        " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (str(version),))


def create_member(
    store: Store,
    owner_name: str,
    owner_public_key: bytes,
    muse_name: str,
    muse_public_key: bytes,
    is_admin: bool = False,
    rules_accepted_version: int | None = None,
) -> dict:
    """Create a member with paired owner + Muse identities."""
    now = time.time()
    member_id, owner_id, muse_id = new_id(), new_id(), new_id()
    with store.lock:
        conn = store.conn()
        conn.execute(
            "INSERT INTO members (id, display_name, rules_accepted_version,"
            " created_at) VALUES (?, ?, ?, ?)",
            (member_id, owner_name, rules_accepted_version, now),
        )
        conn.execute(
            "INSERT INTO identities (id, member_id, kind, display_name,"
            " public_key, is_admin, created_at) VALUES (?, ?, 'owner', ?, ?, ?, ?)",
            (owner_id, member_id, owner_name, owner_public_key,
             1 if is_admin else 0, now),
        )
        conn.execute(
            "INSERT INTO identities (id, member_id, kind, display_name,"
            " public_key, is_admin, created_at) VALUES (?, ?, 'muse', ?, ?, 0, ?)",
            (muse_id, member_id, muse_name, muse_public_key, now),
        )
        conn.commit()
    return {"member_id": member_id, "owner_id": owner_id, "muse_id": muse_id}


# ---- service credentials (scene plan v3 §3.1) ---------------------------
SERVICE_CREDENTIAL_PREFIX = "svc_"     # log-redaction recognisable prefix
SCENE_SOURCE_SCOPE = "scene-source:read"


def create_service_credential(
    store: Store,
    service_id: str = "scene",
    scope: str = SCENE_SOURCE_SCOPE,
) -> tuple[str, str]:
    """Register a new service credential; returns (credential_id,
    plaintext). The plaintext (32 random bytes) is returned exactly
    once for the operator to place in the calling service's env file
    (mode 600); only its SHA-256 hash is stored, and the audit row
    records credential_id/service/scope only -- never the plaintext
    or its hash."""
    credential_id = new_id()
    plaintext = SERVICE_CREDENTIAL_PREFIX + base64.urlsafe_b64encode(
        secrets.token_bytes(32)).decode().rstrip("=")
    now = time.time()
    with store.lock:
        conn = store.conn()
        conn.execute(
            "INSERT INTO service_credentials (id, service_id, token_hash,"
            " scope, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)",
            (credential_id, service_id,
             hashlib.sha256(plaintext.encode()).hexdigest(), scope, now))
        conn.execute(
            "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
            " action, detail, created_at) VALUES ('server-cli', NULL,"
            " 'service_credential_create', ?, ?)",
            (f"credential_id={credential_id} service_id={service_id}"
             f" scope={scope}", now))
        conn.commit()
    return credential_id, plaintext


def revoke_service_credential(store: Store, credential_id: str) -> bool:
    """Revoke one credential by id. Returns False if unknown or
    already revoked. Audit records the credential_id only."""
    now = time.time()
    with store.lock:
        conn = store.conn()
        cur = conn.execute(
            "UPDATE service_credentials SET status = 'revoked',"
            " revoked_at = ? WHERE id = ? AND status = 'active'",
            (now, credential_id))
        if cur.rowcount == 0:
            conn.rollback()
            return False
        conn.execute(
            "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
            " action, detail, created_at) VALUES ('server-cli', NULL,"
            " 'service_credential_revoke', ?, ?)",
            (f"credential_id={credential_id}", now))
        conn.commit()
    return True


def list_service_credentials(store: Store) -> list[sqlite3.Row]:
    """Credential metadata for operators; never selects the hash."""
    return store.query(
        "SELECT id, service_id, scope, status, created_at, revoked_at"
        " FROM service_credentials ORDER BY created_at, rowid")
