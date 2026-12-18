"""Rules-version sync tests (three-issues plan v3 acceptance 1/2/3).

Local test instance only; production admin/members are never touched.
Decision logic itself is unit-tested in client/test/rules.test.mjs;
here we verify the server issues the right facts.
"""
import base64
import os
import sys

import pytest
from nacl.signing import SigningKey

sys.path.insert(0, os.path.dirname(__file__))
from test_api import Identity, call, env  # noqa: E402,F401  (fixture reuse)


def bootstrap(env, who):
    resp = call(env["client"], who, "GET", "/bootstrap")
    assert resp.status_code == 200, resp.text
    return resp.json()


def admin_flags(env, who):
    data = bootstrap(env, who)
    return {i["id"]: i["is_admin"]
            for m in data["members"] for i in m["identities"]}


def test_rules_state_issued_in_bootstrap_and_events(env):
    data = bootstrap(env, env["member"])
    assert data["rules_version"] == 1
    # Added via admin API without pre-acceptance: not accepted yet.
    assert data["rules_accepted_version"] is None
    resp = call(env["client"], env["member_muse"], "GET",
                "/events?after_id=0&timeout=0&scope=mentions")
    assert resp.status_code == 200
    assert resp.json()["rules_version"] == 1
    assert resp.json()["rules_accepted_version"] is None


def test_acceptance2_newcomer_accepts_then_direct_facts(env):
    # Muse identity cannot accept on the owner's behalf.
    resp = call(env["client"], env["member_muse"], "PUT",
                "/me/rules-acceptance", {"version": 1})
    assert resp.status_code == 403
    # Stale/future version rejected; current version recorded.
    resp = call(env["client"], env["member"], "PUT",
                "/me/rules-acceptance", {"version": 99})
    assert resp.status_code == 422
    resp = call(env["client"], env["member"], "PUT",
                "/me/rules-acceptance", {"version": 1})
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"rules_version": 1,
                           "rules_accepted_version": 1}
    assert bootstrap(env, env["member"])["rules_accepted_version"] == 1


def test_acceptance1_admin_transfer_syncs_via_bootstrap(env):
    before = admin_flags(env, env["member_muse"])
    assert before[env["admin"].id] is True
    assert before[env["member"].id] is False
    resp = call(env["client"], env["admin"], "POST", "/admin/transfer",
                {"member_id": env["member_id"], "confirm": True})
    assert resp.status_code == 200, resp.text
    after = admin_flags(env, env["member_muse"])
    assert after[env["admin"].id] is False  # old admin auto-expires
    assert after[env["member"].id] is True   # new admin takes effect


def test_rules_version_disable_and_rollback(env):
    # Non-admin cannot change the rules version.
    resp = call(env["client"], env["member"], "PUT",
                "/admin/rules-version", {"version": 0})
    assert resp.status_code == 403
    call(env["client"], env["member"], "PUT",
         "/me/rules-acceptance", {"version": 1})
    # Admin disables direct-exec group-wide (rollback §7).
    resp = call(env["client"], env["admin"], "PUT",
                "/admin/rules-version", {"version": 0})
    assert resp.status_code == 200, resp.text
    assert bootstrap(env, env["member"])["rules_version"] == 0
    # Bump to 2: members accepted on 1 are no longer current.
    resp = call(env["client"], env["admin"], "PUT",
                "/admin/rules-version", {"version": 2})
    assert resp.status_code == 200
    data = bootstrap(env, env["member"])
    assert data["rules_version"] == 2
    assert data["rules_accepted_version"] == 1
    # Roll back to 1.
    resp = call(env["client"], env["admin"], "PUT",
                "/admin/rules-version", {"version": 1})
    assert resp.json()["previous_rules_version"] == 2
    assert bootstrap(env, env["member"])["rules_version"] == 1


def test_add_member_with_pre_acceptance(env):
    owner_key, muse_key = SigningKey.generate(), SigningKey.generate()
    payload = {
        "owner_name": "Newbie",
        "owner_public_key": base64.b64encode(
            bytes(owner_key.verify_key)).decode(),
        "muse_name": "Newbie Muse",
        "muse_public_key": base64.b64encode(
            bytes(muse_key.verify_key)).decode(),
        "rules_accepted_version": 1,
    }
    resp = call(env["client"], env["admin"], "POST", "/admin/members",
                payload)
    assert resp.status_code == 201, resp.text
    assert resp.json()["rules_accepted_version"] == 1
    # Pre-acceptance of a non-current version is rejected.
    payload["owner_name"] = "Other"
    payload["muse_name"] = "Other Muse"
    payload["rules_accepted_version"] = 7
    resp = call(env["client"], env["admin"], "POST", "/admin/members",
                payload)
    assert resp.status_code == 422


def test_existing_members_backfilled_on_migration(tmp_path):
    # Simulate a pre-rules database: members table without the column.
    import sqlite3
    import time as _time

    from app.store import Store, get_rules_version

    data_dir = str(tmp_path / "old")
    os.makedirs(data_dir)
    conn = sqlite3.connect(os.path.join(data_dir, "chat.db"))
    conn.execute(
        "CREATE TABLE members (id TEXT PRIMARY KEY,"
        " display_name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,"
        " created_at REAL NOT NULL)")
    conn.execute("INSERT INTO members VALUES ('m1', 'Old', 1, ?)",
                 (_time.time(),))
    conn.commit()
    conn.close()
    store = Store(data_dir)
    row = store.query_one(
        "SELECT rules_accepted_version FROM members WHERE id = 'm1'")
    assert row["rules_accepted_version"] == 1
    assert get_rules_version(store) == 1


def test_rules_version_missing_or_corrupt_fails_closed(tmp_path):
    # Seeded at init; missing/corrupt afterwards must disable (0),
    # never silently re-enable direct exec.
    from app.store import Store, get_rules_version, set_rules_version

    store = Store(str(tmp_path / "db"))
    assert get_rules_version(store) == 1
    set_rules_version(store, 0)
    store.execute(
        "UPDATE server_settings SET value = 'x'"
        " WHERE key = 'rules_version'")
    assert get_rules_version(store) == 0
    store.execute("DELETE FROM server_settings WHERE key = 'rules_version'")
    assert get_rules_version(store) == 0
