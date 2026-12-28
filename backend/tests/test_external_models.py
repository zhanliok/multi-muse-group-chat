"""External-model feature tests (方案 v4, Issue #1) with a mock
OpenAI-compatible provider. No real keys or network: transport and DNS
resolver are injected fakes."""
import json
import os
import sys
import time

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from test_api import call, env  # noqa: E402,F401  (fixture reuse)


class MockProvider:
    def __init__(self, replies):
        """replies: list of (status, headers, body-dict|bytes) or callable."""
        self.replies = list(replies)
        self.requests = []

    def __call__(self, endpoint, ip, headers, body, timeout,
                 connect_timeout=None):
        self.requests.append({
            "endpoint": endpoint, "ip": ip, "headers": headers,
            "timeout": timeout, "connect_timeout": connect_timeout,
            "body": json.loads(body)})
        item = self.replies.pop(0) if self.replies else (
            200, {}, {"choices": [{"message": {"content": "默认回复"},
                                   "finish_reason": "stop"}],
                      "usage": {"prompt_tokens": 10,
                                "completion_tokens": 5,
                                "total_tokens": 15}})
        if callable(item):
            return item(endpoint, headers, body)
        status, hdrs, payload = item
        data = payload if isinstance(payload, bytes) else json.dumps(
            payload).encode()
        return status, hdrs, data


def ok_reply(content, usage=True):
    payload = {"choices": [{"message": {"content": content},
                            "finish_reason": "stop"}]}
    if usage:
        payload["usage"] = {"prompt_tokens": 10, "completion_tokens": 5,
                            "total_tokens": 15}
    return (200, {}, payload)


@pytest.fixture()
def ext_env(env):
    app = env["app"]
    app.state.external_resolver = lambda host: ["93.184.216.34"]
    env["mock"] = MockProvider([])
    app.state.external_transport = env["mock"]
    # Keep the TestClient portal (event loop) alive so background
    # external-model tasks survive between requests, as under uvicorn.
    with env["client"]:
        yield env


def create_model(env, name="外部甲", enable_room=True, **kw):
    body = {"display_name": name, "base_url": "https://api.example.com/v1/",
            "model_name": "mock-1", "api_key": "sk-test-secret"}
    body.update(kw)
    resp = call(env["client"], env["admin"], "POST",
                "/admin/external-models", body)
    assert resp.status_code == 201, resp.text
    model = resp.json()
    if enable_room:
        resp = call(env["client"], env["admin"], "PUT",
                    f"/admin/external-models/{model['id']}/rooms/lobby",
                    {"enabled": True, "persona": "你是外部甲",
                     "context_scope": kw.pop("context_scope", "all")
                     if "context_scope" in kw else "all"})
        assert resp.status_code == 200, resp.text
    return model


def messages(env, room="lobby"):
    resp = call(env["client"], env["admin"], "GET",
                f"/rooms/{room}/messages?after_id=0&limit=200")
    assert resp.status_code == 200, resp.text
    return resp.json()["messages"]


def wait_for(env, predicate, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        msgs = messages(env)
        found = [m for m in msgs if predicate(m)]
        if found:
            return found[-1]
        time.sleep(0.05)
    raise AssertionError("timed out waiting for message; got: "
                         + repr([(m["sender_display_name"], m["text"][:40])
                                 for m in messages(env)]))


def send(env, who, text, mentions, cid):
    resp = call(env["client"], who, "POST", "/rooms/lobby/messages",
                {"client_msg_id": cid, "text": text, "mentions": mentions})
    assert resp.status_code == 201, resp.text
    return resp.json()


def test_admin_only_and_key_never_echoed(ext_env):
    env = ext_env
    resp = call(env["client"], env["member"], "POST",
                "/admin/external-models",
                {"display_name": "外部甲",
                 "base_url": "https://api.example.com/v1",
                 "model_name": "m", "api_key": "sk-x"})
    assert resp.status_code == 403
    model = create_model(env, enable_room=False)
    assert model["endpoint"] == \
        "https://api.example.com/v1/chat/completions"
    assert model["api_key_configured"] is True
    assert "sk-test-secret" not in json.dumps(model)
    listed = call(env["client"], env["admin"], "GET",
                  "/admin/external-models").json()
    assert "sk-test-secret" not in json.dumps(listed)
    assert call(env["client"], env["member"], "GET",
                "/admin/external-models").status_code == 403
    # bad endpoints rejected
    for bad in ("http://api.example.com/v1",
                "https://user:pw@api.example.com/v1",
                "https://api.example.com/v1?x=1"):
        resp = call(env["client"], env["admin"], "POST",
                    "/admin/external-models",
                    {"display_name": "外部乙", "base_url": bad,
                     "model_name": "m"})
        assert resp.status_code == 422, bad


def test_room_disabled_no_call_no_mention(ext_env):
    env = ext_env
    model = create_model(env, enable_room=False)
    sent = send(env, env["admin"], "@外部甲 你好", [model["id"]], "d-1")
    assert model["id"] not in sent["mentions"]
    time.sleep(0.3)
    assert env["mock"].requests == []
    boot = call(env["client"], env["admin"], "GET", "/bootstrap").json()
    assert boot["external_models"] == []


def test_enable_notice_then_call_and_mentions(ext_env):
    env = ext_env
    env["mock"].replies = [ok_reply("@Admin 你好，我是外部甲")]
    model = create_model(env)
    msgs = messages(env)
    notice = [m for m in msgs if m["sender_kind"] == "system"]
    assert notice and "api.example.com" in notice[-1]["text"]
    assert "全部历史" in notice[-1]["text"]
    send(env, env["admin"], "@外部甲 介绍一下", [model["id"]], "c-1")
    reply = wait_for(env, lambda m: m["sender_id"] == model["id"])
    assert reply["sender_kind"] == "external_model"
    assert env["admin"].id in reply["mentions"]
    req = env["mock"].requests[0]
    assert req["endpoint"].endswith("/v1/chat/completions")
    assert req["headers"]["Authorization"] == "Bearer sk-test-secret"
    body = req["body"]
    assert body["model"] == "mock-1" and body["stream"] is False
    assert body["max_tokens"] == 2048
    assert set(body) <= {"model", "messages", "stream", "max_tokens",
                         "temperature"}
    assert body["messages"][0]["role"] == "system"
    assert "看不到图片" in body["messages"][0]["content"]
    assert body["messages"][-1]["content"].endswith("@外部甲 介绍一下")


def test_model_mentions_only_one_muse_and_requester(ext_env):
    env = ext_env
    other = create_model(env, name="外部乙")
    env["mock"].replies = [ok_reply(
        "@Friend Muse @Admin Muse @Friend @外部乙 看看")]
    model = create_model(env, name="外部甲")
    send(env, env["admin"], "@外部甲 问", [model["id"]], "m-1")
    reply = wait_for(env, lambda m: m["sender_id"] == model["id"])
    assert env["member_muse"].id in reply["mentions"]
    assert env["admin_muse"].id not in reply["mentions"]
    assert env["member"].id not in reply["mentions"]
    assert other["id"] not in reply["mentions"]
    assert env["admin"].id not in reply["mentions"]  # not @-ed in text


def test_code_block_mention_does_not_trigger(ext_env):
    env = ext_env
    env["mock"].replies = [ok_reply("```\n@Friend Muse\n``` 普通文本")]
    model = create_model(env)
    send(env, env["admin"], "@外部甲 问", [model["id"]], "cb-1")
    reply = wait_for(env, lambda m: m["sender_id"] == model["id"])
    assert reply["mentions"] == []


def test_failure_variants_fixed_notice(ext_env):
    env = ext_env
    cases = [
        (500, {}, {"error": "boom"}),
        (200, {}, b"not json"),
        (200, {}, {"choices": []}),
        (200, {}, {"choices": [{"message": {"content": ""},
                                "finish_reason": "stop"}]}),
        (200, {}, {"choices": [{"message": {"content": "x"},
                                "finish_reason": "content_filter"}]}),
    ]
    model = create_model(env)
    for i, case in enumerate(cases):
        env["mock"].replies = [case]
        # bypass owner cooldown between cases
        env["app"].state.store.execute(
            "UPDATE external_model_tasks SET created_at = created_at - 10")
        send(env, env["admin"], "@外部甲 问", [model["id"]], f"f-{i}")
        notice = wait_for(
            env, lambda m: m["sender_kind"] == "system"
            and "调用失败" in m["text"] and m["reply_to"] is not None)
        assert notice["mentions"] == []
        assert "boom" not in notice["text"]
    assert not [m for m in messages(env) if m["sender_id"] == model["id"]]


def test_429_retry_then_success(ext_env):
    env = ext_env
    env["mock"].replies = [(429, {"retry-after": "0"}, {"error": "slow"}),
                           ok_reply("好了")]
    model = create_model(env)
    send(env, env["admin"], "@外部甲 问", [model["id"]], "r-1")
    reply = wait_for(env, lambda m: m["sender_id"] == model["id"])
    assert reply["text"] == "好了"
    assert len(env["mock"].requests) == 2


def test_ssrf_private_resolution_blocked(ext_env):
    env = ext_env
    env["app"].state.external_resolver = lambda host: ["169.254.169.254"]
    model = create_model(env)
    send(env, env["admin"], "@外部甲 问", [model["id"]], "s-1")
    notice = wait_for(env, lambda m: m["sender_kind"] == "system"
                      and "配置错误" in m["text"])
    assert notice["mentions"] == []
    assert env["mock"].requests == []


def test_name_clashes(ext_env):
    env = ext_env
    create_model(env, enable_room=False)
    # duplicate model name
    resp = call(env["client"], env["admin"], "POST",
                "/admin/external-models",
                {"display_name": "外部甲",
                 "base_url": "https://api.example.com/v1",
                 "model_name": "m"})
    assert resp.status_code == 409
    # clash with member display name / reserved
    for name in ("Admin", "系统"):
        resp = call(env["client"], env["admin"], "POST",
                    "/admin/external-models",
                    {"display_name": name,
                     "base_url": "https://api.example.com/v1",
                     "model_name": "m"})
        assert resp.status_code in (409, 422), name
    # persona nickname clash with model
    resp = call(env["client"], env["admin"], "PUT",
                f"/admin/rooms/lobby/personas/{env['member_muse'].id}",
                {"nickname": "外部甲"})
    assert resp.status_code == 409


def test_context_scope_enabled_only(ext_env):
    env = ext_env
    send(env, env["member"], "开启前的秘密", [], "pre-1")
    model = create_model(env, context_scope="enabled_only")
    env["mock"].replies = [ok_reply("收到")]
    send(env, env["admin"], "@外部甲 问", [model["id"]], "sc-1")
    wait_for(env, lambda m: m["sender_id"] == model["id"])
    sent_text = json.dumps(env["mock"].requests[0]["body"],
                           ensure_ascii=False)
    assert "开启前的秘密" not in sent_text


def test_chain_three_rounds_then_continue(ext_env):
    env = ext_env
    model = create_model(env)
    muse = env["member_muse"]
    # initial muse @ (not counted) + 3 counted rounds of muse @ back
    for round_no in range(4):
        env["mock"].replies = [ok_reply("@Friend Muse 继续讨论")]
        send(env, muse, "@外部甲 接着说", [model["id"]], f"ch-{round_no}")
        deadline = time.time() + 5
        while len([m for m in messages(env)
                   if m["sender_id"] == model["id"]]) <= round_no:
            assert time.time() < deadline
            time.sleep(0.05)
    # next muse @ model would be round 4: blocked + system notice
    calls_before = len(env["mock"].requests)
    send(env, muse, "@外部甲 再接着说", [model["id"]], "ch-4")
    notice = wait_for(env, lambda m: m["sender_kind"] == "system"
                      and "3 轮上限" in m["text"])
    assert muse.id in notice["mentions"]
    time.sleep(0.3)
    assert len(env["mock"].requests) == calls_before
    # admin exact 继续 clears and triggers
    env["mock"].replies = [ok_reply("重新开始")]
    send(env, env["admin"], "@外部甲 继续", [model["id"]], "ch-5")
    reply = wait_for(env, lambda m: m["sender_id"] == model["id"]
                     and m["text"] == "重新开始")
    assert reply


def test_provider_change_notice_and_key_only_silent(ext_env):
    env = ext_env
    model = create_model(env)
    base = {"display_name": "外部甲",
            "base_url": "https://api.example.com/v1",
            "model_name": "mock-1"}
    # key-only change: no room notice
    resp = call(env["client"], env["admin"], "PUT",
                f"/admin/external-models/{model['id']}",
                {**base, "api_key": "sk-new"})
    assert resp.status_code == 200, resp.text
    assert not [m for m in messages(env) if "服务商配置已变更" in m["text"]]
    # endpoint change: notice in enabled room, no model name/path leak
    resp = call(env["client"], env["admin"], "PUT",
                f"/admin/external-models/{model['id']}",
                {**base, "base_url": "https://other.example.net/v2"})
    assert resp.status_code == 200, resp.text
    notice = [m for m in messages(env) if "服务商配置已变更" in m["text"]]
    assert notice and "other.example.net" in notice[-1]["text"]
    assert "mock-1" not in notice[-1]["text"]
    assert "/v2" not in notice[-1]["text"]


def test_delete_tombstone_history_kept(ext_env):
    env = ext_env
    env["mock"].replies = [ok_reply("历史回复")]
    model = create_model(env)
    send(env, env["admin"], "@外部甲 问", [model["id"]], "del-1")
    wait_for(env, lambda m: m["sender_id"] == model["id"])
    resp = call(env["client"], env["admin"], "DELETE",
                f"/admin/external-models/{model['id']}")
    assert resp.status_code == 200, resp.text
    hist = [m for m in messages(env) if m["sender_id"] == model["id"]]
    assert hist and hist[0]["text"] == "历史回复"
    assert hist[0]["sender_display_name"] == "外部甲"
    boot = call(env["client"], env["admin"], "GET", "/bootstrap").json()
    assert boot["external_models"] == []
    listed = call(env["client"], env["admin"], "GET",
                  "/admin/external-models").json()
    assert listed["external_models"] == []


def test_budget_quota_notice(ext_env):
    env = ext_env
    model = create_model(env, daily_token_budget=10)
    send(env, env["admin"], "@外部甲 问", [model["id"]], "q-1")
    notice = wait_for(env, lambda m: m["sender_kind"] == "system"
                      and "用量上限" in m["text"])
    assert notice["mentions"] == []
    assert env["mock"].requests == []


def test_calls_log_admin_only(ext_env):
    env = ext_env
    env["mock"].replies = [ok_reply("好")]
    model = create_model(env)
    send(env, env["admin"], "@外部甲 问", [model["id"]], "log-1")
    wait_for(env, lambda m: m["sender_id"] == model["id"])
    resp = call(env["client"], env["admin"], "GET",
                f"/admin/external-models/{model['id']}/calls")
    assert resp.status_code == 200
    calls = resp.json()["calls"]
    assert calls and calls[0]["status"] == "done"
    assert calls[0]["total_tokens"] == 15
    assert "sk-test-secret" not in json.dumps(calls)
    assert call(env["client"], env["member"], "GET",
                f"/admin/external-models/{model['id']}/calls"
                ).status_code == 403


def test_context_length_400_retry_truncates(ext_env):
    env = ext_env
    env["mock"].replies = [
        (400, {}, {"error": {"code": "context_length_exceeded"}}),
        ok_reply("截断后好了")]
    model = create_model(env)
    send(env, env["admin"], "@外部甲 问", [model["id"]], "ctx-1")
    reply = wait_for(env, lambda m: m["sender_id"] == model["id"])
    assert reply["text"] == "截断后好了"
    assert len(env["mock"].requests) == 2


def test_content_array_and_length_finish(ext_env):
    env = ext_env
    env["mock"].replies = [(200, {}, {"choices": [{
        "message": {"content": [{"type": "text", "text": "片段一"},
                                {"type": "image", "text": "忽略"},
                                {"type": "text", "text": "片段二"}]},
        "finish_reason": "length"}]})]
    model = create_model(env)
    send(env, env["admin"], "@外部甲 问", [model["id"]], "arr-1")
    reply = wait_for(env, lambda m: m["sender_id"] == model["id"])
    assert "片段一片段二" in reply["text"]
    assert "已截断" in reply["text"]


def test_old_db_identities_migration(tmp_path):
    import sqlite3
    from app.store import Store
    data = tmp_path / "data"
    data.mkdir()
    conn = sqlite3.connect(data / "chat.db")
    conn.execute(
        "CREATE TABLE identities (id TEXT PRIMARY KEY,"
        " member_id TEXT NOT NULL, kind TEXT NOT NULL"
        " CHECK (kind IN ('owner','muse')), display_name TEXT NOT NULL,"
        " public_key BLOB NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0,"
        " active INTEGER NOT NULL DEFAULT 1, last_seen REAL,"
        " created_at REAL NOT NULL, UNIQUE (member_id, kind))")
    conn.execute(
        "INSERT INTO identities VALUES ('o1','m1','owner','旧主人',"
        " X'00',1,1,NULL,0)")
    conn.commit(); conn.close()
    store = Store(str(data))
    rows = store.query("SELECT id, kind FROM identities ORDER BY id")
    assert [(r["id"], r["kind"]) for r in rows] == [
        ("o1", "owner"), ("system", "system")]
    # external identity insert works post-migration
    store.execute(
        "INSERT INTO identities (id, member_id, kind, display_name,"
        " public_key, created_at) VALUES ('e1',NULL,'external_model',"
        " '外部甲',NULL,0)")


# ---- PR #2 code-review blockers (regression) ---------------------------

def test_muse_requester_model_mentions_other_muse_first(ext_env):
    """Blocker 1: Muse asks, model @s another Muse first, then the
    requester -- only the first Muse is mentioned/woken, and the
    chain is recorded against that Muse (not double wake)."""
    env = ext_env
    model = create_model(env)
    env["mock"].replies = [ok_reply("@Admin Muse @Friend Muse 两位看看")]
    send(env, env["member_muse"], "@外部甲 问", [model["id"]], "dual-1")
    reply = wait_for(env, lambda m: m["sender_id"] == model["id"])
    assert reply["mentions"] == [env["admin_muse"].id]
    chains = env["app"].state.store.query(
        "SELECT muse_id, model_mentioned FROM external_chains")
    assert [(c["muse_id"], c["model_mentioned"]) for c in chains] == [
        (env["admin_muse"].id, 1)]


def test_muse_requester_mentioned_first_still_woken(ext_env):
    """Blocker 1 counterpart: model @s the requesting Muse first --
    it is the single woken Muse and its chain counts."""
    env = ext_env
    model = create_model(env)
    env["mock"].replies = [ok_reply("@Friend Muse @Admin Muse 看看")]
    send(env, env["member_muse"], "@外部甲 问", [model["id"]], "dual-2")
    reply = wait_for(env, lambda m: m["sender_id"] == model["id"])
    assert reply["mentions"] == [env["member_muse"].id]


def test_connect_and_read_timeouts_split(ext_env):
    """Blocker 2: first attempt gets connect=10s but read budget is
    the remaining total deadline (~90s default), not 10s."""
    env = ext_env
    model = create_model(env)
    env["mock"].replies = [ok_reply("慢回复也行")]
    send(env, env["admin"], "@外部甲 问", [model["id"]], "to-1")
    wait_for(env, lambda m: m["sender_id"] == model["id"])
    req = env["mock"].requests[0]
    assert req["connect_timeout"] == 10.0
    assert req["timeout"] > 60  # remaining total, not capped at 10


def test_pinned_transport_connect_capped_read_uses_total(monkeypatch):
    """Blocker 2 transport layer: TCP connect uses connect_timeout,
    socket read timeout uses the total budget."""
    from app import external as ext
    seen = {}

    class FakeSock:
        def settimeout(self, value):
            seen["read_timeout"] = value

        def close(self):
            pass

    class FakeCtx:
        def wrap_socket(self, raw, server_hostname=None):
            seen["sni"] = server_hostname
            return FakeSock()

    def fake_create_connection(addr, timeout=None):
        seen["connect_timeout"] = timeout
        return FakeSock()

    class FakeResp:
        status = 200

        def getheaders(self):
            return []

        def read(self, n):
            return b"{}"

    class FakeConn:
        def __init__(self, host, port, timeout=None):
            seen["conn_timeout"] = timeout
            self.sock = None

        def request(self, method, path, body=None, headers=None):
            seen["path"] = path

        def getresponse(self):
            return FakeResp()

    monkeypatch.setattr(ext.socket, "create_connection",
                        fake_create_connection)
    monkeypatch.setattr(ext.ssl, "create_default_context",
                        lambda: FakeCtx())
    monkeypatch.setattr(ext.http.client, "HTTPConnection", FakeConn)
    status, _, data = ext.pinned_https_post(
        "https://api.example.com/v1/chat/completions", "93.184.216.34",
        {}, b"{}", timeout=90.0, connect_timeout=10.0)
    assert status == 200 and data == b"{}"
    assert seen["connect_timeout"] == 10.0
    assert seen["read_timeout"] > 60
    assert seen["sni"] == "api.example.com"


def test_decrypt_failure_fails_task_with_notice(ext_env):
    """Blocker 3: corrupted key cipher -> task failed (not stuck
    running), fixed failure notice, slot freed for the next call."""
    env = ext_env
    model = create_model(env)
    env["app"].state.store.execute(
        "UPDATE external_models SET api_key_cipher=? WHERE id=?",
        (b"\x00" * 32, model["id"]))
    send(env, env["admin"], "@外部甲 问", [model["id"]], "dec-1")
    notice = wait_for(env, lambda m: m["sender_kind"] == "system"
                      and "调用失败" in m["text"])
    assert notice["mentions"] == []
    tasks = env["app"].state.store.query(
        "SELECT status, settled_tokens FROM external_model_tasks")
    assert [(t["status"], t["settled_tokens"]) for t in tasks] == [
        ("failed", 0)]
    assert env["mock"].requests == []


def test_startup_recovers_stuck_running_task(ext_env):
    """Blocker 3: leftover 'running' task at startup is failed with a
    notice (not rerun, slot freed), settled at its reservation."""
    from fastapi.testclient import TestClient
    from app.main import create_app
    env = ext_env
    model = create_model(env)
    trigger = send(env, env["admin"], "占位", [], "stuck-0")
    env["app"].state.store.execute(
        "INSERT INTO external_model_tasks (id, trigger_msg_id, model_id,"
        " room_id, requester_id, status, snapshot, config_version,"
        " reserved_tokens, created_at, started_at)"
        " VALUES ('stuck-task', ?, ?, 'lobby', ?, 'running', '{}', 1,"
        " 100, ?, ?)",
        (trigger["id"], model["id"], env["admin"].id,
         time.time() - 600, time.time() - 600))
    with TestClient(create_app(env["data_dir"])):
        pass  # startup recovery runs on enter
    tasks = env["app"].state.store.query(
        "SELECT status, settled_tokens FROM external_model_tasks"
        " WHERE id='stuck-task'")
    assert [(t["status"], t["settled_tokens"]) for t in tasks] == [
        ("failed", 100)]
    notice = [m for m in messages(env) if m["sender_kind"] == "system"
              and "调用失败" in m["text"]]
    assert notice


# ---- config enhancement v2: probe-models + description -------------------

class ProbeFake:
    def __init__(self, replies):
        self.replies = list(replies)
        self.requests = []

    def __call__(self, endpoint, ip, headers, timeout):
        self.requests.append({"endpoint": endpoint, "ip": ip,
                              "headers": headers, "timeout": timeout})
        item = self.replies.pop(0) if self.replies else (
            200, {}, {"data": [{"id": "m-1"}]})
        status, hdrs, payload = item
        data = payload if isinstance(payload, bytes) else json.dumps(
            payload).encode()
        return status, hdrs, data


def probe(env, body, who=None):
    return call(env["client"], who or env["admin"], "POST",
                "/admin/external-models/probe-models", body)


def test_probe_models_list_and_key_sources(ext_env):
    env = ext_env
    fake = ProbeFake([
        (200, {}, {"data": [{"id": "b-2"}, {"id": " a-1 "},
                            {"id": "b-2"}, {"id": "bad\nid"},
                            {"id": "x" * 300}, {"id": ""}, {"no": 1}]}),
        (200, {}, {"data": [{"id": "only"}]}),
        (200, {}, {"data": [{"id": "nokey"}]}),
    ])
    env["app"].state.external_probe_transport = fake
    resp = probe(env, {"base_url": "https://api.example.com:8443/v1/",
                       "api_key": "sk-probe-secret"})
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"models": ["b-2", "a-1"], "truncated": False}
    req = fake.requests[0]
    assert req["endpoint"] == "https://api.example.com:8443/v1/models"
    assert req["headers"]["Authorization"] == "Bearer sk-probe-secret"
    assert "sk-probe-secret" not in resp.text
    # stored-key path: editing, no key in body
    model = create_model(env, enable_room=False)
    resp = probe(env, {"base_url": "https://api.example.com/v1/chat/completions",
                       "model_id": model["id"]})
    assert resp.status_code == 200, resp.text
    req = fake.requests[1]
    assert req["endpoint"] == "https://api.example.com/v1/models"
    assert req["headers"]["Authorization"] == "Bearer sk-test-secret"
    # empty key: no Authorization header at all
    resp = probe(env, {"base_url": "https://api.example.com/v1"})
    assert resp.status_code == 200, resp.text
    assert "Authorization" not in fake.requests[2]["headers"]
    # audit carries host/count only, never the key
    audit = call(env["client"], env["admin"], "GET",
                 "/admin/external-models-audit").json()["audit"]
    probe_rows = [a for a in audit if a["action"] == "external_model_probe"]
    assert len(probe_rows) == 3
    assert "sk-probe-secret" not in json.dumps(audit)
    assert "sk-test-secret" not in json.dumps(audit)


def test_probe_models_failures(ext_env):
    env = ext_env
    fake = ProbeFake([
        (401, {}, b"nope sk-reflected"),
        (302, {"location": "https://evil.example/"}, b""),
        (200, {}, b"not json"),
        (200, {}, {"data": []}),
        (500, {}, b"boom"),
    ])
    env["app"].state.external_probe_transport = fake
    for expect in ("Key 可能不对", "重定向", "不是 JSON", "为空", "500"):
        resp = probe(env, {"base_url": "https://api.example.com/v1"})
        assert resp.status_code == 502, resp.text
        assert expect in resp.json()["detail"]
        assert "sk-reflected" not in resp.text
    # mutual exclusion, unknown model, non-admin
    assert probe(env, {"base_url": "https://api.example.com/v1",
                       "api_key": "k", "model_id": "x"}).status_code == 422
    assert probe(env, {"base_url": "https://api.example.com/v1",
                       "model_id": "missing"}).status_code == 404
    assert probe(env, {"base_url": "https://api.example.com/v1"},
                 who=env["member"]).status_code == 403
    # SSRF: resolver to private address -> rejected, no request sent
    env["app"].state.external_resolver = lambda host: ["10.0.0.1"]
    before = len(fake.requests)
    resp = probe(env, {"base_url": "https://api.example.com/v1"})
    assert resp.status_code == 422
    assert len(fake.requests) == before


def test_probe_models_truncation_and_rate_limit(ext_env):
    env = ext_env
    many = {"data": [{"id": f"m-{i}"} for i in range(600)]}
    fake = ProbeFake([(200, {}, many)])
    env["app"].state.external_probe_transport = fake
    resp = probe(env, {"base_url": "https://api.example.com/v1"})
    assert resp.status_code == 200
    assert len(resp.json()["models"]) == 500
    assert resp.json()["truncated"] is True
    for _ in range(9):
        assert probe(env, {"base_url": "https://api.example.com/v1"}
                     ).status_code == 200
    assert probe(env, {"base_url": "https://api.example.com/v1"}
                 ).status_code == 429


def test_description_roundtrip_and_visibility(ext_env):
    env = ext_env
    model = create_model(env, description="擅长写代码 <script>x</script>")
    assert model["description"] == "擅长写代码 <script>x</script>"
    boot = call(env["client"], env["member"], "GET", "/bootstrap").json()
    visible = [m for m in boot["external_models"] if m["id"] == model["id"]]
    assert len(visible) == 1
    assert visible[0]["model_name"] == "mock-1"
    assert visible[0]["description"] == "擅长写代码 <script>x</script>"
    assert "base_url" not in visible[0] and "endpoint" not in visible[0]
    # old shape (no description key) keeps it; explicit '' clears
    body = {"display_name": "外部甲",
            "base_url": "https://api.example.com/v1/",
            "model_name": "mock-1"}
    resp = call(env["client"], env["admin"], "PUT",
                f"/admin/external-models/{model['id']}", body)
    assert resp.status_code == 200, resp.text
    assert resp.json()["description"] == "擅长写代码 <script>x</script>"
    resp = call(env["client"], env["admin"], "PUT",
                f"/admin/external-models/{model['id']}",
                dict(body, description="  新介绍  "))
    assert resp.json()["description"] == "新介绍"
    audit = call(env["client"], env["admin"], "GET",
                 "/admin/external-models-audit").json()["audit"]
    upd = [a for a in audit if a["action"] == "external_model_update"]
    assert "description" in upd[0]["detail"]
    resp = call(env["client"], env["admin"], "PUT",
                f"/admin/external-models/{model['id']}",
                dict(body, description=""))
    assert resp.json()["description"] == ""
    # overlong rejected
    resp = call(env["client"], env["admin"], "PUT",
                f"/admin/external-models/{model['id']}",
                dict(body, description="x" * 1001))
    assert resp.status_code == 422
    # delete clears description in the tombstone row
    call(env["client"], env["admin"], "PUT",
         f"/admin/external-models/{model['id']}",
         dict(body, description="待删"))
    resp = call(env["client"], env["admin"], "DELETE",
                f"/admin/external-models/{model['id']}")
    assert resp.status_code == 200
    row = env["app"].state.store.query_one(
        "SELECT description FROM external_models WHERE id = ?",
        (model["id"],))
    assert row["description"] == ""
    boot = call(env["client"], env["member"], "GET", "/bootstrap").json()
    assert all(m["id"] != model["id"] for m in boot["external_models"])


def test_body_fallback_never_mentions_external_model(ext_env):
    # Wake-miss fix plan §3.5: with mentions empty, a body @ of an
    # external model must not resolve (no paid call); a body @ of a
    # Muse in the same message still resolves via the fallback.
    env = ext_env
    model = create_model(env)
    sent = send(env, env["admin"], "@外部甲 你好", [], "fb-ext-1")
    assert sent["mentions"] == []
    sent = send(env, env["admin"], "@外部甲 @Friend Muse 看一下",
                [], "fb-ext-2")
    assert sent["mentions"] == [env["member_muse"].id]
    time.sleep(0.3)
    assert env["mock"].requests == []
