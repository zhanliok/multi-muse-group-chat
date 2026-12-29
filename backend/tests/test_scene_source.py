"""Scene-source read-only API tests: contract-freeze-v1 §2, plan §3.1.

Covers the bootstrap field whitelist + active-only filtering, service
credential failures (401 + audit without secrets), forwarded signature
verify (canonical string, ±120s, nonce replay), forwarded pass verify
(scene-read scope, legacy fail-closed), new-pass scope issuance, and
the server CLI credential lifecycle. Keys/credentials are generated
fresh per run, never stored.
"""
import base64
import hashlib
import json
import os
import stat
import sys
import time
import uuid

import pytest
from fastapi.testclient import TestClient
from nacl.signing import SigningKey

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from app import cli  # noqa: E402
from app.main import create_app  # noqa: E402
from app.store import (  # noqa: E402
    Store, create_member, create_service_credential,
)

PERSONA_SECRET = "persona-secret-text-must-not-leak"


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

    def forwarded(self, method="GET", path="/scene/bootstrap", body=b"",
                  ts=None, nonce=None):
        ts = int(time.time()) if ts is None else ts
        nonce = nonce or uuid.uuid4().hex
        body_sha256 = hashlib.sha256(body).hexdigest()
        canonical = "\n".join(
            [method.upper(), path, str(ts), nonce, body_sha256]).encode()
        return {
            "kind": "signature", "identity_id": self.id,
            "method": method, "path": path, "body_sha256": body_sha256,
            "timestamp": ts, "nonce": nonce,
            "signature": base64.b64encode(
                self.key.sign(canonical).signature).decode(),
        }


@pytest.fixture()
def env(tmp_path):
    data_dir = str(tmp_path / "data")
    store = Store(data_dir)
    admin_key, admin_muse_key = SigningKey.generate(), SigningKey.generate()
    a = create_member(store, "Admin", bytes(admin_key.verify_key),
                      "Admin Muse", bytes(admin_muse_key.verify_key),
                      is_admin=True)
    member_key, member_muse_key = SigningKey.generate(), SigningKey.generate()
    m = create_member(store, "Friend", bytes(member_key.verify_key),
                      "Friend Muse", bytes(member_muse_key.verify_key))
    # A dev room with personas for both Muses (persona_text must never
    # leave through scene-source), plus last_seen values to prove they
    # are not returned either.
    now = time.time()
    store.execute(
        "INSERT INTO rooms (id, name, created_by, created_at)"
        " VALUES ('room-dev', '项目研发', ?, ?)", (a["owner_id"], now))
    for muse_id, nickname in ((a["muse_id"], "技术0807"),
                              (m["muse_id"], "审查0107")):
        store.execute(
            "INSERT INTO personas (room_id, muse_identity_id, nickname,"
            " persona_name, persona_text, updated_at)"
            " VALUES ('room-dev', ?, ?, 'role', ?, ?)",
            (muse_id, nickname, PERSONA_SECRET, now))
    store.execute("UPDATE identities SET last_seen = ?", (now,))
    credential_id, credential = create_service_credential(store)
    app = create_app(data_dir)
    return {
        "client": TestClient(app), "data_dir": data_dir, "store": store,
        "admin": Identity(a["owner_id"], admin_key),
        "admin_muse": Identity(a["muse_id"], admin_muse_key),
        "member": Identity(m["owner_id"], member_key),
        "member_muse": Identity(m["muse_id"], member_muse_key),
        "admin_member_id": a["member_id"], "member_id": m["member_id"],
        "credential_id": credential_id, "credential": credential,
    }


def svc_headers(env, credential=None, service_id="scene"):
    return {"Authorization": f"Bearer {credential or env['credential']}",
            "X-Service-Id": service_id}


def bootstrap(env, **kw):
    return env["client"].get("/scene-source/bootstrap",
                             headers=svc_headers(env, **kw))


def verify(env, payload, **kw):
    return env["client"].post("/scene-source/verify", json=payload,
                              headers=svc_headers(env, **kw))


def issue_pass(env, identity=None):
    identity = identity or env["member"]
    body = json.dumps({}).encode()
    resp = env["client"].post(
        "/auth/session", content=body,
        headers={**identity.headers("POST", "/auth/session", body),
                 "Content-Type": "application/json"})
    assert resp.status_code == 201, resp.text
    return resp.json()


def db(env):
    return Store(env["data_dir"])


# ---- bootstrap whitelist ------------------------------------------------

def test_bootstrap_whitelist_shape_and_values(env):
    resp = bootstrap(env)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert set(body) == {"schema_version", "generated_at", "admin",
                         "muses", "rooms", "personas"}
    assert body["schema_version"] == 1
    assert body["admin"] == {"identity_id": env["admin"].id,
                             "display_name": "Admin"}
    assert {m["identity_id"] for m in body["muses"]} == {
        env["admin_muse"].id, env["member_muse"].id}
    for muse in body["muses"]:
        assert set(muse) == {"identity_id", "owner_identity_id",
                             "display_name"}
    by_id = {m["identity_id"]: m for m in body["muses"]}
    assert by_id[env["admin_muse"].id]["owner_identity_id"] == env["admin"].id
    assert by_id[env["member_muse"].id]["owner_identity_id"] == env["member"].id
    assert body["rooms"] == [{"room_id": "lobby", "name": "大厅"},
                             {"room_id": "room-dev", "name": "项目研发"}]
    assert {(p["muse_identity_id"], p["room_id"], p["nickname"])
            for p in body["personas"]} == {
        (env["admin_muse"].id, "room-dev", "技术0807"),
        (env["member_muse"].id, "room-dev", "审查0107")}
    for persona in body["personas"]:
        assert set(persona) == {"muse_identity_id", "room_id", "nickname"}
    # Explicitly never returned: persona_text, last_seen, public keys, member ids.
    assert PERSONA_SECRET not in resp.text
    assert "persona_text" not in resp.text
    assert "last_seen" not in resp.text
    assert "public_key" not in resp.text
    assert env["member_id"] not in resp.text


def test_bootstrap_active_only(env):
    # Removed member: their Muse + persona disappear; admin remains.
    db(env).execute("UPDATE members SET active = 0 WHERE id = ?",
                    (env["member_id"],))
    body = bootstrap(env).json()
    assert [m["identity_id"] for m in body["muses"]] == [env["admin_muse"].id]
    assert [p["nickname"] for p in body["personas"]] == ["技术0807"]

    # Deactivated Muse identity disappears too; external/system kinds
    # never appear (system identity is seeded by the store).
    db(env).execute("UPDATE identities SET active = 0 WHERE id = ?",
                    (env["admin_muse"].id,))
    body = bootstrap(env).json()
    assert body["muses"] == [] and body["personas"] == []
    assert body["admin"]["identity_id"] == env["admin"].id


# ---- service credential failures -----------------------------------------

def test_credential_errors_401_and_audit_without_secrets(env):
    client = env["client"]
    cases = [
        {},  # no headers at all
        {"Authorization": "Bearer wrong-credential",
         "X-Service-Id": "scene"},
        svc_headers(env, service_id="other"),          # wrong service id
        {"Authorization": f"Bearer {env['credential']}"},  # missing header
        {"Authorization": "Basic abc", "X-Service-Id": "scene"},
    ]
    # Service-credential failures carry their own error code (still
    # 401) so the scene service can tell them apart from a member
    # credential failure ('unauthorized') and answer the member 503
    # auth_unavailable per contract §2.3.
    for headers in cases:
        resp = client.get("/scene-source/bootstrap", headers=headers)
        assert resp.status_code == 401, resp.text
        assert resp.json() == {"error": "service_credential_invalid"}
        resp = client.post("/scene-source/verify",
                           json={"kind": "token", "token": "x"},
                           headers=headers)
        assert resp.status_code == 401
        assert resp.json() == {"error": "service_credential_invalid"}

    # Wrong scope / revoked credential: also 401, same code (which
    # specific check failed is not leaked).
    _, weak = create_service_credential(db(env), scope="other:read")
    resp = bootstrap(env, credential=weak)
    assert resp.status_code == 401
    assert resp.json() == {"error": "service_credential_invalid"}
    db(env).execute(
        "UPDATE service_credentials SET status = 'revoked' WHERE id = ?",
        (env["credential_id"],))
    resp = bootstrap(env)
    assert resp.status_code == 401
    assert resp.json() == {"error": "service_credential_invalid"}

    audits = db(env).query(
        "SELECT detail FROM audit_log"
        " WHERE action = 'service_credential_reject'")
    assert audits, "failures must be audited"
    joined = "\n".join(r["detail"] for r in audits)
    assert env["credential_id"] in joined          # identified credential
    assert "credential_id=unknown" in joined       # unidentified attempts
    assert "source=" in joined
    # Never the plaintext or its hash.
    assert env["credential"] not in joined
    assert weak not in joined
    assert hashlib.sha256(
        env["credential"].encode()).hexdigest() not in joined


def test_credential_failures_rate_limited_and_audit_bounded(env):
    # Unauthenticated flood: first 120 failures/minute are 401 with
    # an audit row each; past that, 429 and no further audit rows,
    # so the audit log cannot be grown by unauthenticated requests.
    client = env["client"]
    headers = {"Authorization": "Bearer wrong-credential",
               "X-Service-Id": "scene"}
    statuses = [client.get("/scene-source/bootstrap",
                           headers=headers).status_code
                for _ in range(135)]
    assert statuses[:120] == [401] * 120
    assert statuses[120:] == [429] * 15
    audits = db(env).query(
        "SELECT id FROM audit_log"
        " WHERE action = 'service_credential_reject'")
    assert len(audits) == 120
    # A valid credential from the same IP still passes: the bucket
    # only counts failures.
    assert bootstrap(env).status_code == 200


def test_member_credentials_cannot_call_scene_source(env):
    # A valid direct-session pass is not a service credential.
    token = issue_pass(env)["token"]
    resp = env["client"].get(
        "/scene-source/bootstrap",
        headers={"Authorization": f"Bearer {token}",
                 "X-Service-Id": "scene"})
    assert resp.status_code == 401
    assert resp.json() == {"error": "service_credential_invalid"}
    # Neither is a member signature.
    resp = env["client"].get(
        "/scene-source/bootstrap",
        headers=env["admin"].headers("GET", "/scene-source/bootstrap", b""))
    assert resp.status_code == 401
    assert resp.json() == {"error": "service_credential_invalid"}


def test_credential_stored_as_hash_only(env):
    row = db(env).query_one(
        "SELECT * FROM service_credentials WHERE id = ?",
        (env["credential_id"],))
    assert row["service_id"] == "scene"
    assert row["scope"] == "scene-source:read"
    assert row["status"] == "active"
    assert row["token_hash"] == hashlib.sha256(
        env["credential"].encode()).hexdigest()
    assert env["credential"] not in json.dumps(dict(row))


# ---- forwarded signature verify ------------------------------------------

def test_verify_signature_ok_admin_and_member(env):
    resp = verify(env, env["admin"].forwarded())
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"identity_id": env["admin"].id,
                           "is_admin": True, "active": True}
    # Muse identity, write-shaped request (PUT assignment path).
    payload = env["member_muse"].forwarded(
        method="PUT", path="/scene/assignments/manager:x",
        body=b'{"version":0}')
    resp = verify(env, payload)
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"identity_id": env["member_muse"].id,
                           "is_admin": False, "active": True}
    # Verify does not touch last_seen (read-only besides nonce).
    before = db(env).query_one(
        "SELECT last_seen FROM identities WHERE id = ?",
        (env["admin"].id,))["last_seen"]
    assert verify(env, env["admin"].forwarded()).status_code == 200
    after = db(env).query_one(
        "SELECT last_seen FROM identities WHERE id = ?",
        (env["admin"].id,))["last_seen"]
    assert after == before


def test_verify_signature_replay_window_and_forgery(env):
    payload = env["member"].forwarded()
    assert verify(env, payload).status_code == 200
    # Same nonce again: replay, even though the signature is genuine.
    resp = verify(env, payload)
    assert resp.status_code == 401
    assert resp.json() == {"error": "unauthorized"}

    now = int(time.time())
    for ts in (now - 121, now + 121):  # outside ±120s
        assert verify(env, env["member"].forwarded(ts=ts)).status_code == 401
    assert verify(env, env["member"].forwarded(ts=now - 119)).status_code == 200

    # Tampered path / body hash / signature all fail.
    forged = env["member"].forwarded()
    forged["path"] = "/scene/state"
    assert verify(env, forged).status_code == 401
    forged = env["member"].forwarded()
    forged["body_sha256"] = hashlib.sha256(b"other").hexdigest()
    assert verify(env, forged).status_code == 401
    forged = env["member"].forwarded()
    forged["signature"] = base64.b64encode(b"\x00" * 64).decode()
    resp = verify(env, forged)
    assert resp.status_code == 401
    # Member credential invalid stays 'unauthorized' -- only the
    # service credential gets 'service_credential_invalid'.
    assert resp.json() == {"error": "unauthorized"}
    # A failed forgery must not burn the nonce it carried.
    legit = env["member"].forwarded(nonce=forged["nonce"])
    assert verify(env, legit).status_code == 200

    # Unknown / deactivated identity.
    ghost = env["member"].forwarded()
    ghost["identity_id"] = "no-such-identity"
    assert verify(env, ghost).status_code == 401
    db(env).execute("UPDATE members SET active = 0 WHERE id = ?",
                    (env["member_id"],))
    assert verify(env, env["member"].forwarded()).status_code == 401


def test_verify_invalid_body_shapes(env):
    for payload in ({}, {"kind": "nope"}, {"kind": "token"},
                    {"kind": "signature", "identity_id": env["admin"].id},
                    {"kind": "signature", **env["admin"].forwarded(),
                     "timestamp": "123"},
                    {"kind": "signature", **env["admin"].forwarded(),
                     "path": "/scene/bootstrap?x=1"}):
        resp = verify(env, payload)
        assert resp.status_code == 422, (payload, resp.text)
        assert resp.json() == {"error": "invalid_request"}
    # Service credential is judged before the body: bad credential +
    # garbage body is 401, not 422.
    resp = env["client"].post(
        "/scene-source/verify", content=b"not json",
        headers={"Authorization": "Bearer wrong",
                 "X-Service-Id": "scene",
                 "Content-Type": "application/json"})
    assert resp.status_code == 401
    assert resp.json() == {"error": "service_credential_invalid"}


def test_verify_signature_route_whitelist_no_nonce_burn(env):
    # Genuine signatures over non-scene routes are refused 422 and
    # must not consume the nonce (no burning group-chat nonces, no
    # signature oracle for other routes).
    for method, path in (
            ("POST", "/rooms/room-dev/messages"),
            ("GET", "/bootstrap"),
            ("DELETE", "/admin/identities/x/sessions"),
            ("POST", "/scene/bootstrap"),          # wrong method
            ("GET", "/scene/assignments/boss"),    # wrong method
            ("PUT", "/scene/assignments/swap"),    # swap is POST only
            ("GET", "/scene/models/m1"),           # missing file|thumb
            ("GET", "/scene/bootstrap/extra"),
            ("GET", "/scene/command"),             # wrong method
            ("POST", "/scene/command/x"),          # extra segment
            ("DELETE", "/scene/command/a/b/c"),    # extra segment
            ("POST", "/scene/command/"),           # trailing slash
            ("POST", "/scene/unknown")):           # unregistered write
        payload = env["member"].forwarded(method=method, path=path)
        resp = verify(env, payload)
        assert resp.status_code == 422, (method, path, resp.text)
        assert resp.json() == {"error": "invalid_request"}
        # Same nonce on a whitelisted scene route still verifies:
        # the rejected attempt did not burn it.
        legit = env["member"].forwarded(nonce=payload["nonce"])
        assert verify(env, legit).status_code == 200, (method, path)

    # Every registered scene route shape verifies (the frozen set
    # plus the post-freeze write routes; DELETE carries
    # a colon character_key).
    for method, path in (
            ("GET", "/scene/bootstrap"), ("GET", "/scene/state"),
            ("GET", "/scene/manifest"),
            ("PUT", "/scene/assignments/boss"),
            ("PUT", "/scene/assignments/clone:m:r"),
            ("POST", "/scene/assignments/swap"),
            ("GET", "/scene/models/m1/file"),
            ("GET", "/scene/models/m1/thumb"),
            ("POST", "/scene/command"),
            ("DELETE", "/scene/command/manager:x/cmd-1"),
            ("POST", "/scene/report/listen"),
            ("POST", "/scene/inventory/expedite"),
            ("PUT", "/scene/npc-profiles/npc-1")):
        resp = verify(env, env["member"].forwarded(method=method,
                                                   path=path))
        assert resp.status_code == 200, (method, path, resp.text)


# ---- forwarded pass verify + scope issuance ------------------------------

def test_new_pass_carries_scene_read_and_verifies(env):
    issued = issue_pass(env, env["admin"])
    assert issued["scope"] == "daily scene-read"
    resp = verify(env, {"kind": "token", "token": issued["token"]})
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"identity_id": env["admin"].id,
                           "is_admin": True, "active": True}
    # The same pass still opens the group-chat daily whitelist.
    resp = env["client"].get(
        "/rooms", headers={"Authorization": f"Bearer {issued['token']}"})
    assert resp.status_code == 200


def test_legacy_pass_without_scene_scope_fails_closed(env):
    token = issue_pass(env)["token"]
    db(env).execute("UPDATE session_tokens SET scope = 'daily'")
    resp = verify(env, {"kind": "token", "token": token})
    assert resp.status_code == 403
    assert resp.json() == {"error": "token_scope_missing"}
    # ...while group-chat daily use is unaffected.
    resp = env["client"].get(
        "/rooms", headers={"Authorization": f"Bearer {token}"})
    assert resp.status_code == 200


def test_token_verify_rejects_bad_expired_revoked_and_scene_only(env):
    resp = verify(env, {"kind": "token", "token": "gc1_nope"})
    assert resp.status_code == 401
    # Member pass invalid stays 'unauthorized', not the service code.
    assert resp.json() == {"error": "unauthorized"}
    token = issue_pass(env)["token"]
    db(env).execute("UPDATE session_tokens SET expires_at = ?",
                    (time.time() - 1,))
    assert verify(env, {"kind": "token", "token": token}).status_code == 401

    token = issue_pass(env)["token"]
    db(env).execute(
        "UPDATE session_tokens SET revoked_at = ? WHERE revoked_at IS NULL",
        (time.time(),))
    assert verify(env, {"kind": "token", "token": token}).status_code == 401

    # scene-read-only pass: verifies for scene, 403 on daily endpoints.
    token = issue_pass(env)["token"]
    db(env).execute(
        "UPDATE session_tokens SET scope = 'scene-read'"
        " WHERE revoked_at IS NULL")
    assert verify(env, {"kind": "token", "token": token}).status_code == 200
    resp = env["client"].get(
        "/rooms", headers={"Authorization": f"Bearer {token}"})
    assert resp.status_code == 403
    assert resp.json()["detail"] == "token_not_allowed"


# ---- CLI lifecycle --------------------------------------------------------

def run_cli(monkeypatch, capsys, *argv):
    monkeypatch.setattr(sys, "argv", ["app.cli", *argv])
    cli.main()
    return capsys.readouterr().out


def test_cli_create_list_revoke(env, tmp_path, monkeypatch, capsys):
    secret_out = tmp_path / "scene-credential.txt"
    out = run_cli(monkeypatch, capsys, "service-credential", "create",
                  "--data-dir", env["data_dir"],
                  "--secret-out", str(secret_out))
    assert "credential_id=" in out
    plaintext = secret_out.read_text().strip()
    assert plaintext.startswith("svc_") and len(plaintext) >= 40
    assert plaintext not in out  # secret-out mode never prints it
    assert stat.S_IMODE(os.stat(secret_out).st_mode) == 0o600
    # The CLI-registered credential works (rotation: both active).
    assert bootstrap(env, credential=plaintext).status_code == 200

    out = run_cli(monkeypatch, capsys, "service-credential", "list",
                  "--data-dir", env["data_dir"])
    assert plaintext not in out
    assert hashlib.sha256(plaintext.encode()).hexdigest() not in out
    assert "status=active" in out and "scope=scene-source:read" in out

    row = db(env).query_one(
        "SELECT id FROM service_credentials WHERE token_hash = ?",
        (hashlib.sha256(plaintext.encode()).hexdigest(),))
    out = run_cli(monkeypatch, capsys, "service-credential", "revoke",
                  "--data-dir", env["data_dir"],
                  "--credential-id", row["id"])
    assert "revoked" in out
    assert bootstrap(env, credential=plaintext).status_code == 401
    # The original credential is untouched by the rotation revoke.
    assert bootstrap(env).status_code == 200

    # Refuses to overwrite an existing secret-out file.
    with pytest.raises(SystemExit):
        run_cli(monkeypatch, capsys, "service-credential", "create",
                "--data-dir", env["data_dir"],
                "--secret-out", str(secret_out))
