"""External model (OpenAI-compatible) helpers.

Pure/transport-level pieces for the external-model feature: name and
endpoint validation, SSRF-safe address resolution with pinned-IP HTTPS,
AES-256-GCM API-key encryption, token estimation and mention parsing.
Orchestration (queues, chains, budgets) lives in main.py.
"""
from __future__ import annotations

import base64
import http.client
import ipaddress
import os
import re
import socket
import ssl
import time
import unicodedata
from urllib.parse import urlsplit

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

SYSTEM_ID = "system"
RESERVED_NAMES = {"系统", "system"}
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
CONTEXT_ERROR_KEYWORDS = (
    "context_length_exceeded", "maximum context", "context length",
    "too many tokens", "context window",
)


class ExternalError(Exception):
    """kind: config | connect | read | blocked"""

    def __init__(self, kind: str, message: str = ""):
        super().__init__(message or kind)
        self.kind = kind


def normalize_name(name: str) -> str:
    return unicodedata.normalize("NFKC", name or "").strip().casefold()


def validate_model_display_name(name: str) -> str:
    name = (name or "").strip()
    if not name or len(name) > 64:
        raise ExternalError("config", "显示名不能为空且不超过 64 字")
    if any(ch.isspace() for ch in name) or "@" in name:
        raise ExternalError("config", "显示名不能含空白字符或 @")
    if normalize_name(name) in RESERVED_NAMES:
        raise ExternalError("config", "显示名与系统保留名冲突")
    return name


def _validated_base_parts(base_url: str):
    raw = (base_url or "").strip()
    parts = urlsplit(raw)
    if parts.scheme != "https":
        raise ExternalError("config", "接口地址只允许 https")
    if parts.username or parts.password:
        raise ExternalError("config", "接口地址不能内嵌账号密码")
    if parts.query or parts.fragment:
        raise ExternalError("config", "接口地址不能带 query 或 fragment")
    host = parts.hostname
    if not host:
        raise ExternalError("config", "接口地址缺少域名")
    try:
        port = parts.port
    except ValueError:
        raise ExternalError("config", "接口地址端口不合法")
    netloc = host if port is None else f"{host}:{port}"
    if ":" in host and not host.startswith("["):  # IPv6 literal
        netloc = f"[{host}]" + (f":{port}" if port else "")
    return parts, host, netloc


def normalize_endpoint(base_url: str) -> tuple[str, str]:
    """Return (full endpoint, hostname). Raises ExternalError(config)."""
    parts, host, netloc = _validated_base_parts(base_url)
    path = parts.path.rstrip("/")
    if not path.endswith("/chat/completions"):
        path = path + "/chat/completions"
    return f"https://{netloc}{path}", host


def models_endpoint(base_url: str) -> tuple[str, str]:
    """Derive the OpenAI-compatible /models endpoint from base_url,
    same origin/path prefix (custom port / IPv6 preserved)."""
    parts, host, netloc = _validated_base_parts(base_url)
    path = parts.path.rstrip("/")
    if path.endswith("/chat/completions"):
        path = path[: -len("/chat/completions")]
    return f"https://{netloc}{path}/models", host


MAX_PROBE_MODELS = 500


def parse_model_list(data: bytes) -> tuple[list, bool]:
    """Parse an OpenAI-compatible {data:[{id}]} body. Returns
    (ids, truncated); ids are stripped, deduped in upstream order,
    control-char / overlong ids dropped. Raises ExternalError(read)
    for non-JSON / missing data / empty result."""
    import json as _json
    try:
        payload = _json.loads((data or b"").decode("utf-8"))
    except Exception:
        raise ExternalError("read", "上游返回的不是 JSON，可手动填写模型名")
    items = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(items, list):
        raise ExternalError("read", "上游返回缺少 data 列表，可手动填写模型名")
    out, seen = [], set()
    truncated = False
    for item in items:
        mid = item.get("id") if isinstance(item, dict) else None
        if not isinstance(mid, str):
            continue
        mid = mid.strip()
        if not mid or len(mid) > 256 or mid in seen:
            continue
        if any(unicodedata.category(ch) == "Cc" for ch in mid):
            continue
        seen.add(mid)
        if len(out) >= MAX_PROBE_MODELS:
            truncated = True
            break
        out.append(mid)
    if not out:
        raise ExternalError("read", "上游模型列表为空，可手动填写模型名")
    return out, truncated


def estimate_tokens(text: str) -> int:
    """Conservative estimate: CJK ~1 token/char, other ~4 chars/token."""
    if not text:
        return 0
    cjk = sum(1 for ch in text if ord(ch) >= 0x2E80)
    other = len(text) - cjk
    return cjk + (other + 3) // 4 + 4  # per-message overhead


# ---- API key encryption (AES-256-GCM) -----------------------------------
def load_master_key(data_dir: str) -> bytes:
    env = os.environ.get("EXTERNAL_MODEL_MASTER_KEY", "").strip()
    if env:
        try:
            key = base64.b64decode(env, validate=True)
        except Exception:
            raise ExternalError("config", "主密钥环境变量不是合法 base64")
        if len(key) != 32:
            raise ExternalError("config", "主密钥必须是 32 字节")
        return key
    path = os.environ.get("EXTERNAL_MODEL_MASTER_KEY_FILE", "").strip() or \
        os.path.join(data_dir, "external_master.key")
    if os.path.exists(path):
        with open(path, "rb") as fh:
            key = fh.read().strip()
        try:
            raw = base64.b64decode(key, validate=True)
        except Exception:
            raw = key
        if len(raw) != 32:
            raise ExternalError("config", "主密钥文件内容不合法")
        return raw
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    raw = os.urandom(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as fh:
        fh.write(base64.b64encode(raw))
    return raw


def encrypt_api_key(master: bytes, plaintext: str) -> tuple[bytes, bytes]:
    nonce = os.urandom(12)
    return AESGCM(master).encrypt(nonce, plaintext.encode(), None), nonce


def decrypt_api_key(master: bytes, cipher: bytes, nonce: bytes) -> str:
    return AESGCM(master).decrypt(nonce, cipher, None).decode()


# ---- SSRF-safe resolution + pinned transport -----------------------------
def default_resolver(host: str) -> list[str]:
    infos = socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)
    return sorted({info[4][0] for info in infos})


def resolve_public_ips(host: str, resolver=None) -> list[str]:
    """Resolve and require every address to be globally routable."""
    try:
        ips = (resolver or default_resolver)(host)
    except ExternalError:
        raise
    except Exception as exc:
        raise ExternalError("connect", f"DNS 解析失败: {type(exc).__name__}")
    if not ips:
        raise ExternalError("connect", "DNS 解析无结果")
    for ip in ips:
        try:
            addr = ipaddress.ip_address(ip)
        except ValueError:
            raise ExternalError("blocked", "解析结果不合法")
        if not addr.is_global:
            raise ExternalError("blocked", "接口地址解析到非公网地址，已拒绝")
    return list(ips)


def pinned_https_post(endpoint: str, ip: str, headers: dict,
                      body: bytes, timeout: float,
                      connect_timeout: float = 10.0):
    return pinned_https_request("POST", endpoint, ip, headers, body,
                                timeout, connect_timeout)


def pinned_https_request(method: str, endpoint: str, ip: str,
                         headers: dict, body: bytes | None,
                         timeout: float,
                         connect_timeout: float = 10.0):
    """Request to a pre-validated IP; TLS SNI/cert check uses the hostname,
    so DNS rebinding between validation and connect cannot redirect us.
    ``timeout`` is the remaining total budget for this attempt (connect
    + read); connecting (TCP+TLS) is capped separately at
    ``connect_timeout`` so a slow-but-healthy generation is not cut
    off by the connect limit. Returns (status, headers, body<=2MB)."""
    parts = urlsplit(endpoint)
    host = parts.hostname
    port = parts.port or 443
    path = parts.path or "/"
    ctx = ssl.create_default_context()
    raw_sock = None
    deadline = time.monotonic() + timeout
    try:
        raw_sock = socket.create_connection(
            (ip, port), timeout=min(connect_timeout, timeout))
        sock = ctx.wrap_socket(raw_sock, server_hostname=host)
        raw_sock = None
    except Exception as exc:
        if raw_sock is not None:
            raw_sock.close()
        raise ExternalError("connect", f"连接失败: {type(exc).__name__}")
    try:
        read_timeout = max(0.001, deadline - time.monotonic())
        sock.settimeout(read_timeout)
        conn = http.client.HTTPConnection(host, port, timeout=read_timeout)
        conn.sock = sock
        hdrs = dict(headers)
        host_hdr = f"[{host}]" if ":" in host else host
        hdrs.setdefault("Host",
                        host_hdr if port == 443 else f"{host_hdr}:{port}")
        if body is not None:
            hdrs["Content-Length"] = str(len(body))
        hdrs["Connection"] = "close"
        conn.request(method, path, body=body, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read(MAX_RESPONSE_BYTES + 1)
        if len(data) > MAX_RESPONSE_BYTES:
            raise ExternalError("read", "响应体超过 2MB 上限")
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, data
    except ExternalError:
        raise
    except Exception as exc:
        raise ExternalError("read", f"读取响应失败: {type(exc).__name__}")
    finally:
        try:
            sock.close()
        except Exception:
            pass


# ---- mention parsing ------------------------------------------------------
_FENCE = re.compile(r"```.*?```", re.S)
_INLINE_CODE = re.compile(r"`[^`\n]*`")


def strip_unparseable(text: str) -> str:
    """Blank out regions where @ must not trigger: fenced/inline code,
    quote lines and escaped \\@. Length-preserving enough for scanning."""
    text = _FENCE.sub(lambda m: " " * len(m.group(0)), text or "")
    text = _INLINE_CODE.sub(lambda m: " " * len(m.group(0)), text)
    lines = []
    for line in text.split("\n"):
        lines.append(" " * len(line) if line.lstrip().startswith(">") else line)
    return "\n".join(lines).replace("\\@", "  ")


def parse_mentions(text: str, name_map: dict) -> list:
    """name_map: normalized name -> list of identity ids.
    Returns identity ids in order of appearance, longest-name match at
    each @; ambiguous names (multiple ids) are skipped, never guessed."""
    cleaned = strip_unparseable(text)
    names = sorted(name_map.keys(), key=len, reverse=True)
    found = []
    i = 0
    while i < len(cleaned):
        if cleaned[i] != "@":
            i += 1
            continue
        rest = cleaned[i + 1:]
        matched = None
        for name in names:
            if not name:
                continue
            # Compare case/NFKC-insensitively on a same-length slice;
            # names contain no whitespace by construction for models,
            # member names may, so slice by the raw candidate length.
            cand = rest[:len(name) + 8]
            # Find the shortest prefix of cand that normalizes to name.
            for end in range(1, len(cand) + 1):
                if normalize_name(cand[:end]) == name:
                    matched = (name, end)
                    break
            if matched:
                break
        if matched:
            ids = name_map[matched[0]]
            if len(ids) == 1:
                found.append(ids[0])
            i += 1 + matched[1]
        else:
            i += 1
    return found


def is_context_length_error(status: int, body: bytes) -> bool:
    if status != 400:
        return False
    text = (body or b"").decode("utf-8", "ignore").lower()
    return any(k in text for k in CONTEXT_ERROR_KEYWORDS)


def extract_content(payload) -> tuple[str, str]:
    """Return (content, finish_reason); raise ExternalError(read) if
    the response shape is unusable."""
    try:
        choice = payload["choices"][0]
        message = choice["message"]
        content = message.get("content")
        finish = choice.get("finish_reason") or ""
    except (KeyError, IndexError, TypeError, AttributeError):
        raise ExternalError("read", "响应缺少 choices")
    if isinstance(content, list):
        parts = [p.get("text", "") for p in content
                 if isinstance(p, dict) and p.get("type") == "text"]
        content = "".join(parts)
    if not isinstance(content, str) or not content.strip():
        raise ExternalError("read", "响应 content 为空")
    if finish == "content_filter":
        raise ExternalError("read", "响应被内容过滤拦截")
    return content, finish
