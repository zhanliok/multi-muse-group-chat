"""Local admin CLI. Run on the server host / inside the container only.

It never generates or stores private keys: identities are created from
public keys that each owner/Muse generated in their own environment.

Usage:
    python -m app.cli init-admin --data-dir /data \
        --owner-name NAME --owner-pubkey BASE64 \
        --muse-name NAME --muse-pubkey BASE64
    python -m app.cli backup --data-dir /data --out /backup/chat-YYYYMMDD.db
    python -m app.cli list-members --data-dir /data
    python -m app.cli reset-admin --data-dir /data --identity-id OWNER_ID
    python -m app.cli service-credential create --data-dir /data \
        --secret-out /path/to/scene-service-credential.txt
    python -m app.cli service-credential list --data-dir /data
    python -m app.cli service-credential revoke --data-dir /data \
        --credential-id ID
"""
from __future__ import annotations

import argparse
import base64
import binascii
import os
import sqlite3
import sys
import time

from .store import (
    SCENE_SOURCE_SCOPE, Store, create_member, create_service_credential,
    list_service_credentials, revoke_service_credential,
)


def parse_pubkey(value: str, label: str) -> bytes:
    try:
        raw = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        sys.exit(f"{label}: not valid base64")
    if len(raw) != 32:
        sys.exit(f"{label}: must decode to 32 bytes (Ed25519 public key)")
    return raw


def cmd_init_admin(args) -> None:
    store = Store(args.data_dir)
    existing = store.query_one(
        "SELECT id FROM identities WHERE is_admin = 1 AND active = 1"
    )
    if existing is not None:
        sys.exit("an active admin already exists; refusing to create another")
    result = create_member(
        store,
        args.owner_name, parse_pubkey(args.owner_pubkey, "owner-pubkey"),
        args.muse_name, parse_pubkey(args.muse_pubkey, "muse-pubkey"),
        is_admin=True, rules_accepted_version=1,
    )
    print("admin member created:")
    for key, value in result.items():
        print(f"  {key}: {value}")
    print("keep these ids; clients sign requests with their identity id.")


def cmd_backup(args) -> None:
    """Consistent SQLite backup via the online backup API (WAL-safe)."""
    src_path = os.path.join(args.data_dir, "chat.db")
    if not os.path.exists(src_path):
        sys.exit(f"database not found: {src_path}")
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    src = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True)
    dst = sqlite3.connect(args.out)
    with dst:
        src.backup(dst)
    dst.close()
    src.close()
    print(f"backup written: {args.out}")
    print("also copy the files/ directory from the data dir for attachments.")


def cmd_reset_admin(args) -> None:
    """Server-owner fallback: make an existing owner identity the sole admin."""
    store = Store(args.data_dir)
    target = store.query_one(
        "SELECT i.* FROM identities i JOIN members m ON m.id = i.member_id"
        " WHERE i.id = ? AND i.active = 1 AND m.active = 1",
        (args.identity_id,),
    )
    if target is None:
        sys.exit("target identity not found or inactive")
    if target["kind"] != "owner":
        sys.exit("admin can only be an owner identity, not a Muse identity")
    with store.lock:
        conn = store.conn()
        conn.execute("UPDATE identities SET is_admin = 0 WHERE is_admin = 1")
        conn.execute(
            "UPDATE identities SET is_admin = 1 WHERE id = ?", (args.identity_id,))
        conn.execute(
            "INSERT INTO audit_log (actor_identity_id, target_identity_id,"
            " action, detail, created_at)"
            " VALUES ('server-cli', ?, 'admin_reset_cli', ?, ?)",
            (args.identity_id,
             f"reset-admin via server CLI to {args.identity_id}", time.time()),
        )
        conn.commit()
    print(f"admin reset: sole admin is now owner identity {args.identity_id}"
          f" ({target['display_name']})")


def cmd_list_members(args) -> None:
    store = Store(args.data_dir)
    for m in store.query("SELECT * FROM members ORDER BY created_at"):
        state = "active" if m["active"] else "removed"
        print(f"{m['id']}  {m['display_name']}  [{state}]")
        for i in store.query(
            "SELECT * FROM identities WHERE member_id = ? ORDER BY kind DESC",
            (m["id"],),
        ):
            admin = " admin" if i["is_admin"] else ""
            print(f"    {i['kind']:5s} {i['id']}  {i['display_name']}{admin}")


def cmd_service_credential_create(args) -> None:
    """Generate + register a service credential (scene plan v3 §3.1).

    The plaintext is shown exactly once: preferably written to
    --secret-out (created exclusively, mode 600) so it never lands in
    terminal scrollback/logs, then moved into the calling service's
    env file. Only the SHA-256 hash is stored server-side. Rotation:
    create a new credential, switch the caller, verify, then revoke
    the old one -- both stay valid during the switch."""
    if args.secret_out and os.path.exists(args.secret_out):
        sys.exit(f"--secret-out already exists, refusing to overwrite:"
                 f" {args.secret_out}")
    if args.secret_out and not os.path.isdir(
            os.path.dirname(os.path.abspath(args.secret_out))):
        sys.exit("--secret-out directory does not exist:"
                 f" {os.path.dirname(os.path.abspath(args.secret_out))}")
    store = Store(args.data_dir)
    credential_id, plaintext = create_service_credential(
        store, service_id=args.service_id, scope=args.scope)
    print(f"service credential created: credential_id={credential_id}"
          f" service_id={args.service_id} scope={args.scope}")
    if args.secret_out:
        fd = os.open(args.secret_out, os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                     0o600)
        try:
            os.write(fd, (plaintext + "\n").encode())
        finally:
            os.close(fd)
        print(f"plaintext written once to {args.secret_out} (mode 600);"
              " move it into the scene service env file, then delete"
              " this file. It is not stored anywhere else.")
    else:
        print("plaintext (shown once, store it in the scene service env"
              " file with mode 600; do not paste it into chat/logs):")
        print(plaintext)


def cmd_service_credential_list(args) -> None:
    store = Store(args.data_dir)
    rows = list_service_credentials(store)
    if not rows:
        print("no service credentials registered")
        return
    for r in rows:
        created = time.strftime("%Y-%m-%dT%H:%M:%SZ",
                                time.gmtime(r["created_at"]))
        print(f"{r['id']}  service_id={r['service_id']}"
              f" scope={r['scope']} status={r['status']}"
              f" created_at={created}")


def cmd_service_credential_revoke(args) -> None:
    store = Store(args.data_dir)
    if not revoke_service_credential(store, args.credential_id):
        sys.exit("credential not found or already revoked:"
                 f" {args.credential_id}")
    print(f"service credential revoked: credential_id={args.credential_id}")


def main() -> None:
    parser = argparse.ArgumentParser(prog="app.cli")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("init-admin", help="create the first admin member")
    p.add_argument("--data-dir", default=os.environ.get("DATA_DIR", "./data"))
    p.add_argument("--owner-name", required=True)
    p.add_argument("--owner-pubkey", required=True, help="base64 Ed25519 public key")
    p.add_argument("--muse-name", required=True)
    p.add_argument("--muse-pubkey", required=True, help="base64 Ed25519 public key")
    p.set_defaults(func=cmd_init_admin)

    p = sub.add_parser("backup", help="consistent SQLite backup")
    p.add_argument("--data-dir", default=os.environ.get("DATA_DIR", "./data"))
    p.add_argument("--out", required=True)
    p.set_defaults(func=cmd_backup)

    p = sub.add_parser(
        "reset-admin",
        help="fallback: make an existing owner identity the sole admin")
    p.add_argument("--data-dir", default=os.environ.get("DATA_DIR", "./data"))
    p.add_argument("--identity-id", required=True,
                   help="existing active owner identity id to become admin")
    p.set_defaults(func=cmd_reset_admin)

    p = sub.add_parser("list-members")
    p.add_argument("--data-dir", default=os.environ.get("DATA_DIR", "./data"))
    p.set_defaults(func=cmd_list_members)

    p = sub.add_parser(
        "service-credential",
        help="register/list/revoke service credentials"
             " (scene-source read-only API)")
    svc = p.add_subparsers(dest="svc_command", required=True)
    pc = svc.add_parser("create", help="generate and register a credential")
    pc.add_argument("--data-dir",
                    default=os.environ.get("DATA_DIR", "./data"))
    pc.add_argument("--service-id", default="scene",
                    help="calling service id (X-Service-Id); default scene")
    pc.add_argument("--scope", default=SCENE_SOURCE_SCOPE,
                    help="space-separated scopes;"
                         f" default {SCENE_SOURCE_SCOPE}")
    pc.add_argument("--secret-out", default=None,
                    help="write the plaintext once to this new file"
                         " (mode 600) instead of printing it")
    pc.set_defaults(func=cmd_service_credential_create)
    pl = svc.add_parser("list", help="list credential metadata (no secrets)")
    pl.add_argument("--data-dir",
                    default=os.environ.get("DATA_DIR", "./data"))
    pl.set_defaults(func=cmd_service_credential_list)
    pr = svc.add_parser("revoke", help="revoke a credential by id")
    pr.add_argument("--data-dir",
                    default=os.environ.get("DATA_DIR", "./data"))
    pr.add_argument("--credential-id", required=True)
    pr.set_defaults(func=cmd_service_credential_revoke)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
