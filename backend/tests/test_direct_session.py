"""Direct-session (pass) backend tests: plan direct-session v2 §10.

Covers issuance/revocation, the §3 bearer whitelist, mixed
credentials, expiry/cap/scope, CORS, POST /files/direct streaming,
download ETag/304, the unauthenticated-401 IP bucket, the
DIRECT_SESSION emergency switch, and last_seen/last_used throttling.
Keys/tokens are generated fresh per run, never stored.
"""
import asyncio
import base64
import hashlib
import json
import os
import re
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from urllib.parse import quote

import httpx
import pytest
from fastapi.testclient import TestClient
from nacl.signing import SigningKey

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from app.main import DIRECT_MAX_BYTES, client_ip, create_app  # noqa: E402
from app.store import Store, create_member  # noqa: E402

PNG = b"\x89PNG\r\n\x1a\n" + b"png-body"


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
    admin_key, admin_muse_key = SigningKey.generate(), SigningKey.generate()
    a = create_member(store, "Admin", bytes(admin_key.verify_key),
                      "Admin Muse", bytes(admin_muse_key.verify_key),
                      is_admin=True)
    member_key, member_muse_key = SigningKey.generate(), SigningKey.generate()
    m = create_member(store, "Friend", bytes(member_key.verify_key),
                      "Friend Muse", bytes(member_muse_key.verify_key))
    app = create_app(data_dir)
    return {
        "client": TestClient(app), "app": app, "data_dir": data_dir,
        "admin": Identity(a["owner_id"], admin_key),
        "admin_muse": Identity(a["muse_id"], admin_muse_key),
        "member": Identity(m["owner_id"], member_key),
        "member_muse": Identity(m["muse_id"], member_muse_key),
        "member_id": m["member_id"], "admin_member_id": a["member_id"],
    }


def signed(env, identity, method, path, payload=None, raw=None, headers=None):
    body = raw if raw is not None else (
        json.dumps(payload).encode() if payload is not None else b"")
    hdrs = identity.headers(method, path, body)
    if payload is not None:
        hdrs["Content-Type"] = "application/json"
    hdrs.update(headers or {})
    return env["client"].request(method, path, content=body, headers=hdrs)


def bearer(env, token, method, path, payload=None, raw=None, headers=None,
           client=None):
    body = raw if raw is not None else (
        json.dumps(payload).encode() if payload is not None else b"")
    hdrs = {"Authorization": f"Bearer {token}"}
    if payload is not None:
        hdrs["Content-Type"] = "application/json"
    hdrs.update(headers or {})
    return (client or env["client"]).request(
        method, path, content=body, headers=hdrs)


def issue(env, identity=None):
    resp = signed(env, identity or env["member"], "POST", "/auth/session", {})
    assert resp.status_code == 201, resp.text
    return resp.json()


def db(env):
    return Store(env["data_dir"])


def token_rows(env, identity_id=None):
    if identity_id:
        return db(env).query(
            "SELECT * FROM session_tokens WHERE identity_id = ?"
            " ORDER BY created_at, rowid", (identity_id,))
    return db(env).query(
        "SELECT * FROM session_tokens ORDER BY created_at, rowid")


def direct(env, token, data=PNG, name="pic.png", mime="image/png",
           sha=None, headers=None, client=None):
    hdrs = {
        "x-file-name": quote(name), "x-file-mime": mime,
        "x-file-sha256": sha or hashlib.sha256(data).hexdigest(),
    }
    hdrs.update(headers or {})
    return bearer(env, token, "POST", "/files/direct", raw=data,
                  headers=hdrs, client=client)


def files_snapshot(env):
    root = os.path.join(env["data_dir"], "files")
    found = []
    for dirpath, _dirs, names in os.walk(root):
        for name in names:
            found.append(os.path.relpath(os.path.join(dirpath, name), root))
    rows = db(env).query("SELECT id FROM files ORDER BY id")
    return sorted(found), [r["id"] for r in rows]


def parse_iso(value):
    return datetime.strptime(
        value, "%Y-%m-%dT%H:%M:%SZ").replace(
            tzinfo=timezone.utc).timestamp()


# ---- issuance -----------------------------------------------------------

def test_issue_owner_only_shape_and_hash_storage(env):
    # Muse identity cannot get a pass; unauthenticated cannot either.
    assert signed(env, env["member_muse"], "POST",
                  "/auth/session", {}).status_code == 403
    assert env["client"].post("/auth/session", json={}).status_code == 401

    before = time.time()
    body = issue(env)
    token = body["token"]
    assert re.fullmatch(r"gc1_[A-Za-z0-9_-]{43}", token)
    assert body["scope"] == "daily scene-read"
    assert body["identity_id"] == env["member"].id
    expires = parse_iso(body["expires_at"])
    assert 29 * 86400 < expires - before < 31 * 86400
    # renew_after is exactly the <7-days-left re-issue point.
    assert abs((expires - parse_iso(body["renew_after"])) - 7 * 86400) < 2

    rows = token_rows(env)
    assert len(rows) == 1
    row = rows[0]
    assert row["token_hash"] == hashlib.sha256(token.encode()).hexdigest()
    assert row["scope"] == "daily scene-read" and row["revoked_at"] is None
    # Plaintext appears nowhere in the row or the audit log.
    assert token not in json.dumps(dict(row))
    audits = db(env).query(
        "SELECT * FROM audit_log WHERE action = 'session_issue'")
    assert len(audits) == 1
    assert token not in audits[0]["detail"]
    assert row["token_hash"] not in audits[0]["detail"]
    assert row["id"][:8] in audits[0]["detail"]


def test_bearer_whitelist_daily_endpoints(env):
    token = issue(env)["token"]
    assert bearer(env, token, "GET", "/bootstrap").status_code == 200
    assert bearer(env, token, "GET", "/rooms").status_code == 200
    assert bearer(env, token, "GET", "/members").status_code == 200
    assert bearer(env, token, "GET", "/rooms/lobby/personas").status_code == 200
    assert bearer(env, token, "GET", "/rooms/lobby/summary").status_code == 200
    assert bearer(env, token, "GET", "/me/settings").status_code == 200
    resp = bearer(env, token, "PUT", "/me/settings", {"auto_reply": False})
    assert resp.status_code == 200
    assert resp.json()["settings"]["auto_reply"] is False

    sent = bearer(env, token, "POST", "/rooms/lobby/messages",
                  {"client_msg_id": "direct-1", "text": "hi direct"})
    assert sent.status_code == 201, sent.text
    assert sent.json()["sender_id"] == env["member"].id
    hist = bearer(env, token, "GET", "/rooms/lobby/messages?after_id=0")
    assert hist.status_code == 200
    latest = bearer(env, token, "GET", "/rooms/lobby/messages?latest=1&limit=1")
    assert [m["id"] for m in latest.json()["messages"]] == [sent.json()["id"]]
    before = bearer(env, token, "GET",
                    f"/rooms/lobby/messages?before_id={sent.json()['id']}")
    assert all(m["id"] < sent.json()["id"] for m in before.json()["messages"])
    assert bearer(env, token, "PUT", "/rooms/lobby/read",
                  {"last_read_id": sent.json()["id"]}).status_code == 200

    # Chunked upload also works over the pass (binary, no base64 hop).
    digest = hashlib.sha256(PNG).hexdigest()
    init = bearer(env, token, "POST", "/files/init",
                  {"name": "pic.png", "size": len(PNG),
                   "sha256": digest, "mime": "image/png"})
    assert init.status_code == 201, init.text
    file_id = init.json()["file_id"]
    assert bearer(env, token, "PUT", f"/files/{file_id}/chunks/0",
                  raw=PNG).status_code == 200
    assert bearer(env, token, "POST",
                  f"/files/{file_id}/complete", {}).status_code == 200
    meta = bearer(env, token, "GET", f"/files/{file_id}/meta")
    assert meta.status_code == 200 and meta.json()["status"] == "complete"
    got = bearer(env, token, "GET", f"/files/{file_id}")
    assert got.status_code == 200 and got.content == PNG


@pytest.mark.parametrize("method,path,payload", [
    ("PUT", "/rooms/lobby/summary", {"summary": "x"}),
    ("POST", "/rooms", {"name": "new room"}),
    ("GET", "/admin/external-models", None),
    ("POST", "/auth/session", {}),
    ("DELETE", "/auth/session", None),
    ("GET", "/events?timeout=0", None),
    ("PUT", "/me/usage", {"used_percent": 1}),
    ("PUT", "/me/rules-acceptance", {"version": 1}),
    ("GET", "/archive/changes", None),
    ("PUT", "/me/archive-status", {"count": 0, "bytes": 0}),
    ("DELETE", "/admin/members/someone", None),
    ("POST", "/admin/transfer", {"confirm": True}),
])
def test_bearer_outside_whitelist_is_403(env, method, path, payload):
    # Even the admin's own pass cannot open admin/sensitive endpoints.
    token = issue(env, env["admin"])["token"]
    resp = bearer(env, token, method, path, payload)
    assert resp.status_code == 403, (method, path, resp.text)
    assert resp.json()["detail"] == "token_not_allowed"
    # The admin-revoke endpoint itself is signature-only too.
    resp = bearer(env, token, "DELETE",
                  f"/admin/identities/{env['member'].id}/sessions")
    assert resp.status_code == 403
    assert resp.json()["detail"] == "token_not_allowed"


def test_mixed_credentials_judged_by_pass_only(env):
    token = issue(env)["token"]  # member's pass
    # Valid admin signature + member pass: identity is the pass owner.
    body = json.dumps({"client_msg_id": "mixed-1", "text": "who"}).encode()
    headers = env["admin"].headers("POST", "/rooms/lobby/messages", body)
    headers["Authorization"] = f"Bearer {token}"
    headers["Content-Type"] = "application/json"
    resp = env["client"].post("/rooms/lobby/messages", content=body,
                              headers=headers)
    assert resp.status_code == 201, resp.text
    assert resp.json()["sender_id"] == env["member"].id
    # Valid signature does not rescue a bad pass.
    headers = env["admin"].headers("GET", "/bootstrap", b"")
    headers["Authorization"] = "Bearer gc1_not-a-real-token"
    assert env["client"].get("/bootstrap", headers=headers).status_code == 401
    # A garbage signature is ignored when the pass is valid.
    headers = {"Authorization": f"Bearer {token}",
               "X-Identity-Id": env["admin"].id, "X-Timestamp": "1",
               "X-Nonce": "x", "X-Signature": "AAAA"}
    assert env["client"].get("/bootstrap", headers=headers).status_code == 200


def test_non_bearer_authorization_falls_through_to_signature(env):
    # Only the Bearer scheme is judged as a pass; any other scheme is
    # ignored and the signature decides (plan §4.2).
    headers = env["member"].headers("GET", "/bootstrap", b"")
    headers["Authorization"] = "Basic dXNlcjpwYXNz"
    assert env["client"].get("/bootstrap", headers=headers).status_code == 200
    # Non-Bearer without signature headers: signature-path 401, not a
    # pass judgement.
    resp = env["client"].get(
        "/bootstrap", headers={"Authorization": "Basic dXNlcjpwYXNz"})
    assert resp.status_code == 401
    assert resp.json()["detail"] == "missing signature headers"


def test_expired_revoked_scope_and_inactive_fail(env):
    token = issue(env)["token"]
    db(env).execute("UPDATE session_tokens SET scope = 'admin'")
    resp = bearer(env, token, "GET", "/bootstrap")
    assert resp.status_code == 403
    assert resp.json()["detail"] == "token_not_allowed"
    db(env).execute("UPDATE session_tokens SET scope = 'daily',"
                    " expires_at = ?", (time.time() - 1,))
    assert bearer(env, token, "GET", "/bootstrap").status_code == 401

    # Self-revocation, then force-style re-issue heals immediately.
    token2 = issue(env)["token"]
    resp = signed(env, env["member"], "DELETE", "/auth/session")
    assert resp.status_code == 200 and resp.json()["revoked"] >= 1
    assert bearer(env, token2, "GET", "/bootstrap").status_code == 401
    token3 = issue(env)["token"]
    assert bearer(env, token3, "GET", "/bootstrap").status_code == 200

    # Identity deactivated / member deactivated: pass dies at once.
    db(env).execute("UPDATE identities SET active = 0 WHERE id = ?",
                    (env["member"].id,))
    assert bearer(env, token3, "GET", "/bootstrap").status_code == 401
    db(env).execute("UPDATE identities SET active = 1 WHERE id = ?",
                    (env["member"].id,))
    db(env).execute("UPDATE members SET active = 0 WHERE id = ?",
                    (env["member_id"],))
    assert bearer(env, token3, "GET", "/bootstrap").status_code == 401


def test_cap_three_evicts_oldest_and_cleans_revoked_first(env):
    tokens = [issue(env)["token"] for _ in range(3)]
    # Manually revoke the middle one; re-issuing must not evict a
    # valid pass while a revoked row can be cleaned instead.
    rows = token_rows(env, env["member"].id)
    db(env).execute("UPDATE session_tokens SET revoked_at = ? WHERE id = ?",
                    (time.time(), rows[1]["id"]))
    tokens.append(issue(env)["token"])  # valid: 0, 2, 3
    for i in (0, 2, 3):
        assert bearer(env, tokens[i], "GET", "/rooms").status_code == 200
    tokens.append(issue(env)["token"])  # over cap: clean revoked, evict 0
    assert bearer(env, tokens[0], "GET", "/rooms").status_code == 401
    for i in (2, 3, 4):
        assert bearer(env, tokens[i], "GET", "/rooms").status_code == 200
    rows = token_rows(env, env["member"].id)
    # The previously revoked row was cleaned out before evicting.
    assert len(rows) == 4
    valid = [r for r in rows if r["revoked_at"] is None
             and r["expires_at"] > time.time()]
    assert len(valid) == 3
    audits = db(env).query(
        "SELECT * FROM audit_log WHERE action = 'session_revoke'"
        " AND detail LIKE 'reason=cap%'")
    assert audits, "cap eviction must be audited"


def test_renewal_keeps_old_pass_until_expiry(env):
    old = issue(env)["token"]
    # Simulate <7 days remaining; the shell re-issues, old stays valid.
    db(env).execute("UPDATE session_tokens SET expires_at = ?",
                    (time.time() + 6 * 86400,))
    new = issue(env)["token"]
    assert bearer(env, old, "GET", "/rooms").status_code == 200
    assert bearer(env, new, "GET", "/rooms").status_code == 200


def test_admin_revoke_by_identity(env):
    token = issue(env)["token"]
    # Non-admin signature cannot; unknown identity 404s for admin.
    assert signed(env, env["member"], "DELETE",
                  f"/admin/identities/{env['member'].id}/sessions"
                  ).status_code == 403
    assert signed(env, env["admin"], "DELETE",
                  "/admin/identities/nope/sessions").status_code == 404
    resp = signed(env, env["admin"], "DELETE",
                  f"/admin/identities/{env['member'].id}/sessions")
    assert resp.status_code == 200 and resp.json()["revoked"] == 1
    assert bearer(env, token, "GET", "/bootstrap").status_code == 401
    audits = db(env).query(
        "SELECT * FROM audit_log WHERE action = 'session_revoke'"
        " AND detail LIKE 'reason=admin%'")
    assert len(audits) == 1
    assert audits[0]["actor_identity_id"] == env["admin"].id
    assert audits[0]["target_identity_id"] == env["member"].id


def test_member_removal_revokes_passes(env):
    token = issue(env)["token"]
    resp = signed(env, env["admin"], "DELETE",
                  f"/admin/members/{env['member_id']}")
    assert resp.status_code == 200, resp.text
    assert bearer(env, token, "GET", "/bootstrap").status_code == 401
    rows = token_rows(env, env["member"].id)
    assert rows and all(r["revoked_at"] is not None for r in rows)
    audits = db(env).query(
        "SELECT * FROM audit_log WHERE detail LIKE 'reason=member_removed%'")
    assert len(audits) == 1


def test_direct_session_emergency_switch(env, monkeypatch):
    token = issue(env)["token"]
    monkeypatch.setenv("DIRECT_SESSION", "0")
    # Issuance disappears, Bearer is 401, signatures keep working and
    # signed revocation still cleans up.
    assert signed(env, env["member"], "POST",
                  "/auth/session", {}).status_code == 404
    assert bearer(env, token, "GET", "/bootstrap").status_code == 401
    assert signed(env, env["member"], "GET", "/bootstrap").status_code == 200
    resp = signed(env, env["member"], "DELETE", "/auth/session")
    assert resp.status_code == 200 and resp.json()["revoked"] == 1
    monkeypatch.delenv("DIRECT_SESSION")
    token2 = issue(env)["token"]
    assert bearer(env, token2, "GET", "/bootstrap").status_code == 200


def test_last_seen_and_last_used_throttled_on_pass_path(env):
    token = issue(env)["token"]
    old = time.time() - 100
    db(env).execute("UPDATE identities SET last_seen = ? WHERE id = ?",
                    (old, env["member"].id))
    db(env).execute("UPDATE session_tokens SET last_used_at = NULL")
    assert bearer(env, token, "GET", "/rooms").status_code == 200
    seen = db(env).query_one(
        "SELECT last_seen FROM identities WHERE id = ?",
        (env["member"].id,))["last_seen"]
    used = token_rows(env)[0]["last_used_at"]
    assert seen > old + 50 and used is not None and used > old + 50

    sentinel = time.time() - 5
    db(env).execute("UPDATE identities SET last_seen = ? WHERE id = ?",
                    (sentinel, env["member"].id))
    db(env).execute("UPDATE session_tokens SET last_used_at = ?", (sentinel,))
    assert bearer(env, token, "GET", "/rooms").status_code == 200
    assert db(env).query_one(
        "SELECT last_seen FROM identities WHERE id = ?",
        (env["member"].id,))["last_seen"] == sentinel
    assert token_rows(env)[0]["last_used_at"] == sentinel

    # Signature path writes last_seen every time, never last_used_at.
    assert signed(env, env["member"], "GET", "/rooms").status_code == 200
    assert db(env).query_one(
        "SELECT last_seen FROM identities WHERE id = ?",
        (env["member"].id,))["last_seen"] > sentinel
    assert token_rows(env)[0]["last_used_at"] == sentinel


# ---- CORS ---------------------------------------------------------------

def test_cors_preflight_and_exposed_headers(env):
    resp = env["client"].options("/files/direct", headers={
        "Origin": "https://space.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers":
            "authorization,content-type,x-file-name,x-file-mime,x-file-sha256",
    })
    assert resp.status_code == 200, resp.text
    assert resp.headers["access-control-allow-origin"] == "*"
    assert resp.headers["access-control-max-age"] == "86400"
    allow_headers = resp.headers["access-control-allow-headers"].lower()
    for name in ("authorization", "content-type", "x-file-name",
                 "x-file-mime", "x-file-sha256"):
        assert name in allow_headers
    allow_methods = resp.headers["access-control-allow-methods"]
    for method in ("GET", "POST", "PUT", "DELETE", "OPTIONS"):
        assert method in allow_methods
    assert "access-control-allow-credentials" not in resp.headers

    token = issue(env)["token"]
    resp = bearer(env, token, "GET", "/bootstrap",
                  headers={"Origin": "https://space.example"})
    assert resp.status_code == 200
    exposed = resp.headers["access-control-expose-headers"].lower()
    for name in ("etag", "retry-after", "x-content-sha256"):
        assert name in exposed


def test_no_trailing_slash_redirect(env):
    token = issue(env)["token"]
    resp = bearer(env, token, "GET", "/bootstrap/")
    assert resp.status_code == 404
    assert "location" not in resp.headers


# ---- direct upload ------------------------------------------------------

def test_direct_upload_success_and_reference(env):
    token = issue(env)["token"]
    resp = direct(env, token, name="照片 1.png")
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["status"] == "complete"
    assert body["size"] == len(PNG)
    assert body["sha256"] == hashlib.sha256(PNG).hexdigest()
    assert body["name"] == "照片 1.png"
    meta = bearer(env, token, "GET", f"/files/{body['file_id']}/meta")
    assert meta.json()["name"] == "照片 1.png"
    sent = bearer(env, token, "POST", "/rooms/lobby/messages",
                  {"client_msg_id": "direct-file-1", "text": "",
                   "file_id": body["file_id"]})
    assert sent.status_code == 201, sent.text
    got = bearer(env, token, "GET", f"/files/{body['file_id']}")
    assert got.content == PNG


@pytest.mark.parametrize("data,name,mime,sha,status", [
    (PNG, "pic.png", "application/octet-stream", None, 422),
    (b"echo hi", "evil.sh", "text/plain", None, 422),
    (b"MZ" + b"\x00" * 32, "pic.png", "image/png", None, 422),
    (PNG, "pic.png", "image/png", "0" * 64, 422),
    (b"", "empty.txt", "text/plain", None, 422),
    (PNG, "bad\x01name.png", "image/png", None, 422),
    (PNG, "pic.png", "image/png", "not-hex", 422),
])
def test_direct_upload_validation_leaves_nothing(env, data, name, mime,
                                                sha, status):
    token = issue(env)["token"]
    before = files_snapshot(env)
    resp = direct(env, token, data=data, name=name, mime=mime, sha=sha)
    assert resp.status_code == status, resp.text
    assert files_snapshot(env) == before


def test_direct_upload_oversize_413_leaves_nothing(env):
    token = issue(env)["token"]
    before = files_snapshot(env)
    data = b"x" * (DIRECT_MAX_BYTES + 1)
    resp = direct(env, token, data=data, name="big.txt", mime="text/plain")
    assert resp.status_code == 413, resp.text
    assert files_snapshot(env) == before
    # Exactly at the cap succeeds; >4MB files keep the chunked path.
    data = b"y" * DIRECT_MAX_BYTES
    resp = direct(env, token, data=data, name="cap.txt", mime="text/plain")
    assert resp.status_code == 201, resp.text
    init = bearer(env, token, "POST", "/files/init",
                  {"name": "big.txt", "size": DIRECT_MAX_BYTES + 1,
                   "sha256": "0" * 64, "mime": "text/plain"})
    assert init.status_code == 201


def test_direct_upload_auth_and_headers_before_temp_file(env):
    token = issue(env)["token"]
    before = files_snapshot(env)
    big = b"x" * (DIRECT_MAX_BYTES + 1)
    hdrs = {"x-file-name": "big.txt", "x-file-mime": "text/plain",
            "x-file-sha256": hashlib.sha256(big).hexdigest()}
    # No pass at all.
    assert env["client"].post("/files/direct", content=big,
                              headers=hdrs).status_code == 401
    # Bad pass.
    assert bearer(env, "gc1_nope", "POST", "/files/direct", raw=big,
                  headers=hdrs).status_code == 401
    # Signature-only is rejected (streamed body cannot be verified).
    assert signed(env, env["member"], "POST", "/files/direct",
                  raw=PNG, headers={
                      "x-file-name": "pic.png", "x-file-mime": "image/png",
                      "x-file-sha256": hashlib.sha256(PNG).hexdigest(),
                  }).status_code == 401
    # Valid pass but invalid declaration.
    assert direct(env, token, mime="application/octet-stream"
                  ).status_code == 422
    assert files_snapshot(env) == before


def test_direct_upload_concurrency_cap_429(env):
    token = issue(env)["token"]
    sha = hashlib.sha256(PNG).hexdigest()
    release = threading.Event()
    results = []

    def slow_body():
        yield PNG[:4]
        release.wait(timeout=15)
        yield PNG[4:]

    def upload(i):
        client = TestClient(env["app"])
        resp = client.post(
            "/files/direct", content=slow_body(), headers={
                "Authorization": f"Bearer {token}",
                "x-file-name": f"p{i}.png", "x-file-mime": "image/png",
                "x-file-sha256": sha})
        results.append(resp.status_code)

    threads = [threading.Thread(target=upload, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    try:
        deadline = time.time() + 10
        while time.time() < deadline:
            if sum(env["app"].state.direct_upload_counts.values()) == 4:
                break
            time.sleep(0.05)
        assert sum(env["app"].state.direct_upload_counts.values()) == 4
        resp = direct(env, token, name="p5.png")
        assert resp.status_code == 429, resp.text
        assert resp.headers.get("retry-after")
    finally:
        release.set()
    for t in threads:
        t.join(timeout=15)
    assert sorted(results) == [201, 201, 201, 201]


def test_direct_upload_disconnect_cleans_up(env):
    token = issue(env)["token"]
    before = files_snapshot(env)

    def dying_body():
        yield PNG[:4]
        raise RuntimeError("client gone")

    with pytest.raises(Exception):
        env["client"].post("/files/direct", content=dying_body(), headers={
            "Authorization": f"Bearer {token}",
            "x-file-name": "pic.png", "x-file-mime": "image/png",
            "x-file-sha256": hashlib.sha256(PNG).hexdigest()})
    assert files_snapshot(env) == before


def test_direct_upload_triggers_orphan_and_tmp_cleanup(env):
    token = issue(env)["token"]
    # Aged complete-but-unreferenced orphan + stale/fresh direct temps.
    orphan = direct(env, token, name="orphan.png").json()["file_id"]
    old = time.time() - 25 * 3600
    db(env).execute(
        "UPDATE files SET created_at = ?, completed_at = ? WHERE id = ?",
        (old, old, orphan))
    files_dir = os.path.join(env["data_dir"], "files")
    stale = os.path.join(files_dir, "tmp-direct-stale")
    fresh = os.path.join(files_dir, "tmp-direct-fresh")
    for path, age in ((stale, 2 * 3600), (fresh, 60)):
        with open(path, "wb") as fh:
            fh.write(b"tmp")
        os.utime(path, (time.time() - age, time.time() - age))

    resp = direct(env, token, name="new.png")
    assert resp.status_code == 201, resp.text
    assert db(env).query(
        "SELECT id FROM files WHERE id = ?", (orphan,)) == []
    assert not os.path.exists(os.path.join(files_dir, orphan))
    assert not os.path.exists(stale)
    assert os.path.exists(fresh)
    # The file just uploaded is spared by exclude_id.
    assert bearer(env, token, "GET",
                  f"/files/{resp.json()['file_id']}").status_code == 200


def test_startup_sweeps_stale_direct_tmps(env):
    files_dir = os.path.join(env["data_dir"], "files")
    os.makedirs(files_dir, exist_ok=True)
    stale = os.path.join(files_dir, "tmp-direct-crash")
    with open(stale, "wb") as fh:
        fh.write(b"tmp")
    past = time.time() - 2 * 3600
    os.utime(stale, (past, past))
    with TestClient(env["app"]) as client:
        assert client.get("/healthz").status_code == 200
    assert not os.path.exists(stale)


# ---- download caching ---------------------------------------------------

def test_download_etag_no_cache_304_and_delete(env):
    token = issue(env)["token"]
    file_id = direct(env, token).json()["file_id"]
    digest = hashlib.sha256(PNG).hexdigest()
    resp = bearer(env, token, "GET", f"/files/{file_id}",
                  headers={"Origin": "https://space.example"})
    assert resp.status_code == 200
    assert resp.headers["etag"] == f'"{digest}"'
    assert resp.headers["cache-control"] == "private, no-cache"
    assert resp.headers["x-content-sha256"] == digest
    assert resp.headers["x-content-type-options"] == "nosniff"

    for candidate in (f'"{digest}"', f'W/"{digest}"', "*"):
        resp = bearer(env, token, "GET", f"/files/{file_id}",
                      headers={"If-None-Match": candidate})
        assert resp.status_code == 304, candidate
        assert resp.content == b""
        assert resp.headers["etag"] == f'"{digest}"'
    resp = bearer(env, token, "GET", f"/files/{file_id}",
                  headers={"If-None-Match": '"something-else"'})
    assert resp.status_code == 200 and resp.content == PNG

    # Revoked pass revalidates to 401, never a cached 304.
    signed(env, env["member"], "DELETE", "/auth/session")
    resp = bearer(env, token, "GET", f"/files/{file_id}",
                  headers={"If-None-Match": f'"{digest}"'})
    assert resp.status_code == 401

    # Deleted file revalidates to 404, never a cached 304.
    token2 = issue(env)["token"]
    sent = bearer(env, token2, "POST", "/rooms/lobby/messages",
                  {"client_msg_id": "etag-del", "text": "",
                   "file_id": file_id})
    assert sent.status_code == 201, sent.text
    deleted = signed(env, env["admin"], "POST",
                     "/admin/rooms/lobby/messages/delete",
                     {"message_ids": [sent.json()["id"]]})
    assert deleted.status_code == 200, deleted.text
    resp = bearer(env, token2, "GET", f"/files/{file_id}",
                  headers={"If-None-Match": f'"{digest}"'})
    assert resp.status_code == 404


# ---- unauthenticated 401 IP bucket --------------------------------------

def test_unauth_ip_bucket_120_then_429_valid_unaffected(env):
    token = issue(env)["token"]
    for _ in range(120):
        resp = bearer(env, "gc1_bad", "GET", "/bootstrap")
        assert resp.status_code == 401
    resp = bearer(env, "gc1_bad", "GET", "/bootstrap")
    assert resp.status_code == 429
    assert resp.headers.get("retry-after")
    # Valid pass / signature from the same IP are never blocked.
    assert bearer(env, token, "GET", "/bootstrap").status_code == 200
    assert signed(env, env["member"], "GET", "/bootstrap").status_code == 200


def test_unauth_ip_bucket_hard_cap_evicts_oldest(env):
    # All-fresh IP flood: nothing expired to sweep, so the bucket dict
    # must still stay bounded via oldest-first eviction.
    from collections import deque
    buckets = env["app"].state.unauth_failures
    now = time.time()
    for i in range(5000):
        buckets[f"10.0.{i // 250}.{i % 250}"] = deque([now - 30 + i * 0.001])
    resp = bearer(env, "gc1_bad", "GET", "/bootstrap")
    assert resp.status_code == 401
    assert len(buckets) <= 4096
    # The most recent buckets survive; the oldest were evicted.
    assert "10.0.19.249" in buckets
    assert "10.0.0.0" not in buckets


def test_xff_last_hop_only_from_trusted_proxy(env, monkeypatch):
    monkeypatch.setenv("TRUSTED_PROXY_IPS", "127.0.0.1,::1")

    async def flood():
        def asgi_client(peer):
            return httpx.AsyncClient(
                transport=httpx.ASGITransport(app=env["app"], client=peer),
                base_url="http://testserver")

        async with asgi_client(("127.0.0.1", 12345)) as proxy_client:
            # Flood via last hop 5.6.7.8; varying spoofed first hops
            # must not mint fresh buckets.
            for i in range(120):
                resp = await proxy_client.get("/bootstrap", headers={
                    "Authorization": "Bearer gc1_bad",
                    "X-Forwarded-For": f"10.0.0.{i % 250}, 5.6.7.8"})
                assert resp.status_code == 401
            resp = await proxy_client.get("/bootstrap", headers={
                "Authorization": "Bearer gc1_bad",
                "X-Forwarded-For": "1.1.1.1, 5.6.7.8"})
            assert resp.status_code == 429
            # A different real client (different last hop) is fine.
            resp = await proxy_client.get("/bootstrap", headers={
                "Authorization": "Bearer gc1_bad",
                "X-Forwarded-For": "5.6.7.8, 9.9.9.9"})
            assert resp.status_code == 401
        # From an untrusted peer the header is ignored entirely: the
        # peer itself is the bucket key, whatever XFF claims.
        async with asgi_client(("8.8.8.8", 12345)) as direct_client:
            for i in range(120):
                resp = await direct_client.get("/bootstrap", headers={
                    "Authorization": "Bearer gc1_bad",
                    "X-Forwarded-For": f"{i % 250}.1.1.1"})
                assert resp.status_code == 401
            resp = await direct_client.get("/bootstrap", headers={
                "Authorization": "Bearer gc1_bad",
                "X-Forwarded-For": "2.2.2.2"})
            assert resp.status_code == 429

    asyncio.run(flood())


def test_client_ip_trusted_cidr_and_bad_values(monkeypatch):
    class FakeClient:
        def __init__(self, host):
            self.host = host

    class FakeRequest:
        def __init__(self, host, xff=None):
            self.client = FakeClient(host)
            self.headers = {"x-forwarded-for": xff} if xff else {}

    monkeypatch.setenv("TRUSTED_PROXY_IPS", "172.16.0.0/12,::1")
    assert client_ip(FakeRequest("172.17.0.1", "1.2.3.4, 5.6.7.8")) == "5.6.7.8"
    assert client_ip(FakeRequest("8.8.8.8", "5.6.7.8")) == "8.8.8.8"
    assert client_ip(FakeRequest("172.17.0.1", "garbage")) == "172.17.0.1"
    assert client_ip(FakeRequest("::1", "2001:db8::1")) == "2001:db8::1"
    monkeypatch.setenv("TRUSTED_PROXY_IPS", "not-an-ip")
    assert client_ip(FakeRequest("127.0.0.1", "5.6.7.8")) == "127.0.0.1"
