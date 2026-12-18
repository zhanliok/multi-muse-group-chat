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
"""
from __future__ import annotations

import argparse
import base64
import binascii
import os
import sqlite3
import sys
import time

from .store import Store, create_member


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

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
