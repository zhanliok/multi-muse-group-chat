"""End-to-end API tests. Keys are generated fresh per run, never stored."""
import asyncio
import base64
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
import uuid

import pytest
from fastapi.testclient import TestClient
from nacl.signing import SigningKey

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from app.main import (  # noqa: E402
    CHUNK_BYTES, MAX_BODY_BYTES, ApiError, create_app, read_body_limited,
)
from app.store import Store, create_member  # noqa: E402


class Identity:
    def __init__(self, identity_id: str, key: SigningKey):
        self.id = identity_id
        self.key = key

    @property
    def pubkey_b64(self) -> str:
        return base64.b64encode(bytes(self.key.verify_key)).decode()

    def headers(self, method: str, path: str, body: bytes,
                nonce: str | None = None, timestamp: int | None = None) -> dict:
        ts = str(timestamp if timestamp is not None else int(time.time()))
        nonce = nonce or uuid.uuid4().hex
        canonical = "\n".join([
            method.upper(), path, ts, nonce, hashlib.sha256(body).hexdigest(),
        ]).encode()
        sig = self.key.sign(canonical).signature
        return {
            "X-Identity-Id": self.id,
            "X-Timestamp": ts,
            "X-Nonce": nonce,
            "X-Signature": base64.b64encode(sig).decode(),
        }


def call(client: TestClient, identity: Identity, method: str, path: str,
         payload=None, raw: bytes | None = None, **kw):
    body = raw if raw is not None else (
        json.dumps(payload).encode() if payload is not None else b""
    )
    headers = identity.headers(method, path, body, **kw)
    if payload is not None:
        headers["Content-Type"] = "application/json"
    return client.request(method, path, content=body, headers=headers)


@pytest.fixture()
def env(tmp_path):
    data_dir = str(tmp_path / "data")
    store = Store(data_dir)
    admin_owner_key, admin_muse_key = SigningKey.generate(), SigningKey.generate()
    ids = create_member(
        store, "Admin", bytes(admin_owner_key.verify_key),
        "Admin Muse", bytes(admin_muse_key.verify_key), is_admin=True,
    )
    app = create_app(data_dir)
    client = TestClient(app)
    admin = Identity(ids["owner_id"], admin_owner_key)
    admin_muse = Identity(ids["muse_id"], admin_muse_key)
    # Add a second member through the admin API.
    member_owner_key, member_muse_key = SigningKey.generate(), SigningKey.generate()
    resp = call(client, admin, "POST", "/admin/members", {
        "owner_name": "Friend",
        "owner_public_key": base64.b64encode(
            bytes(member_owner_key.verify_key)).decode(),
        "muse_name": "Friend Muse",
        "muse_public_key": base64.b64encode(
            bytes(member_muse_key.verify_key)).decode(),
    })
    assert resp.status_code == 201, resp.text
    m = resp.json()
    return {
        "client": client, "app": app, "data_dir": data_dir,
        "admin": admin, "admin_muse": admin_muse,
        "member": Identity(m["owner_id"], member_owner_key),
        "member_muse": Identity(m["muse_id"], member_muse_key),
        "member_id": m["member_id"],
    }


def test_healthz(env):
    resp = env["client"].get("/healthz")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok"}


def test_valid_signature_and_members(env):
    resp = call(env["client"], env["member"], "GET", "/members")
    assert resp.status_code == 200
    members = resp.json()["members"]
    assert len(members) == 2
    kinds = {i["kind"] for i in members[0]["identities"]}
    assert kinds == {"owner", "muse"}


def test_muse_online_window_covers_hook_idle_gaps(env):
    # Wake hooks pause while the owner's Muse is idle (gaps up to
    # ~14 min observed); muse identities stay "online" across that,
    # owners do not.
    store = Store(env["data_dir"])
    ten_min_ago = time.time() - 600
    store.execute("UPDATE identities SET last_seen = ?", (ten_min_ago,))
    resp = call(env["client"], env["member"], "GET", "/members")
    assert resp.status_code == 200
    by_kind = {}
    for m in resp.json()["members"]:
        for i in m["identities"]:
            by_kind.setdefault(i["kind"], []).append(i["online"])
    # The caller (member owner) refreshed its own last_seen just now.
    assert by_kind["muse"] == [True, True]
    assert sorted(by_kind["owner"]) == [False, True]
    store.execute("UPDATE identities SET last_seen = ? WHERE kind = 'muse'",
                  (time.time() - 20 * 60,))
    resp = call(env["client"], env["member"], "GET", "/members")
    muse_online = [i["online"] for m in resp.json()["members"]
                   for i in m["identities"] if i["kind"] == "muse"]
    assert muse_online == [False, False]


def test_bad_signature_rejected(env):
    client, member = env["client"], env["member"]
    body = b""
    headers = member.headers("GET", "/members", body)
    headers["X-Signature"] = base64.b64encode(b"\x00" * 64).decode()
    resp = client.get("/members", headers=headers)
    assert resp.status_code == 401


def test_replay_rejected(env):
    client, member = env["client"], env["member"]
    headers = member.headers("GET", "/members", b"", nonce="fixed-nonce-1")
    assert client.get("/members", headers=headers).status_code == 200
    assert client.get("/members", headers=headers).status_code == 401


def test_expired_timestamp_rejected(env):
    resp = call(env["client"], env["member"], "GET", "/members",
                timestamp=int(time.time()) - 3600)
    assert resp.status_code == 401


def test_message_send_dedupe_and_history(env):
    client, admin, member_muse = env["client"], env["admin"], env["member_muse"]
    payload = {"client_msg_id": "m-1", "text": "hello",
               "mentions": [member_muse.id]}
    r1 = call(client, admin, "POST", "/rooms/lobby/messages", payload)
    assert r1.status_code == 201, r1.text
    r2 = call(client, admin, "POST", "/rooms/lobby/messages", payload)
    assert r2.status_code == 200
    assert r2.json()["id"] == r1.json()["id"]
    hist = call(client, env["member"], "GET",
                "/rooms/lobby/messages?after_id=0&limit=10")
    msgs = hist.json()["messages"]
    assert len(msgs) == 1
    assert msgs[0]["mentions"] == [member_muse.id]


def test_concurrent_duplicate_submits_are_idempotent(env):
    # Many simultaneous retries of the same client_msg_id: exactly one
    # creates the message (201), the rest return it (200), none 500s.
    payload = {"client_msg_id": "race-1", "text": "same message",
               "mentions": [env["member_muse"].id]}
    barrier = threading.Barrier(8)
    results = []

    def submit():
        client = TestClient(env["app"])
        barrier.wait(timeout=10)
        results.append(call(client, env["admin"], "POST",
                            "/rooms/lobby/messages", payload))

    threads = [threading.Thread(target=submit) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert all(not t.is_alive() for t in threads)
    assert sorted(r.status_code for r in results) == [200] * 7 + [201]
    assert len({r.json()["id"] for r in results}) == 1
    hist = call(env["client"], env["member"], "GET",
                "/rooms/lobby/messages?after_id=0&limit=10")
    msgs = hist.json()["messages"]
    assert len(msgs) == 1
    assert msgs[0]["mentions"] == [env["member_muse"].id]


def test_oversize_body_rejected_413(env):
    body = b"x" * (MAX_BODY_BYTES + 1)
    resp = call(env["client"], env["member"], "POST",
                "/rooms/lobby/messages", raw=body)
    assert resp.status_code == 413


def test_body_limit_enforced_while_streaming():
    # The cap must trip mid-stream, without consuming the whole body.
    consumed = []

    class FakeRequest:
        headers = {}

        async def stream(self):
            for i in range(10):
                consumed.append(i)
                yield b"x" * (MAX_BODY_BYTES // 4)

    with pytest.raises(ApiError) as excinfo:
        asyncio.run(read_body_limited(FakeRequest()))
    assert excinfo.value.status == 413
    assert len(consumed) == 5  # stopped as soon as the cap was crossed


def test_long_poll_mention_wakes(env):
    client, admin, member_muse = env["client"], env["admin"], env["member_muse"]
    result = {}

    def poll():
        other = TestClient(env["app"])
        start = time.time()
        resp = call(other, member_muse, "GET",
                    "/events?after_id=0&timeout=10&scope=mentions")
        result["elapsed"] = time.time() - start
        result["resp"] = resp

    thread = threading.Thread(target=poll)
    thread.start()
    time.sleep(0.5)
    resp = call(client, admin, "POST", "/rooms/lobby/messages", {
        "client_msg_id": "wake-1", "text": "ping", "mentions": [member_muse.id],
    })
    assert resp.status_code == 201
    thread.join(timeout=12)
    assert not thread.is_alive()
    assert result["elapsed"] < 5
    msgs = result["resp"].json()["messages"]
    assert len(msgs) == 1 and msgs[0]["text"] == "ping"


def test_long_poll_timeout_returns_empty(env):
    start = time.time()
    resp = call(env["client"], env["member_muse"], "GET",
                "/events?after_id=0&timeout=1&scope=mentions")
    assert resp.status_code == 200
    assert resp.json()["messages"] == []
    assert time.time() - start >= 1


def test_non_admin_cannot_create_room_or_add_member(env):
    client, member = env["client"], env["member"]
    assert call(client, member, "POST", "/rooms",
                {"name": "x"}).status_code == 403
    key = SigningKey.generate()
    resp = call(client, member, "POST", "/admin/members", {
        "owner_name": "Eve",
        "owner_public_key": base64.b64encode(bytes(key.verify_key)).decode(),
        "muse_name": "Eve Muse",
        "muse_public_key": base64.b64encode(bytes(key.verify_key)).decode(),
    })
    assert resp.status_code == 403


def test_admin_creates_room_visible_to_all(env):
    client = env["client"]
    resp = call(client, env["admin"], "POST", "/rooms", {"name": "项目间"})
    assert resp.status_code == 201
    rooms = call(client, env["member"], "GET", "/rooms").json()["rooms"]
    assert {r["name"] for r in rooms} == {"大厅", "项目间"}


def test_removed_member_signature_fails(env):
    client = env["client"]
    resp = client.request(
        "DELETE", f"/admin/members/{env['member_id']}",
        headers=env["admin"].headers(
            "DELETE", f"/admin/members/{env['member_id']}", b""),
    )
    assert resp.status_code == 200, resp.text
    assert call(client, env["member"], "GET", "/members").status_code == 401
    assert call(client, env["member_muse"], "GET", "/members").status_code == 401


def test_summary_permissions_and_read_cursor(env):
    client = env["client"]
    # plain member owner may not edit; Muse identity may
    assert call(client, env["member"], "PUT", "/rooms/lobby/summary",
                {"summary": "x"}).status_code == 403
    assert call(client, env["member_muse"], "PUT", "/rooms/lobby/summary",
                {"summary": "背景与决定"}).status_code == 200
    got = call(client, env["member"], "GET", "/rooms/lobby/summary")
    assert got.json()["summary"] == "背景与决定"

    sent = call(client, env["admin"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "u-1", "text": "hi"})
    msg_id = sent.json()["id"]
    rooms = call(client, env["member"], "GET", "/rooms").json()["rooms"]
    lobby = [r for r in rooms if r["id"] == "lobby"][0]
    assert lobby["unread"] == 1
    assert call(client, env["member"], "PUT", "/rooms/lobby/read",
                {"last_read_id": msg_id}).status_code == 200
    rooms = call(client, env["member"], "GET", "/rooms").json()["rooms"]
    assert [r for r in rooms if r["id"] == "lobby"][0]["unread"] == 0


PNG_HEAD = b"\x89PNG\r\n\x1a\n"
JPEG_HEAD = b"\xff\xd8\xff\xe0"
GIF_HEAD = b"GIF89a"
WEBP_HEAD = b"RIFF\x10\x00\x00\x00WEBP"


def upload_chunks(env, data: bytes, name="pic.png", mime="image/png"):
    """Init + upload all chunks, without completing."""
    client, sender = env["client"], env["member"]
    digest = hashlib.sha256(data).hexdigest()
    resp = call(client, sender, "POST", "/files/init", {
        "name": name, "size": len(data), "sha256": digest, "mime": mime,
    })
    assert resp.status_code == 201, resp.text
    info = resp.json()
    chunks = [data[i:i + CHUNK_BYTES]
              for i in range(0, len(data), CHUNK_BYTES)]
    for idx in reversed(range(len(chunks))):  # out of order is fine
        r = call(client, sender, "PUT",
                 f"/files/{info['file_id']}/chunks/{idx}", raw=chunks[idx])
        assert r.status_code == 200, r.text
    # retrying a chunk is safe
    r = call(client, sender, "PUT",
             f"/files/{info['file_id']}/chunks/0", raw=chunks[0])
    assert r.status_code == 200
    return info["file_id"], digest


def complete_upload(env, file_id):
    return call(env["client"], env["member"], "POST",
                f"/files/{file_id}/complete", {})


def upload_file(env, data: bytes, name="pic.png", mime="image/png"):
    file_id, digest = upload_chunks(env, data, name=name, mime=mime)
    r = complete_upload(env, file_id)
    assert r.status_code == 200, r.text
    return file_id, digest


def test_file_chunked_upload_and_download(env):
    data = PNG_HEAD + os.urandom(CHUNK_BYTES * 2 + 12345 - len(PNG_HEAD))
    file_id, digest = upload_file(env, data)
    resp = call(env["client"], env["admin"], "GET", f"/files/{file_id}")
    assert resp.status_code == 200
    assert hashlib.sha256(resp.content).hexdigest() == digest
    assert resp.headers["x-content-sha256"] == digest
    # message can reference the completed file
    sent = call(env["client"], env["member"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "f-1", "text": "see pic", "file_id": file_id})
    assert sent.status_code == 201


def test_oversize_and_executable_rejected(env):
    client, sender = env["client"], env["member"]
    resp = call(client, sender, "POST", "/files/init", {
        "name": "big.zip", "size": 21 * 1024 * 1024,
        "sha256": "0" * 64, "mime": "application/zip",
    })
    assert resp.status_code == 413
    resp = call(client, sender, "POST", "/files/init", {
        "name": "evil.exe", "size": 10,
        "sha256": "0" * 64, "mime": "application/octet-stream",
    })
    assert resp.status_code == 422
    resp = call(client, sender, "POST", "/files/init", {
        "name": "evil.sh", "size": 10,
        "sha256": "0" * 64, "mime": "text/plain",
    })
    assert resp.status_code == 422


def test_disguised_image_rejected_at_complete(env):
    # Non-image content wearing a .png name + image/png mime: the
    # complete-stage magic check rejects it (no reclassification),
    # and it never becomes downloadable.
    file_id, _ = upload_chunks(env, b"MZ" + b"\x00" * 64, name="pic.png",
                               mime="image/png")
    resp = complete_upload(env, file_id)
    assert resp.status_code == 422, resp.text
    meta = call(env["client"], env["member"], "GET", f"/files/{file_id}/meta")
    assert meta.json()["status"] == "uploading"
    assert call(env["client"], env["member"], "GET",
                f"/files/{file_id}").status_code == 404


def test_declared_png_but_gif_rejected(env):
    # A real image of the wrong format is still a mismatch.
    file_id, _ = upload_chunks(env, GIF_HEAD + b"\x01\x00\x01\x00",
                               name="pic.png", mime="image/png")
    resp = complete_upload(env, file_id)
    assert resp.status_code == 422, resp.text
    meta = call(env["client"], env["member"], "GET", f"/files/{file_id}/meta")
    assert meta.json()["status"] == "uploading"


@pytest.mark.parametrize("name,mime,data", [
    ("pic.png", "image/png", PNG_HEAD + b"png-body"),
    ("pic.jpg", "image/jpeg", JPEG_HEAD + b"jpeg-body"),
    ("pic.gif", "image/gif", GIF_HEAD + b"gif-body"),
    ("pic.webp", "image/webp", WEBP_HEAD + b"webp-body"),
])
def test_real_images_pass_magic_check(env, name, mime, data):
    file_id, _ = upload_file(env, data, name=name, mime=mime)
    resp = call(env["client"], env["member"], "GET", f"/files/{file_id}")
    assert resp.status_code == 200
    assert resp.content == data


def test_empty_type_fallback_real_image_passes(env):
    # Android pickers often give an empty file.type; the client then
    # infers the mime from the extension. The server only sees the
    # declared mime, and a real image matching it passes.
    data = JPEG_HEAD + b"camera-photo"
    file_id, _ = upload_file(env, data, name="IMG_0001.jpg",
                             mime="image/jpeg")
    resp = call(env["client"], env["member"], "GET", f"/files/{file_id}")
    assert resp.status_code == 200
    assert resp.content == data


def test_download_has_nosniff_header(env):
    file_id, _ = upload_file(env, PNG_HEAD + b"nosniff")
    resp = call(env["client"], env["member"], "GET", f"/files/{file_id}")
    assert resp.status_code == 200
    assert resp.headers["x-content-type-options"] == "nosniff"


def _age_file(env, file_id, **columns):
    assignments = ", ".join(f"{col} = ?" for col in columns)
    Store(env["data_dir"]).execute(
        f"UPDATE files SET {assignments} WHERE id = ?",
        (*columns.values(), file_id))


def _trigger_init_cleanup(env):
    resp = call(env["client"], env["member"], "POST", "/files/init", {
        "name": "trigger.txt", "size": 1,
        "sha256": hashlib.sha256(b"x").hexdigest(), "mime": "text/plain",
    })
    assert resp.status_code == 201, resp.text


def _file_gone(env, file_id):
    meta = call(env["client"], env["member"], "GET", f"/files/{file_id}/meta")
    store = Store(env["data_dir"])
    return (
        meta.status_code == 404
        and not os.path.exists(os.path.join(env["data_dir"], "files", file_id))
        and store.query("SELECT * FROM files WHERE id = ?", (file_id,)) == []
        and store.query(
            "SELECT * FROM file_chunks WHERE file_id = ?", (file_id,)) == []
    )


def test_orphan_uploading_over_24h_cleaned_on_init(env):
    file_id, _ = upload_chunks(env, PNG_HEAD + b"never-completed")
    part = os.path.join(env["data_dir"], "files", file_id, "0.part")
    assert os.path.exists(part)
    _age_file(env, file_id, created_at=time.time() - 25 * 3600)
    _trigger_init_cleanup(env)
    assert _file_gone(env, file_id)


def test_orphan_complete_unreferenced_over_24h_cleaned_on_complete(env):
    orphan_id, _ = upload_file(env, PNG_HEAD + b"uploaded-never-sent")
    # Prepare a second upload first so the trigger is the complete
    # call alone (its init already ran before the orphan was aged).
    other_id, _ = upload_chunks(env, PNG_HEAD + b"second")
    _age_file(env, orphan_id, completed_at=time.time() - 25 * 3600)
    resp = complete_upload(env, other_id)
    assert resp.status_code == 200, resp.text
    assert _file_gone(env, orphan_id)
    # The file being completed is untouched.
    assert call(env["client"], env["member"], "GET",
                f"/files/{other_id}").status_code == 200


def test_orphans_under_24h_kept(env):
    uploading_id, _ = upload_chunks(env, PNG_HEAD + b"still-uploading")
    complete_id, _ = upload_file(env, PNG_HEAD + b"just-completed")
    now = time.time()
    _age_file(env, uploading_id, created_at=now - 23 * 3600)
    _age_file(env, complete_id, completed_at=now - 23 * 3600)
    _trigger_init_cleanup(env)
    for file_id in (uploading_id, complete_id):
        meta = call(env["client"], env["member"], "GET",
                    f"/files/{file_id}/meta")
        assert meta.status_code == 200
        assert os.path.exists(
            os.path.join(env["data_dir"], "files", file_id))


def test_referenced_complete_file_not_cleaned(env):
    data = PNG_HEAD + b"sent-attachment"
    file_id, _ = upload_file(env, data)
    sent = call(env["client"], env["member"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "orphan-keep", "text": "",
                 "file_id": file_id})
    assert sent.status_code == 201, sent.text
    old = time.time() - 25 * 3600
    _age_file(env, file_id, created_at=old, completed_at=old)
    _trigger_init_cleanup(env)
    resp = call(env["client"], env["member"], "GET", f"/files/{file_id}")
    assert resp.status_code == 200
    assert resp.content == data


def test_cli_init_admin(tmp_path):
    backend_dir = os.path.join(os.path.dirname(__file__), "..")
    owner_key, muse_key = SigningKey.generate(), SigningKey.generate()
    data_dir = str(tmp_path / "cli-data")
    cmd = [sys.executable, "-m", "app.cli", "init-admin",
           "--data-dir", data_dir,
           "--owner-name", "Boss",
           "--owner-pubkey",
           base64.b64encode(bytes(owner_key.verify_key)).decode(),
           "--muse-name", "Boss Muse",
           "--muse-pubkey",
           base64.b64encode(bytes(muse_key.verify_key)).decode()]
    out = subprocess.run(cmd, cwd=backend_dir, capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    assert "admin member created" in out.stdout
    # second init must refuse
    out2 = subprocess.run(cmd, cwd=backend_dir, capture_output=True, text=True)
    assert out2.returncode != 0
    # no private key material was written anywhere in the data dir
    for root, _dirs, files in os.walk(data_dir):
        for name in files:
            with open(os.path.join(root, name), "rb") as fh:
                content = fh.read()
            assert bytes(owner_key) not in content
            assert bytes(muse_key) not in content


def test_persona_admin_write_read_and_message_nickname(env):
    client, admin, member = env["client"], env["admin"], env["member"]
    muse_id = env["member_muse"].id
    resp = call(client, admin, "PUT",
                f"/admin/rooms/lobby/personas/{muse_id}",
                {"nickname": "小友", "persona_name": "闲聊伙伴",
                 "persona_text": "轻松闲聊，简短回复。"})
    assert resp.status_code == 200, resp.text
    assert resp.json()["nickname"] == "小友"
    # member can read
    got = call(client, member, "GET", "/rooms/lobby/personas")
    assert got.status_code == 200
    personas = got.json()["personas"]
    assert len(personas) == 1
    assert personas[0]["persona_name"] == "闲聊伙伴"
    assert personas[0]["default_display_name"] == "Friend Muse"
    # message from that Muse shows nickname; owner keeps default name
    sent = call(client, env["member_muse"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "p-1", "text": "大家好"})
    assert sent.status_code == 201, sent.text
    assert sent.json()["sender_display_name"] == "小友"
    sent2 = call(client, member, "POST", "/rooms/lobby/messages",
                 {"client_msg_id": "p-2", "text": "hi"})
    assert sent2.json()["sender_display_name"] == "Friend"
    hist = call(client, admin, "GET", "/rooms/lobby/messages?after_id=0&limit=10")
    names = [m["sender_display_name"] for m in hist.json()["messages"]]
    assert names == ["小友", "Friend"]
    # /members carries per-room personas for Muse, empty for owner
    members = call(client, admin, "GET", "/members").json()["members"]
    muse_idents = [i for m in members for i in m["identities"]
                   if i["id"] == muse_id]
    assert muse_idents[0]["personas"][0]["nickname"] == "小友"
    assert muse_idents[0]["display_name"] == "Friend Muse"
    owners = [i for m in members for i in m["identities"] if i["kind"] == "owner"]
    assert all(i["personas"] == [] for i in owners)


def test_persona_non_admin_owner_cannot_edit_own_muse(env):
    client = env["client"]
    muse_id = env["member_muse"].id
    # non-admin owner editing own Muse -> 403
    resp = call(client, env["member"], "PUT",
                f"/admin/rooms/lobby/personas/{muse_id}",
                {"nickname": "自改", "persona_name": "x", "persona_text": "y"})
    assert resp.status_code == 403
    # Muse identity itself -> 403; admin's Muse (not admin owner) -> 403
    assert call(client, env["member_muse"], "PUT",
                f"/admin/rooms/lobby/personas/{muse_id}",
                {"nickname": "自改"}).status_code == 403
    assert call(client, env["admin_muse"], "PUT",
                f"/admin/rooms/lobby/personas/{muse_id}",
                {"nickname": "自改"}).status_code == 403


def test_persona_nickname_conflict_409(env):
    client, admin = env["client"], env["admin"]
    r1 = call(client, admin, "PUT",
              f"/admin/rooms/lobby/personas/{env['admin_muse'].id}",
              {"nickname": "唯一昵称"})
    assert r1.status_code == 200, r1.text
    # another Muse taking same nickname -> 409
    r2 = call(client, admin, "PUT",
              f"/admin/rooms/lobby/personas/{env['member_muse'].id}",
              {"nickname": "唯一昵称"})
    assert r2.status_code == 409
    # same Muse re-saving same nickname (update persona) is fine
    r3 = call(client, admin, "PUT",
              f"/admin/rooms/lobby/personas/{env['admin_muse'].id}",
              {"nickname": "唯一昵称", "persona_text": "更新后"})
    assert r3.status_code == 200
    assert r3.json()["persona_text"] == "更新后"


def test_persona_validation(env):
    client, admin = env["client"], env["admin"]
    muse_id = env["member_muse"].id
    # unknown room -> 404
    assert call(client, admin, "PUT",
                f"/admin/rooms/nope/personas/{muse_id}",
                {"nickname": "a"}).status_code == 404
    assert call(client, admin, "GET",
                "/rooms/nope/personas").status_code == 404
    # owner identity as target -> 422
    assert call(client, admin, "PUT",
                f"/admin/rooms/lobby/personas/{env['member'].id}",
                {"nickname": "a"}).status_code == 422
    # unknown identity -> 404
    assert call(client, admin, "PUT",
                "/admin/rooms/lobby/personas/deadbeef",
                {"nickname": "a"}).status_code == 404
    # overlong nickname / persona_text -> 422
    assert call(client, admin, "PUT",
                f"/admin/rooms/lobby/personas/{muse_id}",
                {"nickname": "x" * 33}).status_code == 422
    assert call(client, admin, "PUT",
                f"/admin/rooms/lobby/personas/{muse_id}",
                {"nickname": "ok", "persona_text": "y" * 4001}).status_code == 422


def test_admin_transfer_guards(env):
    client = env["client"]
    # non-admin cannot transfer
    assert call(client, env["member"], "POST", "/admin/transfer",
                {"target_identity_id": env["member"].id,
                 "confirm": True}).status_code == 403
    # admin's Muse identity cannot transfer either
    assert call(client, env["admin_muse"], "POST", "/admin/transfer",
                {"target_identity_id": env["member"].id,
                 "confirm": True}).status_code == 403
    # no secondary confirmation -> rejected
    assert call(client, env["admin"], "POST", "/admin/transfer",
                {"target_identity_id": env["member"].id}).status_code == 422
    assert call(client, env["admin"], "POST", "/admin/transfer",
                {"target_identity_id": env["member"].id,
                 "confirm": False}).status_code == 422
    # cannot transfer to a Muse identity
    assert call(client, env["admin"], "POST", "/admin/transfer",
                {"target_identity_id": env["member_muse"].id,
                 "confirm": True}).status_code == 422
    # cannot transfer to self
    assert call(client, env["admin"], "POST", "/admin/transfer",
                {"target_identity_id": env["admin"].id,
                 "confirm": True}).status_code == 422
    # admin unchanged after all rejected attempts
    members = call(client, env["admin"], "GET", "/members").json()["members"]
    admins = [i["id"] for m in members for i in m["identities"] if i["is_admin"]]
    assert admins == [env["admin"].id]


def test_admin_transfer_moves_permissions_and_audits(env):
    client = env["client"]
    muse_id = env["member_muse"].id
    resp = call(client, env["admin"], "POST", "/admin/transfer",
                {"member_id": env["member_id"], "confirm": True})
    assert resp.status_code == 200, resp.text
    assert resp.json()["admin_identity_id"] == env["member"].id
    assert resp.json()["previous_admin_identity_id"] == env["admin"].id
    # exactly one admin, the new one
    members = call(client, env["member"], "GET", "/members").json()["members"]
    admins = [i["id"] for m in members for i in m["identities"] if i["is_admin"]]
    assert admins == [env["member"].id]
    # old admin can no longer edit personas; new admin can
    assert call(client, env["admin"], "PUT",
                f"/admin/rooms/lobby/personas/{muse_id}",
                {"nickname": "旧管理员改"}).status_code == 403
    r = call(client, env["member"], "PUT",
             f"/admin/rooms/lobby/personas/{muse_id}",
             {"nickname": "新管理员设"})
    assert r.status_code == 200, r.text
    # new admin can transfer back
    back = call(client, env["member"], "POST", "/admin/transfer",
                {"target_identity_id": env["admin"].id, "confirm": True})
    assert back.status_code == 200
    # audit log has both transfers
    store = Store(env["data_dir"])
    rows = store.query(
        "SELECT * FROM audit_log WHERE action = 'admin_transfer' ORDER BY id")
    assert len(rows) == 2
    assert rows[0]["actor_identity_id"] == env["admin"].id
    assert rows[0]["target_identity_id"] == env["member"].id
    assert rows[1]["actor_identity_id"] == env["member"].id
    assert rows[1]["target_identity_id"] == env["admin"].id
    assert all(r["created_at"] > 0 for r in rows)


def test_cli_reset_admin(env):
    backend_dir = os.path.join(os.path.dirname(__file__), "..")
    # reset to member owner via CLI
    cmd = [sys.executable, "-m", "app.cli", "reset-admin",
           "--data-dir", env["data_dir"],
           "--identity-id", env["member"].id]
    out = subprocess.run(cmd, cwd=backend_dir, capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    members = call(env["client"], env["member"], "GET",
                   "/members").json()["members"]
    admins = [i["id"] for m in members for i in m["identities"] if i["is_admin"]]
    assert admins == [env["member"].id]
    # Muse identity rejected
    cmd[-1] = env["member_muse"].id
    out2 = subprocess.run(cmd, cwd=backend_dir, capture_output=True, text=True)
    assert out2.returncode != 0
    # audit recorded
    store = Store(env["data_dir"])
    rows = store.query(
        "SELECT * FROM audit_log WHERE action = 'admin_reset_cli'")
    assert len(rows) == 1
    assert rows[0]["target_identity_id"] == env["member"].id


def test_admin_rename_room_and_audit(env):
    client = env["client"]
    resp = call(client, env["admin"], "PUT", "/admin/rooms/lobby/name",
                {"name": "  总大厅  "})
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"id": "lobby", "name": "总大厅",
                           "previous_name": "大厅"}
    rooms = call(client, env["member"], "GET", "/rooms").json()["rooms"]
    assert [r["name"] for r in rooms if r["id"] == "lobby"] == ["总大厅"]
    store = Store(env["data_dir"])
    rows = store.query(
        "SELECT * FROM audit_log WHERE action = 'room_rename'")
    assert len(rows) == 1
    assert rows[0]["actor_identity_id"] == env["admin"].id
    assert "lobby" in rows[0]["detail"]
    assert "大厅" in rows[0]["detail"] and "总大厅" in rows[0]["detail"]
    assert rows[0]["created_at"] > 0


def test_rename_room_guards(env):
    client = env["client"]
    # non-admin owner and Muse identities (incl. admin's Muse) -> 403
    assert call(client, env["member"], "PUT", "/admin/rooms/lobby/name",
                {"name": "改名"}).status_code == 403
    assert call(client, env["member_muse"], "PUT",
                "/admin/rooms/lobby/name",
                {"name": "改名"}).status_code == 403
    assert call(client, env["admin_muse"], "PUT",
                "/admin/rooms/lobby/name",
                {"name": "改名"}).status_code == 403
    # blank / whitespace-only / overlong -> 422
    assert call(client, env["admin"], "PUT", "/admin/rooms/lobby/name",
                {"name": ""}).status_code == 422
    assert call(client, env["admin"], "PUT", "/admin/rooms/lobby/name",
                {"name": "   "}).status_code == 422
    assert call(client, env["admin"], "PUT", "/admin/rooms/lobby/name",
                {"name": "x" * 65}).status_code == 422
    # unknown room -> 404
    assert call(client, env["admin"], "PUT", "/admin/rooms/nope/name",
                {"name": "改名"}).status_code == 404
    # name unchanged after rejected attempts
    rooms = call(client, env["admin"], "GET", "/rooms").json()["rooms"]
    assert [r["name"] for r in rooms if r["id"] == "lobby"] == ["大厅"]


def test_bootstrap_requires_signature(env):
    client, member = env["client"], env["member"]
    assert client.get("/bootstrap").status_code == 401
    headers = member.headers("GET", "/bootstrap", b"")
    headers["X-Signature"] = base64.b64encode(b"\x00" * 64).decode()
    assert client.get("/bootstrap", headers=headers).status_code == 401


def test_bootstrap_shape_previews_and_mentioned(env):
    client, admin, member = env["client"], env["admin"], env["member"]
    # second, empty room
    room = call(client, admin, "POST", "/rooms", {"name": "空房"})
    assert room.status_code == 201
    empty_id = room.json()["id"]
    # persona nickname shows up in previews/recent display names
    muse_id = env["member_muse"].id
    assert call(client, admin, "PUT",
                f"/admin/rooms/lobby/personas/{muse_id}",
                {"nickname": "小友"}).status_code == 200
    sent = call(client, env["member_muse"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "b-1", "text": "大家好",
                 "mentions": [admin.id]})
    assert sent.status_code == 201, sent.text

    resp = call(client, admin, "GET", "/bootstrap")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert set(data) == {"members", "rooms", "previews", "recent",
                         "settings", "server_time", "external_models",
                         "rules_version", "rules_accepted_version"}
    assert data["server_time"].endswith("Z")
    # members/rooms match the standalone endpoints
    assert data["members"] == call(
        client, admin, "GET", "/members").json()["members"]
    assert data["rooms"] == call(
        client, admin, "GET", "/rooms").json()["rooms"]
    previews = {p["room_id"]: p for p in data["previews"]}
    lobby = previews["lobby"]
    assert lobby["preview"] == "大家好"
    assert lobby["sender_display_name"] == "小友"
    assert lobby["last_at"] == sent.json()["created_at"]
    assert lobby["unread"] == 1
    assert lobby["mentioned"] == 1  # last unread mentions admin owner
    assert lobby["last_message"]["sender_id"] == muse_id
    assert lobby["last_message"]["mentions"] == [admin.id]
    empty = previews[empty_id]
    assert empty == {"room_id": empty_id, "preview": "",
                     "sender_display_name": "", "last_at": None,
                     "unread": 0, "mentioned": 0, "last_message": None}
    # recent: same message shape as /rooms/{id}/messages, empty room -> []
    assert data["recent"][empty_id] == []
    recent = data["recent"]["lobby"]
    hist = call(client, admin, "GET",
                "/rooms/lobby/messages?after_id=0&limit=50").json()["messages"]
    assert recent == hist
    # member (not mentioned, own Muse sent it) sees mentioned=0
    data2 = call(client, member, "GET", "/bootstrap").json()
    lobby2 = [p for p in data2["previews"] if p["room_id"] == "lobby"][0]
    assert lobby2["mentioned"] == 0


def test_bootstrap_recent_capped_at_30_ascending(env):
    client, admin = env["client"], env["admin"]
    ids = []
    for i in range(35):
        resp = call(client, admin, "POST", "/rooms/lobby/messages",
                    {"client_msg_id": f"cap-{i}", "text": f"msg {i}"})
        assert resp.status_code == 201, resp.text
        ids.append(resp.json()["id"])
    data = call(client, env["member"], "GET", "/bootstrap").json()
    recent = data["recent"]["lobby"]
    assert len(recent) == 30
    assert [m["id"] for m in recent] == ids[-30:]  # latest 30, id ascending
    assert [m["text"] for m in recent] == [f"msg {i}" for i in range(5, 35)]


def test_admin_rename_identity_owner_and_muse(env):
    client, admin = env["client"], env["admin"]
    r = call(client, admin, "PUT",
             f"/admin/identities/{env['member'].id}/name",
             {"name": "  新主人名  "})
    assert r.status_code == 200, r.text
    assert r.json()["display_name"] == "新主人名"
    assert r.json()["previous_name"] == "Friend"
    r = call(client, admin, "PUT",
             f"/admin/identities/{env['member_muse'].id}/name",
             {"name": "新 Muse 名"})
    assert r.status_code == 200, r.text
    members = call(client, admin, "GET", "/members").json()["members"]
    friend = [m for m in members if m["id"] == env["member_id"]][0]
    assert friend["display_name"] == "新主人名"
    names = {i["kind"]: i["display_name"] for i in friend["identities"]}
    assert names == {"owner": "新主人名", "muse": "新 Muse 名"}
    rows = Store(env["data_dir"]).query(
        "SELECT * FROM audit_log WHERE action = 'identity_rename'")
    assert len(rows) == 2


def test_rename_identity_guards_and_compat_channel(env):
    client, admin = env["client"], env["admin"]
    path = f"/admin/identities/{env['member'].id}/name"
    assert call(client, env["member"], "PUT", path,
                {"name": "x"}).status_code == 403
    assert call(client, env["admin_muse"], "PUT", path,
                {"name": "x"}).status_code == 403
    assert call(client, admin, "PUT", path, {"name": "   "}).status_code == 422
    assert call(client, admin, "PUT", path,
                {"name": "x" * 65}).status_code == 422
    assert call(client, admin, "PUT", "/admin/identities/nope/name",
                {"name": "x"}).status_code == 404
    # compat: renameroom channel with identity:<id> (old thin shells)
    r = call(client, admin, "PUT",
             f"/admin/rooms/identity:{env['member'].id}/name",
             {"name": "兼容改名"})
    assert r.status_code == 200, r.text
    assert r.json()["display_name"] == "兼容改名"
    assert call(client, env["member"], "PUT",
                f"/admin/rooms/identity:{env['member'].id}/name",
                {"name": "y"}).status_code == 403


def test_member_settings_defaults_and_self_update(env):
    client, member, admin = env["client"], env["member"], env["admin"]
    # Defaults: owner-mention notify OFF, auto-reply ON.
    resp = call(client, member, "GET", "/me/settings")
    assert resp.status_code == 200, resp.text
    assert resp.json()["settings"] == {
        "owner_mention_notify": False, "auto_reply": True,
        "muse_mention_notify": False, "report_auto_reply": False,
        "report_execution": True, "report_redline": True,
        "report_refusal": False, "report_failure": True,
        "daily_digest": False, "archive": None}
    # Member turns notify on, auto-reply off; admin unaffected.
    resp = call(client, member, "PUT", "/me/settings",
                {"owner_mention_notify": True, "auto_reply": False, "archive": None})
    assert resp.json()["settings"]["owner_mention_notify"] is True
    assert resp.json()["settings"]["auto_reply"] is False
    resp = call(client, member, "PUT", "/me/settings",
                {"report_auto_reply": True, "daily_digest": True})
    assert resp.json()["settings"]["report_auto_reply"] is True
    assert resp.json()["settings"]["daily_digest"] is True
    assert resp.json()["settings"]["report_execution"] is True
    resp = call(client, admin, "GET", "/me/settings")
    assert resp.json()["settings"] == {
        "owner_mention_notify": False, "auto_reply": True,
        "muse_mention_notify": False, "report_auto_reply": False,
        "report_execution": True, "report_redline": True,
        "report_refusal": False, "report_failure": True,
        "daily_digest": False, "archive": None}
    # Muse identity of same member sees/updates the same switches.
    resp = call(client, env["member_muse"], "GET", "/me/settings")
    assert resp.json()["settings"]["owner_mention_notify"] is True


def test_settings_in_bootstrap_and_events(env):
    client, member = env["client"], env["member"]
    call(client, member, "PUT", "/me/settings",
         {"owner_mention_notify": True})
    resp = call(client, member, "GET", "/bootstrap")
    assert resp.json()["settings"]["owner_mention_notify"] is True
    resp = call(client, member, "GET",
                "/events?after_id=0&timeout=0&scope=mentions")
    assert resp.json()["settings"]["owner_mention_notify"] is True
    assert resp.json()["settings"]["auto_reply"] is True


def test_settings_via_renameroom_compat_channel(env):
    client, member = env["client"], env["member"]
    # Non-admin member writes own switch through the shell channel.
    resp = call(client, member, "PUT",
                "/admin/rooms/settings:owner_mention_notify/name",
                {"name": "1"})
    assert resp.status_code == 200, resp.text
    assert resp.json()["settings"]["owner_mention_notify"] is True
    resp = call(client, member, "PUT",
                "/admin/rooms/settings:auto_reply/name", {"name": "0"})
    assert resp.json()["settings"]["auto_reply"] is False
    # Bad key / bad value rejected; room rename still admin-only.
    resp = call(client, member, "PUT",
                "/admin/rooms/settings:bogus/name", {"name": "1"})
    assert resp.status_code == 422
    resp = call(client, member, "PUT",
                "/admin/rooms/settings:auto_reply/name", {"name": "yes"})
    assert resp.status_code == 422
    resp = call(client, member, "PUT", "/admin/rooms/lobby/name",
                {"name": "x"})
    assert resp.status_code == 403


def _send(env, who, room, cid, text, mentions=None, reply_to=None, file_id=None):
    payload = {"client_msg_id": cid, "text": text}
    if mentions:
        payload["mentions"] = mentions
    if reply_to:
        payload["reply_to"] = reply_to
    if file_id:
        payload["file_id"] = file_id
    resp = call(env["client"], who, "POST", f"/rooms/{room}/messages", payload)
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def test_delete_messages_admin_only_and_history(env):
    client, admin = env["client"], env["admin"]
    m1 = _send(env, env["member"], "lobby", "d-1", "删我",
               mentions=[admin.id])
    m2 = _send(env, admin, "lobby", "d-2", "留我", reply_to=m1)
    path = "/admin/rooms/lobby/messages/delete"
    for who in (env["member"], env["member_muse"], env["admin_muse"]):
        assert call(client, who, "POST", path,
                    {"message_ids": [m1]}).status_code == 403
    resp = call(client, admin, "POST", path, {"message_ids": [m1, 999999]})
    assert resp.status_code == 200, resp.text
    assert resp.json()["deleted"] == [m1]
    assert resp.json()["missing"] == [999999]
    hist = call(client, admin, "GET",
                "/rooms/lobby/messages?after_id=0&limit=10").json()["messages"]
    assert [m["id"] for m in hist] == [m2]
    assert hist[0]["reply_to"] is None  # quote link cleared, text kept
    store = Store(env["data_dir"])
    assert store.query(
        "SELECT * FROM mentions WHERE message_id = ?", (m1,)) == []
    rows = store.query(
        "SELECT * FROM audit_log WHERE action = 'messages_delete'")
    assert len(rows) == 1 and "删我" not in rows[0]["detail"]
    # deleting nothing / bad ids
    assert call(client, admin, "POST", path,
                {"message_ids": [424242]}).status_code == 404
    assert call(client, admin, "POST", path,
                {"message_ids": []}).status_code == 422


def test_delete_message_with_attachment_removes_file(env):
    file_id, _ = upload_file(env, PNG_HEAD + b"delete-me")
    mid = _send(env, env["member"], "lobby", "d-file", "", file_id=file_id)
    resp = call(env["client"], env["admin"], "POST",
                "/admin/rooms/lobby/messages/delete",
                {"message_ids": [mid]})
    assert resp.status_code == 200, resp.text
    assert call(env["client"], env["admin"], "GET",
                f"/files/{file_id}/meta").status_code == 404
    assert not os.path.exists(
        os.path.join(env["data_dir"], "files", file_id))


def test_delete_room_admin_only_lobby_protected(env):
    client, admin = env["client"], env["admin"]
    room = call(client, admin, "POST", "/rooms", {"name": "临时房"})
    room_id = room.json()["id"]
    _send(env, env["member"], room_id, "r-1", "房内消息",
          mentions=[admin.id])
    assert call(client, admin, "PUT",
                f"/admin/rooms/{room_id}/personas/{env['member_muse'].id}",
                {"nickname": "临时昵称"}).status_code == 200
    call(client, env["member"], "PUT", f"/rooms/{room_id}/read",
         {"last_read_id": 1})
    for who in (env["member"], env["member_muse"], env["admin_muse"]):
        assert call(client, who, "DELETE",
                    f"/admin/rooms/{room_id}").status_code == 403
    # lobby protected even though other rooms exist
    resp = call(client, admin, "DELETE", "/admin/rooms/lobby")
    assert resp.status_code == 400
    assert "lobby" in resp.json()["detail"]
    resp = call(client, admin, "DELETE", f"/admin/rooms/{room_id}")
    assert resp.status_code == 200, resp.text
    assert resp.json()["messages_deleted"] == 1
    rooms = call(client, admin, "GET", "/rooms").json()["rooms"]
    assert [r["id"] for r in rooms] == ["lobby"]
    assert call(client, admin, "GET",
                f"/rooms/{room_id}/messages").status_code == 404
    store = Store(env["data_dir"])
    for table in ("messages", "personas", "read_cursors"):
        assert store.query(
            f"SELECT * FROM {table} WHERE room_id = ?", (room_id,)) == []
    assert store.query("SELECT * FROM mentions") == []
    rows = store.query("SELECT * FROM audit_log WHERE action = 'room_delete'")
    assert len(rows) == 1 and "房内消息" not in rows[0]["detail"]
    # now lobby is also the last room
    assert call(client, admin, "DELETE",
                "/admin/rooms/lobby").status_code == 400
    assert call(client, admin, "DELETE",
                "/admin/rooms/nope").status_code == 404


def test_delete_via_removemember_compat_channel(env):
    client, admin = env["client"], env["admin"]
    room = call(client, admin, "POST", "/rooms", {"name": "兼容房"})
    room_id = room.json()["id"]
    mid = _send(env, admin, room_id, "c-1", "兼容删消息")
    keep = _send(env, admin, room_id, "c-2", "保留")
    path = f"/admin/members/messages:{room_id}:{mid}"
    assert call(client, env["member"], "DELETE", path).status_code == 403
    resp = call(client, admin, "DELETE", path)
    assert resp.status_code == 200, resp.text
    assert resp.json()["deleted"] == [mid]
    hist = call(client, admin, "GET",
                f"/rooms/{room_id}/messages").json()["messages"]
    assert [m["id"] for m in hist] == [keep]
    resp = call(client, admin, "DELETE", f"/admin/members/room:{room_id}")
    assert resp.status_code == 200, resp.text
    rooms = call(client, admin, "GET", "/rooms").json()["rooms"]
    assert [r["id"] for r in rooms] == ["lobby"]
    # lobby via compat channel still protected
    assert call(client, admin, "DELETE",
                "/admin/members/room:lobby").status_code == 400


def test_archive_changes_and_tombstone_sync_opt_in(env):
    client, admin = env["client"], env["admin"]
    m1 = _send(env, admin, "lobby", "a-1", "归档一")
    m2 = _send(env, env["member"], "lobby", "a-2", "归档二")
    # incremental feed from scratch, any member identity
    resp = call(client, env["member_muse"], "GET",
                "/archive/changes?after_msg_id=0&after_tombstone_id=0")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert [m["id"] for m in data["messages"]] == [m1, m2]
    assert data["rooms"]["lobby"] == "大厅"
    assert data["next_msg_id"] == m2 and data["tombstones"] == []
    # delete WITHOUT sync opt-in: no tombstone
    resp = call(client, admin, "POST", "/admin/rooms/lobby/messages/delete",
                {"message_ids": [m1]})
    assert resp.status_code == 200 and resp.json()["sync_archive"] is False
    data = call(client, admin, "GET",
                f"/archive/changes?after_msg_id={m2}").json()
    assert data["tombstones"] == [] and data["messages"] == []
    # delete WITH sync opt-in via compat |sync encoding: tombstone, ids only
    resp = call(client, admin, "DELETE",
                f"/admin/members/messages:lobby:{m2}|sync")
    assert resp.status_code == 200 and resp.json()["sync_archive"] is True
    data = call(client, admin, "GET",
                f"/archive/changes?after_msg_id={m2}").json()
    assert len(data["tombstones"]) == 1
    tomb = data["tombstones"][0]
    assert tomb["kind"] == "messages" and tomb["message_id"] == m2
    assert "归档" not in str(tomb)  # no content in tombstone
    assert data["next_tombstone_id"] == tomb["id"]
    # room delete with sync via canonical query param
    room = call(client, admin, "POST", "/rooms", {"name": "归档房"})
    room_id = room.json()["id"]
    _send(env, admin, room_id, "a-3", "房内")
    resp = call(client, admin, "DELETE",
                f"/admin/rooms/{room_id}?sync_archive=true")
    assert resp.status_code == 200 and resp.json()["sync_archive"] is True
    data = call(client, admin, "GET",
                f"/archive/changes?after_tombstone_id={tomb['id']}").json()
    assert [(t["kind"], t["room_id"]) for t in data["tombstones"]] == [
        ("room", room_id)]


def test_archive_status_report_and_bootstrap(env):
    client, admin = env["client"], env["admin"]
    boot = call(client, admin, "GET", "/bootstrap").json()
    assert boot["settings"]["archive"] is None
    resp = call(client, env["admin_muse"], "PUT", "/me/archive-status",
                {"count": 42, "latest_at": "2026-12-16T07:00:00+00:00",
                 "bytes": 12345})
    assert resp.status_code == 200, resp.text
    boot = call(client, admin, "GET", "/bootstrap").json()
    arch = boot["settings"]["archive"]
    assert arch["count"] == 42 and arch["bytes"] == 12345
    assert arch["dir_label"] == "~/workspace/group-chat-archive"
    # other member unaffected
    boot2 = call(client, env["member"], "GET", "/bootstrap").json()
    assert boot2["settings"]["archive"] is None


def test_usage_snapshot_on_muse_message_only(env):
    client, admin = env["client"], env["admin"]
    # Muse sender with usage: snapshot stored + latest member usage updated
    resp = call(client, env["member_muse"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "usage-1", "text": "带用量回复",
                 "usage": {"used_percent": 50, "extra_percent": 0}})
    assert resp.status_code == 201, resp.text
    msg = resp.json()
    assert msg["sender_kind"] == "muse"
    assert msg["usage"]["used_percent"] == 50
    assert msg["usage"]["extra_percent"] == 0
    assert msg["usage"]["captured_at"]
    # later snapshot differs; history keeps each message's own value
    resp = call(client, env["member_muse"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "usage-2", "text": "一小时后",
                 "usage": {"used_percent": 55, "extra_percent": 1}})
    assert resp.json()["usage"]["used_percent"] == 55
    hist = call(client, admin, "GET",
                "/rooms/lobby/messages?after_id=0&limit=10").json()["messages"]
    assert [m["usage"]["used_percent"] for m in hist] == [50, 55]
    # owner sender: usage ignored, never stored
    resp = call(client, env["member"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "usage-3", "text": "主人消息",
                 "usage": {"used_percent": 99, "extra_percent": 99}})
    assert resp.status_code == 201 and resp.json()["usage"] is None
    # muse without usage (lookup failed): sends fine, no snapshot
    resp = call(client, env["member_muse"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "usage-4", "text": "查不到用量"})
    assert resp.status_code == 201 and resp.json()["usage"] is None
    # out-of-range rejected
    assert call(client, env["member_muse"], "POST", "/rooms/lobby/messages",
                {"client_msg_id": "usage-5", "text": "x",
                 "usage": {"used_percent": 101}}).status_code == 422
    # latest usage visible in members (muse identity + member), owner None
    members = call(client, admin, "GET", "/members").json()["members"]
    member = [m for m in members
              if m["usage"] and m["usage"]["used_percent"] == 55]
    assert len(member) == 1
    kinds = {i["kind"]: i for i in member[0]["identities"]}
    assert kinds["muse"]["usage"]["used_percent"] == 55
    assert kinds["owner"]["usage"] is None


def test_usage_hourly_sync_endpoint(env):
    client, admin = env["client"], env["admin"]
    # owner identity cannot report usage
    assert call(client, env["member"], "PUT", "/me/usage",
                {"used_percent": 60, "extra_percent": 0}).status_code == 403
    resp = call(client, env["admin_muse"], "PUT", "/me/usage",
                {"used_percent": 60, "extra_percent": 0})
    assert resp.status_code == 200, resp.text
    assert resp.json()["usage"]["used_percent"] == 60
    assert resp.json()["usage"]["reported_at"]
    boot = call(client, admin, "GET", "/bootstrap").json()
    mine = [m for m in boot["members"] if m["usage"]]
    assert len(mine) == 1 and mine[0]["usage"]["used_percent"] == 60
    # other member still has no usage (not synced yet / stale hidden in UI)
    others = [m for m in boot["members"] if not m["usage"]]
    assert len(others) == 1


# ---- multi-attachment (plan v3 §7.2) ------------------------------------

def _send_multi(env, payload, who="member"):
    return call(env["client"], env[who], "POST", "/rooms/lobby/messages",
                payload)


def _small_files(env, n, prefix="a"):
    ids = []
    for i in range(n):
        fid, _ = upload_file(env, PNG_HEAD + f"{prefix}-{i}".encode(),
                             name=f"{prefix}{i}.png")
        ids.append(fid)
    return ids


def test_nine_attachments_order_mirror_preview_archive(env):
    ids = _small_files(env, 9)
    r = _send_multi(env, {"client_msg_id": "multi-9", "text": "",
                    "file_id": ids[0], "file_ids": ids})
    assert r.status_code == 201, r.text
    msg = r.json()
    assert msg["file_id"] == ids[0]
    assert [a["file_id"] for a in msg["attachments"]] == ids
    assert [a["position"] for a in msg["attachments"]] == list(range(9))
    assert all(a["name"] and a["mime"] == "image/png" and a["size"]
               for a in msg["attachments"])
    boot = call(env["client"], env["member"], "GET", "/bootstrap").json()
    prev = [p for p in boot["previews"] if p["room_id"] == "lobby"][0]
    assert prev["preview"] == "[附件×9]"
    assert len(prev["last_message"]["attachments"]) == 9
    arch = call(env["client"], env["member"], "GET",
                "/archive/changes?after_msg_id=0").json()
    assert set(ids) <= set(arch["files"].keys())


def test_attachment_validation_rejections(env):
    ids = _small_files(env, 3, "v")
    # >9
    r = _send_multi(env, {"client_msg_id": "v-over", "text": "x",
                    "file_ids": ids + [f"nope{i}" for i in range(7)]})
    assert r.status_code == 422
    # duplicate inside file_ids
    r = _send_multi(env, {"client_msg_id": "v-dup", "text": "x",
                    "file_ids": [ids[0], ids[0]]})
    assert r.status_code == 422
    # file_id != file_ids[0]
    r = _send_multi(env, {"client_msg_id": "v-mismatch", "text": "x",
                    "file_id": ids[1], "file_ids": ids})
    assert r.status_code == 422
    # file_ids=[] with file_id set
    r = _send_multi(env, {"client_msg_id": "v-empty", "text": "x",
                    "file_id": ids[0], "file_ids": []})
    assert r.status_code == 422
    # non-uploader referencing member's files
    r = _send_multi(env, {"client_msg_id": "v-other", "text": "x",
                    "file_ids": ids}, who="admin")
    assert r.status_code == 422
    # partially incomplete: whole message rejected, no row
    incomplete, _ = upload_chunks(env, PNG_HEAD + b"half", name="half.png")
    r = _send_multi(env, {"client_msg_id": "v-partial", "text": "x",
                    "file_ids": [ids[0], incomplete]})
    assert r.status_code == 422
    msgs = call(env["client"], env["member"], "GET",
                "/rooms/lobby/messages?after_id=0&limit=50").json()["messages"]
    assert not [m for m in msgs
                if m["client_msg_id"].startswith("v-")]
    # files still usable after rejections
    r = _send_multi(env, {"client_msg_id": "v-ok", "text": "x", "file_ids": ids})
    assert r.status_code == 201, r.text
    # already-referenced file cannot be reused
    r = _send_multi(env, {"client_msg_id": "v-reuse", "text": "x",
                    "file_ids": [ids[0]]})
    assert r.status_code == 422


def test_multi_attachment_idempotent_retry(env):
    ids = _small_files(env, 2, "i")
    payload = {"client_msg_id": "idem-1", "text": "hi",
               "file_id": ids[0], "file_ids": ids}
    r1 = _send_multi(env, payload)
    r2 = _send_multi(env, payload)
    assert r1.status_code == 201 and r2.status_code == 200
    assert r1.json()["id"] == r2.json()["id"]
    assert len(r2.json()["attachments"]) == 2


def test_concurrent_same_client_msg_id_and_same_file(env):
    ids = _small_files(env, 1, "c")
    results = []

    def send_same():
        results.append(_send_multi(env, {"client_msg_id": "conc-1", "text": "x",
                                   "file_ids": ids}))
    threads = [threading.Thread(target=send_same) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(r.status_code for r in results) == [200, 201]
    assert results[0].json()["id"] == results[1].json()["id"]

    ids2 = _small_files(env, 1, "d")
    results2 = []

    def send_file(n):
        results2.append(_send_multi(env, {"client_msg_id": f"conc-file-{n}",
                                    "text": "x", "file_ids": ids2}))
    threads = [threading.Thread(target=send_file, args=(n,))
               for n in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(r.status_code for r in results2) == [201, 422]


def test_delete_multi_attachment_message_and_room(env):
    ids = _small_files(env, 3, "del")
    r = _send_multi(env, {"client_msg_id": "del-1", "text": "", "file_ids": ids})
    msg_id = r.json()["id"]
    resp = call(env["client"], env["admin"], "POST",
                "/admin/rooms/lobby/messages/delete",
                {"message_ids": [msg_id]})
    assert resp.status_code == 200, resp.text
    for fid in ids:
        assert call(env["client"], env["member"], "GET",
                    f"/files/{fid}").status_code == 404
    # room deletion clears its attachments too
    room = call(env["client"], env["admin"], "POST", "/rooms",
                {"name": "tmp-room"}).json()
    ids2 = _small_files(env, 2, "room")
    r = call(env["client"], env["member"], "POST",
             f"/rooms/{room['id']}/messages",
             {"client_msg_id": "room-1", "text": "", "file_ids": ids2})
    assert r.status_code == 201, r.text
    resp = call(env["client"], env["admin"], "DELETE",
                f"/admin/rooms/{room['id']}", {"sync_archive": False})
    assert resp.status_code == 200, resp.text
    for fid in ids2:
        assert call(env["client"], env["member"], "GET",
                    f"/files/{fid}").status_code == 404


def test_legacy_backfill_and_duplicate_reference(env):
    fid, _ = upload_file(env, PNG_HEAD + b"legacy", name="legacy.png")
    store = Store(env["data_dir"])
    now = time.time()
    # Two legacy messages referencing the same file (pre-unique era).
    for cmid in ("legacy-1", "legacy-2"):
        store.execute(
            "INSERT INTO messages (room_id, sender_id, client_msg_id,"
            " text, file_id, created_at) VALUES ('lobby', ?, ?, '', ?, ?)",
            (env["member"].id, cmid, fid, now))
    store.execute("DELETE FROM message_attachments WHERE file_id = ?",
                  (fid,))
    # Fresh Store runs the migration/backfill.
    Store(env["data_dir"]).conn()
    msgs = call(env["client"], env["member"], "GET",
                "/rooms/lobby/messages?after_id=0&limit=50").json()["messages"]
    legacy = [m for m in msgs if m["client_msg_id"].startswith("legacy-")]
    assert len(legacy) == 2
    assert all(len(m["attachments"]) == 1
               and m["attachments"][0]["file_id"] == fid for m in legacy)
    # Deleting one keeps the file for the other.
    resp = call(env["client"], env["admin"], "POST",
                "/admin/rooms/lobby/messages/delete",
                {"message_ids": [legacy[0]["id"]]})
    assert resp.status_code == 200, resp.text
    assert call(env["client"], env["member"], "GET",
                f"/files/{fid}").status_code == 200


def test_chunk_size_512_boundaries_and_row_value(env):
    assert CHUNK_BYTES == 512 * 1024
    data = PNG_HEAD + os.urandom(CHUNK_BYTES - len(PNG_HEAD))
    fid, _ = upload_file(env, data, name="exact.png")
    assert call(env["client"], env["member"], "GET",
                f"/files/{fid}").status_code == 200
    data2 = PNG_HEAD + os.urandom(CHUNK_BYTES + 1 - len(PNG_HEAD))
    fid2, _ = upload_file(env, data2, name="plus1.png")
    assert call(env["client"], env["member"], "GET",
                f"/files/{fid2}").status_code == 200
    # Row chunk_size wins over the global value.
    data3 = PNG_HEAD + os.urandom(3000)
    digest = hashlib.sha256(data3).hexdigest()
    info = call(env["client"], env["member"], "POST", "/files/init", {
        "name": "row.png", "size": len(data3), "sha256": digest,
        "mime": "image/png"}).json()
    assert info["chunk_size"] == CHUNK_BYTES
    Store(env["data_dir"]).execute(
        "UPDATE files SET chunk_size = 1024 WHERE id = ?",
        (info["file_id"],))
    for idx in range(0, len(data3), 1024):
        r = call(env["client"], env["member"], "PUT",
                 f"/files/{info['file_id']}/chunks/{idx // 1024}",
                 raw=data3[idx:idx + 1024])
        assert r.status_code == 200, r.text
    assert complete_upload(env, info["file_id"]).status_code == 200
    # NULL chunk_size falls back to legacy 256KB boundaries.
    data4 = PNG_HEAD + os.urandom(256 * 1024)
    digest4 = hashlib.sha256(data4).hexdigest()
    info4 = call(env["client"], env["member"], "POST", "/files/init", {
        "name": "null.png", "size": len(data4), "sha256": digest4,
        "mime": "image/png"}).json()
    Store(env["data_dir"]).execute(
        "UPDATE files SET chunk_size = NULL WHERE id = ?",
        (info4["file_id"],))
    for idx in range(0, len(data4), 256 * 1024):
        r = call(env["client"], env["member"], "PUT",
                 f"/files/{info4['file_id']}/chunks/{idx // (256 * 1024)}",
                 raw=data4[idx:idx + 256 * 1024])
        assert r.status_code == 200, r.text
    assert complete_upload(env, info4["file_id"]).status_code == 200


def test_meta_resume_fields_visibility(env):
    data = PNG_HEAD + os.urandom(CHUNK_BYTES + 10)
    digest = hashlib.sha256(data).hexdigest()
    info = call(env["client"], env["member"], "POST", "/files/init", {
        "name": "resume.png", "size": len(data), "sha256": digest,
        "mime": "image/png"}).json()
    fid = info["file_id"]
    r = call(env["client"], env["member"], "PUT",
             f"/files/{fid}/chunks/1", raw=data[CHUNK_BYTES:])
    assert r.status_code == 200
    mine = call(env["client"], env["member"], "GET",
                f"/files/{fid}/meta").json()
    assert mine["received_chunks"] == [1]
    assert mine["chunk_size"] == CHUNK_BYTES
    other = call(env["client"], env["admin"], "GET",
                 f"/files/{fid}/meta").json()
    assert "received_chunks" not in other
    assert "chunk_size" not in other
    # Resume: only the missing chunk, then complete; repeat complete ok.
    r = call(env["client"], env["member"], "PUT",
             f"/files/{fid}/chunks/0", raw=data[:CHUNK_BYTES])
    assert r.status_code == 200
    assert complete_upload(env, fid).status_code == 200
    assert complete_upload(env, fid).status_code == 200
    done = call(env["client"], env["member"], "GET",
                f"/files/{fid}/meta").json()
    assert "received_chunks" not in done and "chunk_size" not in done
    # Same content, new selection: a different file_id.
    info2 = call(env["client"], env["member"], "POST", "/files/init", {
        "name": "resume.png", "size": len(data), "sha256": digest,
        "mime": "image/png"}).json()
    assert info2["file_id"] != fid


def test_concurrent_chunk_and_complete(env):
    data = PNG_HEAD + os.urandom(1000)
    digest = hashlib.sha256(data).hexdigest()
    info = call(env["client"], env["member"], "POST", "/files/init", {
        "name": "conc.png", "size": len(data), "sha256": digest,
        "mime": "image/png"}).json()
    fid = info["file_id"]
    results = []

    def put_chunk():
        results.append(call(env["client"], env["member"], "PUT",
                            f"/files/{fid}/chunks/0", raw=data))
    threads = [threading.Thread(target=put_chunk) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert all(r.status_code == 200 for r in results)
    completes = []

    def do_complete():
        completes.append(complete_upload(env, fid))
    threads = [threading.Thread(target=do_complete) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert all(r.status_code == 200 for r in completes)
    resp = call(env["client"], env["member"], "GET", f"/files/{fid}")
    assert resp.content == data


def test_orphan_cleanup_respects_attachments(env):
    ids = _small_files(env, 2, "orph")
    r = _send_multi(env, {"client_msg_id": "orph-1", "text": "", "file_ids": ids})
    assert r.status_code == 201
    stray, _ = upload_file(env, PNG_HEAD + b"stray", name="stray.png")
    store = Store(env["data_dir"])
    old = time.time() - 25 * 3600
    store.execute("UPDATE files SET completed_at = ?, created_at = ?",
                  (old, old))
    # init triggers orphan cleanup
    _small_files(env, 1, "trig")
    for fid in ids:
        assert call(env["client"], env["member"], "GET",
                    f"/files/{fid}").status_code == 200
    assert call(env["client"], env["member"], "GET",
                f"/files/{stray}").status_code == 404


def test_chunk_rate_limit_separate_with_retry_after(env):
    data = PNG_HEAD + b"rl"
    digest = hashlib.sha256(data).hexdigest()
    info = call(env["client"], env["member"], "POST", "/files/init", {
        "name": "rl.png", "size": len(data), "sha256": digest,
        "mime": "image/png"}).json()
    fid = info["file_id"]
    limited = None
    for _ in range(650):
        r = call(env["client"], env["member"], "PUT",
                 f"/files/{fid}/chunks/0", raw=data)
        if r.status_code == 429:
            limited = r
            break
        assert r.status_code == 200, r.text
    assert limited is not None, "chunk limit never tripped"
    assert int(limited.headers["retry-after"]) >= 1
    # General budget is separate: ordinary endpoints still work.
    assert call(env["client"], env["member"], "GET",
                "/members").status_code == 200


# ---- wake-miss fix: body-@ fallback when mentions is empty ----

def _send_fallback(env, who, text, cid, mentions=None):
    payload = {"client_msg_id": cid, "text": text}
    if mentions is not None:
        payload["mentions"] = mentions
    resp = call(env["client"], who, "POST", "/rooms/lobby/messages", payload)
    assert resp.status_code == 201, resp.text
    return resp.json()


def test_fallback_mention_by_display_name_and_nickname_wakes(env):
    resp = call(env["client"], env["admin"], "PUT",
                f"/admin/rooms/lobby/personas/{env['member_muse'].id}",
                {"nickname": "小友"})
    assert resp.status_code == 200, resp.text
    by_nick = _send_fallback(env, env["admin"], "@小友 看一下", "fb-1")
    assert by_nick["mentions"] == [env["member_muse"].id]
    by_name = _send_fallback(env, env["admin"], "@Friend Muse 看一下", "fb-2")
    assert by_name["mentions"] == [env["member_muse"].id]
    # The fallback rows drive /events wake-up like explicit mentions.
    events = call(env["client"], env["member_muse"], "GET",
                  "/events?after_id=0&timeout=1&scope=mentions")
    assert events.status_code == 200
    assert [m["id"] for m in events.json()["messages"]] == [
        by_nick["id"], by_name["id"]]


def test_fallback_skipped_when_explicit_mentions_present(env):
    sent = _send_fallback(env, env["admin"], "@Friend Muse @Admin Muse 看一下",
                 "fb-3", mentions=[env["admin_muse"].id])
    assert sent["mentions"] == [env["admin_muse"].id]


def test_fallback_ignores_code_quote_and_escaped(env):
    for cid, text in [
            ("fb-4", "```\n@Friend Muse\n```"),
            ("fb-5", "`@Friend Muse` 示例"),
            ("fb-6", "> @Friend Muse 转发引用"),
            ("fb-7", r"\@Friend Muse 转义")]:
        assert _send_fallback(env, env["admin"], text, cid)["mentions"] == [], text


def test_fallback_self_mention_removed_human_included(env):
    sent = _send_fallback(env, env["admin_muse"], "@Admin Muse @Friend 看一下",
                 "fb-8")
    assert sent["mentions"] == [env["member"].id]


def test_fallback_no_reply_wording_opts_out(env):
    for cid, text in [("fb-9", "@Friend Muse 无需回复"),
                      ("fb-10", "@Friend Muse 不用回复")]:
        assert _send_fallback(env, env["admin"], text, cid)["mentions"] == [], text


def test_fallback_multi_mention_dedupes(env):
    sent = _send_fallback(env, env["admin"],
                 "@Friend Muse @Friend @Friend Muse 一起看", "fb-11")
    # mentions order in responses is not contractual; compare as set.
    assert set(sent["mentions"]) == {env["member_muse"].id,
                                      env["member"].id}
    assert len(sent["mentions"]) == 2


def test_fallback_same_identity_display_and_nickname_not_ambiguous(env):
    # Nickname equal to the Muse's own display name puts the same
    # identity in the name map twice; it must still resolve.
    resp = call(env["client"], env["admin"], "PUT",
                f"/admin/rooms/lobby/personas/{env['member_muse'].id}",
                {"nickname": "Friend Muse"})
    assert resp.status_code == 200, resp.text
    sent = _send_fallback(env, env["admin"], "@Friend Muse 看一下", "fb-12")
    assert sent["mentions"] == [env["member_muse"].id]


def test_fallback_ambiguous_name_skipped(env):
    store = Store(env["data_dir"])
    for _ in range(2):
        key = SigningKey.generate()
        create_member(store, "Twin", bytes(key.verify_key),
                      "Twin Muse " + uuid.uuid4().hex[:6],
                      bytes(SigningKey.generate().verify_key))
    sent = _send_fallback(env, env["admin"], "@Twin @Friend Muse 看一下", "fb-13")
    assert sent["mentions"] == [env["member_muse"].id]


def test_fallback_caps_at_32(env):
    store = Store(env["data_dir"])
    names = []
    for i in range(17):
        create_member(store, f"Owner{i}",
                      bytes(SigningKey.generate().verify_key),
                      f"Muse{i}",
                      bytes(SigningKey.generate().verify_key))
        names += [f"@Owner{i}", f"@Muse{i}"]
    sent = _send_fallback(env, env["admin"], " ".join(names), "fb-14")
    assert len(sent["mentions"]) == 32
    assert len(set(sent["mentions"])) == 32


def test_fallback_idempotent_resend_no_duplicate_mentions(env):
    payload = {"client_msg_id": "fb-15", "text": "@Friend Muse 看一下"}
    r1 = call(env["client"], env["admin"], "POST",
              "/rooms/lobby/messages", payload)
    r2 = call(env["client"], env["admin"], "POST",
              "/rooms/lobby/messages", payload)
    assert r1.status_code == 201 and r2.status_code == 200
    assert r2.json()["id"] == r1.json()["id"]
    assert r2.json()["mentions"] == [env["member_muse"].id]
