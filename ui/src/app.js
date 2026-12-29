/* 多 Muse 群聊界面 bundle v22 — 由薄壳空间加载。
   日常操作凭薄壳签发的通行证直连服务器（方案 docs/direct-session-plan-v2.md
   §3 白名单）；敏感/管理员操作只走 bridge.confirmSensitive / bridge 签名，
   本文件不直接调用敏感 action。通行证只放内存变量，不落盘、不进日志/toast。
   数据 stale-while-revalidate：先用薄壳缓存的 bootstrap 秒显，后台拉新数据。
   v20：房间抽屉页（重要决定+本房间任务，读直连、写经薄壳三非敏感 action）。
   v21：外部模型配置增强（拉模型列表+介绍，probe 为敏感 action）。
   v22：每条消息名字旁显示时间（当天 HH:mm/非当天 MM-DD HH:mm/跨年加年份）。 */
(function () {
  'use strict';
  var BUNDLE_VERSION = 22;
  var SENSITIVE = { addmember: 1, removemember: 1, transferadmin: 1, clearconfig: 1, setconfig: 1, saveexternalmodel: 1, deleteexternalmodel: 1, probeexternalmodels: 1, revokedirectsession: 1, revokeidentitysessions: 1 };
  var bridge = window.__GC_BRIDGE__;
  var root = document.getElementById('gc-root') || document.body;
  var isAndroid = /Android/i.test(navigator.userAgent || '');
  if (isAndroid) root.classList.add('gc-android');

  /* ---------- 直连层（通行证） ----------
     direct.token 仅内存；serverUrl/identityId 为绑定，任一不符即弃证。
     拿不到证（旧薄壳/签发失败）整会话走 bridge，不反复重试签发；
     setconfig/clearconfig/作废重签后才重置。直连失败分类：
     401 先 force+staleToken 重取一次再重试，仍失败弃证+bridge 回退；
     403/网络/超时弃证+bridge 回退；5xx 本次 bridge 回退但保留证；
     429 按 Retry-After 退避重试（不切 bridge 绕限流）；
     其余 4xx 确定性错误原样抛出（bridge 同结果，不掩盖）。 */
  var SETTINGS_KEYS = { owner_mention_notify: 1, auto_reply: 1, muse_mention_notify: 1,
    report_auto_reply: 1, report_execution: 1, report_redline: 1,
    report_refusal: 1, report_failure: 1, daily_digest: 1 };
  var DIRECT_ACTIONS = ['getbootstrap', 'getrooms', 'getmembers', 'getroompreviews',
    'getmessages', 'sendmessage', 'markread', 'getpersonas', 'renameroom',
    'setautoreply', 'initupload', 'uploadchunk', 'completeupload',
    'getfile', 'getfilemeta'];
  var direct = { token: null, serverUrl: null, identityId: null, expiresAt: null,
    disabled: false, ensureInflight: null, forceInflight: null,
    cacheFingerprint: null, cacheWriteAt: 0, cacheWriteUnsupported: false,
    prewarmed: {} };
  function directChannel() { return direct.token ? 'direct' : 'bridge'; }
  function disableDirect() {
    direct.token = null; direct.expiresAt = null; direct.disabled = true;
  }
  function resetDirect() {
    direct.token = null; direct.serverUrl = null; direct.identityId = null;
    direct.expiresAt = null; direct.disabled = false;
    direct.cacheFingerprint = null; direct.cacheWriteAt = 0;
    direct.cacheWriteUnsupported = false;
  }
  /* serverUrl 校验：https（本机回环 http 除外，与 SPEC setconfig 一致），
     无 userinfo/query/hash；返回去尾斜杠的 base，非法返回 null。 */
  function validServerBase(raw) {
    if (!raw || typeof raw !== 'string') return null;
    try {
      var u = new URL(raw);
      var loop = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loop)) return null;
      if (u.username || u.password || u.search || u.hash) return null;
      return (u.origin + u.pathname).replace(/\/+$/, '');
    } catch (e) { return null; }
  }
  /* 连接预热：探针首连约 4.1 秒（DNS/TCP/TLS/反代冷连接），在缓存秒显后、
     与 getdirectsession/getstatus 并行发一个无凭证简单请求 GET /healthz
     （no-cors、无自定义头、无预检），把同 origin 连接提前建好供后续
     api()/XHR 复用（浏览器连接池/HTTP2）。不 await、不阻塞首屏，
     失败静默（正式请求自会建连）。每 serverUrl 只预热一次。 */
  function prewarmDirect(rawUrl) {
    var base = validServerBase(rawUrl);
    if (!base || direct.prewarmed[base]) return;
    direct.prewarmed[base] = 1;
    try {
      if (typeof fetch !== 'function') return;
      var p = fetch(base + '/healthz', { method: 'GET', mode: 'no-cors',
        credentials: 'omit', cache: 'no-store' });
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }
  function bridgeCall(action, args) {
    if (!bridge || !bridge.call) return Promise.reject(new Error('bridge 未就绪'));
    var out = {};
    Object.keys(args || {}).forEach(function (k) { if (k !== '_rawBytes') out[k] = args[k]; });
    if (action === 'uploadchunk' && !out.dataBase64 && args && args._rawBytes)
      out.dataBase64 = bufToB64(args._rawBytes); /* bridge 回退才编码，直连省 base64 */
    return Promise.resolve(bridge.call(action, out));
  }
  function confirmSensitive(type, title, detail, action, args) {
    if (!bridge || !bridge.confirmSensitive) return Promise.reject(new Error('bridge 未就绪'));
    return Promise.resolve(bridge.confirmSensitive({ type: type, title: title, detail: detail, action: action, args: args || {} }));
  }
  function directHttpError(status, detail, retryAfter) {
    var e = new Error(detail || ('直连请求失败（' + status + '）'));
    e.status = status; e.isDirect = true;
    if (retryAfter != null) e.retryAfter = retryAfter;
    return e;
  }
  function parseRetryAfter(v) {
    if (v == null || v === '') return null;
    var n = +v;
    if (isFinite(n)) return Math.max(0, n); /* 秒 */
    var t = Date.parse(v);
    return isFinite(t) ? Math.max(0, (t - Date.now()) / 1000) : null;
  }
  function retryWaitMs(e, attempt) {
    var ra = e && e.retryAfter != null ? +e.retryAfter : null;
    if (ra != null && isFinite(ra)) return Math.min(15000, Math.max(0, ra * 1000));
    return Math.min(15000, 1000 * Math.pow(2, attempt - 1) + Math.random() * 500);
  }
  /* 通行证响应校验与绑定：形状 {token,expiresAt,serverUrl,identityId}
     （字段名防御式归一化）；与 getstatus 的 serverUrl/identityId 任一
     不符、过期、格式不对一律弃用。staleToken 非空时返回证与之相同
     视为未重签（force 语义，见 refreshDirectSession）。 */
  function acceptDirectSession(resp, status, staleToken) {
    if (!resp || typeof resp !== 'object') return false;
    var token = pick(resp, ['token', 'directToken', 'sessionToken', 'accessToken'], null);
    if (!token || typeof token !== 'string' || !/^gc1_[A-Za-z0-9_-]+$/.test(token)) return false;
    if (staleToken && token === staleToken) return false;
    var respUrl = pick(resp, ['serverUrl', 'server_url'], null);
    var statusUrl = status ? pick(status, ['serverUrl', 'server_url', 'server', 'url'], null) : null;
    var base = validServerBase(respUrl || statusUrl);
    if (!base) return false;
    if (respUrl && statusUrl && validServerBase(statusUrl) !== base) return false;
    var respId = pick(resp, ['identityId', 'identity_id'], null);
    var statusId = status ? pick(status, ['identityId', 'identity_id', 'myId', 'ownerId', 'id'], null) : null;
    var identityId = respId || statusId;
    if (!identityId) return false;
    if (respId && statusId && respId !== statusId) return false;
    var expRaw = pick(resp, ['expiresAt', 'expires_at', 'expiry'], null);
    if (expRaw == null) return false; /* 契约要求 expiresAt，缺失即弃证不接受无过期证 */
    var exp = typeof expRaw === 'number' ? (expRaw < 1e12 ? expRaw * 1000 : expRaw)
      : Date.parse(expRaw);
    if (!isFinite(exp) || exp <= Date.now() + 30000) return false;
    direct.token = token; direct.serverUrl = base;
    direct.identityId = identityId; direct.expiresAt = exp;
    direct.disabled = false;
    prewarmDirect(base);
    return true;
  }
  /* 启动取证：getdirectsession 与 getstatus 并行（后台，不阻塞缓存秒显）。
     单飞；失败整会话 bridge（disabled），直到配置变更/作废重签重置。 */
  function ensureDirectSession(forceAttempt) {
    if (direct.token) return Promise.resolve(true);
    if (direct.ensureInflight) return direct.ensureInflight;
    if (direct.disabled && !forceAttempt) return Promise.resolve(false);
    if (S.status) prewarmDirect(pick(S.status, ['serverUrl', 'server_url'], null));
    var statusJob = loadStatus().catch(function () { return null; });
    var sessionJob = bridgeCall('getdirectsession', {})
      .catch(function () { return null; });
    direct.ensureInflight = Promise.all([statusJob, sessionJob]).then(function (res) {
      direct.ensureInflight = null;
      var status = res[0] || S.status;
      if (status && pick(status, ['configured', 'connected', 'ready'], false) === false &&
          !pick(res[1], ['serverUrl', 'server_url'], null)) {
        disableDirect(); return false;
      }
      if (acceptDirectSession(res[1], status, null)) return true;
      disableDirect(); return false;
    });
    return direct.ensureInflight;
  }
  /* 401 force 重取（审查①）：携带失效证标识 staleToken。薄壳语义：
     缓存证与 staleToken 不同（另一窗口已重签/作废后重签）直接返回
     缓存证不重签；相同才清缓存重新签发；薄壳内单飞，bundle 内亦单飞
     （并发 401 只发一次 force）。双窗口吊销恢复：A 作废全部证并重签
     新证后，B 持旧证 401→force+staleToken=旧证→拿到 A 的新证重试。 */
  function refreshDirectSession(staleToken) {
    if (direct.forceInflight) return direct.forceInflight;
    direct.forceInflight = bridgeCall('getdirectsession',
      { force: true, staleToken: staleToken, stale_token: staleToken })
      .then(function (resp) {
        direct.forceInflight = null;
        return acceptDirectSession(resp, S.status, staleToken);
      }).catch(function () { direct.forceInflight = null; return false; });
    return direct.forceInflight;
  }
  function apiOnce(method, path, opts, tokenUsed) {
    if (typeof fetch !== 'function') {
      var ne = new Error('当前环境不支持直连'); ne.isNetwork = true; throw ne;
    }
    var headers = { Authorization: 'Bearer ' + tokenUsed };
    var body;
    if (opts.rawBody != null) body = opts.rawBody; /* 二进制分片：不设 Content-Type，避免多余预检头 */
    else if (opts.body != null) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }
    var ctrl = null, timer = null;
    var init = { method: method, headers: headers, body: body,
      credentials: 'omit', mode: 'cors', redirect: 'error',
      cache: opts.cache || 'no-store' };
    if (typeof AbortController !== 'undefined' && opts.timeoutMs) {
      ctrl = new AbortController(); init.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, opts.timeoutMs);
    }
    /* 同 origin 请求走浏览器连接池复用连接；除 Authorization 与 JSON 的
       Content-Type 外不加自定义头（自定义头仅直传 x-file-*），预检由
       服务端 CORS max_age 缓存，不逐请求重复预检。 */
    return fetch(direct.serverUrl + path, init).then(function (resp) {
      if (timer) clearTimeout(timer);
      var retryAfter = null;
      try { retryAfter = parseRetryAfter(resp.headers && resp.headers.get('Retry-After')); } catch (e) {}
      if (resp.status >= 200 && resp.status < 300) {
        if (opts.responseType === 'blob') return resp.blob();
        if (resp.status === 204) return {};
        return resp.text().then(function (t) {
          if (!t) return {};
          try { return JSON.parse(t); } catch (e) {
            /* 2xx 非 JSON 多半是代理/网关异常页：抛错触发 bridge 回退，
               不返回 {} 掩盖（api() 按网络类弃证回退）。 */
            var je = new Error('直连响应异常（非 JSON）');
            je.isDirect = true; je.isNetwork = true; throw je;
          }
        });
      }
      return resp.text().then(function (t) {
        var detail = '';
        try { var j = JSON.parse(t); detail = j.detail || j.error || j.message || ''; } catch (e) {}
        throw directHttpError(resp.status, detail || ('直连请求失败（' + resp.status + '）'), retryAfter);
      }, function () {
        throw directHttpError(resp.status, '直连请求失败（' + resp.status + '）', retryAfter);
      });
    }).catch(function (e) {
      if (timer) clearTimeout(timer);
      if (e && e.isDirect) throw e;
      var ne = new Error(ctrl && ctrl.signal && ctrl.signal.aborted ? '直连超时' : '直连网络失败');
      ne.isNetwork = true; ne.isTimeout = !!(ctrl && ctrl.signal && ctrl.signal.aborted);
      throw ne;
    });
  }
  /* api() 直连封装：401 force 重取一次、429 退避重试（审查⑥，
     Retry-After 优先、上限 15 秒、最多 3 次，之后抛 429 给上层退避）。 */
  async function api(method, path, opts) {
    opts = opts || {};
    var refreshed = false, waits429 = 0;
    for (;;) {
      var tokenUsed = direct.token;
      if (!tokenUsed || !direct.serverUrl) {
        var e0 = new Error('无直连通行证'); e0.isDirectFallback = true; throw e0;
      }
      try {
        return await apiOnce(method, path, opts, tokenUsed);
      } catch (e) {
        if (e.status === 401 && !refreshed) {
          refreshed = true;
          if (direct.token && direct.token !== tokenUsed) continue; /* 并发已换证 */
          if (await refreshDirectSession(tokenUsed)) continue;
          disableDirect(); e.isDirectFallback = true; throw e;
        }
        if (e.status === 429 && waits429 < 3) {
          waits429++;
          await sleepMs(retryWaitMs(e, waits429));
          continue;
        }
        /* 二次 401（force 重取后仍 401，如薄壳缓存证已被吊销）：
           弃证整会话回 bridge，并以 bridge 回退本次请求（方案 §2.2）。 */
        if (e.status === 401 && refreshed) { disableDirect(); e.isDirectFallback = true; throw e; }
        if (e.status === 403 || e.isNetwork) { disableDirect(); e.isDirectFallback = true; }
        else if (e.status >= 500) e.isDirectFallback = true;
        throw e;
      }
    }
  }
  /* action→端点映射（仅方案 §3 ✅ 类；敏感/管理员 action 不出现在此表，
     永远 bridge。renameroom 参数感知三路：settings 九键→直连
     PUT /me/settings，identity:/真实 roomId/未知 settings 键→bridge）。
     返回 null 表示走 bridge。 */
  function directRoute(action, args) {
    args = args || {};
    var roomId = args.roomId || args.room_id;
    var enc = encodeURIComponent;
    switch (action) {
      case 'getbootstrap':
        return { method: 'GET', path: '/bootstrap', cacheBootstrap: true, timeoutMs: 15000 };
      case 'getrooms':
        return { method: 'GET', path: '/rooms', timeoutMs: 15000 };
      case 'getmembers':
        return { method: 'GET', path: '/members', timeoutMs: 15000 };
      case 'getroompreviews':
        return { method: 'GET', path: '/bootstrap', cacheBootstrap: true, timeoutMs: 15000,
          transform: function (d) { return { previews: (d && d.previews) || [] }; } };
      case 'getmessages': {
        if (!roomId) return null;
        var afterId = args.afterId != null ? args.afterId : args.after_id;
        var beforeId = args.beforeId != null ? args.beforeId : args.before_id;
        var q = beforeId != null ? 'before_id=' + beforeId
          : (afterId != null ? 'after_id=' + afterId : 'latest=1');
        return { method: 'GET', timeoutMs: 15000,
          path: '/rooms/' + enc(roomId) + '/messages?' + q + '&limit=' + (args.limit || 50) };
      }
      case 'sendmessage':
        if (!roomId) return null;
        return { method: 'POST', path: '/rooms/' + enc(roomId) + '/messages', timeoutMs: 25000,
          body: { text: args.text || '', mentions: args.mentions || [],
            client_msg_id: args.clientMsgId || args.client_msg_id,
            reply_to: args.replyTo != null ? args.replyTo : (args.reply_to != null ? args.reply_to : null),
            file_id: args.fileId || args.file_id || null,
            file_ids: args.fileIds || args.file_ids || [] } };
      case 'markread':
        if (!roomId) return null;
        return { method: 'PUT', path: '/rooms/' + enc(roomId) + '/read', timeoutMs: 15000,
          body: { last_read_id: args.lastReadId != null ? args.lastReadId : (args.last_read_id || 0) } };
      case 'getpersonas':
        if (!roomId) return null;
        return { method: 'GET', path: '/rooms/' + enc(roomId) + '/personas', timeoutMs: 15000 };
      case 'renameroom': {
        var rid = String(roomId || '');
        if (rid.indexOf('settings:') === 0) {
          var key = rid.slice('settings:'.length);
          if (!SETTINGS_KEYS[key]) return null; /* 未知键走 bridge 旧分流兜底，不直连猜测 */
          var body = {}; body[key] = args.name === '1' || args.name === true || args.value === true;
          return { method: 'PUT', path: '/me/settings', body: body, timeoutMs: 15000 };
        }
        return null; /* identity:<id> 改成员名、真实 roomId 改房名：管理员签名 bridge */
      }
      case 'setautoreply':
        return { method: 'PUT', path: '/me/settings', timeoutMs: 15000,
          body: { auto_reply: !!(args.enabled != null ? args.enabled : args.autoReply) } };
      case 'initupload':
        return { method: 'POST', path: '/files/init', timeoutMs: 30000,
          body: { name: args.name, size: args.size, sha256: args.sha256, mime: args.mime } };
      case 'uploadchunk': {
        var fid = args.fileId || args.file_id;
        if (!fid || args._rawBytes == null) return null;
        return { method: 'PUT', path: '/files/' + enc(fid) + '/chunks/' + (args.index != null ? args.index : args.idx),
          rawBody: args._rawBytes, timeoutMs: 30000 };
      }
      case 'completeupload': {
        var cfid = args.fileId || args.file_id;
        if (!cfid) return null;
        return { method: 'POST', path: '/files/' + enc(cfid) + '/complete', body: {}, timeoutMs: 30000 };
      }
      case 'getfilemeta': {
        var mfid = args.fileId || args.file_id;
        if (!mfid) return null;
        return { method: 'GET', path: '/files/' + enc(mfid) + '/meta', timeoutMs: 15000 };
      }
      case 'getfile': {
        var dfid = args.fileId || args.file_id;
        if (!dfid || !window.URL || !URL.createObjectURL) return null;
        return { method: 'GET', path: '/files/' + enc(dfid), responseType: 'blob',
          cache: 'no-cache', timeoutMs: 120000,
          transform: function (blob) {
            return { dataUrl: URL.createObjectURL(blob), mime: blob.type || '', _objectUrl: true };
          } };
      }
      default:
        return null;
    }
  }
  /* bootstrap 缓存写回（审查⑤）：直连拉到的 bootstrap 写回空间缓存，
     否则秒显缓存无限变旧。节流：内容指纹变化（排除 server_time，
     它每轮都变、计入会让节流失效）或距上次写回 >60 秒才写；
     写回失败不影响直连，旧薄壳无此 action 时停试。 */
  function bootstrapFingerprint(d) {
    if (!d || typeof d !== 'object') return '';
    var copy = {};
    Object.keys(d).forEach(function (k) { if (k !== 'server_time' && k !== 'serverTime') copy[k] = d[k]; });
    try { return JSON.stringify(copy); } catch (e) { return ''; }
  }
  function shouldCacheBootstrap(fp, now, lastFp, lastAt) {
    return fp !== lastFp || now - lastAt > 60000;
  }
  function maybeCacheBootstrap(d) {
    if (direct.cacheWriteUnsupported || !d || typeof d !== 'object') return;
    var fp = bootstrapFingerprint(d), now = Date.now();
    if (!shouldCacheBootstrap(fp, now, direct.cacheFingerprint, direct.cacheWriteAt)) return;
    direct.cacheFingerprint = fp; direct.cacheWriteAt = now;
    bridgeCall('cachebootstrap', { bootstrap: d }).catch(function (e) {
      if (isUnknownAction(e)) direct.cacheWriteUnsupported = true;
    });
  }
  function call(action, args) {
    if (SENSITIVE[action]) return Promise.reject(new Error('敏感操作须经原生确认'));
    args = args || {};
    var route = direct.token ? directRoute(action, args) : null;
    if (!route) return bridgeCall(action, args);
    return api(route.method, route.path, route).then(function (res) {
      if (route.cacheBootstrap) maybeCacheBootstrap(res);
      return route.transform ? route.transform(res) : res;
    }).catch(function (e) {
      if (e && e.isDirectFallback) return bridgeCall(action, args); /* 保功能回退 bridge */
      throw e;
    });
  }

  /* ---------- 工具 ---------- */
  function quoteText(s) { var t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); var a = Array.from(t); return a.length > 30 ? a.slice(0, 30).join('') + '…' : t; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function pick(o, keys, dflt) { if (!o) return dflt; for (var i = 0; i < keys.length; i++) if (o[keys[i]] !== undefined && o[keys[i]] !== null) return o[keys[i]]; return dflt; }
  function arr(o, keys) { var v = pick(o, keys, null); if (Array.isArray(v)) return v; if (Array.isArray(o)) return o; return []; }
  function fmtTime(t) {
    if (!t) return '';
    var d = new Date(t); if (isNaN(d)) return String(t).slice(0, 16);
    var now = new Date(), hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    if (d.toDateString() === now.toDateString()) return hm;
    var y = new Date(now - 864e5);
    if (d.toDateString() === y.toDateString()) return '昨天 ' + hm;
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
  }
  /* 每条消息时间（名字旁）：当天 HH:mm / 非当天 MM-DD HH:mm / 跨年加年份，
     本地时区；now 可注入便于单测；无时间/解析失败返回空串不渲染。 */
  function fmtMsgTime(t, now) {
    if (!t) return '';
    var d = new Date(t); if (isNaN(d)) return '';
    var n = now ? new Date(now) : new Date(); if (isNaN(n)) n = new Date();
    var p2 = function (x) { return ('0' + x).slice(-2); };
    var hm = p2(d.getHours()) + ':' + p2(d.getMinutes());
    if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return hm;
    var md = p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + hm;
    return d.getFullYear() === n.getFullYear() ? md : d.getFullYear() + '-' + md;
  }
  function fmtSize(n) { n = +n || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; }
  function uid() { return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
  function toast(msg) {
    var el = document.createElement('div'); el.className = 'gc-toast'; el.textContent = msg;
    root.appendChild(el); setTimeout(function () { el.classList.add('show'); }, 10);
    setTimeout(function () { el.remove(); }, 2600);
  }
  function errText(e) { return (e && (e.message || e.detail || e.error)) || String(e || '出错了'); }

  /* ---------- 纯函数（单测经 window.__GC_TEST__ 覆盖） ---------- */
  var NAV_RESERVE = 39; /* overlay 无信号常驻补（CSS px，硬上限 48，改值须走审查） */
  function viewportDerive(o) {
    var offsetTop = o.vvOffsetTop || 0;
    var rawGap = o.innerHeight - o.vvHeight - offsetTop;
    var bottomGap = isFinite(rawGap) ? Math.max(0, Math.min(rawGap, o.innerHeight)) : 0;
    var baseline = o.baselineHeight == null ? null : o.baselineHeight;
    if (!isFinite(o.vvHeight))
      return { skip: true, bottomGap: 0, nextBaseline: baseline };
    if (Math.abs((o.scale == null ? 1 : o.scale) - 1) > 0.01)
      return { skip: true, bottomGap: bottomGap, nextBaseline: baseline };
    var keyboardPan = !!o.focused && bottomGap > 120;
    var keyboardResize = !!o.focused && baseline != null && baseline - o.vvHeight > 120;
    var keyboard = keyboardPan || keyboardResize;
    var nextBaseline;
    if (o.focused && o.widthChanged) nextBaseline = null;
    else if (o.focused) nextBaseline = baseline;
    else if (o.settled) nextBaseline = o.vvHeight;
    else if (baseline == null) nextBaseline = o.vvHeight;
    else nextBaseline = Math.max(baseline, o.vvHeight);
    var safeArea = o.safeArea || 0;
    var signature = !!o.androidOverlay && baseline != null && bottomGap <= 8 &&
      offsetTop <= 2 && !keyboard;
    var inset;
    if (keyboardPan) inset = 8;
    else if (keyboardResize) inset = 0;
    else if (signature) inset = Math.max(safeArea, NAV_RESERVE);
    else inset = safeArea > 0 ? safeArea : 0;
    var shift = Math.max(0, Math.min(o.topGap || 0, 64));
    return { skip: false, top: offsetTop - shift, height: o.vvHeight + shift,
      keyboard: keyboard, keyboardPan: keyboardPan, keyboardResize: keyboardResize,
      bottomGap: bottomGap, inset: inset, nextBaseline: nextBaseline };
  }
  function menuPos(anchor, menu, view) {
    var gap = 8, top, flip = false;
    if (anchor.top - gap - menu.height >= 8) top = anchor.top - gap - menu.height;
    else { top = anchor.bottom + gap; flip = true; }
    top = Math.max(8, Math.min(top, Math.max(8, view.height - menu.height - 8)));
    var left = Math.max(8, Math.min(anchor.left, Math.max(8, view.width - menu.width - 8)));
    return { top: top, left: left, flip: flip };
  }
  var NAME_CHAR = /[A-Za-z0-9_\u3400-\u9fff\uf900-\ufaff]/;
  function mentionAt(text, name) {
    var pat = '@' + name, i = text.indexOf(pat);
    while (i >= 0) {
      var after = text.charAt(i + pat.length);
      if (!after || !NAME_CHAR.test(after)) return i;
      i = text.indexOf(pat, i + 1);
    }
    return -1;
  }
  function enterShouldSend(coarse, touch, shift) { return !coarse && !touch && !shift; }
  function mimeFromName(name, type) {
    if (type && type !== 'application/octet-stream') return type;
    var ext = String(name || '').split('.').pop().toLowerCase();
    return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
      pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', zip: 'application/zip' }[ext] || type || 'application/octet-stream';
  }
  function compressionPlan(mime, size, w, h, animated, transparent) {
    var MB = 1048576, long = Math.max(w || 0, h || 0);
    if (mime === 'image/gif' || animated) return { action: 'none' };
    if (mime === 'image/png' || transparent) {
      if (size <= 5 * MB) return { action: 'none' };
      return { action: 'resize-png', maxLong: 2560 };
    }
    if (mime === 'image/jpeg' || mime === 'image/webp') {
      if (size <= 2 * MB && long <= 2560) return { action: 'none' };
      return { action: 'jpeg', maxLong: 2560, quality: 0.85, minQuality: 0.75, targetBytes: 3 * MB };
    }
    return { action: 'none' };
  }
  /* 图片尺寸头解析（方案 §5 预处理瘦身）：只读文件头判宽高/动图，
     明显不需压缩的小图跳过完整解码。解析失败/截断头返回 null，
     调用方回落完整解码判定，不放行未知尺寸（防解码炸弹）。 */
  function parseImageHeader(buf, mime) {
    try {
      var b = new Uint8Array(buf), n = b.length;
      var u16be = function (o) { return (b[o] << 8) | b[o + 1]; };
      var u32be = function (o) { return b[o] * 16777216 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; };
      var u16le = function (o) { return b[o] | (b[o + 1] << 8); };
      var ok = function (w, h, animated, orientation) {
        if (!w || !h || w > 100000 || h > 100000) return null;
        if (orientation >= 5 && orientation <= 8) { var t = w; w = h; h = t; }
        return { width: w, height: h, animated: !!animated, orientation: orientation || 1 };
      };
      if (mime === 'image/png') {
        var sig = [137, 80, 78, 71, 13, 10, 26, 10];
        if (n < 24) return null;
        for (var i = 0; i < 8; i++) if (b[i] !== sig[i]) return null;
        if (String.fromCharCode(b[12], b[13], b[14], b[15]) !== 'IHDR') return null;
        var pw = u32be(16), ph = u32be(20), animated = false, off = 8, guard = 0;
        while (off + 8 <= n && guard++ < 64) { /* 扫 chunk 找 acTL（APNG），到 IDAT 停 */
          var len = u32be(off), type = String.fromCharCode(b[off + 4], b[off + 5], b[off + 6], b[off + 7]);
          if (type === 'acTL') animated = true;
          if (type === 'IDAT' || type === 'IEND') break;
          if (len > n) break;
          off += 12 + len;
        }
        return ok(pw, ph, animated, 1);
      }
      if (mime === 'image/gif') {
        if (n < 10) return null;
        var head = String.fromCharCode(b[0], b[1], b[2], b[3], b[4], b[5]);
        if (head !== 'GIF87a' && head !== 'GIF89a') return null;
        return ok(u16le(6), u16le(8), true, 1); /* GIF 按动图对待：不转码 */
      }
      if (mime === 'image/jpeg') {
        if (n < 4 || b[0] !== 0xFF || b[1] !== 0xD8) return null;
        var orientation = 1, pos = 2, steps = 0;
        while (pos + 4 <= n && steps++ < 256) {
          if (b[pos] !== 0xFF) return null;
          var marker = b[pos + 1];
          while (marker === 0xFF && pos + 2 < n) { pos++; marker = b[pos + 1]; } /* 填充字节 */
          if (marker === 0xD9 || marker === 0xDA) return null; /* EOI/SOS 前无 SOF：截断或异常 */
          if (marker >= 0xD0 && marker <= 0xD7 || marker === 0x01) { pos += 2; continue; }
          var segLen = u16be(pos + 2);
          if (segLen < 2 || pos + 2 + segLen > n) return null; /* 截断头回落解码 */
          var isSof = marker >= 0xC0 && marker <= 0xCF &&
            marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;
          if (isSof) {
            if (segLen < 7) return null;
            return ok(u16be(pos + 7), u16be(pos + 5), false, orientation);
          }
          if (marker === 0xE1 && segLen >= 14 &&
              String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]) === 'Exif') {
            orientation = parseExifOrientation(b, pos + 10, pos + 2 + segLen) || 1;
          }
          pos += 2 + segLen;
        }
        return null;
      }
      if (mime === 'image/webp') {
        if (n < 21) return null;
        if (String.fromCharCode(b[0], b[1], b[2], b[3]) !== 'RIFF' ||
            String.fromCharCode(b[8], b[9], b[10], b[11]) !== 'WEBP') return null;
        var chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
        if (chunk === 'VP8X') {
          if (n < 30) return null;
          var flags = b[20];
          var vw = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
          var vh = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
          return ok(vw, vh, !!(flags & 0x02), 1);
        }
        if (chunk === 'VP8 ') {
          if (n < 30 || b[23] !== 0x9D || b[24] !== 0x01 || b[25] !== 0x2A) return null;
          return ok(u16le(26) & 0x3FFF, u16le(28) & 0x3FFF, false, 1);
        }
        if (chunk === 'VP8L') {
          if (n < 25 || b[20] !== 0x2F) return null;
          var bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
          return ok(1 + (bits & 0x3FFF), 1 + ((bits >> 14) & 0x3FFF), false, 1);
        }
        return null;
      }
      return null;
    } catch (e) { return null; }
  }
  function parseExifOrientation(b, tiff, end) {
    try {
      if (tiff + 8 > end) return null;
      var le = b[tiff] === 0x49 && b[tiff + 1] === 0x49;
      var be = b[tiff] === 0x4D && b[tiff + 1] === 0x4D;
      if (!le && !be) return null;
      var u16 = function (o) { return le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]; };
      var u32 = function (o) {
        return le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
          : b[o] * 16777216 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
      };
      var ifd = tiff + u32(tiff + 4);
      if (ifd + 2 > end) return null;
      var count = u16(ifd);
      for (var i = 0; i < count; i++) {
        var entry = ifd + 2 + i * 12;
        if (entry + 12 > end) return null;
        if (u16(entry) === 0x0112) return u16(entry + 8);
      }
      return null;
    } catch (e) { return null; }
  }
  /* 头判定：skip-decode=原图直发不解码；decode=走完整解码压缩；
     reject=超长边上限的动图不转码也不放行（防解码炸弹）。
     长边上限与 compressionPlan 同阈值 2560；PNG 小体积超大尺寸
     亦判 decode 缩尺寸（现 plan 对 ≤5MB PNG 不压，头判定补上）。 */
  function imageHeaderDecision(mime, size, header) {
    if (!header) return { action: 'decode', reason: 'header-unknown' };
    var long = Math.max(header.width, header.height);
    var plan = compressionPlan(mime, size, header.width, header.height, header.animated, false);
    if (long > 2560) {
      if (header.animated || mime === 'image/gif')
        return { action: 'reject', reason: 'animated-too-large', plan: plan };
      return { action: 'decode', reason: 'too-large',
        plan: plan.action === 'none' ? { action: 'resize-png', maxLong: 2560 } : plan };
    }
    if (plan.action === 'none') return { action: 'skip-decode', plan: plan };
    return { action: 'decode', reason: 'compress', plan: plan };
  }
  /* 纯 JS SHA-256（subtle 缺失兜底，增量分片） */
  function sha256Pure(buf) {
    var K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    var H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    var bytes = new Uint8Array(buf), len = bytes.length;
    var total = (((len + 9 + 63) >> 6) << 6), msg = new Uint8Array(total);
    msg.set(bytes); msg[len] = 0x80;
    var dv = new DataView(msg.buffer);
    dv.setUint32(total - 4, (len << 3) >>> 0); dv.setUint32(total - 8, Math.floor(len / 0x20000000));
    var w = new Int32Array(64), rotr = function (x, n) { return (x >>> n) | (x << (32 - n)); };
    for (var off = 0; off < total; off += 64) {
      for (var i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4);
      for (i = 16; i < 64; i++) {
        var s0 = rotr(w[i-15],7) ^ rotr(w[i-15],18) ^ (w[i-15] >>> 3);
        var s1 = rotr(w[i-2],17) ^ rotr(w[i-2],19) ^ (w[i-2] >>> 10);
        w[i] = (w[i-16] + s0 + w[i-7] + s1) | 0;
      }
      var a=H[0],b=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],hh=H[7];
      for (i = 0; i < 64; i++) {
        var S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25), ch = (e & f) ^ (~e & g);
        var t1 = (hh + S1 + ch + K[i] + w[i]) | 0;
        var S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22), maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) | 0;
        hh=g; g=f; f=e; e=(d+t1)|0; d=c; c=b; b=a; a=(t1+t2)|0;
      }
      H = [(H[0]+a)|0,(H[1]+b)|0,(H[2]+c)|0,(H[3]+d)|0,(H[4]+e)|0,(H[5]+f)|0,(H[6]+g)|0,(H[7]+hh)|0];
    }
    return H.map(function (x) { return ('0000000' + (x >>> 0).toString(16)).slice(-8); }).join('');
  }
  function hasAlphaData(data) { for (var i = 3; i < data.length; i += 4) if (data[i] < 255) return true; return false; }
  /* 压缩结果不比原图小（或仍超 20MB 且原图不超）时用原图 */
  function chooseCompressed(fileSize, blobSize) {
    if (blobSize >= fileSize) return 'original';
    if (blobSize > 20 * 1048576 && fileSize <= 20 * 1048576) return 'original';
    return 'compressed';
  }
  /* 草稿 mentions 校验：基础名或房间昵称任一与草稿中 @名字 一致即恢复 */
  function validDraftMentions(text, stored, namesById) {
    var out = {};
    if (!stored || typeof stored !== 'object') return out;
    Object.keys(stored).forEach(function (id) {
      var name = stored[id], names = namesById[id] || [];
      if (names.indexOf(name) >= 0 && mentionAt(text, name) >= 0) out[id] = name;
    });
    return out;
  }
  var applyViewportCalls = 0;
  /* 多附件上传调度参数（方案 §4.3/§4.4）：文件并发 2、单文件分片并发 3、
     总在飞 ≤4、512KB 片超时 30s、失败退避指数+抖动、429 按 Retry-After。 */
  var UP = { maxPending: 9, fileConcurrency: 2, chunkConcurrency: 3, maxInFlight: 4,
    chunkTimeoutMs: 30000, callTimeoutMs: 30000, retryDelays: [1000, 2000, 4000],
    sendRetryDelays: [1000, 2000] };
  window.__GC_TEST__ = { viewportDerive: viewportDerive, menuPos: menuPos, mentionAt: mentionAt, uploadConfig: UP,
    enterShouldSend: enterShouldSend, mimeFromName: mimeFromName, compressionPlan: compressionPlan, sha256Pure: sha256Pure,
    parseImageHeader: parseImageHeader, imageHeaderDecision: imageHeaderDecision,
    directRoute: directRoute, directActions: DIRECT_ACTIONS.slice(),
    directState: function () { return { channel: directChannel(), serverUrl: direct.serverUrl,
      identityId: direct.identityId, disabled: direct.disabled }; },
    bootstrapFingerprint: bootstrapFingerprint, shouldCacheBootstrap: shouldCacheBootstrap,
    taskStateLabel: taskStateLabel, taskRowHtml: taskRowHtml,
    codePointLen: codePointLen, isoToEpoch: isoToEpoch, isoToLocalInput: isoToLocalInput,
    validateDecisionInput: validateDecisionInput, decisionCardHtml: decisionCardHtml,
    roomTaskRowHtml: roomTaskRowHtml, memberDisplayName: memberDisplayName,
    parseRetryAfter: parseRetryAfter, callAction: call, fmtMsgTime: fmtMsgTime,
    cacheFile: cacheFile, dropCachedFile: dropCachedFile,
    fileCacheSize: function () { return fileCacheOrder.length; },
    hasAlphaData: hasAlphaData, chooseCompressed: chooseCompressed, validDraftMentions: validDraftMentions,
    measureSafeArea: measureSafeArea, applyViewport: applyViewport,
    applyViewportCalls: function () { return applyViewportCalls; },
    viewportState: function () { return { baselineHeight: baselineHeight, prevInnerWidth: prevInnerWidth }; } };

  var safeProbe = null;
  function measureSafeArea() {
    try {
      if (!safeProbe) {
        safeProbe = document.createElement('div');
        safeProbe.id = 'gc-safe-probe';
        safeProbe.style.cssText = 'position:fixed;left:0;bottom:0;width:0;height:0;visibility:hidden;pointer-events:none;padding-bottom:env(safe-area-inset-bottom,0px)';
      }
      /* 挂 body 不挂 root：root.innerHTML 重渲染（切房/返回）会移出子节点；
         disconnected 时重挂，保证切房后仍能实测 safe-area */
      if (!safeProbe.isConnected) (document.body || root).appendChild(safeProbe);
      return parseFloat(getComputedStyle(safeProbe).paddingBottom) || 0;
    } catch (e) { return 0; }
  }
  /* visualViewport 单一事实源：applyViewport 为 root top/height 唯一写入者。
     measureTop 只返回 topGap（去自引用：rect.top − 已施加 top），不写 top。 */
  var baselineHeight = null;
  var prevInnerWidth = window.innerWidth;
  var orientationPending = false;
  function measureTop() {
    if (!isAndroid) return 0;
    try {
      var applied = parseFloat(root.style.top) || 0;
      return root.getBoundingClientRect().top - applied;
    } catch (e) { return 0; }
  }
  function androidOverlay() {
    if (!isAndroid) return false;
    try {
      return (navigator.maxTouchPoints || 0) > 0 ||
        !!(window.matchMedia && window.matchMedia('(pointer:coarse)').matches);
    } catch (e) { return false; }
  }
  function applyViewport(settled) {
    applyViewportCalls++;
    var vv = window.visualViewport;
    var focused = !!(document.activeElement && /TEXTAREA|INPUT/.test(document.activeElement.tagName || ''));
    if (!vv) {
      root.style.setProperty('--gc-vvh', '100dvh');
      root.style.setProperty('--gc-bottom-inset', measureSafeArea() + 'px');
      prevInnerWidth = window.innerWidth; orientationPending = false;
      return;
    }
    var widthChanged = Math.abs(window.innerWidth - prevInnerWidth) > 8 || orientationPending;
    var input = { topGap: measureTop(), innerHeight: window.innerHeight, innerWidth: window.innerWidth,
      widthChanged: widthChanged, settled: !!settled, vvHeight: vv.height, vvOffsetTop: vv.offsetTop,
      scale: vv.scale, focused: focused, safeArea: measureSafeArea(),
      baselineHeight: baselineHeight, androidOverlay: androidOverlay() };
    var r = viewportDerive(input);
    /* 首帧基线建立后同帧复算：签名依赖 baseline!=null，不复算首帧 inset 会少补一帧 */
    if (!r.skip && baselineHeight == null && r.nextBaseline != null && !focused) {
      input.baselineHeight = r.nextBaseline;
      r = viewportDerive(input);
    }
    /* prevInnerWidth 在推导之后更新：widthChanged 只在变化后首个事件为 true，
       聚焦旋转置 null 后后续同宽度事件靠转移表保持 null，不重复触发 */
    prevInnerWidth = window.innerWidth; orientationPending = false;
    if (r.skip) { baselineHeight = r.nextBaseline; return; }
    baselineHeight = r.nextBaseline;
    var box = root.querySelector('.gc-msgs');
    var wasBottom = box && box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    root.style.top = r.top + 'px';
    root.style.setProperty('--gc-vvh', r.height + 'px');
    root.style.setProperty('--gc-bottom-inset', r.inset + 'px');
    if (box && wasBottom) box.scrollTop = box.scrollHeight;
  }
  var settleTimers = [];
  function scheduleViewport() {
    applyViewport(false);
    settleTimers.forEach(clearTimeout); settleTimers = [];
    settleTimers.push(setTimeout(function () { applyViewport(false); }, 60));
    settleTimers.push(setTimeout(function () { applyViewport(true); }, 300));
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', scheduleViewport);
    window.visualViewport.addEventListener('scroll', scheduleViewport);
  }
  window.addEventListener('resize', scheduleViewport);
  window.addEventListener('orientationchange', function () { orientationPending = true; scheduleViewport(); });
  document.addEventListener('focusin', scheduleViewport);
  document.addEventListener('focusout', scheduleViewport);

  /* ---------- 状态 ---------- */
  var S = {
    view: 'home', status: null, rooms: [], previews: {}, members: [],
    roomId: null, messages: [], personas: [], replyTo: null,
    mentions: {}, /* identityId -> displayName */
    pendingByRoom: {}, /* roomId -> 待发送项数组（多附件登记表，切房不丢） */
    sendingByRoom: {}, /* roomId -> 发送状态机（按房间隔离锁定） */
    sendIntentByRoom: {}, /* roomId -> 未完成发送意图的 client_msg_id（稳定复用） */
    recent: {}, /* roomId -> 最新约30条消息（bootstrap 预取，进房间秒显） */
    personasByRoom: {}, /* roomId -> personas（bootstrap 附带时） */
    bootstrapAt: null, noBootstrap: false, /* 旧薄壳无 bootstrap action 时回退旧链 */
    newCount: 0, loadingOlder: false, noOlder: false, pollTimer: null,
    selecting: false, selected: {}, /* 管理员多选删除：messageId -> 1 */
    externalModels: [], /* bootstrap 附带：本房间已开启的外部模型（可见） */
    extAdmin: null /* 管理员配置列表（getexternalmodels），null=未加载 */
  };
  /* 草稿格式（回滚兼容 §7.7）：gc_drafts 值恒为字符串，旧 bundle 可直接读；
     mentions 存独立 key，旧版只丢 mentions 不崩。 */
  var drafts = {}, draftMentions = {};
  try { drafts = JSON.parse(localStorage.getItem('gc_drafts') || '{}'); } catch (e) { drafts = {}; }
  try { draftMentions = JSON.parse(localStorage.getItem('gc_draft_mentions') || '{}'); } catch (e) { draftMentions = {}; }
  Object.keys(drafts).forEach(function (rid) { /* 迁移 v13 早期对象格式 */
    var d = drafts[rid];
    if (d && typeof d === 'object') { drafts[rid] = d.text || ''; if (d.mentions) draftMentions[rid] = d.mentions; }
    if (!drafts[rid]) delete drafts[rid];
  });
  try { /* 迁移结果立即落盘，旧 bundle 回滚读到的也是字符串 */
    localStorage.setItem('gc_drafts', JSON.stringify(drafts));
    localStorage.setItem('gc_draft_mentions', JSON.stringify(draftMentions));
  } catch (e) {}
  function draftText(roomId) { var d = drafts[roomId]; return typeof d === 'string' ? d : ''; }
  function saveDraft(roomId, text, mentions) {
    if (text) { drafts[roomId] = text; draftMentions[roomId] = Object.assign({}, draftMentions[roomId], mentions || {}); } /* 合并保留未恢复的 mentions，防 personas 迟到时被输入写死丢失 */
    else { delete drafts[roomId]; delete draftMentions[roomId]; }
    try {
      localStorage.setItem('gc_drafts', JSON.stringify(drafts));
      localStorage.setItem('gc_draft_mentions', JSON.stringify(draftMentions));
    } catch (e) {}
  }
  function myId() { return pick(S.status, ['identityId', 'identity_id', 'myId', 'my_id', 'ownerId', 'id'], null); }
  function isAdmin() { return !!pick(S.status, ['isAdmin', 'is_admin', 'admin'], false); }
  function configured() { return !!pick(S.status, ['configured', 'connected', 'ready'], false); }
  function identityMap() {
    var m = {};
    S.members.forEach(function (mem) {
      arr(mem, ['identities']).forEach(function (i) { m[i.id] = { id: i.id, kind: i.kind, name: i.display_name || i.displayName || i.name || i.id, memberId: mem.id, online: i.online, isAdmin: i.is_admin || i.isAdmin, personas: i.personas || [], usage: i.usage || mem.usage || null }; });
      if (mem.kind) m[mem.id] = { id: mem.id, kind: mem.kind, name: mem.display_name || mem.displayName || mem.name || mem.id, memberId: mem.member_id || mem.memberId, online: mem.online, isAdmin: mem.is_admin || mem.isAdmin, personas: mem.personas || [], usage: mem.usage || null };
    });
    (S.externalModels || []).forEach(function (em) {
      m[em.id] = { id: em.id, kind: 'external_model', name: em.display_name || em.displayName || em.id, online: true, roomIds: em.room_ids || em.roomIds || [] };
    });
    return m;
  }
  function personaNick(museId) {
    var p = S.personas.filter(function (x) { return (x.muse_identity_id || x.museIdentityId) === museId; })[0];
    return p && p.nickname;
  }
  function displayName(id, fallback) {
    var nick = personaNick(id); if (nick) return nick;
    var m = identityMap()[id]; return (m && m.name) || fallback || id || '未知';
  }
  /* 用量：消息快照显示当时已用；成员/@ 显示最新剩余，超 2 小时标注过期。 */
  function pct(n) { return (Math.round(+n * 10) / 10) + '%'; }
  function usageSnapshotText(u) {
    if (!u || u.used_percent === undefined || u.used_percent === null) return '';
    return pct(u.used_percent) + (u.extra_percent !== undefined && u.extra_percent !== null ? ' · 额外 ' + pct(u.extra_percent) : '');
  }
  function usageRemainingText(u) {
    if (!u || u.used_percent === undefined || u.used_percent === null) return '';
    var t = u.reported_at ? new Date(u.reported_at).getTime() : 0;
    if (t && Date.now() - t > 2 * 3600e3) return '用量数据已过期';
    return '剩余 ' + pct(Math.max(0, 100 - u.used_percent)) +
      (u.extra_percent !== undefined && u.extra_percent !== null ? ' · 额外剩余 ' + pct(Math.max(0, 100 - u.extra_percent)) : '');
  }

  /* ---------- 样式 ---------- */
  var css = [
    '#gc-root{--gc-safe-bottom:env(safe-area-inset-bottom,0px);--gc-bottom-inset:var(--gc-safe-bottom);--gc-vvh:100dvh;position:fixed;left:0;right:0;top:0;height:var(--gc-vvh);display:flex;flex-direction:column;background:#ededed;color:#111;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;font-size:15px;overscroll-behavior:none}',
    '#gc-root.gc-android .gc-bar{padding-top:4px;padding-bottom:6px}',
    '#gc-root *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}',
    '.gc-bar{flex:none;display:flex;align-items:center;gap:8px;padding:10px 12px;background:#f7f7f7;border-bottom:1px solid #ddd}',
    '.gc-bar h1{flex:1;margin:0;font-size:17px;font-weight:600;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.gc-iconbtn{flex:none;width:44px;height:44px;min-width:44px;padding:0;display:inline-flex;align-items:center;justify-content:center;font-family:inherit;line-height:1;border:0;background:none;font-size:20px;cursor:pointer;color:inherit;border-radius:8px}',
    '.gc-iconbtn svg{display:block;flex:none}',
    '.gc-scroll{flex:1;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}',
    '.gc-room{display:flex;gap:12px;align-items:center;padding:12px 14px;background:#fff;border-bottom:1px solid #eee;cursor:pointer}',
    '.gc-ava{flex:none;width:46px;height:46px;border-radius:8px;background:#07c160;color:#fff;display:flex;align-items:center;justify-content:center;font-size:19px;font-weight:600;position:relative;-webkit-touch-callout:none}',
    '.gc-ava.muse{background:#576b95}.gc-ava.owner{background:#fa9d3b}',
    '.gc-badge{position:absolute;top:-6px;right:-6px;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:#fa5151;color:#fff;font-size:11px;line-height:18px;text-align:center;font-weight:400}',
    '.gc-room-main{flex:1;min-width:0}.gc-room-name{font-size:16px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.gc-room-prev{color:#888;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:3px}',
    '.gc-room-prev .at{color:#fa5151}.gc-room-prev .draft{color:#fa9d3b}',
    '.gc-room-time{flex:none;color:#aaa;font-size:12px;align-self:flex-start;padding-top:3px}',
    '.gc-ver{flex:none;text-align:center;color:#bbb;font-size:11px;padding:8px 0 calc(8px + var(--gc-bottom-inset))}',
    '.gc-sec{margin:14px 0;background:#fff}.gc-sec-t{padding:10px 14px 4px;color:#888;font-size:13px}',
    '.gc-row{display:flex;align-items:center;gap:12px;padding:12px 14px;border-bottom:1px solid #f0f0f0}',
    '.gc-row:last-child{border-bottom:0}.gc-row-main{flex:1;min-width:0}',
    '.gc-sub{color:#888;font-size:13px;margin-top:2px;word-break:break-all}',
    '.gc-btn{border:0;border-radius:8px;padding:9px 16px;font-size:15px;cursor:pointer;background:#07c160;color:#fff}',
    '.gc-btn.ghost{background:#f0f0f0;color:#111}.gc-btn.danger{background:#fa5151}.gc-btn:disabled{opacity:.5}',
    '.gc-btn.block{display:block;width:calc(100% - 28px);margin:12px 14px;padding:13px}',
    '.gc-input,.gc-textarea{width:100%;border:1px solid #ddd;border-radius:8px;padding:10px 12px;font-size:16px;background:#fff;color:#111}',
    '.gc-field{padding:8px 14px}.gc-field label{display:block;color:#888;font-size:13px;margin-bottom:6px}',
    '.gc-tag{display:inline-block;padding:1px 6px;border-radius:4px;background:#e8f6ee;color:#07a050;font-size:11px;margin-left:6px;vertical-align:1px;white-space:nowrap}',
    /* 成员行：全宽度统一纵向（上信息下操作），无断点；项目/房间设置共用 */
    '.gc-member-row{flex-direction:column;align-items:stretch;gap:8px}',
    '.gc-member-head{display:flex;align-items:center;gap:12px;min-width:0}',
    '.gc-member-head .gc-ava{flex:none}',
    '.gc-member-main{flex:1;min-width:0}',
    '.gc-member-line{display:flex;align-items:center;gap:6px;min-width:0}',
    '.gc-member-line+.gc-member-line{margin-top:2px}',
    '.gc-member-line .gc-dot{flex:none;margin-right:0}',
    '.gc-member-line .gc-tag{flex:none;white-space:nowrap;margin-left:0}',
    '.gc-member-name,.gc-renamebtn{max-width:100%;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.gc-renamebtn{padding:2px 8px;text-align:left}',
    '.gc-member-actions{display:flex;justify-content:flex-end;gap:10px}',
    '.gc-member-actions .gc-btn{flex:none;white-space:nowrap;min-height:44px}',
    '.gc-tag.admin{background:#fff3e0;color:#e08a00}.gc-tag.auto{background:#eef2fa;color:#576b95}',
    /* 任务台账只读列表 */
    '.gc-task-title{font-size:16px;font-weight:500;word-break:break-word}',
    '.gc-task-sum{color:#666;font-size:14px;margin-top:3px;line-height:1.5;white-space:pre-wrap;word-break:break-word}',
    '.gc-task-due.overdue{color:#fa5151}',
    '.gc-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#ccc;margin-right:5px}.gc-dot.on{background:#07c160}',
    '.gc-switch{flex:none;width:50px;height:30px;border-radius:15px;background:#ddd;border:0;position:relative;cursor:pointer}',
    '.gc-switch:after{content:"";position:absolute;top:3px;left:3px;width:24px;height:24px;border-radius:50%;background:#fff;transition:left .15s}',
    '.gc-switch.on{background:#07c160}.gc-switch.on:after{left:23px}',
    /* 聊天 */
    '.gc-msgs{flex:1;overflow-y:auto;overscroll-behavior:contain;padding:12px 12px 6px;scrollbar-width:none}',
    '.gc-msgs::-webkit-scrollbar{display:none}',
    '.gc-time{text-align:center;color:#aaa;font-size:12px;margin:14px 0 8px}',
    '.gc-msg{display:flex;gap:8px;margin:10px 0;align-items:flex-start}',
    '.gc-msg.me{flex-direction:row-reverse}',
    '.gc-msg .gc-ava{width:38px;height:38px;font-size:16px;cursor:pointer}',
    '.gc-bubblewrap{max-width:72%;min-width:0}',
    '.gc-sender{font-size:12px;color:#888;margin:0 2px 3px}.gc-msg.me .gc-sender{text-align:right}',
    '.gc-usage{color:#aaa;margin-left:6px}',
    '.gc-msgtime{font-size:11px;color:#999;margin-left:6px;white-space:nowrap}',
    '.gc-bubble{background:#fff;border-radius:8px;padding:9px 12px;line-height:1.5;word-break:break-word;white-space:pre-wrap;user-select:text;-webkit-touch-callout:none}',
    '.gc-msg.me .gc-bubble{background:#95ec69}',
    '.gc-bubble .at{color:#576b95;font-weight:600}.gc-bubble .at.me{color:#fa5151}',
    '.gc-quote{border-left:3px solid #ccc;background:rgba(0,0,0,.04);border-radius:4px;padding:5px 8px;margin-bottom:6px;font-size:13px;color:#666;white-space:pre-wrap;word-break:break-word}',
    '.gc-bubble img{max-width:100%;border-radius:6px;display:block;cursor:pointer}',
    '.gc-file{display:flex;gap:10px;align-items:center;cursor:pointer}.gc-file .ic{font-size:26px}',
    '.gc-inputbar{flex:none;background:#f7f7f7;border-top:1px solid #ddd;padding:8px 10px calc(8px + var(--gc-bottom-inset))}',
    '.gc-inputrow{display:flex;gap:8px;align-items:flex-end}',
    '.gc-inputrow textarea{flex:1;min-width:0;min-height:44px;border:0;border-radius:8px;padding:10px 12px;font-size:16px;line-height:1.4;max-height:110px;resize:none;background:#fff;color:#111;font-family:inherit}',
    '.gc-sendbtn{flex:none;white-space:nowrap;min-height:44px}',
    '.gc-replybar,.gc-attachbar{display:flex;align-items:center;gap:8px;background:#fff;border-radius:8px;padding:7px 10px;margin-bottom:8px;font-size:13px;color:#666}',
    '.gc-replybar span,.gc-attachbar span{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.gc-progress{height:5px;background:#e5e5e5;border-radius:3px;overflow:hidden;margin-bottom:8px}',
    '.gc-progress i{display:block;height:100%;background:#07c160;transition:width .2s}',
    '.gc-check{flex:none;width:24px;height:24px;border-radius:50%;border:2px solid #ccc;background:#fff;color:#fff;display:flex;align-items:center;justify-content:center;font-size:14px;margin-top:8px;cursor:pointer}'+
    '.gc-check.on{background:#fa5151;border-color:#fa5151}'+
    '.gc-selectbar{flex:none;display:flex;gap:10px;align-items:center;background:#f7f7f7;border-top:1px solid #ddd;padding:10px 12px calc(10px + var(--gc-bottom-inset))}'+
    '.gc-selectbar span{flex:1;color:#666;font-size:14px}'+
    '.gc-newbtn{position:absolute;right:14px;bottom:10px;background:#fff;border:1px solid #ddd;border-radius:16px;padding:7px 14px;font-size:13px;box-shadow:0 2px 8px rgba(0,0,0,.12);cursor:pointer;z-index:5}',
    '.gc-chatwrap{flex:1;display:flex;flex-direction:column;min-height:0;position:relative}',
    /* 弹层 */
    '.gc-mask{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:50;display:flex;align-items:flex-end;justify-content:center;overscroll-behavior:contain}',
    '.gc-sheet{background:#fff;width:100%;max-height:calc(var(--gc-vvh) * 0.82);overflow-y:auto;overscroll-behavior:contain;border-radius:14px 14px 0 0;padding:16px 0 calc(16px + var(--gc-bottom-inset))}',
    '.gc-sheet h2{margin:0 16px 6px;font-size:16px}.gc-sheet .hint{margin:0 16px 10px;color:#888;font-size:13px;line-height:1.5}',
    '.gc-menuitem{display:block;width:100%;text-align:left;border:0;background:none;padding:14px 18px;font-size:16px;cursor:pointer;color:#111}',
    '.gc-menuitem.danger{color:#fa5151}.gc-menuitem:active{background:#f5f5f5}',
    '.gc-atgroup{padding:10px 16px 2px;color:#888;font-size:13px}',
    '.gc-toast{position:fixed;left:50%;bottom:calc(var(--gc-vvh) - 100dvh + 110px);bottom:max(110px,calc(100dvh - var(--gc-vvh) + 24px));transform:translateX(-50%) translateY(10px);background:rgba(0,0,0,.78);color:#fff;padding:9px 16px;border-radius:8px;font-size:14px;opacity:0;transition:all .2s;z-index:99;max-width:86vw;text-align:center;pointer-events:none}',
    '.gc-toast.show{opacity:1;transform:translateX(-50%)}',
    '.gc-empty{text-align:center;color:#aaa;padding:56px 24px;line-height:1.7}',
    '.gc-skelrow{display:flex;gap:12px;align-items:center;padding:12px 14px;background:#fff;border-bottom:1px solid #eee}',
    '.gc-skel{border-radius:6px;background:#e8e8e8;animation:gcpulse 1.2s ease-in-out infinite}',
    '@keyframes gcpulse{0%,100%{opacity:1}50%{opacity:.45}}',
    '.gc-msgmenu{position:fixed;z-index:60;background:#fff;border-radius:10px;box-shadow:0 4px 20px rgba(0,0,0,.22);padding:4px 0;min-width:150px}',
    '.gc-msgmenu button{display:block;width:100%;text-align:left;border:0;background:none;padding:12px 18px;font-size:15px;cursor:pointer;color:#111}',
    '.gc-msgmenu button.danger{color:#fa5151}',
    '.gc-menubg{position:fixed;inset:0;z-index:59;background:rgba(0,0,0,.18)}',
    '.gc-preview{position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.92);display:flex;align-items:center;justify-content:center}',
    '.gc-preview img{max-width:100%;max-height:100%;object-fit:contain}',
    '.gc-attachbar img{width:44px;height:44px;object-fit:cover;border-radius:6px;cursor:pointer;flex:none}',
    '.gc-pendingstrip{display:flex;gap:8px;overflow-x:auto;padding:2px 0 8px;scrollbar-width:none}',
    '.gc-pendingstrip::-webkit-scrollbar{display:none}',
    '.gc-pendingitem{flex:none;width:78px;background:#fff;border-radius:8px;padding:6px;font-size:11px;color:#666;position:relative}',
    '.gc-pendingitem img{width:66px;height:56px;object-fit:cover;border-radius:6px;display:block;cursor:pointer}',
    '.gc-pendingitem .ic{font-size:30px;line-height:56px;text-align:center;display:block}',
    '.gc-pendingname{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:4px}',
    '.gc-pendingstate{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#999}',
    '.gc-pendingitem.failed .gc-pendingstate{color:#fa5151}',
    '.gc-pendingbar{height:4px;background:#e5e5e5;border-radius:2px;overflow:hidden;margin-top:4px}',
    '.gc-pendingbar i{display:block;height:100%;background:#07c160;transition:width .2s}',
    '.gc-pendingdel{position:absolute;top:2px;right:2px;width:24px;height:24px;border:0;border-radius:50%;background:rgba(0,0,0,.45);color:#fff;font-size:13px;line-height:24px;padding:0;cursor:pointer}',
    '.gc-pendingretry{display:block;width:100%;margin-top:4px;border:0;border-radius:6px;background:#f0f0f0;color:#111;font-size:12px;padding:5px 0;cursor:pointer}',
    '.gc-filebox{margin:4px 0}',
    '.gc-imgph{min-height:140px;min-width:180px;background:rgba(0,0,0,.06);border-radius:6px;display:flex;align-items:center;justify-content:center;color:#999;font-size:13px}',
    '.gc-bubble img{max-height:300px;object-fit:contain}',
    '.gc-fileretry{border:0;border-radius:6px;background:rgba(0,0,0,.06);color:inherit;font-size:13px;padding:5px 12px;cursor:pointer;margin-top:4px}',
    '.gc-bubble.gc-pressing{user-select:none;-webkit-user-select:none}',
    '.gc-row.gc-switchrow{cursor:pointer;min-height:56px}',
    '.gc-tag-grey{background:#eee;color:#888}',
    '.gc-dec-text{font-size:15px;line-height:1.5;white-space:pre-wrap;word-break:break-word}',
    '.gc-dec.withdrawn .gc-dec-text{text-decoration:line-through;color:#999}',
    '.gc-dec-actions{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}',
    '.gc-smallbtn{padding:6px 12px;font-size:13px;min-height:36px}',
    '.gc-linkbtn{border:0;background:none;padding:0;color:#576b95;font-size:13px;cursor:pointer}',
    '.gc-hist{border-left:3px solid #ddd;padding:4px 10px;margin:8px 0}',
    '.gc-task.gc-blocked{border:1px solid #fa5151;border-radius:8px;margin:8px 14px}',
    '.gc-blocked-reason{color:#fa5151;font-size:14px;margin-top:3px;word-break:break-word}',
    '.gc-msg.gc-highlight .gc-bubble{outline:2px solid #fa9d3b;outline-offset:2px}',
    '@media (prefers-color-scheme:dark){#gc-root{background:#111;color:#eee}.gc-bar,.gc-inputbar{background:#1c1c1c;border-color:#333}.gc-room,.gc-sec,.gc-bubble,.gc-sheet,.gc-input,.gc-textarea,.gc-inputrow textarea,.gc-replybar,.gc-attachbar,.gc-newbtn{background:#232323;color:#eee}.gc-room,.gc-row{border-color:#2c2c2c}.gc-input,.gc-textarea{border-color:#3a3a3a}.gc-pendingitem{background:#232323;color:#ccc}.gc-msg.me .gc-bubble{background:#2f6b3a}.gc-menuitem{color:#eee}.gc-btn.ghost{background:#333;color:#eee}.gc-selectbar{background:#1c1c1c;border-color:#333;color:#eee}.gc-quote{background:rgba(255,255,255,.08);color:#bbb;border-color:#555}.gc-sender,.gc-sub,.gc-sec-t{color:#999}.gc-toast{background:rgba(60,60,60,.95)}.gc-msgmenu{background:#2a2a2a}.gc-msgmenu button{color:#eee}.gc-menuitem:active{background:#333}}'
  ].join('\n');
  var styleEl = document.createElement('style'); styleEl.textContent = css; document.head.appendChild(styleEl);

  /* ---------- 弹层（锁背景滚动） ---------- */
  var openSheets = 0;
  function sheet(html) {
    var mask = document.createElement('div'); mask.className = 'gc-mask';
    mask.innerHTML = '<div class="gc-sheet">' + html + '</div>';
    root.appendChild(mask); openSheets++;
    document.documentElement.style.overflow = 'hidden'; document.body.style.overflow = 'hidden';
    function close() { mask.remove(); if (--openSheets <= 0) { openSheets = 0; document.documentElement.style.overflow = ''; document.body.style.overflow = ''; } }
    mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
    mask.addEventListener('touchmove', function (e) { if (e.target === mask) e.preventDefault(); }, { passive: false });
    return { el: mask, close: close, q: function (s) { return mask.querySelector(s); }, qa: function (s) { return Array.prototype.slice.call(mask.querySelectorAll(s)); } };
  }
  function formSheet(title, hint, fields, submitText, onMount) {
    return new Promise(function (resolve) {
      var html = '<h2>' + esc(title) + '</h2>' + (hint ? '<p class="hint">' + esc(hint) + '</p>' : '');
      fields.forEach(function (f) {
        if (f.checkbox) {
          html += '<div class="gc-field"><label style="display:flex;gap:8px;align-items:center;font-size:15px;color:#111">' +
            '<input type="checkbox" data-k="' + f.key + '" data-checkbox="1"' + (f.checked ? ' checked' : '') + ' style="width:20px;height:20px">' + esc(f.label) + '</label></div>';
          return;
        }
        html += '<div class="gc-field"><label>' + esc(f.label) + '</label>' +
          (f.multiline ? '<textarea class="gc-textarea" data-k="' + f.key + '" rows="' + (f.rows || 3) + '" placeholder="' + esc(f.placeholder || '') + '">' + esc(f.value || '') + '</textarea>'
            : '<input class="gc-input" data-k="' + f.key + '" type="' + (f.type || 'text') + '" value="' + esc(f.value || '') + '" placeholder="' + esc(f.placeholder || '') + '">') + '</div>';
      });
      html += '<div style="display:flex;gap:10px;padding:12px 16px 0"><button class="gc-btn ghost" data-act="cancel" style="flex:1">取消</button><button class="gc-btn" data-act="ok" style="flex:2">' + esc(submitText || '确定') + '</button></div>';
      var sh = sheet(html);
      if (onMount) onMount(sh);
      sh.q('[data-act=cancel]').onclick = function () { sh.close(); resolve(null); };
      sh.q('[data-act=ok]').onclick = function () {
        var out = {};
        sh.qa('[data-k]').forEach(function (i) { out[i.getAttribute('data-k')] = i.getAttribute('data-checkbox') ? !!i.checked : i.value.trim(); });
        sh.close(); resolve(out);
      };
    });
  }

  /* ---------- 数据加载 ---------- */
  function loadStatus() { return call('getstatus').then(function (s) {
      var prev = S.status || {}; S.status = Object.assign({}, prev, s || {});
      /* 服务器开关（bootstrap settings）优先于薄壳本地状态 */
      if (prev.autoReply !== undefined && prev._serverAuto) S.status.autoReply = prev.autoReply;
      if (prev.ownerMentionNotify !== undefined) S.status.ownerMentionNotify = prev.ownerMentionNotify;
      /* 通行证绑定核对：配置被改（serverUrl/identityId 与证不符）即弃证，
         下次 backgroundRefresh 重新取证，不拿旧证打新服务器/新身份。 */
      if (direct.token) {
        var base = validServerBase(pick(S.status, ['serverUrl', 'server_url'], null));
        if ((base && base !== direct.serverUrl) ||
            (myId() && direct.identityId && myId() !== direct.identityId)) resetDirect();
      }
      return S.status; }); }
  function loadMembers() { return call('getmembers').then(function (r) { S.members = arr(r, ['members']); }); }
  function loadRooms() {
    return Promise.all([
      call('getrooms').then(function (r) { S.rooms = arr(r, ['rooms']); }),
      call('getroompreviews').then(function (r) {
        S.previews = {};
        arr(r, ['previews', 'rooms']).forEach(function (p) { S.previews[p.room_id || p.roomId || p.id] = p; });
        if (r && !Array.isArray(r) && r.previews && !Array.isArray(r.previews)) S.previews = r.previews;
      }).catch(function () {})
    ]);
  }
  function roomById(id) { return S.rooms.filter(function (r) { return r.id === id; })[0]; }

  /* bootstrap 聚合数据 {members,rooms,previews,recent,personas?,status?,server_time}：
     薄壳 getcachedbootstrap 立即返回上次缓存（不走公网），getbootstrap 走公网
     拉聚合（后端 /bootstrap 或薄壳并行聚合）并写缓存。旧薄壳无此 action 时
     标记 noBootstrap 并回退 v1 的串行/并行旧链，保证新 bundle 配旧薄壳不白屏。 */
  function isUnknownAction(e) { return /白名单|未知|unknown|not.*allowed/i.test(errText(e)); }
  /* 409 冲突识别：状态码字段或文本含 409/version conflict/版本冲突（薄壳契约
     要求 Error message 保留后端状态码与 detail，见 SPEC/BRIDGE）。 */
  function isVersionConflict(e) {
    if (!e) return false;
    var status = e.status || e.code || e.statusCode;
    if (+status === 409) return true;
    return /\b409\b|version conflict|版本冲突/i.test(errText(e));
  }
  function applyBootstrap(d) {
    if (!d) return false;
    if (d.status) S.status = Object.assign({}, S.status || {}, d.status);
    if (d.settings) { /* 服务器按成员存的开关为准 */
      S.status = S.status || {};
      if (d.settings.auto_reply !== undefined) { S.status.autoReply = !!d.settings.auto_reply; S.status._serverAuto = true; }
      if (d.settings.owner_mention_notify !== undefined) S.status.ownerMentionNotify = !!d.settings.owner_mention_notify;
      if (d.settings.archive !== undefined) S.status.archive = d.settings.archive;
      S.status.settings = d.settings;
    }
    S.members = arr(d, ['members']);
    if (d.external_models) S.externalModels = d.external_models;
    S.rooms = arr(d, ['rooms']);
    S.previews = {};
    arr(d, ['previews']).forEach(function (pv) { S.previews[pv.room_id || pv.roomId || pv.id] = pv; });
    if (d.recent && typeof d.recent === 'object') {
      Object.keys(d.recent).forEach(function (rid) {
        if (Array.isArray(d.recent[rid])) S.recent[rid] = sortMsgs(d.recent[rid].slice());
      });
    }
    if (d.personas && typeof d.personas === 'object') {
      Object.keys(d.personas).forEach(function (rid) {
        if (Array.isArray(d.personas[rid])) S.personasByRoom[rid] = d.personas[rid];
      });
    }
    S.bootstrapAt = d.cachedAt || d.cached_at || d.server_time || d.serverTime || null;
    return true;
  }
  function loadCachedBootstrap() {
    if (S.noBootstrap) return Promise.resolve(false);
    return call('getcachedbootstrap').then(function (d) {
      if (!d || !(d.cached || d.members || d.rooms)) return false;
      return applyBootstrap(d);
    }).catch(function (e) { if (isUnknownAction(e)) S.noBootstrap = true; return false; });
  }
  var bootstrapInflight = null;
  function loadBootstrap() {
    if (S.noBootstrap) return Promise.reject(new Error('旧薄壳无 bootstrap'));
    if (bootstrapInflight) return bootstrapInflight; /* 在途合并：启动刷新与轮询不叠加 */
    bootstrapInflight = call('getbootstrap').then(function (d) { applyBootstrap(d); return d; })
      .catch(function (e) { if (isUnknownAction(e)) S.noBootstrap = true; throw e; })
      .then(function (d) { bootstrapInflight = null; return d; },
            function (e) { bootstrapInflight = null; throw e; });
    return bootstrapInflight;
  }
  function syncRecent(roomId) {
    if (roomId && S.messages.length) S.recent[roomId] = S.messages.slice(-30);
  }
  /* 后台刷新全量数据并在首页增量重渲染（保留滚动位置）；失败静默（轮询退避处理）。 */
  function backgroundRefresh() {
    function dataJob() {
      if (!S.noBootstrap) return loadBootstrap().catch(function () { return null; });
      return Promise.all([loadMembers().catch(function () {}), loadRooms().catch(function () {})]);
    }
    /* 已直连：status 与数据并行；未直连：先后台取证（getdirectsession+
       getstatus 并行，缓存已秒显不阻塞首屏），拿到证本轮数据即直连，
       拿不到整会话 bridge。ensure 内含 loadStatus，不重复调用。 */
    var job = direct.token
      ? Promise.all([loadStatus().catch(function () {}), dataJob()])
      : ensureDirectSession().then(dataJob);
    return job.then(function () {
      if (S.view === 'home') renderHome(true);
    });
  }

  /* ---------- 首页 ---------- */
  function renderHome(keepScroll) {
    var prevScroll = 0;
    if (keepScroll) { var sc = root.querySelector('.gc-scroll'); if (sc) prevScroll = sc.scrollTop; }
    S.view = 'home';
    var rooms = S.rooms.slice().sort(function (a, b) {
      var ta = pick(S.previews[a.id], ['last_at', 'lastAt', 'created_at'], ''), tb = pick(S.previews[b.id], ['last_at', 'lastAt', 'created_at'], '');
      return String(tb).localeCompare(String(ta));
    });
    var html = '<div class="gc-bar"><span style="width:36px"></span><h1>多 Muse 群聊</h1>' +
      (isAdmin() ? '<button class="gc-iconbtn" id="gc-create" title="建房间">＋</button>' : '') +
      '<button class="gc-iconbtn" id="gc-gear" title="项目设置">⚙</button></div><div class="gc-scroll">';
    if (!configured()) {
      html += '<div class="gc-empty">还没连接群聊服务器<br>点右上角齿轮，在项目设置里填写连接信息</div>';
    } else if (!rooms.length) {
      html += '<div class="gc-empty">还没有房间' + (isAdmin() ? '<br>点右上角 ＋ 建第一个房间' : '') + '</div>';
    }
    rooms.forEach(function (r) {
      var p = S.previews[r.id] || {};
      var unread = pick(p, ['unread', 'unread_count'], pick(r, ['unread'], 0)) || 0;
      var atMe = pick(p, ['mentioned', 'at_me', 'atMe', 'mention_unread'], 0);
      var draft = draftText(r.id);
      var prev = pick(p, ['preview', 'text', 'last_text', 'summary'], r.summary || '');
      var sender = pick(p, ['sender_display_name', 'sender_name', 'senderName'], '');
      var prevHtml = draft ? '<span class="draft">[草稿]</span> ' + esc(draft)
        : (atMe ? '<span class="at">[有人@我]</span> ' : '') + esc((sender ? sender + '：' : '') + prev);
      html += '<div class="gc-room" data-room="' + esc(r.id) + '"><div class="gc-ava">' + esc((r.name || '房').slice(0, 1)) +
        (unread ? '<span class="gc-badge">' + (unread > 99 ? '99+' : unread) + '</span>' : '') + '</div>' +
        '<div class="gc-room-main"><div class="gc-room-name">' + esc(r.name || '未命名房间') + '</div>' +
        '<div class="gc-room-prev">' + (prevHtml || '&nbsp;') + '</div></div>' +
        '<div class="gc-room-time">' + esc(fmtTime(pick(p, ['last_at', 'lastAt', 'created_at', 'time'], ''))) + '</div></div>';
    });
    html += '</div><div class="gc-ver">界面 v' + BUNDLE_VERSION + '</div>';
    root.innerHTML = html;
    if (prevScroll) { var sc2 = root.querySelector('.gc-scroll'); if (sc2) sc2.scrollTop = prevScroll; }
    root.querySelectorAll('[data-room]').forEach(function (el) { el.onclick = function () { openRoom(el.getAttribute('data-room')); }; });
    var gear = root.querySelector('#gc-gear'); if (gear) gear.onclick = renderProject;
    var create = root.querySelector('#gc-create');
    if (create) create.onclick = function () {
      formSheet('建房间', '建好后所有成员都能进这个房间。', [{ key: 'name', label: '房间名', placeholder: '比如：闲聊' }], '创建').then(function (v) {
        if (!v || !v.name) return;
        call('createroom', { name: v.name }).then(function () { toast('房间已创建'); return refreshHome(); }).catch(function (e) { toast(errText(e)); });
      });
    };
    startPoll('home', pollHome);
  }
  function pollHome() {
    var job = S.noBootstrap
      ? Promise.all([loadRooms(), loadMembers().catch(function () {})])
      : loadBootstrap();
    return job.then(function () { if (S.view === 'home') renderHome(true); });
  }
  /* 返回首页：已有数据立即渲染（不等公网），后台增量刷新。 */
  function refreshHome() {
    renderHome();
    return backgroundRefresh();
  }
  function renderSkeletonHome() {
    S.view = 'home';
    var rows = '';
    for (var i = 0; i < 5; i++) rows += '<div class="gc-skelrow"><div class="gc-skel" style="width:46px;height:46px"></div><div style="flex:1"><div class="gc-skel" style="width:42%;height:15px"></div><div class="gc-skel" style="width:72%;height:12px;margin-top:8px"></div></div></div>';
    root.innerHTML = '<div class="gc-bar"><span style="width:36px"></span><h1>多 Muse 群聊</h1><span style="width:36px"></span></div>' +
      '<div class="gc-scroll">' + rows + '</div><div class="gc-ver">界面 v' + BUNDLE_VERSION + '</div>';
  }

  /* ---------- 项目设置 ---------- */
  function memberRows(showActions) {
    var im = identityMap(), html = '';
    S.members.forEach(function (mem) {
      var ids = arr(mem, ['identities']);
      var owner = ids.filter(function (i) { return i.kind === 'owner'; })[0] || (mem.kind === 'owner' ? mem : null);
      var muse = ids.filter(function (i) { return i.kind === 'muse'; })[0] || (mem.kind === 'muse' ? mem : null);
      var name = mem.display_name || mem.displayName || mem.name || (owner && (owner.display_name || owner.name)) || mem.id;
      var canRename = showActions && isAdmin();
      var ownerNameHtml = canRename && owner
        ? '<button class="gc-btn ghost gc-renamebtn" data-rename="' + esc(owner.id) + '" data-name="' + esc(name) + '" data-kind="主人">' + esc(name) + ' ✎</button>'
        : '<span class="gc-member-name">' + esc(name) + '</span>';
      var museName = muse ? (muse.display_name || muse.name || 'Muse') : '';
      var museNameHtml = canRename && muse
        ? '<button class="gc-btn ghost gc-renamebtn" data-rename="' + esc(muse.id) + '" data-name="' + esc(museName) + '" data-kind="Muse">' + esc(museName) + ' ✎</button>'
        : '<span class="gc-member-name">' + esc(museName) + '</span>';
      /* 全宽度统一纵向：上 .gc-member-head（头像+主信息），下 .gc-member-actions
         操作右对齐；无操作区时不留占位。主人/Muse/用量各自成行。 */
      html += '<div class="gc-row gc-member-row"><div class="gc-member-head">' +
        '<div class="gc-ava owner" style="width:40px;height:40px;font-size:16px">' + esc(String(name).slice(0, 1)) + '</div>' +
        '<div class="gc-row-main gc-member-main">' +
        '<div class="gc-member-line"><span class="gc-dot' + (owner && owner.online ? ' on' : '') + '"></span>' + ownerNameHtml +
        '<span class="gc-tag auto">主人</span>' +
        (owner && (owner.is_admin || owner.isAdmin) ? '<span class="gc-tag admin">管理员</span>' : '') + '</div>' +
        (muse ? '<div class="gc-member-line"><span class="gc-dot' + (muse.online ? ' on' : '') + '"></span>' + museNameHtml + '<span class="gc-tag">Muse</span></div>' : '') +
        (muse && usageRemainingText(muse.usage || mem.usage) ? '<div class="gc-sub">用量 ' + esc(usageRemainingText(muse.usage || mem.usage)) + '</div>' : '') +
        '</div></div>';
      if (showActions && isAdmin() && owner && owner.id !== myId()) {
        html += '<div class="gc-member-actions">' +
          '<button class="gc-btn ghost" data-revoke-sessions="' + esc(owner.id) + '" data-name="' + esc(name) + '">作废通行证</button>' +
          '<button class="gc-btn ghost" data-transfer="' + esc(owner.id) + '" data-name="' + esc(name) + '">转让管理员</button>' +
          '<button class="gc-btn ghost" data-remove="' + esc(mem.id) + '" data-name="' + esc(name) + '" style="color:#fa5151">移除</button></div>';
      }
      html += '</div>';
    });
    return html || '<div class="gc-row"><div class="gc-row-main gc-sub">暂无成员信息</div></div>';
  }
  function archiveSection() {
    var a = S.status && S.status.archive;
    var fmtBytes = function (n) {
      if (!n && n !== 0) return '—';
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      return (n / 1048576).toFixed(1) + ' MB';
    };
    var body = a
      ? '<div>已归档 ' + esc(a.count) + ' 条 · ' + esc(fmtBytes(a.bytes)) + '</div>' +
        '<div class="gc-sub">目录：' + esc(a.dir_label || '~/workspace/group-chat-archive') + '</div>' +
        '<div class="gc-sub">最新消息：' + esc(a.latest_at ? fmtTime(a.latest_at) : '—') +
        (a.reported_at ? ' · 状态更新 ' + esc(fmtTime(a.reported_at)) : '') + '</div>'
      : '<div>尚未归档</div><div class="gc-sub">更新 client 脚本（含 archive.mjs）后，唤醒脚本会自动把全部房间记录与附件增量存到 ~/workspace/group-chat-archive，状态会显示在这里。</div>';
    return '<div class="gc-sec"><div class="gc-sec-t">本地归档</div>' +
      '<div class="gc-row"><div class="gc-row-main">' + body + '</div></div></div>';
  }

  /* ---------- 提醒设置（独立页） ---------- */
  var NOTIFY_GROUPS = [
    ['@提醒', [
      ['owner_mention_notify', '@我时私下提醒', '有人 @ 你本人时，Muse 私下提醒你', false],
      ['muse_mention_notify', '@我的 Muse 时提醒我', '有人 @ 你的 Muse 时提醒你（与自动回复并存，不重复唤醒）', false]
    ]],
    ['自动回复', [
      ['report_auto_reply', '回复后汇报', '自动回复后回主聊天汇报一句', false],
      ['report_execution', '执行动作后汇报', '建旁聊、写文档等执行后汇报', true],
      ['report_redline', '碰红线需确认提醒', '删数据、花钱、对外发消息等需你确认时提醒', true],
      ['report_refusal', '拒绝回答提醒', '因隐私或边界拒绝回答时提醒', false],
      ['report_failure', '回复失败提醒', '自动回复没发出去时提醒', true]
    ]],
    ['群动态', [
      ['daily_digest', '每日群聊摘要', '每天汇总昨天群聊要点发给你', false]
    ]]
  ];
  function notifyVal(key, dflt) {
    var st = (S.status && S.status.settings) || {};
    if (st[key] !== undefined) return !!st[key];
    if (key === 'owner_mention_notify' && S.status && S.status.ownerMentionNotify !== undefined) return !!S.status.ownerMentionNotify;
    return dflt;
  }
  /* 开关乐观更新：点按立即变，后台保存；同 key 在途只发最新值
     （连续快速开关合并防乱序），失败且无更新值时回滚到已确认值。 */
  var settingSaves = {};
  function saveSetting(key, next, apply, send, label) {
    var st = settingSaves[key] || (settingSaves[key] = { confirmed: null, inflight: false, pending: null, hasPending: false });
    if (st.confirmed === null) st.confirmed = !next;
    apply(next);
    if (st.inflight) { st.pending = next; st.hasPending = true; return; }
    (function attempt(val) {
      st.inflight = true;
      send(val).then(function () {
        st.confirmed = val; st.inflight = false;
        if (st.hasPending) { var p = st.pending; st.hasPending = false; st.pending = null; if (p !== val) attempt(p); }
      }).catch(function (e) {
        st.inflight = false;
        if (st.hasPending) { var p = st.pending; st.hasPending = false; st.pending = null; attempt(p); return; }
        apply(st.confirmed);
        toast(label + '保存失败，已恢复：' + errText(e));
      });
    })(next);
  }
  function renderNotify() {
    S.view = 'notify'; stopPoll();
    var html = '<div class="gc-bar"><button class="gc-iconbtn" id="gc-back">‹</button><h1>提醒设置</h1><span style="width:36px"></span></div><div class="gc-scroll">';
    NOTIFY_GROUPS.forEach(function (g) {
      html += '<div class="gc-sec"><div class="gc-sec-t">' + esc(g[0]) + '</div>';
      g[1].forEach(function (it) {
        var on = notifyVal(it[0], it[3]);
        html += '<div class="gc-row gc-switchrow" data-notify-row="' + it[0] + '"><div class="gc-row-main"><div>' + esc(it[1]) + '</div><div class="gc-sub">' + esc(it[2]) + '</div></div>' +
          '<button class="gc-switch' + (on ? ' on' : '') + '" data-notify="' + it[0] + '" aria-label="' + esc(it[1]) + '"></button></div>';
      });
      html += '</div>';
    });
    html += '<div class="gc-ver">界面 v' + BUNDLE_VERSION + '</div></div>';
    root.innerHTML = html;
    root.querySelector('#gc-back').onclick = renderProject;
    root.querySelectorAll('[data-notify-row]').forEach(function (row) {
      row.onclick = function (e) {
        var b = row.querySelector('[data-notify]');
        if (e.target !== b) b.click();
      };
    });
    root.querySelectorAll('[data-notify]').forEach(function (b) {
      b.onclick = function () {
        var key = b.getAttribute('data-notify');
        var item = null;
        NOTIFY_GROUPS.forEach(function (g) { g[1].forEach(function (it) { if (it[0] === key) item = it; }); });
        var next = !notifyVal(key, item ? item[3] : false);
        saveSetting(key, next, function (val) {
          S.status.settings = S.status.settings || {};
          S.status.settings[key] = val;
          if (key === 'owner_mention_notify') S.status.ownerMentionNotify = val;
          var btn = root.querySelector('[data-notify="' + key + '"]');
          if (btn) btn.classList.toggle('on', val);
        }, function (val) {
          return call('renameroom', { roomId: 'settings:' + key, room_id: 'settings:' + key, name: val ? '1' : '0' });
        }, item ? item[1] : key);
      };
    });
  }

  /* ---------- 任务台账（只读，一期无 ack 按钮） ----------
     凭通行证直连 GET /tasks?state=open&limit=50，不走 bridge 新 action
     （不改薄壳契约）。直连不可用/接口不存在（旧服务器 404/403）/任何
     失败一律空态，不报错、不 toast；且不经 api() 的弃证回退——可选
     只读功能失败不拖累聊天直连（401 仍 force 重取一次再试）。 */
  var TASK_STATE_LABELS = { proposed: '已提出', active: '进行中', reviewing: '审查中',
    blocked: '已阻塞', done: '已完成', cancelled: '已取消', canceled: '已取消',
    open: '进行中', pending: '待处理', running: '执行中', waiting: '等待中', failed: '失败' };
  function taskStateLabel(state) {
    return TASK_STATE_LABELS[state] || String(state || '');
  }
  function taskRowHtml(t) {
    t = t || {};
    var due = t.next_due_at || null; /* ISO 字符串或 null */
    var dueMs = due ? new Date(due).getTime() : NaN;
    var overdue = isFinite(dueMs) && dueMs < Date.now();
    var state = taskStateLabel(t.state);
    return '<div class="gc-row gc-task"><div class="gc-row-main">' +
      '<div class="gc-task-title">' + esc(t.title || '未命名任务') +
      (state ? '<span class="gc-tag">' + esc(state) + '</span>' : '') + '</div>' +
      (t.step ? '<div class="gc-sub">步骤：' + esc(t.step) + '</div>' : '') +
      (t.summary ? '<div class="gc-task-sum">' + esc(t.summary) + '</div>' : '') +
      (due ? '<div class="gc-sub gc-task-due' + (overdue ? ' overdue' : '') + '">到期：' +
        esc(fmtTime(due)) + (overdue ? '（已到期）' : '') + '</div>' : '') +
      '</div></div>';
  }
  function loadTasks() {
    return directRead('/tasks?state=open&limit=50')
      .then(function (res) { return arr(res, ['tasks']); })
      .catch(function () { return []; });
  }
  var tasksSeq = 0;
  function renderTasks() {
    S.view = 'tasks'; stopPoll();
    var seq = ++tasksSeq;
    function shell(body) {
      return '<div class="gc-bar"><button class="gc-iconbtn" id="gc-back">‹</button><h1>任务</h1><span style="width:36px"></span></div>' +
        '<div class="gc-scroll">' + body +
        '<div class="gc-ver">界面 v' + BUNDLE_VERSION + '</div></div>';
    }
    function bindBack() { root.querySelector('#gc-back').onclick = renderProject; }
    root.innerHTML = shell('<div class="gc-empty">加载中…</div>');
    bindBack();
    loadTasks().then(function (tasks) {
      if (S.view !== 'tasks' || seq !== tasksSeq) return; /* 已离开/重进，旧结果不覆盖 */
      root.innerHTML = shell(tasks.length
        ? '<div class="gc-sec">' + tasks.map(taskRowHtml).join('') + '</div>'
        : '<div class="gc-empty">暂无进行中的任务</div>');
      bindBack();
    });
  }

  /* ---------- 房间抽屉页（轻量版第二步，bundle v20） ----------
     重要决定 + 本房间任务，只看本房间。读走通行证直连（directRead，
     不新增 bridge 读 action，失败空态+重试不弃证）；写经薄壳三非敏感
     action 签名转发（createdecision/updatedecision/withdrawdecision，
     永不直连）。打开才请求，关页不轮询，不进唤醒上下文。 */
  function codePointLen(s) { return Array.from(String(s == null ? '' : s)).length; }
  function isoToEpoch(iso) {
    if (!iso) return null;
    var t = Date.parse(iso);
    return isFinite(t) ? Math.floor(t / 1000) : null;
  }
  function isoToLocalInput(iso) {
    if (!iso) return '';
    var d = new Date(iso); if (isNaN(d)) return '';
    function p(n) { return ('0' + n).slice(-2); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  /* 编辑校验（非阻断2/4）：trim 后空禁提交；>500 码点禁提交；过期时间
     未改动（输入值与预填相同）回传原 ISO 转换值，哪怕已过去也放行；
     新选/改动后的过去时间禁提交；清空=null。 */
  function validateDecisionInput(text, expiresLocal, initialLocal, originalIso, nowMs) {
    var t = String(text == null ? '' : text).trim();
    if (!t) return { ok: false, error: '内容不能为空' };
    if (codePointLen(t) > 500) return { ok: false, error: '超过 500 字，请删减' };
    var expiresAt;
    if (expiresLocal === initialLocal) expiresAt = isoToEpoch(originalIso);
    else if (!expiresLocal) expiresAt = null;
    else {
      var ms = new Date(expiresLocal).getTime();
      if (!isFinite(ms)) return { ok: false, error: '过期时间格式不对' };
      if (ms <= (nowMs == null ? Date.now() : nowMs))
        return { ok: false, error: '过期时间已过去，请改期或清空' };
      expiresAt = Math.floor(ms / 1000);
    }
    return { ok: true, text: t, expiresAt: expiresAt };
  }
  function memberDisplayName(memberId) {
    var mem = S.members.filter(function (m) { return m.id === memberId; })[0];
    if (!mem) return '已移除成员';
    var owner = arr(mem, ['identities']).filter(function (i) { return i.kind === 'owner'; })[0];
    return (owner && (owner.display_name || owner.displayName || owner.name)) ||
      mem.display_name || mem.displayName || mem.name || '已移除成员';
  }
  function myMemberId() {
    var m = identityMap()[myId()];
    return m ? m.memberId : null;
  }
  function canEditDecision(d) {
    return d && d.display_status !== 'withdrawn' &&
      (isAdmin() || (!!myMemberId() && d.created_by === myMemberId()));
  }
  /* 直连只读（decisions/history/tasks/diagnostics 共用）：401 force
     重取一次再试；其余失败原样抛出给上层空态+重试，不弃证、不回退
     bridge（读失败不拖累聊天通道，同 loadTasks 口径）。 */
  function directRead(path) {
    return ensureDirectSession().then(function (ok) {
      if (!ok || !direct.token) throw new Error('直连不可用');
      var tokenUsed = direct.token;
      return apiOnce('GET', path, { timeoutMs: 15000 }, tokenUsed)
        .catch(function (e) {
          if (!e || e.status !== 401) throw e;
          if (direct.token && direct.token !== tokenUsed)
            return apiOnce('GET', path, { timeoutMs: 15000 }, direct.token);
          return refreshDirectSession(tokenUsed).then(function (refreshed) {
            if (!refreshed || !direct.token) throw e;
            return apiOnce('GET', path, { timeoutMs: 15000 }, direct.token);
          });
        });
    });
  }
  var drawer = null, drawerSeq = 0;
  function drawerAlive(seq) {
    return drawer && drawer.seq === seq && S.view === 'drawer' && drawer.roomId === S.roomId;
  }
  function decisionCardHtml(d) {
    var st = d.display_status || 'active';
    var tag = st === 'expired' ? '<span class="gc-tag gc-tag-grey">已过期</span>'
      : st === 'withdrawn' ? '<span class="gc-tag gc-tag-grey">已撤回</span>' : '';
    var src = d.source_type === 'message' && d.source_msg_id != null
      ? '<button class="gc-linkbtn" data-dec-src="' + esc(d.source_msg_id) + '">源消息 ›</button>'
      : '<span>手动记录</span>';
    var hist = '';
    if (drawer && drawer.histOpen[d.id]) {
      var hs = drawer.histState[d.id];
      if (hs === 'loading') hist = '<div class="gc-sub">修改记录加载中…</div>';
      else if (hs === 'error') hist = '<div class="gc-sub">修改记录加载失败 <button class="gc-linkbtn" data-dec-hist-retry="' + esc(d.id) + '">重试</button></div>';
      else {
        var list = (drawer.history[d.id] || []);
        hist = list.length ? list.map(function (h) {
          return '<div class="gc-hist"><div class="gc-dec-text">' + esc(h.old_text) + '</div>' +
            '<div class="gc-sub">' + esc(memberDisplayName(h.edited_by)) + ' · ' + esc(fmtTime(h.edited_at)) +
            (h.old_expires_at ? ' · 原过期 ' + esc(fmtTime(h.old_expires_at)) : '') + '</div></div>';
        }).join('') : '<div class="gc-sub">未修改过</div>';
      }
    }
    return '<div class="gc-row gc-dec' + (st === 'withdrawn' ? ' withdrawn' : '') + '"><div class="gc-row-main">' +
      '<div class="gc-dec-text">' + esc(d.text) + tag + '</div>' +
      '<div class="gc-sub">' + src + ' · ' + esc(memberDisplayName(d.created_by)) + ' 记录 · ' +
      esc(fmtTime(d.created_at)) + (d.expires_at ? ' · 过期 ' + esc(fmtTime(d.expires_at)) : '') + '</div>' +
      hist +
      '<div class="gc-dec-actions">' +
      '<button class="gc-btn ghost gc-smallbtn" data-dec-hist="' + esc(d.id) + '">修改记录</button>' +
      (canEditDecision(d)
        ? '<button class="gc-btn ghost gc-smallbtn" data-dec-edit="' + esc(d.id) + '">修改</button>' +
          '<button class="gc-btn ghost gc-smallbtn" data-dec-withdraw="' + esc(d.id) + '" style="color:#fa5151">撤回</button>'
        : '') +
      '</div></div></div>';
  }
  function roomTaskRowHtml(t) {
    t = t || {};
    var due = t.next_due_at || null;
    var dueMs = due ? new Date(due).getTime() : NaN;
    var overdue = isFinite(dueMs) && dueMs < Date.now();
    var state = taskStateLabel(t.state);
    var owner = t.owner_id ? (identityMap()[t.owner_id]
      ? displayName(t.owner_id) : '已移除成员') : '';
    return '<div class="gc-row gc-task' + (t.state === 'blocked' ? ' gc-blocked' : '') + '"><div class="gc-row-main">' +
      '<div class="gc-task-title">' + esc(t.title || '未命名任务') +
      (state ? '<span class="gc-tag">' + esc(state) + '</span>' : '') + '</div>' +
      ((t.step_name || t.step) ? '<div class="gc-sub">步骤：' + esc(t.step_name || t.step) + '</div>' : '') +
      (t.summary ? '<div class="gc-task-sum">' + esc(t.summary) + '</div>' : '') +
      (t.state === 'blocked' ? '<div class="gc-blocked-reason">卡住：' +
        esc(t.blocked_reason || '已卡住，原因未填') + '</div>' : '') +
      (owner ? '<div class="gc-sub">负责人：' + esc(owner) + '</div>' : '') +
      (due ? '<div class="gc-sub gc-task-due' + (overdue ? ' overdue' : '') + '">到期：' +
        esc(fmtTime(due)) + (overdue ? '（已到期）' : '') + '</div>' : '') +
      '</div></div>';
  }
  function openDrawer() {
    if (!S.roomId) return;
    drawer = { seq: ++drawerSeq, roomId: S.roomId, decisions: null, nextCursor: null,
      decError: false, decLoadingMore: false, tasksOpen: null, tasksError: false,
      done: null, cancelled: null, doneOpen: false, cancelledOpen: false,
      doneEnd: false, cancelledEnd: false, doneLoading: false, cancelledLoading: false,
      doneError: false, cancelledError: false,
      diag: null, history: {}, histState: {}, histOpen: {}, jumping: false };
    S.view = 'drawer'; stopPoll();
    renderDrawer();
    loadDrawerData(drawer.seq);
  }
  function closeDrawerToChat(highlightId) {
    drawerSeq++; /* 作废在途抽屉请求 */
    renderRoomShell();
    renderMessages(!highlightId);
    if (highlightId) {
      var el = root.querySelector('[data-mid="' + highlightId + '"]');
      if (el) {
        el.classList.add('gc-highlight');
        if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
        setTimeout(function () { el.classList.remove('gc-highlight'); }, 2400);
      }
    }
    startPoll('room:' + S.roomId, pollRoom);
  }
  function loadDrawerData(seq) {
    var roomId = drawer.roomId;
    directRead('/rooms/' + encodeURIComponent(roomId) + '/decisions?limit=20')
      .then(function (res) {
        if (!drawerAlive(seq)) return;
        drawer.decisions = arr(res, ['decisions']);
        drawer.nextCursor = res && res.next_cursor ? res.next_cursor : null;
        drawer.decError = false; renderDrawer(true);
      }).catch(function () {
        if (!drawerAlive(seq)) return;
        drawer.decisions = []; drawer.decError = true; renderDrawer(true);
      });
    loadRoomTasksAll(seq, 'open').then(function (tasks) {
      if (!drawerAlive(seq)) return;
      drawer.tasksOpen = tasks; drawer.tasksError = false; renderDrawer(true);
    }).catch(function () {
      if (!drawerAlive(seq)) return;
      drawer.tasksOpen = []; drawer.tasksError = true; renderDrawer(true);
    });
    directRead('/diagnostics').then(function (res) {
      if (!drawerAlive(seq)) return;
      drawer.diag = res; renderDrawer(true);
    }).catch(function () { /* 小字失败只显界面版本 */ });
  }
  /* 任务分页：游标=末条 id，limit 50，不足一页即到底（open 同样续拉，
     非阻断1，防 >50 条静默截断埋掉 blocked）。 */
  function loadRoomTasksPage(state, cursor) {
    var path = '/tasks?room_id=' + encodeURIComponent(drawer.roomId) +
      '&state=' + state + '&limit=50' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    return directRead(path).then(function (res) { return arr(res, ['tasks']); });
  }
  function loadRoomTasksAll(seq, state) {
    var all = [];
    function next(cursor) {
      return loadRoomTasksPage(state, cursor).then(function (page) {
        all = all.concat(page);
        if (page.length === 50 && drawerAlive(seq))
          return next(page[page.length - 1].id);
        return all;
      });
    }
    return next(null);
  }
  function renderDrawer(keepScroll) {
    if (!drawer) return;
    var prevScroll = 0;
    if (keepScroll) { var sc = root.querySelector('.gc-scroll'); if (sc) prevScroll = sc.scrollTop; }
    var room = roomById(drawer.roomId) || { name: '房间' };
    var html = '<div class="gc-bar"><button class="gc-iconbtn" id="gc-drawer-back">‹</button><h1>' +
      esc(room.name || '房间') + '</h1><span style="width:36px"></span></div><div class="gc-scroll">';
    html += '<div class="gc-sec"><div class="gc-sec-t">重要决定</div>';
    if (drawer.decisions === null) html += '<div class="gc-row"><div class="gc-sub">加载中…</div></div>';
    else if (drawer.decError) html += '<div class="gc-row"><div class="gc-row-main"><div class="gc-sub">加载失败（直连不可用或接口异常）</div></div>' +
      '<button class="gc-btn ghost gc-smallbtn" id="gc-dec-retry">重试</button></div>';
    else if (!drawer.decisions.length) html += '<div class="gc-row"><div class="gc-sub">还没有重要决定，长按消息可存</div></div>';
    else html += drawer.decisions.map(decisionCardHtml).join('');
    if (drawer.nextCursor && !drawer.decError)
      html += '<button class="gc-btn block ghost" id="gc-dec-more"' +
        (drawer.decLoadingMore ? ' disabled' : '') + '>加载更多</button>';
    html += '<button class="gc-btn block" id="gc-dec-add">＋ 新增重要决定</button></div>';
    html += '<div class="gc-sec"><div class="gc-sec-t">本房间任务</div>';
    if (drawer.tasksOpen === null) html += '<div class="gc-row"><div class="gc-sub">加载中…</div></div>';
    else if (drawer.tasksError) html += '<div class="gc-row"><div class="gc-row-main"><div class="gc-sub">加载失败（直连不可用或接口异常）</div></div>' +
      '<button class="gc-btn ghost gc-smallbtn" id="gc-task-retry">重试</button></div>';
    else if (!drawer.tasksOpen.length && !drawer.done && !drawer.cancelled)
      html += '<div class="gc-row"><div class="gc-sub">本房间暂无进行中任务</div></div>';
    else html += drawer.tasksOpen.map(roomTaskRowHtml).join('');
    html += taskFoldHtml('done', '已完成') + taskFoldHtml('cancelled', '已取消');
    html += '</div>';
    var ver = '界面 v' + BUNDLE_VERSION;
    if (drawer.diag && drawer.diag.software_version)
      ver = '软件 v' + drawer.diag.software_version + ' · ' + ver +
        ' · 台账' + (drawer.diag.ledger_enabled ? '已开' : '未开');
    html += '<div class="gc-ver">' + esc(ver) + '</div></div>';
    /* 异步重渲染不得抹掉打开中的编辑层/确认层/toast：先摘下节点，
       替换后再挂回（节点移动保留事件绑定与已输入内容）。 */
    var masks = Array.prototype.slice.call(root.querySelectorAll('.gc-mask,.gc-toast'));
    root.innerHTML = html;
    masks.forEach(function (m) { root.appendChild(m); });
    if (prevScroll) { var sc2 = root.querySelector('.gc-scroll'); if (sc2) sc2.scrollTop = prevScroll; }
    bindDrawer();
  }
  function taskFoldHtml(state, label) {
    var open = state === 'done' ? drawer.doneOpen : drawer.cancelledOpen;
    var list = state === 'done' ? drawer.done : drawer.cancelled;
    var loading = state === 'done' ? drawer.doneLoading : drawer.cancelledLoading;
    var end = state === 'done' ? drawer.doneEnd : drawer.cancelledEnd;
    var foldError = state === 'done' ? drawer.doneError : drawer.cancelledError;
    var html = '<div class="gc-row" data-task-fold="' + state + '" style="cursor:pointer"><div class="gc-row-main">' +
      '<div>' + label + '</div></div><span style="color:#999;font-size:18px">' + (open ? '⌄' : '›') + '</span></div>';
    if (open) {
      if (list === null || (loading && !(list && list.length))) html += '<div class="gc-row"><div class="gc-sub">加载中…</div></div>';
      else if (!list.length && !foldError) html += '<div class="gc-row"><div class="gc-sub">暂无' + label + '任务</div></div>';
      else if (list.length) html += list.map(roomTaskRowHtml).join('');
      if (foldError && !loading)
        html += '<div class="gc-row"><div class="gc-row-main"><div class="gc-sub">加载失败</div></div>' +
          '<button class="gc-btn ghost gc-smallbtn" data-task-fold-retry="' + state + '">重试</button></div>';
      if (list && list.length && !end)
        html += '<button class="gc-btn block ghost" data-task-more="' + state + '"' +
          (loading ? ' disabled' : '') + '>加载更多</button>';
    }
    return html;
  }
  function bindDrawer() {
    var seq = drawer.seq;
    root.querySelector('#gc-drawer-back').onclick = function () { closeDrawerToChat(null); };
    var add = root.querySelector('#gc-dec-add');
    if (add) add.onclick = function () {
      decisionEditor({ title: '新增重要决定', initialText: '', initialExpiresIso: null,
        onSubmit: function (v) {
          return call('createdecision', { roomId: drawer.roomId, room_id: drawer.roomId,
            text: v.text, sourceType: 'manual', source_type: 'manual',
            sourceMsgId: null, source_msg_id: null,
            expiresAt: v.expiresAt, expires_at: v.expiresAt });
        },
        onDone: function () { toast('已存为重要决定'); reloadDecisions(seq); } });
    };
    var more = root.querySelector('#gc-dec-more');
    if (more) more.onclick = function () {
      if (drawer.decLoadingMore || !drawer.nextCursor) return;
      drawer.decLoadingMore = true; renderDrawer(true);
      directRead('/rooms/' + encodeURIComponent(drawer.roomId) +
        '/decisions?limit=20&cursor=' + encodeURIComponent(drawer.nextCursor))
        .then(function (res) {
          if (!drawerAlive(seq)) return;
          var page = arr(res, ['decisions']);
          drawer.decisions = drawer.decisions.concat(page);
          /* 恰好 20 条的空页：隐藏按钮不报错 */
          drawer.nextCursor = page.length && res.next_cursor ? res.next_cursor : null;
          drawer.decLoadingMore = false; renderDrawer(true);
        }).catch(function () {
          if (!drawerAlive(seq)) return;
          drawer.decLoadingMore = false; toast('加载失败，请重试'); renderDrawer(true);
        });
    };
    var decRetry = root.querySelector('#gc-dec-retry');
    if (decRetry) decRetry.onclick = function () {
      drawer.decisions = null; drawer.decError = false; renderDrawer(true); loadDrawerData(seq);
    };
    var taskRetry = root.querySelector('#gc-task-retry');
    if (taskRetry) taskRetry.onclick = function () {
      drawer.tasksOpen = null; drawer.tasksError = false; renderDrawer(true); loadDrawerData(seq);
    };
    root.querySelectorAll('[data-dec-src]').forEach(function (b) {
      b.onclick = function () { jumpToSourceMessage(+b.getAttribute('data-dec-src'), seq); };
    });
    root.querySelectorAll('[data-dec-hist]').forEach(function (b) {
      b.onclick = function () { toggleHistory(b.getAttribute('data-dec-hist'), seq); };
    });
    root.querySelectorAll('[data-dec-hist-retry]').forEach(function (b) {
      b.onclick = function () { toggleHistory(b.getAttribute('data-dec-hist-retry'), seq, true); };
    });
    root.querySelectorAll('[data-dec-edit]').forEach(function (b) {
      b.onclick = function () {
        var d = drawer.decisions.filter(function (x) { return x.id === b.getAttribute('data-dec-edit'); })[0];
        if (!d) return;
        decisionEditor({ title: '修改重要决定', initialText: d.text,
          initialExpiresIso: d.expires_at || null,
          onSubmit: function (v) {
            return call('updatedecision', { decisionId: d.id, decision_id: d.id,
              text: v.text, expiresAt: v.expiresAt, expires_at: v.expiresAt,
              version: d.version });
          },
          onDone: function () { toast('已修改'); reloadDecisions(seq); },
          onConflict: function () { reloadDecisions(seq); } });
      };
    });
    root.querySelectorAll('[data-dec-withdraw]').forEach(function (b) {
      b.onclick = function () {
        var d = drawer.decisions.filter(function (x) { return x.id === b.getAttribute('data-dec-withdraw'); })[0];
        if (!d) return;
        confirmSheet('撤回这条重要决定？', '撤回后不能再修改，原文保留显示为已撤回。', '确认撤回')
          .then(function (ok) {
            if (!ok) return;
            return call('withdrawdecision', { decisionId: d.id, decision_id: d.id, version: d.version })
              .then(function () { toast('已撤回'); reloadDecisions(seq); });
          }).catch(function (e) { decisionWriteError(e, seq); });
      };
    });
    root.querySelectorAll('[data-task-fold]').forEach(function (el) {
      el.onclick = function () { toggleTaskFold(el.getAttribute('data-task-fold'), seq); };
    });
    root.querySelectorAll('[data-task-more]').forEach(function (b) {
      b.onclick = function () { loadTaskFoldPage(b.getAttribute('data-task-more'), seq); };
    });
    root.querySelectorAll('[data-task-fold-retry]').forEach(function (b) {
      b.onclick = function () { loadTaskFoldPage(b.getAttribute('data-task-fold-retry'), seq); };
    });
  }
  function reloadDecisions(seq) {
    if (!drawerAlive(seq)) return;
    directRead('/rooms/' + encodeURIComponent(drawer.roomId) + '/decisions?limit=20')
      .then(function (res) {
        if (!drawerAlive(seq)) return;
        drawer.decisions = arr(res, ['decisions']);
        drawer.nextCursor = res && res.next_cursor ? res.next_cursor : null;
        drawer.decError = false; drawer.history = {}; drawer.histState = {}; drawer.histOpen = {};
        renderDrawer(true);
      }).catch(function () {
        if (!drawerAlive(seq)) return;
        drawer.decError = true; renderDrawer(true);
      });
  }
  function decisionWriteError(e, seq) {
    if (isUnknownAction(e)) toast('薄壳需更新后才能记录重要决定');
    else if (isVersionConflict(e)) {
      toast('已被他人修改，已刷新'); reloadDecisions(seq);
    } else toast(errText(e));
  }
  function toggleHistory(id, seq, retry) {
    if (!retry && drawer.histOpen[id]) { drawer.histOpen[id] = false; renderDrawer(true); return; }
    drawer.histOpen[id] = true;
    if (drawer.history[id] && !retry) { renderDrawer(true); return; }
    drawer.histState[id] = 'loading'; renderDrawer(true);
    directRead('/decisions/' + encodeURIComponent(id) + '/history')
      .then(function (res) {
        if (!drawerAlive(seq)) return;
        drawer.history[id] = arr(res, ['history']);
        drawer.histState[id] = 'done'; renderDrawer(true);
      }).catch(function () {
        if (!drawerAlive(seq)) return;
        drawer.histState[id] = 'error'; renderDrawer(true);
      });
  }
  function toggleTaskFold(state, seq) {
    var openKey = state === 'done' ? 'doneOpen' : 'cancelledOpen';
    drawer[openKey] = !drawer[openKey];
    renderDrawer(true);
    if (drawer[openKey] && (drawer[state] === null ||
        drawer[state === 'done' ? 'doneError' : 'cancelledError'])) loadTaskFoldPage(state, seq);
  }
  function loadTaskFoldPage(state, seq) {
    var loadKey = state === 'done' ? 'doneLoading' : 'cancelledLoading';
    var endKey = state === 'done' ? 'doneEnd' : 'cancelledEnd';
    var errKey = state === 'done' ? 'doneError' : 'cancelledError';
    if (drawer[loadKey]) return;
    drawer[loadKey] = true; drawer[errKey] = false; renderDrawer(true);
    var cursor = drawer[state] && drawer[state].length
      ? drawer[state][drawer[state].length - 1].id : null;
    loadRoomTasksPage(state, cursor).then(function (page) {
      if (!drawerAlive(seq)) return;
      drawer[state] = (drawer[state] || []).concat(page);
      if (page.length < 50) drawer[endKey] = true;
      drawer[loadKey] = false; renderDrawer(true);
    }).catch(function () {
      if (!drawerAlive(seq)) return;
      /* 失败保留错误态+重试入口，不把失败显示成空列表。 */
      drawer[loadKey] = false; drawer[errKey] = true;
      if (drawer[state] === null) drawer[state] = [];
      toast('加载失败，请重试'); renderDrawer(true);
    });
  }
  /* 源消息跳转（非阻断3）：已加载直接关抽屉滚动高亮；未加载 beforeId
     续拉至多 5 页×50；防重复点击，seq 守卫（关抽屉/切房间后作废）。 */
  function jumpToSourceMessage(mid, seq) {
    if (drawer.jumping) return;
    if (msgById(mid)) { closeDrawerToChat(mid); return; }
    drawer.jumping = true;
    var pages = 0;
    function next() {
      if (!drawerAlive(seq)) return;
      if (msgById(mid)) { drawer.jumping = false; closeDrawerToChat(mid); return; }
      if (pages >= 5 || !S.messages.length) {
        drawer.jumping = false;
        toast('源消息已删除或不在可达范围'); return;
      }
      pages++;
      var first = S.messages[0].id;
      call('getmessages', { roomId: drawer.roomId, room_id: drawer.roomId,
        beforeId: first, before_id: first, limit: 50 }).then(function (r) {
        if (!drawerAlive(seq)) return;
        var older = arr(r, ['messages']).filter(function (m) { return m.id < first; });
        if (!older.length) {
          drawer.jumping = false;
          toast('源消息已删除或不在可达范围'); return;
        }
        S.messages = sortMsgs(older.concat(S.messages));
        next();
      }).catch(function () {
        if (!drawerAlive(seq)) return;
        drawer.jumping = false;
        toast('源消息已删除或不在可达范围');
      });
    }
    next();
  }
  /* 决定编辑层：字数码点计数实时显示，提交防连点，失败不关层保留输入；
     409 关层提示并刷新不覆盖；旧薄壳提示更新。 */
  function decisionEditor(opts) {
    var initialLocal = isoToLocalInput(opts.initialExpiresIso);
    var sh = sheet('<h2>' + esc(opts.title) + '</h2>' +
      '<div class="gc-field"><label>内容（最多 500 字）</label>' +
      '<textarea class="gc-textarea" id="gc-dec-text" rows="4">' + esc(opts.initialText || '') + '</textarea>' +
      '<div class="gc-sub" id="gc-dec-count" style="text-align:right"></div></div>' +
      '<div class="gc-field"><label>过期时间（不填=长期有效）</label>' +
      '<input class="gc-input" id="gc-dec-expires" type="datetime-local" value="' + esc(initialLocal) + '"></div>' +
      '<div class="gc-sub" id="gc-dec-error" style="margin:0 16px;color:#fa5151"></div>' +
      '<div style="display:flex;gap:10px;padding:12px 16px 0">' +
      '<button class="gc-btn ghost" data-act="cancel" style="flex:1">取消</button>' +
      '<button class="gc-btn" data-act="ok" style="flex:2">保存</button></div>');
    var ta = sh.q('#gc-dec-text'), exp = sh.q('#gc-dec-expires'),
      count = sh.q('#gc-dec-count'), err = sh.q('#gc-dec-error'),
      okBtn = sh.q('[data-act=ok]');
    function refresh() {
      var n = codePointLen(ta.value);
      count.textContent = n + ' / 500';
      count.style.color = n > 500 ? '#fa5151' : '';
      var v = validateDecisionInput(ta.value, exp.value, initialLocal, opts.initialExpiresIso);
      okBtn.disabled = !v.ok;
      err.textContent = v.ok ? '' : v.error;
      return v;
    }
    ta.addEventListener('input', refresh);
    exp.addEventListener('input', refresh);
    exp.addEventListener('change', refresh);
    refresh();
    sh.q('[data-act=cancel]').onclick = function () { sh.close(); };
    okBtn.onclick = function () {
      var v = refresh();
      if (!v.ok || okBtn.disabled) return;
      okBtn.disabled = true; okBtn.textContent = '保存中…';
      Promise.resolve(opts.onSubmit(v)).then(function () {
        sh.close();
        if (opts.onDone) opts.onDone();
      }).catch(function (e) {
        if (isVersionConflict(e)) {
          sh.close(); toast('已被他人修改，已刷新');
          if (opts.onConflict) opts.onConflict();
          return;
        }
        okBtn.disabled = false; okBtn.textContent = '保存';
        if (isUnknownAction(e)) { toast('薄壳需更新后才能记录重要决定'); err.textContent = '薄壳需更新后才能记录重要决定'; }
        else { toast(errText(e)); err.textContent = errText(e); }
      });
    };
  }
  function saveMessageAsDecision(m) {
    var roomId = S.roomId;
    decisionEditor({ title: '存为重要决定', initialText: m.text || '',
      initialExpiresIso: null,
      onSubmit: function (v) {
        return call('createdecision', { roomId: roomId, room_id: roomId,
          text: v.text, sourceType: 'message', source_type: 'message',
          sourceMsgId: m.id, source_msg_id: m.id,
          expiresAt: v.expiresAt, expires_at: v.expiresAt });
      },
      onDone: function () { toast('已存为重要决定'); } });
  }

  /* ---------- 外部模型（管理员配置） ---------- */
  function loadExtAdmin() {
    if (!isAdmin()) return Promise.resolve([]);
    return call('getexternalmodels', {}).then(function (r) {
      S.extAdmin = arr(r, ['external_models', 'externalModels', 'models']);
      return S.extAdmin;
    });
  }
  function extAdminSection() {
    if (!isAdmin()) return '';
    var html = '<div class="gc-sec"><div class="gc-sec-t">外部模型（管理员配置）</div>' +
      '<p class="hint" style="margin:0 16px 8px;color:#888;font-size:13px">无主人、只在被 @ 时由服务器调用；每个房间单独开关与人设（在房间设置里）。API Key 只存服务器、永不回显。</p>';
    if (S.extAdmin === null) html += '<div class="gc-row"><div class="gc-row-main"><div class="gc-sub">加载中…</div></div></div>';
    else if (!S.extAdmin.length) html += '<div class="gc-row"><div class="gc-row-main"><div class="gc-sub">还没有外部模型</div></div></div>';
    else S.extAdmin.forEach(function (em) {
      html += '<div class="gc-row"><div class="gc-ava muse" style="width:40px;height:40px;font-size:16px">' + esc(String(em.display_name || '?').slice(0, 1)) + '</div>' +
        '<div class="gc-row-main"><div>' + esc(em.display_name) + '<span class="gc-tag">外部模型</span>' + (em.enabled ? '' : '<span class="gc-tag auto">已停用</span>') + '</div>' +
        '<div class="gc-sub">' + esc(em.model_name || '') + ' · ' + esc(em.endpoint || '') + ' · Key ' + (em.api_key_configured ? '已配置' : '未配置') + '</div>' +
        (em.description ? '<div class="gc-sub">' + esc(em.description) + '</div>' : '') + '</div>' +
        '<button class="gc-btn ghost" data-ext-edit="' + esc(em.id) + '">编辑</button>' +
        '<button class="gc-btn ghost" data-ext-del="' + esc(em.id) + '" style="color:#fa5151">删除</button></div>';
    });
    html += '<button class="gc-btn block" id="gc-ext-add">＋ 添加外部模型</button></div>';
    return html;
  }
  /* 拉模型列表（v21）：模型名输入框下加拉取按钮+过滤+下拉。
     probe 是敏感 action：原生确认 detail 写目标 host 与 Key 来源，
     取消不发请求；失败/旧薄壳保留手动填写，不清空已填内容；
     base URL/Key 改动后旧列表失效。 */
  function mountExtProbe(em, sh) {
    var modelInput = sh.q('[data-k=modelName]');
    if (!modelInput) return;
    var wrap = document.createElement('div');
    wrap.innerHTML =
      '<div style="display:flex;gap:8px;margin-top:8px">' +
      '<button type="button" class="gc-btn ghost" data-probe style="flex:1">拉取模型列表</button></div>' +
      '<input class="gc-input" data-probe-filter placeholder="过滤已拉取的模型名" style="display:none;margin-top:8px">' +
      '<select class="gc-input" data-probe-list style="display:none;margin-top:8px"></select>' +
      '<div class="gc-sub" data-probe-hint style="margin-top:6px"></div>';
    modelInput.parentNode.appendChild(wrap);
    var btn = wrap.querySelector('[data-probe]');
    var filter = wrap.querySelector('[data-probe-filter]');
    var list = wrap.querySelector('[data-probe-list]');
    var hint = wrap.querySelector('[data-probe-hint]');
    var models = [];
    function renderList() {
      var kw = filter.value.trim().toLowerCase();
      var shown = models.filter(function (m) {
        return !kw || m.toLowerCase().indexOf(kw) >= 0;
      });
      list.innerHTML = '<option value="">选择模型（共 ' + models.length +
        ' 个' + (kw ? '，过滤后 ' + shown.length + ' 个' : '') + '）</option>' +
        shown.map(function (m) {
          return '<option value="' + esc(m) + '">' + esc(m) + '</option>';
        }).join('');
      list.style.display = models.length ? '' : 'none';
      filter.style.display = models.length ? '' : 'none';
    }
    function invalidate() {
      if (!models.length) return;
      models = []; renderList();
      hint.textContent = '接口地址或 Key 已改动，旧列表已失效，可重新拉取或手动填写。';
    }
    ['baseUrl', 'apiKey'].forEach(function (k) {
      var i = sh.q('[data-k=' + k + ']');
      if (i) i.addEventListener('input', invalidate);
    });
    filter.addEventListener('input', renderList);
    list.onchange = function () {
      if (list.value) modelInput.value = list.value;
    };
    btn.onclick = function () {
      var baseUrl = sh.q('[data-k=baseUrl]').value.trim();
      var key = sh.q('[data-k=apiKey]').value.trim();
      if (!baseUrl) { toast('先填接口地址 base URL'); return; }
      var host = baseUrl;
      try { host = new URL(baseUrl).host || baseUrl; } catch (e) {}
      var keySource = key ? '本次填写的 Key'
        : (em.id && em.api_key_configured ? '已存 Key' : '不带 Key');
      var args = { baseUrl: baseUrl, base_url: baseUrl };
      if (key) { args.apiKey = key; args.api_key = key; }
      else if (em.id) { args.modelId = em.id; args.model_id = em.id; }
      btn.disabled = true;
      confirmSensitive('probeexternalmodels', '确认拉取模型列表',
        '向 ' + host + ' 拉取模型列表？将使用' + keySource +
        '。只拉模型名，不保存配置。',
        'probeexternalmodels', args).then(function (r) {
        btn.disabled = false;
        if (!r || r.cancelled) return;
        models = arr(r, ['models']).filter(function (m) {
          return typeof m === 'string' && m;
        });
        renderList();
        hint.textContent = models.length
          ? ('已拉取 ' + models.length + ' 个模型，选中填入模型名，也可手改。' +
             (r.truncated ? '列表已截断，可过滤或手动填写。' : ''))
          : '没有拉到模型，可手动填写模型名。';
      }).catch(function (e) {
        btn.disabled = false;
        toast(isUnknownAction(e)
          ? '薄壳需更新后才能拉取，可先手动填写'
          : errText(e));
      });
    };
  }
  function extModelForm(em) {
    em = em || {};
    return formSheet(em.id ? '编辑外部模型' : '添加外部模型',
      '接口填 OpenAI 兼容 base URL（如 https://api.example.com/v1），保存后显示完整端点。Key 留空表示不改；提交后弹原生确认。', [
      { key: 'displayName', label: '显示名（全群唯一，不能含空格或 @）', value: em.display_name || '' },
      { key: 'baseUrl', label: '接口地址 base URL（仅 https）', value: em.base_url || '', placeholder: 'https://api.example.com/v1' },
      { key: 'modelName', label: '模型名（可拉取列表选择，也可手动填写）', value: em.model_name || '' },
      { key: 'description', label: '介绍（对全体成员可见，不要写 Key 等敏感信息；写擅长的任务类型）', value: em.description || '', multiline: true, rows: 3, placeholder: '如：擅长写代码和长文总结' },
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: em.api_key_configured ? '已配置，留空不改' : '填写 Key' },
      { key: 'enabled', label: '启用（全局）', checkbox: true, checked: em.id ? !!em.enabled : true },
      { key: 'temperature', label: 'temperature（0-2，留空不下发）', value: em.temperature == null ? '' : em.temperature },
      { key: 'maxInputTokens', label: '最大输入 token', value: em.max_input_tokens || 32768 },
      { key: 'reservedOutputTokens', label: '预留输出 token（256-8192）', value: em.reserved_output_tokens || 2048 },
      { key: 'timeoutSeconds', label: '单任务超时秒（10-180）', value: em.timeout_seconds || 90 },
      { key: 'dailyTokenBudget', label: '每日 token 预算（0=不限）', value: em.daily_token_budget == null ? 1000000 : em.daily_token_budget }
    ], '下一步确认', function (sh) { mountExtProbe(em, sh); }).then(function (v) {
      if (!v) return null;
      if (!v.displayName || !v.baseUrl || !v.modelName) { toast('显示名、接口地址、模型名都要填'); return null; }
      var args = {
        modelId: em.id || null, model_id: em.id || null,
        displayName: v.displayName, display_name: v.displayName,
        baseUrl: v.baseUrl, base_url: v.baseUrl,
        modelName: v.modelName, model_name: v.modelName,
        description: v.description || '',
        apiKey: v.apiKey || null, api_key: v.apiKey || null,
        enabled: !!v.enabled,
        temperature: v.temperature === '' ? null : Number(v.temperature),
        maxInputTokens: Number(v.maxInputTokens) || 32768, max_input_tokens: Number(v.maxInputTokens) || 32768,
        reservedOutputTokens: Number(v.reservedOutputTokens) || 2048, reserved_output_tokens: Number(v.reservedOutputTokens) || 2048,
        maxTokensParam: em.max_tokens_param || 'max_tokens', max_tokens_param: em.max_tokens_param || 'max_tokens',
        timeoutSeconds: Number(v.timeoutSeconds) || 90, timeout_seconds: Number(v.timeoutSeconds) || 90,
        globalConcurrency: em.global_concurrency || 2, global_concurrency: em.global_concurrency || 2,
        hourlyLimit: em.hourly_limit || 60, hourly_limit: em.hourly_limit || 60,
        dailyLimit: em.daily_limit || 500, daily_limit: em.daily_limit || 500,
        dailyTokenBudget: Number(v.dailyTokenBudget) || 0, daily_token_budget: Number(v.dailyTokenBudget) || 0
      };
      return confirmSensitive('saveexternalmodel', '确认保存外部模型',
        '保存「' + v.displayName + '」的配置？API Key 将加密存到服务器，不回显。改接口/模型/Key 会取消在途调用并在已开启房间发告知。',
        'saveexternalmodel', args);
    });
  }
  function bindExtAdmin() {
    if (!isAdmin()) return;
    if (S.extAdmin === null) loadExtAdmin().then(function () { if (S.view === 'project') renderProject(); })
      .catch(function (e) { S.extAdmin = []; toast(isUnknownAction(e) ? '薄壳需更新后才能配置外部模型' : errText(e)); if (S.view === 'project') renderProject(); });
    var add = root.querySelector('#gc-ext-add');
    if (add) add.onclick = function () {
      extModelForm(null).then(function (r) {
        if (!r || r.cancelled) return;
        toast('外部模型已保存'); S.extAdmin = null;
        return loadExtAdmin().then(function () { return backgroundRefresh(); }).then(renderProject);
      }).catch(function (e) { toast(errText(e)); });
    };
    root.querySelectorAll('[data-ext-edit]').forEach(function (b) {
      b.onclick = function () {
        var em = (S.extAdmin || []).filter(function (x) { return x.id === b.getAttribute('data-ext-edit'); })[0];
        extModelForm(em).then(function (r) {
          if (!r || r.cancelled) return;
          toast('外部模型已保存'); S.extAdmin = null;
          return loadExtAdmin().then(function () { return backgroundRefresh(); }).then(renderProject);
        }).catch(function (e) { toast(errText(e)); });
      };
    });
    root.querySelectorAll('[data-ext-del]').forEach(function (b) {
      b.onclick = function () {
        var em = (S.extAdmin || []).filter(function (x) { return x.id === b.getAttribute('data-ext-del'); })[0] || {};
        confirmSensitive('deleteexternalmodel', '确认删除外部模型',
          '删除「' + (em.display_name || '') + '」？Key 与配置立即销毁，历史消息保留。',
          'deleteexternalmodel', { modelId: em.id, model_id: em.id })
          .then(function (r) {
            if (r && r.cancelled) return;
            toast('已删除'); S.extAdmin = null;
            return loadExtAdmin().then(function () { return backgroundRefresh(); }).then(renderProject);
          }).catch(function (e) { toast(errText(e)); });
      };
    });
  }
  function renderProject() {
    S.view = 'project'; stopPoll();
    var auto = !!pick(S.status, ['autoReply', 'auto_reply'], false);
    var notify = !!pick(S.status, ['ownerMentionNotify', 'owner_mention_notify'], false);
    var server = pick(S.status, ['serverUrl', 'server_url', 'server', 'url'], '');
    var html = '<div class="gc-bar"><button class="gc-iconbtn" id="gc-back">‹</button><h1>项目设置</h1><span style="width:36px"></span></div><div class="gc-scroll">' +
      '<div class="gc-sec"><div class="gc-sec-t">成员（主人 + Muse 成对）</div>' + memberRows(true) +
      (isAdmin() ? '<button class="gc-btn block" id="gc-addmember">＋ 加成员</button>' : '') + '</div>' +
      '<div class="gc-sec"><div class="gc-row"><div class="gc-row-main"><div>我的 Muse 自动回复</div><div class="gc-sub">被 @ 时自动回讨论；执行类仍须我确认</div></div>' +
      '<button class="gc-switch' + (auto ? ' on' : '') + '" id="gc-auto" aria-label="自动回复开关"></button></div>' +
      '<div class="gc-row" id="gc-notify-link" style="cursor:pointer"><div class="gc-row-main"><div>提醒设置</div><div class="gc-sub">@提醒、自动回复汇报、每日摘要等开关</div></div><span style="color:#999;font-size:18px">›</span></div>' +
      '<div class="gc-row" id="gc-tasks-link" style="cursor:pointer"><div class="gc-row-main"><div>任务</div><div class="gc-sub">进行中的任务台账（只读）</div></div><span style="color:#999;font-size:18px">›</span></div></div>' +
      extAdminSection() +
      archiveSection() +
      '<div class="gc-sec"><div class="gc-sec-t">连接信息</div>' +
      '<div class="gc-row"><div class="gc-row-main"><div>' + (configured() ? '已连接' : '未连接') + '</div><div class="gc-sub">' + esc(server || '—') + '</div>' +
      '<div class="gc-sub">我的身份：' + esc(myId() || '—') + (isAdmin() ? '（管理员）' : '') + '</div>' +
      '<div class="gc-sub" id="gc-channel">当前通道：' + (directChannel() === 'direct' ? '直连' : '桥接') +
      (directChannel() === 'direct' ? '（凭通行证直连服务器，日常操作更快）' : '（经空间后端转发；直连不可用时自动回退，功能不缺）') + '</div></div></div>' +
      (configured() ? '<div class="gc-row"><div class="gc-row-main"><div>直连通行证</div>' +
        '<div class="gc-sub">怀疑通行证泄露时作废全部旧证，本机自动重新签发新证继续直连；这不是关闭直连。其他已打开的窗口会自动换新证。</div></div>' +
        '<button class="gc-btn ghost" id="gc-revoke-direct">作废并重签</button></div>' : '') +
      '<button class="gc-btn block ghost" id="gc-setconfig">' + (configured() ? '修改连接' : '填写连接信息') + '</button>' +
      (configured() ? '<button class="gc-btn block ghost" id="gc-clearconfig" style="color:#fa5151">清除连接</button>' : '') + '</div>' +
      '<div class="gc-ver">界面 v' + BUNDLE_VERSION + '</div></div>';
    root.innerHTML = html;
    root.querySelector('#gc-back').onclick = refreshHome;
    root.querySelector('#gc-auto').onclick = function () {
      var next = !pick(S.status, ['autoReply', 'auto_reply'], false);
      /* 乐观更新 + 本地薄壳状态/服务器按成员同步（复用 renameroom 通道，
         旧薄壳无需更新；唤醒脚本读服务器开关） */
      saveSetting('auto_reply', next, function (val) {
        S.status.autoReply = val;
        var btn = root.querySelector('#gc-auto');
        if (btn) btn.classList.toggle('on', val);
      }, function (val) {
        return Promise.all([
          call('setautoreply', { enabled: val, autoReply: val }).catch(function () {}),
          call('renameroom', { roomId: 'settings:auto_reply', room_id: 'settings:auto_reply', name: val ? '1' : '0' })
        ]);
      }, '自动回复');
    };
    root.querySelector('#gc-notify-link').onclick = renderNotify;
    root.querySelector('#gc-tasks-link').onclick = renderTasks;
    bindExtAdmin();
    var add = root.querySelector('#gc-addmember');
    if (add) add.onclick = function () {
      formSheet('加成员', '对方主人与 Muse 各生成一对密钥，把两把公钥发给你填在这里。私钥不要发给任何人。', [
        { key: 'displayName', label: '成员显示名', placeholder: '比如：小明' },
        { key: 'ownerName', label: '主人身份名', placeholder: '比如：小明' },
        { key: 'ownerPubkey', label: '主人公钥（base64）', multiline: true, rows: 2 },
        { key: 'museName', label: 'Muse 身份名', placeholder: '比如：小明的 Muse' },
        { key: 'musePubkey', label: 'Muse 公钥（base64）', multiline: true, rows: 2 }
      ], '下一步确认').then(function (v) {
        if (!v) return;
        if (!v.displayName || !v.ownerPubkey || !v.musePubkey) { toast('显示名和两把公钥都要填'); return; }
        confirmSensitive('addmember', '确认加成员', '把「' + v.displayName + '」加入群聊？加入后对方能看到全部房间与聊天记录。', 'addmember', v)
          .then(function (r) { if (r && r.cancelled) return; toast('成员已加入'); return loadMembers().then(renderProject); })
          .catch(function (e) { toast(errText(e)); });
      });
    };
    root.querySelectorAll('[data-remove]').forEach(function (b) {
      b.onclick = function () {
        var name = b.getAttribute('data-name');
        confirmSensitive('removemember', '确认移除成员', '移除「' + name + '」后，其主人与 Muse 的签名立即失效，不能再发消息。历史消息保留。', 'removemember', { memberId: b.getAttribute('data-remove'), member_id: b.getAttribute('data-remove') })
          .then(function (r) { if (r && r.cancelled) return; toast('已移除'); return loadMembers().then(renderProject); })
          .catch(function (e) { toast(errText(e)); });
      };
    });
    root.querySelectorAll('[data-revoke-sessions]').forEach(function (b) {
      b.onclick = function () {
        var name = b.getAttribute('data-name');
        /* 管理员按身份吊销（方案 §2.2②）：只作废该成员现有直连通行证
           （怀疑泄露时处置旧证），对方薄壳下次请求会自动重签新证继续
           直连——不是移除成员、也不是封禁；彻底断开请移除成员。 */
        confirmSensitive('revokeidentitysessions', '确认作废成员通行证',
          '作废「' + name + '」的全部直连通行证？旧证立即失效（怀疑泄露时用）；对方下次打开/请求时会自动重新签发新证继续直连，这不是移除成员，也不能封禁对方。要彻底断开请移除成员。',
          'revokeidentitysessions',
          { identityId: b.getAttribute('data-revoke-sessions'), identity_id: b.getAttribute('data-revoke-sessions') })
          .then(function (r) {
            if (r && r.cancelled) return;
            toast('已作废「' + name + '」的通行证，旧证失效');
          })
          .catch(function (e) { toast(isUnknownAction(e) ? '薄壳需更新后才能作废成员通行证' : errText(e)); });
      };
    });
    root.querySelectorAll('[data-transfer]').forEach(function (b) {
      b.onclick = function () {
        var name = b.getAttribute('data-name');
        confirmSensitive('transferadmin', '确认转让管理员', '把管理员转让给「' + name + '」？转让后你将失去建房、加人、改人设等管理员权限，对方成为唯一管理员。', 'transferadmin', { targetIdentityId: b.getAttribute('data-transfer'), target_identity_id: b.getAttribute('data-transfer'), confirm: true })
          .then(function (r) { if (r && r.cancelled) return; toast('管理员已转让'); return loadStatus().then(function () { return loadMembers(); }).then(renderProject); })
          .catch(function (e) { toast(errText(e)); });
      };
    });
    root.querySelectorAll('[data-rename]').forEach(function (b) {
      b.onclick = function () {
        var cur = b.getAttribute('data-name'), kind = b.getAttribute('data-kind');
        formSheet('改' + kind + '名字', '管理员可改主人与 Muse 的显示名，保存后成员列表、@列表和消息发送者名同步。房间里的人设昵称不受影响。',
          [{ key: 'name', label: kind + '显示名', value: cur }], '保存').then(function (v) {
          if (!v || !v.name) return;
          /* 复用现有 renameroom action 通道（旧薄壳无需更新）：
             roomId 传 identity:<id>，后端按改成员显示名处理。 */
          var target = 'identity:' + b.getAttribute('data-rename');
          call('renameroom', { roomId: target, room_id: target, name: v.name }).then(function () {
            toast('名字已保存');
            return loadMembers().then(renderProject);
          }).catch(function (e) { toast(errText(e)); });
        });
      };
    });
    root.querySelector('#gc-setconfig').onclick = function () {
      formSheet('连接信息', '私钥只保存在空间后端，不会回传到界面。提交后会弹出原生确认。', [
        { key: 'serverUrl', label: '服务器地址', value: server, placeholder: 'https://域名:端口' },
        { key: 'identityId', label: '我的主人 identity id', value: myId() || '' },
        { key: 'privateKey', label: '主人私钥（base64）', multiline: true, rows: 2, placeholder: configured() ? '不改私钥可留空' : '' }
      ], '下一步确认').then(function (v) {
        if (!v) return;
        confirmSensitive('setconfig', '确认保存连接', '保存连接信息到空间后端？私钥只存后端，不显示在界面上。', 'setconfig', v)
          .then(function (r) {
            if (r && r.cancelled) return;
            toast('连接已保存');
            resetDirect(); /* 换服务器/身份：旧证弃用，薄壳亦清缓存证 */
            return ensureDirectSession(true).then(renderProject);
          })
          .catch(function (e) { toast(errText(e)); });
      });
    };
    var clear = root.querySelector('#gc-clearconfig');
    if (clear) clear.onclick = function () {
      confirmSensitive('clearconfig', '确认清除连接', '清除后本空间将断开群聊，需要重新填写连接信息才能聊天。', 'clearconfig', {})
        .then(function (r) {
          if (r && r.cancelled) return;
          toast('连接已清除');
          resetDirect(); direct.disabled = true;
          return loadStatus().then(renderProject);
        })
        .catch(function (e) { toast(errText(e)); });
    };
    var revokeDirect = root.querySelector('#gc-revoke-direct');
    if (revokeDirect) revokeDirect.onclick = function () {
      /* 审查④文案写清：作废泄露证 + 本机重签 + 非关闭直连。 */
      confirmSensitive('revokedirectsession', '确认作废直连通行证并重签',
        '作废当前全部直连通行证（包括可能已泄露的旧证），本机随后自动重新签发新证继续直连；这不是关闭直连。其他已打开的窗口会在下次请求时自动换新证，不用手动处理。',
        'revokedirectsession', {})
        .then(function (r) {
          if (r && r.cancelled) return;
          resetDirect();
          return ensureDirectSession(true).then(function (ok) {
            toast(ok ? '通行证已作废并重签，当前直连' : '通行证已作废，当前走桥接');
            renderProject();
          });
        })
        .catch(function (e) { toast(isUnknownAction(e) ? '薄壳需更新后才能作废通行证' : errText(e)); });
    };
  }

  /* ---------- 房间聊天 ---------- */
  function openRoom(roomId) {
    S.roomId = roomId; S.replyTo = null; S.mentions = {}; S.newCount = 0; S.noOlder = false; S.selecting = false; S.selected = {};
    S.personas = S.personasByRoom[roomId] || [];
    var cached = (S.recent[roomId] || []).slice();
    S.messages = cached;
    renderRoomShell();
    if (cached.length) {
      /* recent 缓存秒显，后台只拉增量合并，不打断阅读。 */
      renderMessages(true);
      markRead();
    }
    applyViewport(); /* 每次进入房间渲染后无条件校正一次（幂等） */
    var lastCachedId = cached.length ? cached[cached.length - 1].id : 0;
    var jobs = [
      call('getpersonas', { roomId: roomId, room_id: roomId }).then(function (r) {
        var list = arr(r, ['personas']);
        var changed = JSON.stringify(list) !== JSON.stringify(S.personas);
        S.personas = list; S.personasByRoom[roomId] = list;
        if (S.view === 'room' && S.roomId === roomId) restoreDraftMentions();
        if (changed && S.view === 'room' && S.roomId === roomId && S.messages.length) renderMessages(false);
      }).catch(function () {}),
    ];
    if (!S.members.length) jobs.push(loadMembers().catch(function () {}));
    var msgJob = cached.length
      ? call('getmessages', { roomId: roomId, room_id: roomId, afterId: lastCachedId, after_id: lastCachedId, limit: 50 })
      : call('getmessages', { roomId: roomId, room_id: roomId, limit: 50 });
    jobs.push(msgJob.then(function (r) {
      if (S.view !== 'room' || S.roomId !== roomId) return;
      var incoming = arr(r, ['messages']);
      var known = {};
      S.messages.forEach(function (m) { known[m.id] = 1; });
      var fresh = incoming.filter(function (m) { return !known[m.id]; });
      if (!cached.length) S.messages = sortMsgs(incoming);
      else if (fresh.length) S.messages = sortMsgs(S.messages.concat(fresh));
      syncRecent(roomId);
      if (!cached.length || fresh.length) {
        var box = root.querySelector('.gc-msgs');
        var nearBottom = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 120;
        if (nearBottom) { renderMessages(true); markRead(); }
        else { S.newCount += fresh.length; renderMessages(false); }
      }
    }));
    Promise.all(jobs).then(function () {
      if (S.view !== 'room' || S.roomId !== roomId) return;
      startPoll('room:' + roomId, pollRoom);
    }).catch(function (e) {
      if (S.view === 'room' && S.roomId === roomId) {
        if (!cached.length) toast(errText(e));
        startPoll('room:' + roomId, pollRoom);
      }
    });
  }
  function sortMsgs(list) {
    var seen = {}, out = [];
    list.forEach(function (m) { if (!seen[m.id]) { seen[m.id] = 1; out.push(m); } });
    return out.sort(function (a, b) { return a.id - b.id; });
  }
  function markRead() {
    if (S.previews[S.roomId]) { S.previews[S.roomId].unread = 0; S.previews[S.roomId].mentioned = 0; }
    var rm = roomById(S.roomId); if (rm) rm.unread = 0;
    if (!S.messages.length) return;
    var last = S.messages[S.messages.length - 1].id;
    call('markread', { roomId: S.roomId, room_id: S.roomId, lastReadId: last, last_read_id: last }).catch(function () {});
  }
  function pollRoom() {
    if (S.view !== 'room') return Promise.resolve();
    var roomId = S.roomId;
    var last = S.messages.length ? S.messages[S.messages.length - 1].id : 0;
    return call('getmessages', { roomId: roomId, room_id: roomId, afterId: last, after_id: last, limit: 50 }).then(function (r) {
      if (S.view !== 'room') return;
      var fresh = arr(r, ['messages']).filter(function (m) { return m.id > last; });
      if (!fresh.length) return;
      var box = root.querySelector('.gc-msgs');
      var nearBottom = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 120;
      S.messages = sortMsgs(S.messages.concat(fresh));
      syncRecent(roomId);
      if (nearBottom) { renderMessages(true); markRead(); }
      else { S.newCount += fresh.length; renderMessages(false); }
    });
  }
  function restoreDraftMentions() {
    var ta = root.querySelector('#gc-text'); if (!ta || !S.roomId) return;
    var im = identityMap(), namesById = {};
    Object.keys(im).forEach(function (id) {
      namesById[id] = [im[id].name, personaNick(id)].filter(Boolean);
    });
    var valid = validDraftMentions(ta.value, draftMentions[S.roomId], namesById);
    Object.keys(valid).forEach(function (id) { S.mentions[id] = valid[id]; });
  }
  function renderRoomShell() {
    S.view = 'room'; stopPoll();
    var room = roomById(S.roomId) || { name: '房间' };
    root.innerHTML =
      '<div class="gc-bar"><button class="gc-iconbtn" id="gc-back">‹</button><h1>' + esc(room.name || '房间') + '</h1>' +
      '<button class="gc-iconbtn" id="gc-drawer" title="重要决定与任务" aria-label="重要决定与任务">📌</button>' +
      '<button class="gc-iconbtn" id="gc-roomset" title="房间设置">⋯</button></div>' +
      '<div class="gc-chatwrap"><div class="gc-msgs" id="gc-msgs">' +
      (S.messages.length ? '' : '<div class="gc-skel" style="width:55%;height:44px;margin:14px 0"></div><div class="gc-skel" style="width:42%;height:44px;margin:14px 0 14px auto"></div><div class="gc-skel" style="width:62%;height:44px;margin:14px 0"></div>') +
      '</div>' +
      '<button class="gc-newbtn" id="gc-newbtn" style="display:none"></button></div>' +
      '<div class="gc-selectbar" id="gc-selectbar" style="display:none"><span id="gc-selcount"></span>' +
      '<button class="gc-btn ghost" id="gc-selcancel">取消</button>' +
      '<button class="gc-btn danger" id="gc-seldel">删除</button></div>' +
      '<div class="gc-inputbar"><div id="gc-bars"></div><div class="gc-inputrow">' +
      '<button class="gc-iconbtn" id="gc-at" title="@某人" aria-label="@某人">@</button>' +
      '<textarea id="gc-text" rows="1" placeholder="发消息…"></textarea>' +
      '<button class="gc-iconbtn" id="gc-attach" title="附件" aria-label="附件">' +
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>' +
      '<button class="gc-btn gc-sendbtn" id="gc-send">发送</button></div>' +
      '<input type="file" id="gc-file" style="display:none" multiple accept="image/png,image/jpeg,image/gif,image/webp,image/heic,image/heif,.heic,.heif,.pdf,.txt,.md,.zip"></div>';
    var ta = root.querySelector('#gc-text');
    ta.value = draftText(S.roomId);
    restoreDraftMentions();
    autoGrow(ta);
    ta.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.isComposing) return;
      var coarse = !!(window.matchMedia && window.matchMedia('(pointer:coarse)').matches);
      var touch = navigator.maxTouchPoints > 0 && coarse;
      if (enterShouldSend(coarse, touch, e.shiftKey)) { e.preventDefault(); sendCurrent(); }
    });
    ta.addEventListener('input', function () {
      autoGrow(ta); saveDraft(S.roomId, ta.value, S.mentions);
      if (/(^|\s)@$/.test(ta.value.slice(0, ta.selectionStart))) openAtPicker(true);
    });
    root.querySelector('#gc-back').onclick = refreshHome;
    root.querySelector('#gc-roomset').onclick = renderRoomSettings;
    root.querySelector('#gc-drawer').onclick = openDrawer;
    /* 键盘修复（方案 §6）：发送/@/附件三按钮 pointerdown preventDefault 保焦
       （防 textarea 失焦→键盘收起→输入栏位移→click 落空），动作仍走 click
       （保留滑出取消与键盘/辅助技术路径、防双发）。 */
    ['#gc-at', '#gc-send', '#gc-attach'].forEach(function (sel) {
      root.querySelector(sel).addEventListener('pointerdown', function (e) { e.preventDefault(); });
    });
    root.querySelector('#gc-at').onclick = function () { openAtPicker(false); };
    root.querySelector('#gc-send').onclick = sendCurrent;
    var fileInput = root.querySelector('#gc-file');
    root.querySelector('#gc-attach').onclick = function () { fileInput.click(); };
    fileInput.onchange = function () {
      var files = Array.prototype.slice.call(fileInput.files || []);
      fileInput.value = '';
      if (files.length) addFiles(files, S.roomId);
      var t = root.querySelector('#gc-text'); if (t) t.focus(); /* 返回后焦点回输入框 */
    };
    root.querySelector('#gc-newbtn').onclick = function () { S.newCount = 0; renderMessages(true); markRead(); };
    root.querySelector('#gc-selcancel').onclick = function () { exitSelect(); };
    root.querySelector('#gc-seldel').onclick = function () {
      var ids = Object.keys(S.selected).map(Number);
      if (!ids.length) { toast('先勾选要删除的消息'); return; }
      confirmDeleteMessages(ids);
    };
    var box = root.querySelector('#gc-msgs');
    box.addEventListener('scroll', function () {
      if (box.scrollTop < 60) loadOlder();
      if (box.scrollHeight - box.scrollTop - box.clientHeight < 60 && S.newCount) { S.newCount = 0; updateNewBtn(); markRead(); }
    });
    refreshComposer();
  }
  function autoGrow(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 110) + 'px'; }
  function updateNewBtn() {
    var b = root.querySelector('#gc-newbtn'); if (!b) return;
    b.style.display = S.newCount ? '' : 'none';
    b.textContent = S.newCount + ' 条新消息 ↓';
  }
  function pendingItems(roomId) { return S.pendingByRoom[roomId] || []; }
  function itemPercent(item) {
    if (item.state === 'ready') return 100;
    var total = item.size || 0;
    return total ? Math.min(100, Math.floor((item.confirmedBytes || 0) / total * 100)) : 0;
  }
  function itemStateText(item) {
    if (item.state === 'ready') return '待发送 · ' + fmtSize(item.size);
    if (item.state === 'failed') return '上传失败';
    if (item.state === 'preparing') return '准备中…';
    return '上传中 ' + itemPercent(item) + '%';
  }
  /* 待发送缩略图条 + 发送状态条；只渲染当前房间，登记表按房间隔离。 */
  function renderBars() {
    var bars = root.querySelector('#gc-bars'); if (!bars) return;
    var roomId = S.roomId;
    var locked = !!S.sendingByRoom[roomId];
    var html = '';
    if (S.replyTo) html += '<div class="gc-replybar"><span>引用 ' + esc(displayName(S.replyTo.sender_id, S.replyTo.sender_display_name)) + '：' + esc(quoteText(S.replyTo.text || '[附件]')) + '</span>' +
      (locked ? '' : '<button class="gc-iconbtn" id="gc-unreply">✕</button>') + '</div>';
    var items = pendingItems(roomId);
    if (items.length) {
      html += '<div class="gc-pendingstrip">';
      items.forEach(function (item) {
        html += '<div class="gc-pendingitem' + (item.state === 'failed' ? ' failed' : '') + '" data-item="' + esc(item.itemId) + '">' +
          (item.previewUrl ? '<img data-pending-img="' + esc(item.itemId) + '" src="' + esc(item.previewUrl) + '" alt="' + esc(item.name) + '">'
            : '<span class="ic">' + (item.mime === 'application/pdf' ? '📕' : '📄') + '</span>') +
          '<div class="gc-pendingname">' + esc(item.name) + '</div>' +
          '<div class="gc-pendingstate">' + esc(itemStateText(item)) + '</div>' +
          (item.state === 'uploading' || item.state === 'preparing'
            ? '<div class="gc-pendingbar"><i style="width:' + itemPercent(item) + '%"></i></div>' : '') +
          (item.state === 'failed' && !locked
            ? '<button class="gc-pendingretry" data-retry-item="' + esc(item.itemId) + '">重试</button>' : '') +
          (locked ? '' : '<button class="gc-pendingdel" data-remove-item="' + esc(item.itemId) + '" aria-label="移除附件">✕</button>') +
          '</div>';
      });
      html += '</div>';
    }
    var st = S.sendingByRoom[roomId];
    if (st && st.phase === 'uncertain') {
      html += '<div class="gc-attachbar"><span>发送结果确认中，请勿重复发送</span>' +
        '<button class="gc-btn ghost" id="gc-reconcile"' + (st.reconciling ? ' disabled' : '') + '>确认结果</button></div>';
    } else if (st && st.phase === 'waiting') {
      html += '<div class="gc-attachbar"><span>附件上传中，完成后自动发送…</span></div>' +
        '<div class="gc-progress"><i style="width:' + snapshotPercent(st.snapshot) + '%"></i></div>';
    }
    bars.innerHTML = html;
    var u = bars.querySelector('#gc-unreply');
    if (u) u.onclick = function () { S.replyTo = null; renderBars(); };
    bars.querySelectorAll('[data-remove-item]').forEach(function (b) {
      b.onclick = function () { removePendingItem(roomId, b.getAttribute('data-remove-item')); };
    });
    bars.querySelectorAll('[data-retry-item]').forEach(function (b) {
      b.onclick = function () { retryPendingItem(roomId, b.getAttribute('data-retry-item')); };
    });
    bars.querySelectorAll('[data-pending-img]').forEach(function (img) {
      img.onclick = function () {
        var item = findPendingItem(roomId, img.getAttribute('data-pending-img'));
        if (item && item.previewUrl) showPreview(item.previewUrl);
      };
    });
    var rc = bars.querySelector('#gc-reconcile');
    if (rc) rc.onclick = function () { reconcileSend(roomId); };
  }
  function snapshotPercent(snapshot) {
    if (!snapshot || !snapshot.itemIds.length) return 100;
    var done = 0, total = 0;
    snapshot.itemIds.forEach(function (id) {
      var item = findPendingItem(snapshot.roomId, id);
      if (!item) return;
      total += item.size || 0;
      done += item.state === 'ready' ? (item.size || 0) : Math.min(item.confirmedBytes || 0, item.size || 0);
    });
    return total ? Math.min(100, Math.floor(done / total * 100)) : 100;
  }
  /* 发送锁定按房间隔离：只锁当前房间的输入区与待发送条（切房允许）。 */
  function applyComposerLock() {
    if (S.view !== 'room') return;
    var st = S.sendingByRoom[S.roomId];
    var ta = root.querySelector('#gc-text');
    var send = root.querySelector('#gc-send');
    var at = root.querySelector('#gc-at');
    var attach = root.querySelector('#gc-attach');
    var fileInput = root.querySelector('#gc-file');
    if (ta) ta.readOnly = !!st;
    if (at) at.disabled = !!st;
    if (attach) attach.disabled = !!st;
    if (fileInput) fileInput.disabled = !!st;
    if (send) {
      send.disabled = !!st;
      send.textContent = !st ? '发送'
        : st.phase === 'waiting' ? '等待上传 ' + snapshotPercent(st.snapshot) + '%'
        : st.phase === 'uncertain' ? '确认中' : '发送中…';
    }
  }
  function refreshComposer(roomId) {
    if (roomId && roomId !== S.roomId) return;
    renderBars(); applyComposerLock();
  }
  function msgById(id) { return S.messages.filter(function (m) { return m.id === id; })[0]; }
  function renderTextWithAt(m) {
    var text = esc(m.text || '');
    var im = identityMap();
    (m.mentions || []).forEach(function (id) {
      var names = [displayName(id), im[id] && im[id].name].filter(Boolean);
      names.forEach(function (n) {
        var pat = '@' + esc(n);
        text = text.split(pat).join('<span class="at' + (id === myId() ? ' me' : '') + '">' + pat + '</span>');
      });
    });
    return text;
  }
  var lastRenderIds = [], lastRenderSelecting = false, lastRenderRoom = null, lastRenderDay = null;
  function renderMessages(scrollBottom) {
    var box = root.querySelector('#gc-msgs'); if (!box) return;
    var prevH = box.scrollHeight, prevTop = box.scrollTop;
    /* 增量追加：同房间、非多选进出、新列表以旧 id 序列为前缀时只追加新节点；
       进/切房间、删除、多选进出、引用变化等走全量重建（调用方改 S.messages 后
       前缀不匹配自然全量）。 */
    var ids = S.messages.map(function (m) { return m.id; });
    /* 跨午夜后旧节点时间档位变化（HH:mm→MM-DD HH:mm），强制全量重建防滞留 */
    var todayStr = new Date().toDateString();
    var canAppend = lastRenderDay === todayStr && lastRenderRoom === S.roomId && lastRenderSelecting === S.selecting && lastRenderIds.length &&
      ids.length > lastRenderIds.length && lastRenderIds.every(function (id, i) { return ids[i] === id; }) &&
      box.querySelector('[data-mid="' + lastRenderIds[lastRenderIds.length - 1] + '"]');
    var renderList = canAppend ? S.messages.slice(lastRenderIds.length) : S.messages;
    var html = '', lastTime = 0;
    if (canAppend && lastRenderIds.length) {
      var prevMsg = msgById(lastRenderIds[lastRenderIds.length - 1]);
      if (prevMsg) lastTime = new Date(prevMsg.created_at || prevMsg.createdAt || 0).getTime() || 0;
    }
    if (!S.messages.length) html = '<div class="gc-empty">还没有消息，打个招呼吧</div>';
    renderList.forEach(function (m) {
      var t = new Date(m.created_at || m.createdAt || 0).getTime();
      if (t && t - lastTime > 5 * 60 * 1000) { html += '<div class="gc-time">' + esc(fmtTime(m.created_at || m.createdAt)) + '</div>'; lastTime = t; }
      var me = m.sender_id === myId() || m.senderId === myId();
      var senderId = m.sender_id || m.senderId;
      var ident = identityMap()[senderId] || {};
      var isMuse = ident.kind === 'muse' || m.sender_kind === 'muse';
      var isExt = ident.kind === 'external_model' || m.sender_kind === 'external_model';
      var isSys = m.sender_kind === 'system';
      var auto = m.auto_reply || m.autoReply || m.is_auto_reply;
      var name = displayName(senderId, m.sender_display_name || m.senderDisplayName);
      var msgTime = fmtMsgTime(m.created_at || m.createdAt);
      html += '<div class="gc-msg' + (me ? ' me' : '') + '" data-mid="' + m.id + '">' +
        (S.selecting ? '<div class="gc-check' + (S.selected[m.id] ? ' on' : '') + '" data-check="' + m.id + '">' + (S.selected[m.id] ? '✓' : '') + '</div>' : '') +
        '<div class="gc-ava ' + (isMuse ? 'muse' : 'owner') + '" data-ava="' + esc(senderId) + '" data-name="' + esc(name) + '">' + esc(String(name).slice(0, 1)) + '</div>' +
        '<div class="gc-bubblewrap"><div class="gc-sender">' + esc(name) +
        (msgTime ? '<span class="gc-msgtime">' + esc(msgTime) + '</span>' : '') +
        (isMuse ? '<span class="gc-tag">Muse</span>' : '') + (isExt ? '<span class="gc-tag">外部模型</span>' : '') + (isSys ? '<span class="gc-tag auto">系统</span>' : '') + (auto ? '<span class="gc-tag auto">自动回复</span>' : '') +
        (usageSnapshotText(m.usage) ? '<span class="gc-usage">· ' + esc(usageSnapshotText(m.usage)) + '</span>' : '') + '</div>' +
        '<div class="gc-bubble" data-bubble="' + m.id + '">';
      if (m.reply_to || m.replyTo) {
        var q = msgById(m.reply_to || m.replyTo);
        html += '<div class="gc-quote">' + (q ? esc(displayName(q.sender_id, q.sender_display_name) + '：' + quoteText(q.text || '[附件]')) : '引用消息') + '</div>';
      }
      attachmentsOf(m).forEach(function (att) {
        html += '<div class="gc-filebox" data-file="' + esc(att.fileId) + '"' +
          ' data-name="' + esc(att.name || '') + '" data-mime="' + esc(att.mime || '') +
          '" data-size="' + esc(att.size == null ? '' : att.size) + '">' + fileBoxPlaceholder(att) + '</div>';
      });
      if (m.text) html += '<span>' + renderTextWithAt(m) + '</span>';
      html += '</div></div></div>';
    });
    if (canAppend) box.insertAdjacentHTML('beforeend', html); else box.innerHTML = html;
    lastRenderIds = ids; lastRenderSelecting = S.selecting; lastRenderRoom = S.roomId; lastRenderDay = todayStr;
    box.querySelectorAll('[data-ava]').forEach(function (el) {
      if (!el.dataset.bound) { el.dataset.bound = 1; bindAvatarPress(el); }
    });
    if (S.selecting) box.querySelectorAll('[data-mid]').forEach(function (el) {
      el.onclick = function () {
        var id = +el.getAttribute('data-mid');
        if (S.selected[id]) delete S.selected[id]; else S.selected[id] = 1;
        renderMessages(false); updateSelectBar();
      };
    });
    box.querySelectorAll('[data-bubble]').forEach(function (el) { if (!el.dataset.bound) { el.dataset.bound = 1; bindLongPress(el, +el.getAttribute('data-bubble')); } });
    box.querySelectorAll('[data-file]').forEach(function (el) { if (!el.dataset.bound) { el.dataset.bound = 1; observeFileBox(el); } });
    if (scrollBottom) box.scrollTop = box.scrollHeight;
    else box.scrollTop = canAppend ? prevTop : prevTop + (box.scrollHeight - prevH);
    updateNewBtn();
  }
  /* 单次手势状态机：500ms 定时器与 contextmenu 共用 fireOnce，同一次长按
     只触发一次（安卓长按两条路径都会到，旧版双触发出双菜单）。
     fired 后武装一次性 click 捕获抑制，防抬手 click 误触气泡内图片预览/
     文件打开；抑制被吞或下一次 pointerdown 开始新事务时解除。 */
  var pressSeq = 0;
  function bindPress(el, onLong, onTap) {
    var cur = null; /* {id,fired,cancelled,down,upAfterFire,suppressArmed,timer,sx,sy} */
    function clearTimer(st) { if (st && st.timer) { clearTimeout(st.timer); st.timer = null; } }
    function fireOnce(st, e) {
      if (!st || st.fired || st.cancelled || S.selecting) return false;
      st.fired = true;
      clearTimer(st);
      st.suppressArmed = true;
      try { if (navigator.vibrate) navigator.vibrate(10); } catch (err) {}
      onLong(e);
      return true;
    }
    el.addEventListener('click', function (e) {
      if (cur && cur.suppressArmed) {
        cur.suppressArmed = false;
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      }
    }, true); /* 捕获阶段先于气泡内图片/文件 click 与头像 onTap */
    el.addEventListener('pointerdown', function (e) {
      clearTimer(cur); /* 新事务清除上一手势的武装与定时器 */
      if (S.selecting) { cur = null; return; }
      var st = cur = { id: ++pressSeq, fired: false, cancelled: false, down: true,
        upAfterFire: false, suppressArmed: false, timer: null, sx: e.clientX, sy: e.clientY };
      el.classList.add('gc-pressing');
      st.timer = setTimeout(function () { if (cur === st) fireOnce(st, e); }, 500);
    });
    el.addEventListener('pointermove', function (e) {
      if (cur && cur.down && !cur.fired && Math.hypot(e.clientX - cur.sx, e.clientY - cur.sy) > 10) {
        cur.cancelled = true; clearTimer(cur); el.classList.remove('gc-pressing');
      }
    });
    el.addEventListener('pointerup', function () {
      if (!cur) return;
      clearTimer(cur); cur.down = false;
      if (cur.fired) cur.upAfterFire = true;
      el.classList.remove('gc-pressing');
    });
    ['pointerleave', 'pointercancel'].forEach(function (ev) {
      el.addEventListener(ev, function () {
        if (!cur) return;
        clearTimer(cur); cur.down = false;
        if (!cur.fired) cur.cancelled = true;
        else cur.upAfterFire = true;
        el.classList.remove('gc-pressing');
      });
    });
    el.addEventListener('contextmenu', function (e) {
      e.preventDefault(); /* 已触发时也只阻止系统菜单，不再打开应用菜单 */
      if (S.selecting) return;
      /* 本次手势进行中（按下未抬）或刚由 contextmenu 触发且未抬手：复用同一
         状态，fireOnce 去重；桌面右键无先行计时/上一手势已结束：新建并立即触发。 */
      var st = (cur && (cur.down || (cur.fired && !cur.upAfterFire))) ? cur
        : (cur = { id: ++pressSeq, fired: false, cancelled: false, down: false,
            upAfterFire: false, suppressArmed: false, timer: null, sx: e.clientX, sy: e.clientY });
      fireOnce(st, e);
    });
    /* 菜单关闭后本次手势视为结束（无 pointerup 的右键环境也可再次打开） */
    el.addEventListener('gc-press-reset', function () {
      if (cur && !cur.down) { clearTimer(cur); cur = null; }
    });
    if (onTap) el.addEventListener('click', function () {
      /* 与捕获抑制共用同一手势的兜底：长按已触发且未抬手时不算点按；
         抬手后的 click 由捕获抑制吞掉，之后的新点按不受旧手势影响 */
      if (cur && cur.fired && !cur.upAfterFire) return;
      if (!S.selecting) onTap();
    });
  }
  function bindLongPress(el, mid) { bindPress(el, function (e) { openMsgMenu(mid, el, e); }); }
  function bindAvatarPress(el) {
    bindPress(el, function () { insertMention(el.getAttribute('data-ava'), el.getAttribute('data-name')); },
      function () { insertMention(el.getAttribute('data-ava'), el.getAttribute('data-name')); });
  }
  function showPreview(url) {
    var ov = document.createElement('div'); ov.className = 'gc-preview';
    ov.innerHTML = '<img src="' + url + '" alt="图片预览">';
    ov.onclick = function () { ov.remove(); };
    root.appendChild(ov);
  }
  function copyText(text) {
    function fallback() {
      var t = document.createElement('textarea');
      t.value = text; t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.appendChild(t); t.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) {}
      t.remove();
      toast(ok ? '已复制' : '复制失败，请长按手动复制');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('已复制'); }).catch(fallback);
    } else fallback();
  }
  function updateSelectBar() {
    var bar = root.querySelector('#gc-selectbar'); if (!bar) return;
    bar.style.display = S.selecting ? '' : 'none';
    var n = Object.keys(S.selected).length;
    var c = root.querySelector('#gc-selcount');
    if (c) c.textContent = '已选 ' + n + ' 条';
    var d = root.querySelector('#gc-seldel');
    if (d) d.textContent = '删除' + (n ? '（' + n + '）' : '');
  }
  function exitSelect() { S.selecting = false; S.selected = {}; updateSelectBar(); renderMessages(false); }
  /* 删除走两次确认：先 bundle 红色确认，再薄壳原生敏感确认（复用
     removemember 通道编码目标，旧薄壳无需更新；服务端仅管理员可删）。 */
  function confirmSheet(title, detail, okText, checkboxLabel) {
    return new Promise(function (resolve) {
      var sh = sheet('<h2>' + esc(title) + '</h2><p class="hint">' + esc(detail) + '</p>' +
        (checkboxLabel ? '<div class="gc-field"><label style="display:flex;gap:8px;align-items:center;font-size:15px">' +
          '<input type="checkbox" id="gc-confirm-check" style="width:20px;height:20px">' + esc(checkboxLabel) + '</label></div>' : '') +
        '<div style="display:flex;gap:10px;padding:12px 16px 0"><button class="gc-btn ghost" data-act="cancel" style="flex:1">取消</button>' +
        '<button class="gc-btn danger" data-act="ok" style="flex:2">' + esc(okText) + '</button></div>');
      sh.q('[data-act=cancel]').onclick = function () { sh.close(); resolve(checkboxLabel ? { ok: false, checked: false } : false); };
      sh.q('[data-act=ok]').onclick = function () {
        var c = sh.q('#gc-confirm-check');
        var checked = !!(c && c.checked);
        sh.close(); resolve(checkboxLabel ? { ok: true, checked: checked } : true);
      };
    });
  }
  function confirmDeleteMessages(ids) {
    if (!isAdmin() || !ids.length) return;
    confirmSheet('删除 ' + ids.length + ' 条消息？',
      '删除后所有成员都看不到这些消息，附件文件一并删除，不能恢复。',
      '继续删除', '同步删除各人本地归档（不勾则本地留底）').then(function (r) {
      if (!r.ok) return;
      var target = 'messages:' + S.roomId + ':' + ids.join(',') + (r.checked ? '|sync' : '');
      return confirmSensitive('deletemessages', '再次确认删除消息',
        '确定删除选中的 ' + ids.length + ' 条聊天记录？此操作不能恢复。'
        + (r.checked ? '各人本地归档中的这些记录也会同步删除。' : '各人本地归档保留不删。'),
        'removemember',
        { memberId: target, member_id: target })
        .then(function (r) {
          if (r && r.cancelled) return;
          var gone = {};
          ids.forEach(function (id) { gone[id] = 1; });
          S.messages = S.messages.filter(function (m) { return !gone[m.id]; });
          if (S.replyTo && gone[S.replyTo.id]) { S.replyTo = null; renderBars(); }
          S.selecting = false; S.selected = {}; updateSelectBar();
          syncRecent(S.roomId);
          if (!S.messages.length) S.recent[S.roomId] = [];
          renderMessages(false);
          toast('已删除 ' + ids.length + ' 条');
          return backgroundRefresh();
        });
    }).catch(function (e) { toast(errText(e)); });
  }
  var closeMsgMenu = null; /* 菜单单例：开新菜单先关旧的 */
  function openMsgMenu(mid, anchorEl) {
    if (closeMsgMenu) closeMsgMenu();
    var m = msgById(mid); if (!m) return;
    var name = displayName(m.sender_id, m.sender_display_name);
    var bg = document.createElement('div'); bg.className = 'gc-menubg';
    var menu = document.createElement('div'); menu.className = 'gc-msgmenu';
    menu.style.visibility = 'hidden';
    menu.innerHTML =
      (m.text ? '<button data-a="copy">复制</button>' : '') +
      '<button data-a="quote">引用回复</button>' +
      (m.text ? '<button data-a="decision">存为重要决定</button>' : '') +
      '<button data-a="at">@' + esc(name) + '</button>' +
      (isAdmin() ? '<button data-a="select">多选</button><button class="danger" data-a="delete">删除</button>' : '');
    root.appendChild(bg); root.appendChild(menu);
    /* 锚点统一气泡矩形：定时器/contextmenu/桌面右键位置一致，不用触点坐标 */
    var rect = anchorEl ? anchorEl.getBoundingClientRect() : { top: 0, bottom: 0, left: 0 };
    var anchor = { top: Math.max(rect.top, 0), bottom: Math.min(rect.bottom, window.innerHeight), left: rect.left };
    var pos = menuPos(anchor, { width: menu.offsetWidth || 150, height: menu.offsetHeight || 200 },
      { width: window.innerWidth, height: window.innerHeight });
    menu.style.top = pos.top + 'px'; menu.style.left = pos.left + 'px'; menu.style.visibility = '';
    var box = root.querySelector('.gc-msgs');
    function close() {
      if (closeMsgMenu === close) closeMsgMenu = null;
      bg.remove(); menu.remove();
      document.removeEventListener('keydown', onKey);
      if (box) box.removeEventListener('scroll', close);
      window.removeEventListener('resize', close);
      if (window.visualViewport) window.visualViewport.removeEventListener('resize', close);
      if (anchorEl) { try { anchorEl.dispatchEvent(new Event('gc-press-reset')); } catch (e) {} }
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    closeMsgMenu = close;
    document.addEventListener('keydown', onKey);
    bg.onclick = close;
    if (box) box.addEventListener('scroll', close);
    window.addEventListener('resize', close);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', close);
    menu.querySelectorAll('[data-a]').forEach(function (b) {
      b.onclick = function () {
        var a = b.getAttribute('data-a'); close();
        if (a === 'copy') copyText(m.text || '');
        else if (a === 'decision') saveMessageAsDecision(m);
        else if (a === 'quote') { S.replyTo = m; renderBars(); var ta = root.querySelector('#gc-text'); if (ta) ta.focus(); }
        else if (a === 'at') insertMention(m.sender_id, name);
        else if (a === 'delete') confirmDeleteMessages([mid]);
        else if (a === 'select') {
          S.selecting = true; S.selected = {}; S.selected[mid] = 1;
          updateSelectBar(); renderMessages(false);
        }
      };
    });
  }
  function insertMention(id, name) {
    if (!id || id === myId() || id === 'system') return;
    var ta = root.querySelector('#gc-text'); if (!ta) return;
    var existing = mentionAt(ta.value, name);
    var savedPos = ta.selectionStart;
    S.mentions[id] = name;
    ta.focus();
    if (savedPos != null) { try { ta.setSelectionRange(savedPos, savedPos); } catch (e) {} }
    if (existing >= 0) {
      var after = existing + name.length + 1;
      if (ta.value.charAt(after) === ' ') after++;
      try { ta.setSelectionRange(after, after); } catch (e) {}
      toast('已 @' + name);
      return;
    }
    var pos = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    var before = ta.value.slice(0, pos), afterText = ta.value.slice(pos);
    var ins = '@' + name + ' ';
    if (before && !/\s$/.test(before)) ins = ' ' + ins;
    if (afterText && !/^\s/.test(afterText)) ins += ' ';
    ta.value = before + ins + afterText;
    var cur = before.length + ins.length;
    try { ta.setSelectionRange(cur, cur); } catch (e) {}
    saveDraft(S.roomId, ta.value, S.mentions); autoGrow(ta);
  }
  function openAtPicker(fromTyping) {
    var im = identityMap();
    var owners = [], muses = [], exts = [];
    Object.keys(im).forEach(function (id) {
      if (id === myId()) return;
      if (im[id].kind === 'external_model') { if ((im[id].roomIds || []).indexOf(S.roomId) >= 0) exts.push(im[id]); }
      else if (im[id].kind === 'muse') muses.push(im[id]);
      else if (im[id].kind === 'owner') owners.push(im[id]);
    });
    function group(title, list) {
      if (!list.length) return '';
      var h = '<div class="gc-atgroup">' + title + '</div>';
      list.forEach(function (i) {
        var name = displayName(i.id, i.name);
        h += '<div class="gc-row" data-at="' + esc(i.id) + '" data-name="' + esc(name) + '" style="cursor:pointer"><div class="gc-ava ' + (i.kind === 'muse' ? 'muse' : 'owner') + '" style="width:38px;height:38px;font-size:15px">' + esc(String(name).slice(0, 1)) + '</div>' +
          '<div class="gc-row-main"><div>' + esc(name) + (i.kind === 'muse' ? '<span class="gc-tag">Muse</span>' : '') + (i.kind === 'external_model' ? '<span class="gc-tag">外部模型</span>' : '') + '</div>' +
          '<div class="gc-sub">' + (i.kind === 'external_model' ? '@ 时调用，只看文字' : '<span class="gc-dot' + (i.online ? ' on' : '') + '"></span>' + (i.online ? '在线' : '离线')) +
          (i.kind === 'muse' && usageRemainingText(i.usage) ? ' · 用量' + esc(usageRemainingText(i.usage)) : '') + '</div></div></div>';
      });
      return h;
    }
    var sh = sheet('<h2>@ 谁</h2>' + group('主人', owners) + group('Muse', muses) + group('外部模型', exts) + (!owners.length && !muses.length && !exts.length ? '<p class="hint">暂无可 @ 的成员</p>' : ''));
    sh.qa('[data-at]').forEach(function (el) {
      el.onclick = function () {
        sh.close();
        var ta = root.querySelector('#gc-text');
        if (fromTyping && ta) { /* 去掉刚打的 @，insertMention 会补上完整 @名字 */
          var pos = ta.selectionStart;
          if (ta.value[pos - 1] === '@') ta.value = ta.value.slice(0, pos - 1) + ta.value.slice(pos);
        }
        insertMention(el.getAttribute('data-at'), el.getAttribute('data-name'));
      };
    });
  }
  function loadOlder() {
    if (S.loadingOlder || S.noOlder || !S.messages.length) return;
    S.loadingOlder = true;
    var first = S.messages[0].id;
    call('getmessages', { roomId: S.roomId, room_id: S.roomId, beforeId: first, before_id: first, limit: 50 }).then(function (r) {
      S.loadingOlder = false;
      var older = arr(r, ['messages']).filter(function (m) { return m.id < first; });
      if (!older.length) { S.noOlder = true; return; }
      S.messages = sortMsgs(older.concat(S.messages));
      renderMessages(false);
    }).catch(function () { S.loadingOlder = false; S.noOlder = true; });
  }
  /* 文件：多附件按 position 保序混排；attachments 元素自带 name/mime/size，
     渲染免逐附件 meta 调用（只剩 getfile）。旧单附件消息合成单元素走同一
     路径，仅在元素缺 meta 时才补一次 getfilemeta。 */
  var fileCache = {}, fileCacheOrder = [];
  /* 直连下载的 objectURL 随缓存持有：缓存设上限（60 项 LRU 淘汰），
     淘汰/重试删除时 revokeObjectURL，避免长会话内存只涨不落。
     正在显示的图片若被淘汰，重新进入视口会重新拉取（loadFileBox）。 */
  function cacheFile(fileId, entry) {
    if (fileCache[fileId]) dropCachedFile(fileId);
    fileCache[fileId] = entry; fileCacheOrder.push(fileId);
    while (fileCacheOrder.length > 60) dropCachedFile(fileCacheOrder[0]);
  }
  function dropCachedFile(fileId) {
    var entry = fileCache[fileId];
    delete fileCache[fileId];
    fileCacheOrder = fileCacheOrder.filter(function (x) { return x !== fileId; });
    if (entry && entry.objectUrl && window.URL && URL.revokeObjectURL) {
      try { URL.revokeObjectURL(entry.dataUrl); } catch (e) {}
    }
  }
  function attachmentsOf(m) {
    if (m && Array.isArray(m.attachments) && m.attachments.length) {
      return m.attachments.map(function (a, i) {
        return { fileId: a.file_id || a.fileId, name: a.name || null, mime: a.mime || null,
          size: a.size == null ? null : a.size, position: a.position == null ? i : a.position };
      }).filter(function (a) { return a.fileId; })
        .sort(function (a, b) { return a.position - b.position; });
    }
    var fid = m && (m.file_id || m.fileId);
    return fid ? [{ fileId: fid, name: null, mime: null, size: null, position: 0 }] : [];
  }
  function fileBoxPlaceholder(att) {
    if (att.mime && att.mime.indexOf('image/') === 0)
      return '<div class="gc-imgph">图片加载中…</div>';
    if (att.name)
      return '<div class="gc-file"><span class="ic">' + (att.mime === 'application/pdf' ? '📕' : '📄') +
        '</span><span>' + esc(att.name) + '<br><small style="color:#888">' +
        (att.size == null ? '' : fmtSize(att.size) + ' · ') + '加载中…</small></span></div>';
    return '<div class="gc-file"><span class="ic">📎</span><span>附件加载中…</span></div>';
  }
  /* 缩略图懒加载：进入视口再拉 getfile，占位尺寸先行防布局跳动；
     无 IntersectionObserver 时直接加载。 */
  var fileObserver = null, fileObserved = [];
  function observeFileBox(el) {
    var att = { fileId: el.getAttribute('data-file'), name: el.getAttribute('data-name') || null,
      mime: el.getAttribute('data-mime') || null,
      size: el.getAttribute('data-size') === '' || el.getAttribute('data-size') == null ? null : +el.getAttribute('data-size') };
    el._att = att;
    el.onclick = function () { if (!el._loaded) loadFileBox(el, att); }; /* 占位点击也可触发加载 */
    if (fileCache[att.fileId]) { loadFileBox(el, att); return; }
    if (typeof IntersectionObserver === 'undefined') { loadFileBox(el, att); return; }
    if (!fileObserver) {
      fileObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting) {
            fileObserver.unobserve(en.target);
            fileObserved = fileObserved.filter(function (x) { return x !== en.target; });
            loadFileBox(en.target, en.target._att);
          }
        });
      }, { rootMargin: '200px' });
    }
    /* 全量重渲染后旧节点已断开，顺手清理观察列表防泄漏 */
    fileObserved = fileObserved.filter(function (x) {
      if (x.isConnected) return true;
      fileObserver.unobserve(x); return false;
    });
    fileObserved.push(el);
    fileObserver.observe(el);
  }
  function loadFileBox(el, att) {
    var fileId = att.fileId;
    if (el._loading) return;
    function show(meta, dataUrl) {
      el._loading = false; el._loaded = !!dataUrl;
      var mime = (meta && meta.mime) || att.mime || '';
      var name = (meta && meta.name) || att.name || '附件';
      var size = meta && meta.size != null ? meta.size : att.size;
      if (dataUrl && mime.indexOf('image/') === 0)
        el.innerHTML = '<img src="' + esc(dataUrl) + '" alt="' + esc(name) + '">';
      else if (!dataUrl)
        el.innerHTML = '<div class="gc-file"><span class="ic">⚠️</span><span>' + esc(name) +
          ' 加载失败<br><button class="gc-fileretry" data-file-retry="' + esc(fileId) + '">重试</button></span></div>';
      else
        el.innerHTML = '<div class="gc-file"><span class="ic">' + (mime === 'application/pdf' ? '📕' : '📄') +
          '</span><span>' + esc(name) + '<br><small style="color:#888">' + fmtSize(size) + ' · 点开查看</small></span></div>';
      el.onclick = function () {
        if (dataUrl && mime.indexOf('image/') === 0) showPreview(dataUrl);
        else if (dataUrl) { var w = window.open(dataUrl, '_blank'); if (!w) toast('无法打开附件'); }
        else { /* 单项失败只重拉该项，不影响同消息其他附件 */
          dropCachedFile(fileId);
          el.innerHTML = fileBoxPlaceholder(att);
          loadFileBox(el, att);
        }
      };
    }
    if (fileCache[fileId]) { show(fileCache[fileId].meta, fileCache[fileId].dataUrl); return; }
    var needMeta = !att.name || !att.mime;
    el._loading = true;
    Promise.all([
      needMeta ? call('getfilemeta', { fileId: fileId, file_id: fileId }).catch(function () { return {}; })
               : Promise.resolve({ name: att.name, mime: att.mime, size: att.size }),
      call('getfile', { fileId: fileId, file_id: fileId }).catch(function () { return {}; })
    ]).then(function (res) {
      var meta = res[0] || {}, f = res[1] || {};
      var dataUrl = f.dataUrl || f.data_url || (f.base64 ? 'data:' + (meta.mime || f.mime || 'application/octet-stream') + ';base64,' + f.base64 : null) || f.url || null;
      if (!meta.name && f.name) meta = f;
      if (dataUrl) cacheFile(fileId, { meta: meta, dataUrl: dataUrl, objectUrl: !!f._objectUrl }); /* 失败不缓存，可重试 */
      if (document.body.contains(el)) show(meta, dataUrl);
    });
  }
  function sha256Hex(buf) {
    if (window.crypto && crypto.subtle && crypto.subtle.digest) {
      return crypto.subtle.digest('SHA-256', buf).then(function (h) {
        return Array.prototype.map.call(new Uint8Array(h), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
      }).catch(function () { return sha256Pure(buf); });
    }
    return Promise.resolve(sha256Pure(buf));
  }
  function isAnimatedWebP(buf) {
    var b = new Uint8Array(buf.slice(0, 4096)), t = '';
    for (var i = 0; i < b.length; i++) t += String.fromCharCode(b[i]);
    return t.indexOf('ANIM') >= 0;
  }
  function hasAlpha(ctx, w, h) {
    try { return hasAlphaData(ctx.getImageData(0, 0, w, h).data); } catch (e) {}
    return false;
  }
  /* 预览零拷贝：objectURL 替代 FileReader dataURL。revoke 生命周期：
     移除该项、发送成功（或已落库）、压缩 blob 替换旧 blob 时 revoke；
     跨房间保留期间不 revoke。 */
  function makePreviewUrl(blob) {
    try {
      if (window.URL && URL.createObjectURL) return URL.createObjectURL(blob);
    } catch (e) {}
    return null;
  }
  function revokePreviewUrl(url) {
    if (!url) return;
    try { if (window.URL && URL.revokeObjectURL) URL.revokeObjectURL(url); } catch (e) {}
  }
  /* 选图→预览/压缩：返回 {blob,name,mime,previewUrl,buf}；失败回退原图。
     压缩策略维持 v13 定版。最终 blob 为原图时复用已读的 arrayBuffer
     （buf），避免二次全量读取；压缩 blob 的 buf 为 null，由上传管线读
     一次并只哈希一次。existingPreview 为登记时已建的原图 objectURL：
     用原图时直接复用，压缩替换时新建并由调用方 revoke 旧的。 */
  function prepareImage(file, mime, existingPreview) {
    if (mime.indexOf('image/') !== 0) {
      return Promise.resolve({ blob: file, name: file.name, mime: mime, previewUrl: null, buf: null });
    }
    /* 先读一次 arrayBuffer（哈希/直传复用，不重复读），尺寸头判定：
       skip-decode 小图不完整解码；reject 超长边动图不转码不放行；
       头未知/截断回落完整解码判定。EXIF 方向已在头解析里换算宽高
       （长边判定不受方向影响）。 */
    return file.arrayBuffer().then(function (buf) {
      var original = function () {
        return { blob: file, name: file.name, mime: mime,
          previewUrl: existingPreview || makePreviewUrl(file), buf: buf };
      };
      var header = parseImageHeader(buf, mime);
      if (header && mime === 'image/webp' && !header.animated && isAnimatedWebP(buf))
        header.animated = true;
      var decision = imageHeaderDecision(mime, file.size, header);
      if (decision.action === 'skip-decode') return original();
      if (decision.action === 'reject') {
        var re = new Error('图片尺寸过大（长边超过 2560），动图不转码，请缩小后重发');
        re.isReject = true; throw re;
      }
      if (!window.createImageBitmap) return original(); /* 无解码能力：维持原图回退 */
      var animated = !!(header && header.animated) ||
        (mime === 'image/webp' && isAnimatedWebP(buf));
      return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return createImageBitmap(file); })
        .then(function (bmp) {
          var plan = decision.plan ||
            compressionPlan(mime, file.size, bmp.width, bmp.height, animated, false);
          /* 头未知回落解码后同样执行长边上限：动图/GIF 超限拒绝，
             PNG 小体积超大尺寸缩尺寸，不放行解码炸弹。 */
          if (!header && Math.max(bmp.width, bmp.height) > 2560) {
            if (animated || mime === 'image/gif') {
              var re2 = new Error('图片尺寸过大（长边超过 2560），动图不转码，请缩小后重发');
              re2.isReject = true; throw re2;
            }
            if (plan.action === 'none') plan = { action: 'resize-png', maxLong: 2560 };
          }
          if (plan.action === 'none' || (plan.action === 'resize-png' && Math.max(bmp.width, bmp.height) <= plan.maxLong)) {
            /* 长边已达标的 PNG 重编码只会变大，直接原图 */
            return original();
          }
          var scale = Math.min(1, plan.maxLong / Math.max(bmp.width, bmp.height));
          var w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
          var canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
          var ctx = canvas.getContext('2d');
          ctx.drawImage(bmp, 0, 0, w, h);
          if (plan.action === 'jpeg' && hasAlpha(ctx, w, h)) plan = { action: 'resize-png', maxLong: 2560 };
          var outMime = plan.action === 'jpeg' ? 'image/jpeg' : 'image/png';
          var toBlob = function (q) {
            return new Promise(function (res) { canvas.toBlob(res, outMime, q); });
          };
          var attempt = function (q) {
            return toBlob(q).then(function (blob) {
              if (!blob) throw new Error('压缩失败');
              if (plan.action === 'jpeg' && blob.size > plan.targetBytes && q > plan.minQuality) {
                return attempt(Math.max(plan.minQuality, q - 0.05));
              }
              return blob;
            });
          };
          return attempt(plan.quality || 0.85).then(function (blob) {
            if (chooseCompressed(file.size, blob.size) === 'original') {
              /* 头判超大尺寸时压缩结果再大也须用压缩版（尺寸已达标），
                 不能回原图放行解码炸弹；其余维持不比原图大才用。 */
              if (Math.max(bmp.width, bmp.height) <= 2560) return original();
            }
            var name = file.name.replace(/\.[^.]+$/, '') + (outMime === 'image/jpeg' ? '.jpg' : '.png');
            toast('图片已压缩到 ' + fmtSize(blob.size) + '（原 ' + fmtSize(file.size) + '）');
            return { blob: blob, name: name, mime: outMime, previewUrl: makePreviewUrl(blob), buf: null };
          });
        });
    }).catch(function (e) {
      if (e && e.isReject) { toast(e.message); throw e; }
      toast('图片压缩失败，已按原图发送');
      return { blob: file, name: file.name, mime: mime,
        previewUrl: existingPreview || makePreviewUrl(file), buf: null };
    });
  }
  function sleepMs(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function callWithTimeout(action, args, timeoutMs) {
    var timer = null;
    var timeout = new Promise(function (_, rej) {
      timer = setTimeout(function () {
        var e = new Error('超时'); e.isTimeout = true; rej(e);
      }, timeoutMs);
    });
    return Promise.race([call(action, args), timeout]).then(
      function (v) { clearTimeout(timer); return v; },
      function (e) { clearTimeout(timer); throw e; });
  }
  function is429(e) {
    if (!e) return false;
    if (e.status === 429 || e.code === 429 || e.statusCode === 429) return true;
    return /\b429\b|too many requests|rate.?limit/i.test(errText(e));
  }
  function retryAfterMs(e) {
    var v = null;
    if (e) {
      if (e.retryAfter != null) v = e.retryAfter;
      else if (e.retry_after != null) v = e.retry_after;
      else if (e.retryAfterMs != null) return Math.min(60000, Math.max(0, +e.retryAfterMs || 0));
      else if (e.headers && (e.headers['retry-after'] != null || e.headers['Retry-After'] != null))
        v = e.headers['retry-after'] != null ? e.headers['retry-after'] : e.headers['Retry-After'];
    }
    if (v == null) return null;
    var n = +v;
    if (isFinite(n)) return Math.min(60000, Math.max(0, n * 1000)); /* Retry-After 秒 */
    var t = Date.parse(v);
    return isFinite(t) ? Math.min(60000, Math.max(0, t - Date.now())) : null;
  }
  /* 通用重试：429 按 Retry-After 退避且不计失败次数；其余失败指数退避+抖动。
     超时不取消在途调用（靠服务端同 idx 幂等兜底）。 */
  async function callWithRetry(action, args, stage, timeoutMs) {
    var failures = 0, waits429 = 0;
    for (;;) {
      try {
        return await callWithTimeout(action, args, timeoutMs || UP.callTimeoutMs);
      } catch (e) {
        if (is429(e) && waits429 < 30) {
          var wait = retryAfterMs(e);
          if (wait == null) wait = 1000 * Math.pow(2, Math.min(waits429, 4)) + Math.random() * 500;
          waits429++;
          await sleepMs(wait);
          continue;
        }
        if (failures >= UP.retryDelays.length)
          throw new Error(stage + '失败：' + errText(e));
        await sleepMs(UP.retryDelays[failures] + Math.random() * 500);
        failures++;
      }
    }
  }
  function bufToB64(buf) {
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  /* ---------- 待发送登记表（房间 + 项 id） ---------- */
  function findPendingItem(roomId, itemId) {
    return pendingItems(roomId).filter(function (i) { return i.itemId === itemId; })[0] || null;
  }
  function isRegistered(item) { return findPendingItem(item.roomId, item.itemId) === item; }
  function notifyItem(item) {
    var ls = item._listeners || []; item._listeners = [];
    ls.forEach(function (fn) { fn(); });
  }
  function waitAnyItemChange(items) {
    return new Promise(function (resolve) {
      var done = false;
      function fn() {
        if (done) return; done = true;
        items.forEach(function (i) {
          i._listeners = (i._listeners || []).filter(function (x) { return x !== fn; });
        });
        resolve();
      }
      items.forEach(function (i) { (i._listeners = i._listeners || []).push(fn); });
      setTimeout(fn, 2000); /* 兜底轮询，防漏通知卡死等待 */
    });
  }
  var ACCEPT_MIMES = { 'image/png': 1, 'image/jpeg': 1, 'image/gif': 1, 'image/webp': 1,
    'application/pdf': 1, 'text/plain': 1, 'text/markdown': 1, 'application/zip': 1 };
  var ACCEPT_EXTS = { png: 1, jpg: 1, jpeg: 1, gif: 1, webp: 1, pdf: 1, txt: 1, md: 1, zip: 1 };
  function validateFile(file) {
    var mime = mimeFromName(file.name, file.type);
    var ext = String(file.name || '').split('.').pop().toLowerCase();
    if (/heic|heif/i.test(mime) || ext === 'heic' || ext === 'heif')
      return { mime: mime, reason: '暂不支持 HEIC 图片，请转成 JPG/PNG 后再发' };
    if (!file.size) return { mime: mime, reason: '是空文件' };
    if (file.size > 20 * 1024 * 1024) return { mime: mime, reason: '超过 20 MB' };
    if (!ACCEPT_MIMES[mime] && !ACCEPT_EXTS[ext]) return { mime: mime, reason: '类型不支持' };
    return { mime: mime, reason: null };
  }
  /* 多选加入：逐项校验、无效跳过不占名额并逐项提示原因；有效项按选择
     顺序填入，与已有待发送合计最多 9 个，超出的不加入并提示。 */
  function addFiles(files, roomId) {
    if (S.sendingByRoom[roomId]) { toast('正在发送，等发完再加附件'); return; }
    var invalid = [], valid = [];
    files.forEach(function (file) {
      var v = validateFile(file);
      if (v.reason) invalid.push(file.name + '：' + v.reason);
      else valid.push({ file: file, mime: v.mime });
    });
    if (invalid.length) toast('已跳过 ' + invalid.join('；'));
    var room = S.pendingByRoom[roomId] || (S.pendingByRoom[roomId] = []);
    var capacity = Math.max(0, UP.maxPending - room.length);
    var toAdd = valid.slice(0, capacity);
    if (valid.length > capacity)
      toast('一次最多 ' + UP.maxPending + ' 个，已加入前 ' + toAdd.length + ' 个，其余未加入');
    toAdd.forEach(function (entry) {
      var item = {
        itemId: uid(), roomId: roomId, fileId: null,
        name: entry.file.name, mime: entry.mime, size: entry.file.size,
        kind: entry.mime.indexOf('image/') === 0 ? 'image' : 'file',
        state: 'preparing', confirmedBytes: 0, error: null,
        previewUrl: entry.mime.indexOf('image/') === 0 ? makePreviewUrl(entry.file) : null,
        file: entry.file, blob: null, buf: null, sha256: null, chunkSize: 524288,
        cancelled: false, _everConfirmed: {}, _listeners: []
      };
      room.push(item);
      enqueueUpload(item);
    });
    refreshComposer(roomId);
  }
  /* 移除即取消调度：未发分片不再发，在飞分片迟到完成不复活（回调查登记表）；
     previewUrl 随移除 revoke；已 init 的服务端文件留待孤儿 TTL 清理。 */
  function removePendingItem(roomId, itemId, opts) {
    opts = opts || {};
    var st = S.sendingByRoom[roomId];
    if (st && !opts.force && st.snapshot.itemIds.indexOf(itemId) >= 0) return false;
    var room = pendingItems(roomId);
    var idx = -1;
    room.forEach(function (i, n) { if (i.itemId === itemId) idx = n; });
    if (idx < 0) return false;
    var item = room[idx];
    room.splice(idx, 1);
    if (!room.length) delete S.pendingByRoom[roomId];
    item.cancelled = true;
    if (item._xhr) { try { item._xhr.abort(); } catch (e) {} item._xhr = null; }
    revokePreviewUrl(item.previewUrl); item.previewUrl = null;
    notifyItem(item);
    refreshComposer(roomId);
    if (!opts.silent) toast('已移除附件');
    return true;
  }
  function retryPendingItem(roomId, itemId) {
    var item = findPendingItem(roomId, itemId);
    if (!item || item.state !== 'failed' || S.sendingByRoom[roomId]) return;
    item.state = item.blob ? 'uploading' : 'preparing';
    item.error = null;
    item._resumeCheck = !!item.fileId; /* 以原 fileId 查已收分片补缺片 */
    refreshComposer(roomId);
    enqueueUpload(item);
  }

  /* ---------- 上传调度：文件并发 2 / 单文件分片并发 3 / 总在飞 ≤4 ---------- */
  var uploadQueue = [], activeUploadFiles = 0, chunkInFlight = 0, chunkSlotWaiters = [];
  function enqueueUpload(item) {
    if (item._queued || item._running) return;
    item._queued = true;
    uploadQueue.push(item);
    pumpUploads();
  }
  function pumpUploads() {
    while (activeUploadFiles < UP.fileConcurrency && uploadQueue.length) {
      var item = uploadQueue.shift();
      item._queued = false;
      if (!isRegistered(item)) continue; /* 已移除：跳过不复活 */
      activeUploadFiles++;
      item._running = true;
      var done = function () {
        item._running = false;
        activeUploadFiles--;
        pumpUploads();
      };
      runItemUpload(item).then(done, done);
    }
  }
  function acquireChunkSlot() {
    if (chunkInFlight < UP.maxInFlight) { chunkInFlight++; return Promise.resolve(); }
    return new Promise(function (resolve) { chunkSlotWaiters.push(resolve); });
  }
  function releaseChunkSlot() {
    var next = chunkSlotWaiters.shift();
    if (next) next(); /* 槽位直接转交，在飞计数不变 */
    else chunkInFlight--;
  }
  function chunkCount(item) { return Math.max(1, Math.ceil((item.size || 0) / item.chunkSize)); }
  function chunkLen(item, idx) {
    return Math.max(0, Math.min(item.chunkSize, (item.size || 0) - idx * item.chunkSize));
  }
  function allChunkIdx(item) {
    var out = [];
    for (var i = 0; i < chunkCount(item); i++) out.push(i);
    return out;
  }
  /* 进度按唯一已确认字节聚合：每片只计一次，重试/恢复不重复计数，单调不回退。 */
  function markChunkConfirmed(item, idx) {
    if (!item._everConfirmed[idx]) {
      item._everConfirmed[idx] = 1;
      /* 分片确认字节单独记账：整传 XHR 进度与分片确认不叠加双计数，
         显示值取两者较大者（整传阶段 confirmedBytes 为 XHR 进度，
         回退分片时在 runItemUpload 按分片确认重算）。 */
      item._chunkConfirmedBytes = Math.min(item.size || 0,
        (item._chunkConfirmedBytes || 0) + chunkLen(item, idx));
      item.confirmedBytes = Math.max(item.confirmedBytes || 0, item._chunkConfirmedBytes);
    }
  }
  function refreshComposerThrottled(item) {
    var now = Date.now();
    if (item._lastRender && now - item._lastRender < 150) return;
    item._lastRender = now;
    refreshComposer(item.roomId);
  }
  async function uploadChunks(item, missing) {
    var queue = missing.slice(), failure = null;
    async function worker() {
      while (queue.length && !failure && isRegistered(item)) {
        var idx = queue.shift();
        await acquireChunkSlot();
        try {
          if (failure || !isRegistered(item)) return;
          var slice = item.buf.slice(idx * item.chunkSize,
            Math.min((idx + 1) * item.chunkSize, item.size));
          /* 直连二进制整片（_rawBytes 不进 bridge 参数）；bridge 回退时
             bridgeCall 才编码 dataBase64 单份大字段（去双份键）。 */
          await callWithRetry('uploadchunk',
            { fileId: item.fileId, file_id: item.fileId, index: idx, idx: idx, _rawBytes: slice },
            '上传第 ' + (idx + 1) + '/' + chunkCount(item) + ' 片', UP.chunkTimeoutMs);
          if (isRegistered(item)) {
            markChunkConfirmed(item, idx);
            notifyItem(item);
            refreshComposerThrottled(item);
          }
        } catch (e) {
          if (!failure) failure = e;
        } finally {
          releaseChunkSlot();
        }
      }
    }
    var workers = [];
    var n = Math.min(UP.chunkConcurrency, missing.length);
    for (var i = 0; i < n; i++) workers.push(worker());
    await Promise.all(workers);
    if (failure) throw failure;
  }
  /* 恢复：经 getfilemeta 取 received_chunks 只补缺片；status=complete 直接
     ready；恢复字段缺失（旧薄壳/旧后端）或查询失败时降级为整文件重传该项，
     不报错卡死。返回 null 表示已完成。 */
  async function resumeMissingChunks(item) {
    var meta = null;
    try {
      meta = await callWithTimeout('getfilemeta',
        { fileId: item.fileId, file_id: item.fileId }, UP.callTimeoutMs);
    } catch (e) { meta = null; }
    if (meta && meta.status === 'complete') return null;
    if (meta && Array.isArray(meta.received_chunks)) {
      var cs = meta.chunk_size || meta.chunkSize;
      if (cs && cs !== item.chunkSize) {
        item.chunkSize = cs;
        item._everConfirmed = {}; item.confirmedBytes = 0; item._chunkConfirmedBytes = 0;
      }
      var received = {};
      meta.received_chunks.forEach(function (idx) {
        received[idx] = 1;
        markChunkConfirmed(item, idx);
      });
      return allChunkIdx(item).filter(function (idx) { return !received[idx]; });
    }
    return allChunkIdx(item);
  }
  function markItemReady(item) {
    item.state = 'ready';
    item.confirmedBytes = item.size || 0;
    item.error = null;
    notifyItem(item);
    refreshComposer(item.roomId);
    var items = pendingItems(item.roomId);
    if (!S.sendingByRoom[item.roomId] && items.length &&
        items.every(function (i) { return i.state === 'ready'; }))
      toast('附件已上传，点发送发出');
  }
  /* 整传直连（≤4MB）：XHR POST /files/direct，upload.onprogress 真实
     字节进度（单调不回退，重试不倒退）。失败重试一次→分片直连→
     bridge（分片阶段每步经 call() 直连、失败自动 bridge 同 fileId
     续传，见 runItemUpload）。401 force 重取、429 退避不计失败次数；
     确定性 4xx（422 校验等）不回退掩盖、直接失败。 */
  var DIRECT_WHOLE_MAX = 4 * 1048576;
  function xhrDirectOnce(item, tokenUsed) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      item._xhr = xhr;
      xhr.open('POST', direct.serverUrl + '/files/direct', true);
      xhr.setRequestHeader('Authorization', 'Bearer ' + tokenUsed);
      xhr.setRequestHeader('x-file-name', encodeURIComponent(item.name));
      xhr.setRequestHeader('x-file-mime', item.mime);
      xhr.setRequestHeader('x-file-sha256', item.sha256);
      xhr.timeout = 90000;
      if (xhr.upload) xhr.upload.onprogress = function (e) {
        if (!e.lengthComputable || !isRegistered(item)) return;
        var done = Math.min(item.size || 0, e.loaded);
        if (done > (item.confirmedBytes || 0)) {
          item.confirmedBytes = done;
          notifyItem(item); refreshComposerThrottled(item);
        }
      };
      xhr.onload = function () {
        if (item._xhr === xhr) item._xhr = null;
        var retryAfter = null;
        try { retryAfter = parseRetryAfter(xhr.getResponseHeader('Retry-After')); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300) {
          var j = {};
          try { j = JSON.parse(xhr.responseText || '{}'); } catch (e) {}
          resolve(j);
        } else {
          var detail = '';
          try { var jj = JSON.parse(xhr.responseText || '{}'); detail = jj.detail || jj.error || ''; } catch (e) {}
          reject(directHttpError(xhr.status, detail || ('整传失败（' + xhr.status + '）'), retryAfter));
        }
      };
      xhr.onerror = function () {
        if (item._xhr === xhr) item._xhr = null;
        var e = new Error('整传网络失败'); e.isNetwork = true; reject(e);
      };
      xhr.ontimeout = function () {
        if (item._xhr === xhr) item._xhr = null;
        var e = new Error('整传超时'); e.isNetwork = true; e.isTimeout = true; reject(e);
      };
      xhr.onabort = function () {
        if (item._xhr === xhr) item._xhr = null;
        var e = new Error('整传已取消'); e.isAbort = true; reject(e);
      };
      xhr.send(item.buf);
    });
  }
  async function directWholeUpload(item) {
    var failures = 0, waits429 = 0, refreshed = false;
    for (;;) {
      var tokenUsed = direct.token;
      if (!tokenUsed || !direct.serverUrl || typeof XMLHttpRequest === 'undefined') {
        var e0 = new Error('无直连通行证'); e0.isDirectFallback = true; throw e0;
      }
      try {
        var res = await xhrDirectOnce(item, tokenUsed);
        var fid = res && (res.file_id || res.fileId);
        if (!fid) throw new Error('整传失败：未返回文件 id');
        return fid;
      } catch (e) {
        if (e.isAbort || !isRegistered(item)) throw e;
        if (e.status === 401 && !refreshed) {
          refreshed = true;
          if (direct.token && direct.token !== tokenUsed) continue;
          if (await refreshDirectSession(tokenUsed)) continue;
          disableDirect(); e.isDirectFallback = true; throw e;
        }
        if (e.status === 429 && waits429 < 3) {
          waits429++;
          await sleepMs(retryWaitMs(e, waits429));
          continue;
        }
        /* 二次 401（force 重取后仍 401）：弃证回退分片/bridge，
           不进确定性 4xx 分支直接失败（方案 §2.2）。 */
        if (e.status === 401 && refreshed) { disableDirect(); e.isDirectFallback = true; throw e; }
        if (e.status === 403) { disableDirect(); e.isDirectFallback = true; throw e; }
        if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 413) {
          e.isDeterministic = true; throw e; /* 422 校验类：分片/bridge 同结果 */
        }
        failures++;
        if (failures >= 2) { e.isDirectFallback = true; throw e; } /* 重试一次后回退分片 */
        await sleepMs(1000 + Math.random() * 500);
      }
    }
  }
  async function runItemUpload(item) {
    try {
      if (!isRegistered(item)) return;
      if (!item.blob) {
        item.state = 'preparing'; refreshComposer(item.roomId);
        var prep = await prepareImage(item.file, item.mime, item.previewUrl);
        if (!isRegistered(item)) {
          if (prep.previewUrl && prep.previewUrl !== item.previewUrl) revokePreviewUrl(prep.previewUrl);
          return;
        }
        item.blob = prep.blob; item.name = prep.name; item.mime = prep.mime;
        item.size = prep.blob.size;
        item.kind = prep.mime.indexOf('image/') === 0 ? 'image' : 'file';
        if (prep.previewUrl && prep.previewUrl !== item.previewUrl) {
          revokePreviewUrl(item.previewUrl); /* 压缩 blob 替换旧预览 */
          item.previewUrl = prep.previewUrl;
        }
        item._prepBuf = prep.buf;
      }
      if (!item.buf) {
        item.buf = item._prepBuf || await item.blob.arrayBuffer();
        item._prepBuf = null;
      }
      if (!isRegistered(item)) return;
      if (!item.sha256) item.sha256 = await sha256Hex(item.buf); /* 最终 blob 只哈希一次 */
      if (!isRegistered(item)) return;
      var missing;
      if (!item.fileId && direct.token && item.size <= DIRECT_WHOLE_MAX) {
        item.state = 'uploading'; refreshComposer(item.roomId); notifyItem(item);
        try {
          item.fileId = await directWholeUpload(item);
          if (!isRegistered(item)) return;
          markItemReady(item);
          return;
        } catch (e) {
          if (!isRegistered(item) || e.isAbort) return;
          if (e.isDeterministic) {
            throw new Error(/does not match declared mime/.test(errText(e))
              ? '图片内容与格式不一致，请换一张图再发' : errText(e));
          }
          /* 整传重试一次仍失败：落到下面分片直连（>4MB 本就分片），
             分片每步直连失败再由 call() 自动 bridge 回退。进度按分片
             已确认字节重算（丢弃 XHR 已发进度，不与分片确认叠加双
             计数提前到 100%），此后分片确认单调递增。 */
          item._wholeFallback = true;
          item.confirmedBytes = item._chunkConfirmedBytes || 0;
          notifyItem(item); refreshComposer(item.roomId);
        }
      }
      if (!item.fileId) {
        item.state = 'uploading'; refreshComposer(item.roomId);
        var init = await callWithRetry('initupload',
          { name: item.name, size: item.size, sha256: item.sha256, mime: item.mime },
          '初始化上传', UP.callTimeoutMs);
        if (!isRegistered(item)) return;
        item.fileId = init.file_id || init.fileId;
        if (!item.fileId) throw new Error('初始化上传失败：未返回文件 id');
        item.chunkSize = init.chunk_size || init.chunkSize || 524288; /* 按 init 返回切片 */
        missing = allChunkIdx(item);
      } else if (item._resumeCheck) {
        item._resumeCheck = false;
        item.state = 'uploading'; refreshComposer(item.roomId);
        missing = await resumeMissingChunks(item);
        if (!isRegistered(item)) return;
        if (missing === null) { markItemReady(item); return; }
      } else {
        missing = allChunkIdx(item);
      }
      item.state = 'uploading'; refreshComposer(item.roomId); notifyItem(item);
      await uploadChunks(item, missing);
      if (!isRegistered(item)) return;
      try {
        await callWithRetry('completeupload',
          { fileId: item.fileId, file_id: item.fileId }, '完成校验', UP.callTimeoutMs);
      } catch (e) {
        var t = errText(e);
        throw new Error(/does not match declared mime/.test(t)
          ? '图片内容与格式不一致，请换一张图再发' : t);
      }
      if (!isRegistered(item)) return;
      markItemReady(item);
    } catch (e) {
      if (!isRegistered(item)) return;
      item.state = 'failed';
      item.error = errText(e);
      notifyItem(item);
      refreshComposer(item.roomId);
      toast(item.name + ' 上传失败，可单独重试');
    }
  }

  /* ---------- 发送状态机（方案 §5.3） ---------- */
  function isDeterministicSendError(e) {
    if (!e || e.isTimeout) return false;
    var status = e.status || e.code || e.statusCode;
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) return true;
    return /\b(400|401|403|404|409|413|422)\b/.test(errText(e));
  }
  function sendCurrent() {
    var roomId = S.roomId;
    if (!roomId || S.sendingByRoom[roomId]) return;
    var ta = root.querySelector('#gc-text');
    var text = ta ? ta.value.trim() : '';
    var items = pendingItems(roomId).slice();
    if (!text && !items.length) { toast('先写点什么或加个附件'); return; }
    var failed = items.filter(function (i) { return i.state === 'failed'; });
    if (failed.length) {
      toast('有附件上传失败，请先重试或移除：' + failed.map(function (i) { return i.name; }).join('、'));
      return;
    }
    /* 快照：文字/mentions/replyTo/附件清单/client_msg_id（意图内稳定复用） */
    var clientMsgId = S.sendIntentByRoom[roomId] || uid();
    S.sendIntentByRoom[roomId] = clientMsgId;
    var snapshot = {
      roomId: roomId, text: text,
      mentionIds: Object.keys(S.mentions).filter(function (id) { return mentionAt(text, S.mentions[id]) >= 0; }),
      replyToId: S.replyTo ? S.replyTo.id : null,
      itemIds: items.map(function (i) { return i.itemId; }),
      clientMsgId: clientMsgId
    };
    saveDraft(roomId, text, S.mentions); /* 快照落盘：切房回来草稿与锁定状态一致 */
    var state = {
      phase: items.every(function (i) { return i.state === 'ready'; }) ? 'sending' : 'waiting',
      snapshot: snapshot, args: null, fileIds: null, reconciling: false
    };
    S.sendingByRoom[roomId] = state;
    refreshComposer(roomId);
    doSend(roomId, state);
  }
  async function doSend(roomId, state) {
    var snapshot = state.snapshot;
    /* 等待全部附件 ready；等待中任一项 failed → 中止、解锁、恢复可编辑，
       文字草稿与已 ready 项保留，client_msg_id 保留供下次复用。 */
    for (;;) {
      var items = snapshot.itemIds.map(function (id) { return findPendingItem(roomId, id); });
      if (items.some(function (i) { return !i; })) {
        delete S.sendingByRoom[roomId];
        refreshComposer(roomId);
        toast('附件已被移除，已暂停发送');
        return;
      }
      var failedItem = items.filter(function (i) { return i.state === 'failed'; })[0];
      if (failedItem) {
        delete S.sendingByRoom[roomId];
        refreshComposer(roomId);
        toast('附件「' + failedItem.name + '」上传失败，已暂停发送，可重试后重发');
        return;
      }
      if (items.every(function (i) { return i.state === 'ready'; })) break;
      state.phase = 'waiting';
      refreshComposer(roomId);
      await waitAnyItemChange(items);
    }
    state.phase = 'sending';
    state.fileIds = items.map(function (i) { return i.fileId; });
    /* 双发 fileId（首附件）+ fileIds（全量），薄壳映射为后端 file_ids */
    state.args = {
      roomId: roomId, room_id: roomId, text: snapshot.text, mentions: snapshot.mentionIds,
      clientMsgId: snapshot.clientMsgId, client_msg_id: snapshot.clientMsgId,
      replyTo: snapshot.replyToId, reply_to: snapshot.replyToId,
      fileId: state.fileIds[0] || null, file_id: state.fileIds[0] || null,
      fileIds: state.fileIds.slice(), file_ids: state.fileIds.slice()
    };
    refreshComposer(roomId);
    /* 响应丢失/超时以同一 client_msg_id 重试，服务端幂等返回既有消息 */
    for (var n = 0; ; n++) {
      try {
        var m = await callWithTimeout('sendmessage', state.args, UP.callTimeoutMs);
        finishSendSuccess(roomId, state, m);
        return;
      } catch (e) {
        if (isDeterministicSendError(e)) {
          delete S.sendingByRoom[roomId];
          refreshComposer(roomId);
          toast('发送失败：' + errText(e));
          return;
        }
        if (n < UP.sendRetryDelays.length) {
          var wait = is429(e) ? retryAfterMs(e) : null;
          await sleepMs(wait != null ? wait : UP.sendRetryDelays[n] + Math.random() * 500);
          continue;
        }
        /* 结果不确定：保持锁定对账，不直接解锁编辑复用同一 id 重发 */
        state.phase = 'uncertain';
        refreshComposer(roomId);
        toast('发送结果确认中，请点「确认结果」');
        return;
      }
    }
  }
  function finishSendSuccess(roomId, state, m) {
    var snapshot = state.snapshot;
    var fileIds = state.fileIds || [];
    /* 发送后附件集合校验（防旧薄壳静默丢弃 fileIds）：返回无 attachments
       字段时以镜像 file_id 为已落库集合比对。 */
    var landed = [];
    if (m && Array.isArray(m.attachments))
      landed = m.attachments.map(function (a) { return a.file_id || a.fileId; }).filter(Boolean);
    else if (m && (m.file_id || m.fileId)) landed = [m.file_id || m.fileId];
    var landedSet = {};
    landed.forEach(function (id) { landedSet[id] = 1; });
    var landedCount = fileIds.filter(function (id) { return landedSet[id]; }).length;
    var consistent = landedCount === fileIds.length && landed.length === fileIds.length;
    delete S.sendingByRoom[roomId];
    delete S.sendIntentByRoom[roomId]; /* 成功或不一致后下一次都是新发送意图 */
    /* 已落库项移除（防重复引用冲突）并 revoke 预览；未落库项保留待重发 */
    snapshot.itemIds.forEach(function (itemId) {
      var item = findPendingItem(roomId, itemId);
      if (item && landedSet[item.fileId])
        removePendingItem(roomId, itemId, { force: true, silent: true });
    });
    /* 文字已随落库消息发出：一致与不一致都清空草稿，避免重发剩余附件时重复文字 */
    saveDraft(roomId, '');
    if (S.view === 'room' && S.roomId === roomId) {
      var ta = root.querySelector('#gc-text');
      if (ta) { ta.value = ''; autoGrow(ta); }
      S.mentions = {}; S.replyTo = null;
    }
    if (m && m.id) {
      if (S.view === 'room' && S.roomId === roomId) {
        if (!S.messages.some(function (x) { return x.id === m.id; })) {
          S.messages = sortMsgs(S.messages.concat([m]));
          syncRecent(roomId);
          renderMessages(true); markRead();
        }
      } else if (S.recent[roomId] && !S.recent[roomId].some(function (x) { return x.id === m.id; })) {
        S.recent[roomId] = sortMsgs(S.recent[roomId].concat([m])).slice(-30);
      }
    } else if (S.view === 'room' && S.roomId === roomId) {
      pollRoom();
    }
    refreshComposer(roomId);
    if (!consistent)
      toast('附件未全部发出（已发 ' + landedCount + '/共 ' + fileIds.length + '），请更新薄壳后重发剩余附件');
  }
  /* 结果不确定对账：同 id 重试拿确定响应，或刷新消息列表确认无该
     client_msg_id；确认未落库才解锁编辑，且下一次发送生成新 id。 */
  async function reconcileSend(roomId) {
    var state = S.sendingByRoom[roomId];
    if (!state || state.phase !== 'uncertain' || state.reconciling) return;
    state.reconciling = true;
    refreshComposer(roomId);
    try {
      var m = await callWithTimeout('sendmessage', state.args, UP.callTimeoutMs);
      state.reconciling = false;
      finishSendSuccess(roomId, state, m);
      return;
    } catch (e) {
      if (isDeterministicSendError(e)) {
        delete S.sendingByRoom[roomId];
        refreshComposer(roomId);
        toast('发送失败：' + errText(e));
        return;
      }
    }
    try {
      var r = await callWithTimeout('getmessages',
        { roomId: roomId, room_id: roomId, limit: 50 }, UP.callTimeoutMs);
      var found = arr(r, ['messages']).filter(function (msg) {
        return (msg.client_msg_id || msg.clientMsgId) === state.snapshot.clientMsgId;
      })[0];
      if (found) {
        state.reconciling = false;
        finishSendSuccess(roomId, state, found);
        return;
      }
      delete S.sendingByRoom[roomId];
      delete S.sendIntentByRoom[roomId]; /* 确认未落库：下一次用新 id */
      refreshComposer(roomId);
      toast('确认未发出，可修改后重新发送');
    } catch (e2) {
      state.reconciling = false;
      refreshComposer(roomId);
      toast('仍无法确认发送结果，请稍后再试');
    }
  }
  function extRoomSection() {
    var html = '<div class="gc-sec"><div class="gc-sec-t">外部模型（本房间）' +
      (isAdmin() ? '' : ' · 管理员统一开关') + '</div>';
    if (isAdmin()) {
      if (S.extAdmin === null) {
        html += '<div class="gc-row"><div class="gc-row-main"><div class="gc-sub">加载中…</div></div></div>';
      } else if (!S.extAdmin.length) {
        html += '<div class="gc-row"><div class="gc-row-main"><div class="gc-sub">还没有外部模型，先到项目设置添加</div></div></div>';
      } else S.extAdmin.forEach(function (em) {
        var cfg = (em.rooms || {})[S.roomId] || {};
        html += '<div class="gc-row"><div class="gc-ava muse" style="width:40px;height:40px;font-size:16px">' +
          esc(String(em.display_name || '?').slice(0, 1)) + '</div>' +
          '<div class="gc-row-main"><div>' + esc(em.display_name) + '<span class="gc-tag">外部模型</span></div>' +
          '<div class="gc-sub">' + (cfg.enabled ? '已开启' : '未开启') + ' · 上下文' +
          (cfg.context_scope === 'enabled_only' ? '仅开启期间' : '全部历史') +
          (em.enabled ? '' : ' · 全局停用') + '</div></div>' +
          '<button class="gc-btn ghost" data-ext-room="' + esc(em.id) + '">设置</button></div>';
      });
    } else {
      var here = (S.externalModels || []).filter(function (em) {
        return (em.room_ids || []).indexOf(S.roomId) >= 0;
      });
      if (!here.length) html += '<div class="gc-row"><div class="gc-row-main"><div class="gc-sub">本房间未开启外部模型</div></div></div>';
      here.forEach(function (em) {
        html += '<div class="gc-row"><div class="gc-row-main"><div>' + esc(em.display_name) +
          '<span class="gc-tag">外部模型</span></div>' +
          (em.model_name ? '<div class="gc-sub">' + esc(em.model_name) + '</div>' : '') +
          (em.description ? '<div class="gc-sub">' + esc(em.description) + '</div>' : '') +
          '<div class="gc-sub">@ 时调用，只看文字，看不到图片和文件</div></div></div>';
      });
    }
    return html + '</div>';
  }
  function bindExtRoom() {
    if (!isAdmin()) return;
    if (S.extAdmin === null) {
      loadExtAdmin().then(function () { if (S.view === 'roomsettings') renderRoomSettings(); })
        .catch(function (e) { S.extAdmin = []; toast(isUnknownAction(e) ? '薄壳需更新后才能配置外部模型' : errText(e)); if (S.view === 'roomsettings') renderRoomSettings(); });
    }
    root.querySelectorAll('[data-ext-room]').forEach(function (b) {
      b.onclick = function () {
        var em = (S.extAdmin || []).filter(function (x) { return x.id === b.getAttribute('data-ext-room'); })[0] || {};
        var cfg = (em.rooms || {})[S.roomId] || {};
        formSheet('外部模型 · ' + (em.display_name || ''),
          '开启后本房间成员可 @ 它，房间文字历史会发送给服务商，群里会发告知。关闭后不显示、不回复。', [
          { key: 'enabled', label: '在本房间开启', checkbox: true, checked: !!cfg.enabled },
          { key: 'persona', label: '本房间人设', value: cfg.persona || '', multiline: true, rows: 4 },
          { key: 'scopeAll', label: '上下文带全部历史（不勾=仅开启期间）', checkbox: true, checked: cfg.context_scope !== 'enabled_only' }
        ], '保存').then(function (v) {
          if (!v) return;
          var scope = v.scopeAll ? 'all' : 'enabled_only';
          call('saveexternalroom', {
            modelId: em.id, model_id: em.id, roomId: S.roomId, room_id: S.roomId,
            enabled: !!v.enabled, persona: v.persona || '',
            contextScope: scope, context_scope: scope
          }).then(function () {
            toast('已保存'); S.extAdmin = null;
            return loadExtAdmin().then(function () { return backgroundRefresh(); }).then(renderRoomSettings);
          }).catch(function (e) { toast(errText(e)); });
        });
      };
    });
  }
  /* ---------- 房间设置 ---------- */
  function renderRoomSettings() {
    S.view = 'roomsettings'; stopPoll();
    var room = roomById(S.roomId) || {};
    var im = identityMap();
    var muses = Object.keys(im).map(function (k) { return im[k]; }).filter(function (i) { return i.kind === 'muse'; });
    var html = '<div class="gc-bar"><button class="gc-iconbtn" id="gc-back">‹</button><h1>房间设置</h1><span style="width:36px"></span></div><div class="gc-scroll">' +
      '<div class="gc-sec"><div class="gc-row"><div class="gc-row-main"><div>' + esc(room.name || '房间') + '</div><div class="gc-sub">房间名</div></div>' +
      (isAdmin() ? '<button class="gc-btn ghost" id="gc-rename">改名</button>' : '') + '</div>' +
      '<div class="gc-field"><label>房间摘要（Muse 回复时会参考）' + (isAdmin() ? '' : ' · 仅管理员可改') + '</label>' +
      '<textarea class="gc-textarea" id="gc-summary" rows="3" placeholder="这个房间聊什么…"' + (isAdmin() ? '' : ' readonly disabled') + '>' + esc(room.summary || '') + '</textarea></div>' +
      (isAdmin() ? '<button class="gc-btn block" id="gc-savesummary">保存摘要</button>' : '') + '</div>' +
      '<div class="gc-sec"><div class="gc-sec-t">成员</div>' + memberRows(false) + '</div>' +
      '<div class="gc-sec"><div class="gc-sec-t">各 Muse 昵称与人设（本房间）' + (isAdmin() ? '' : ' · 管理员统一修改，你只能看') + '</div>';
    muses.forEach(function (mu) {
      var p = S.personas.filter(function (x) { return (x.muse_identity_id || x.museIdentityId) === mu.id; })[0] || {};
      html += '<div class="gc-row"><div class="gc-ava muse" style="width:40px;height:40px;font-size:16px">' + esc(String(p.nickname || mu.name).slice(0, 1)) + '</div>' +
        '<div class="gc-row-main"><div>' + esc(p.nickname || mu.name) + '<span class="gc-tag">Muse</span></div>' +
        '<div class="gc-sub">' + esc(p.persona_name || p.personaName || '未设人设') + (p.persona_text || p.personaText ? '：' + esc(String(p.persona_text || p.personaText).slice(0, 60)) : '') + '</div></div>' +
        (isAdmin() ? '<button class="gc-btn ghost" data-persona="' + esc(mu.id) + '">编辑</button>' : '') + '</div>';
    });
    html += '</div>' + extRoomSection();
    if (isAdmin() && S.roomId !== 'lobby' && S.rooms.length > 1) {
      html += '<div class="gc-sec"><button class="gc-btn danger block" id="gc-delroom">删除房间</button>' +
        '<p class="hint" style="margin:0 16px 12px;color:#888;font-size:13px">删除后本房间全部聊天记录、附件和人设一并删除，不能恢复。大厅不能删除。</p></div>';
    }
    html += '<div class="gc-ver">界面 v' + BUNDLE_VERSION + '</div></div>';
    root.innerHTML = html;
    root.querySelector('#gc-back').onclick = function () { openRoom(S.roomId); };
    bindExtRoom();
    var rn = root.querySelector('#gc-rename');
    if (rn) rn.onclick = function () {
      formSheet('改房间名', '', [{ key: 'name', label: '房间名', value: room.name || '' }], '保存').then(function (v) {
        if (!v || !v.name) return;
        call('renameroom', { roomId: S.roomId, room_id: S.roomId, name: v.name }).then(function () {
          toast('已改名'); return loadRooms().then(renderRoomSettings);
        }).catch(function (e) { toast(errText(e)); });
      });
    };
    var delRoom = root.querySelector('#gc-delroom');
    if (delRoom) delRoom.onclick = function () {
      /* 两次确认：先输入房间名，再薄壳原生敏感确认。 */
      formSheet('删除房间', '删除「' + (room.name || '房间') + '」后全部聊天记录、附件和人设一并删除，不能恢复。输入房间名确认：',
        [{ key: 'name', label: '房间名', placeholder: room.name || '' },
         { key: 'syncArchive', label: '同步删除各人本地归档（不勾则本地留底）', checkbox: true }], '继续删除').then(function (v) {
        if (!v) return;
        if (v.name !== (room.name || '')) { toast('房间名不一致，已取消删除'); return; }
        var target = 'room:' + S.roomId + (v.syncArchive ? '|sync' : '');
        return confirmSensitive('deleteroom', '再次确认删除房间',
          '确定删除房间「' + (room.name || '房间') + '」？全部聊天记录将一并删除，不能恢复。'
          + (v.syncArchive ? '各人本地归档中的本房间记录也会同步删除。' : '各人本地归档保留不删。'),
          'removemember',
          { memberId: target, member_id: target })
          .then(function (r) {
            if (r && r.cancelled) return;
            var goneId = S.roomId;
            S.rooms = S.rooms.filter(function (x) { return x.id !== goneId; });
            delete S.previews[goneId]; delete S.recent[goneId];
            delete S.personasByRoom[goneId]; delete drafts[goneId];
            pendingItems(goneId).forEach(function (i) { i.cancelled = true; revokePreviewUrl(i.previewUrl); });
            delete S.pendingByRoom[goneId]; delete S.sendingByRoom[goneId];
            delete S.sendIntentByRoom[goneId];
            toast('房间已删除');
            return refreshHome();
          });
      }).catch(function (e) { toast(errText(e)); });
    };
    var saveSummary = root.querySelector('#gc-savesummary');
    if (saveSummary) saveSummary.onclick = function () {
      var summary = root.querySelector('#gc-summary').value.trim();
      call('putroomsummary', { roomId: S.roomId, room_id: S.roomId, summary: summary }).then(function () {
        toast('摘要已保存'); return loadRooms();
      }).catch(function (e) { toast(errText(e)); });
    };
    root.querySelectorAll('[data-persona]').forEach(function (b) {
      b.onclick = function () {
        var museId = b.getAttribute('data-persona');
        var p = S.personas.filter(function (x) { return (x.muse_identity_id || x.museIdentityId) === museId; })[0] || {};
        formSheet('昵称与人设', '昵称全群唯一；人设只在本房间生效，不覆盖安全边界与主人隐私。', [
          { key: 'nickname', label: '昵称', value: p.nickname || '' },
          { key: 'personaName', label: '人设名', value: p.persona_name || p.personaName || '', placeholder: '比如：闲聊伙伴' },
          { key: 'personaText', label: '人设内容', value: p.persona_text || p.personaText || '', multiline: true, rows: 5 }
        ], '保存').then(function (v) {
          if (!v || !v.nickname) { if (v) toast('昵称必填'); return; }
          call('putpersona', { roomId: S.roomId, room_id: S.roomId, museIdentityId: museId, muse_identity_id: museId, nickname: v.nickname, personaName: v.personaName, persona_name: v.personaName, personaText: v.personaText, persona_text: v.personaText })
            .then(function () {
              toast('人设已保存');
              return call('getpersonas', { roomId: S.roomId, room_id: S.roomId }).then(function (r) { S.personas = arr(r, ['personas']); renderRoomSettings(); });
            }).catch(function (e) { toast(errText(e)); });
        });
      };
    });
  }

  /* ---------- 轮询（在途不堆积 + 失败退避） ----------
     setTimeout 链：上一轮完成才排下一轮，公网单请求 >2s 时不堆积；
     失败间隔 2s→4s→8s→16s 封顶，成功恢复 2s。同 kind 重复 startPoll
     只更新回调不重置计时（首页轮询重渲染会再次调用 renderHome）。 */
  var pollState = { kind: null, fn: null, gen: 0, timer: null, fails: 0 };
  function startPoll(kind, fn) {
    if (pollState.kind === kind && pollState.fn) { pollState.fn = fn; return; }
    stopPoll();
    pollState.kind = kind; pollState.fn = fn; pollState.fails = 0;
    var gen = ++pollState.gen;
    (function schedule(delay) {
      pollState.timer = setTimeout(function () {
        if (gen !== pollState.gen) return;
        var job;
        try { job = Promise.resolve(pollState.fn()); } catch (e) { job = Promise.reject(e); }
        job.then(function () { pollState.fails = 0; }, function () { pollState.fails++; })
          .then(function () {
            if (gen !== pollState.gen) return;
            schedule(pollState.fails ? Math.min(16000, 2000 * Math.pow(2, pollState.fails - 1)) : 2000);
          });
      }, delay);
    })(2000);
    S.pollTimer = pollState.timer;
  }
  function stopPoll() {
    pollState.gen++; pollState.kind = null; pollState.fn = null; pollState.fails = 0;
    if (pollState.timer) { clearTimeout(pollState.timer); pollState.timer = null; }
    S.pollTimer = null;
  }

  /* ---------- 启动（stale-while-revalidate） ----------
     骨架屏 -> 薄壳本地缓存 bootstrap 秒显房间列表（不走公网）-> 后台
     getdirectsession+getstatus 取证后直连（或 bridge）增量更新。无缓存时骨架屏等 getbootstrap
     聚合（1 次薄壳 action）；旧薄壳无 bootstrap 时回退 v1 数据链。 */
  renderSkeletonHome();
  applyViewport(); /* 首次渲染后无条件校正一次，不等键盘/旋转事件 */
  loadCachedBootstrap().then(function (hit) {
    if (S.status) prewarmDirect(pick(S.status, ['serverUrl', 'server_url'], null));
    if (hit) {
      renderHome(); /* 缓存秒显；取证+预热+拉新全在后台，不阻塞首屏 */
      return backgroundRefresh();
    }
    /* 无缓存：骨架屏期间后台取证（getdirectsession+getstatus 并行），
       拿到证 bootstrap 直连，拿不到 bridge；旧薄壳回退 v1 数据链。 */
    return ensureDirectSession().then(function () {
      if (S.noBootstrap) throw new Error('旧薄壳');
      return loadBootstrap();
    }).then(function () {
      if (S.view === 'home') renderHome();
    }).catch(function () {
      if (!configured()) { S.rooms = []; renderHome(); return; }
      return Promise.all([loadMembers().catch(function () {}), loadRooms()]).then(function () {
        if (S.view === 'home') renderHome();
      });
    });
  }).catch(function (e) {
    root.innerHTML = '<div class="gc-empty" style="padding-top:36dvh">加载失败：' + esc(errText(e)) + '<br><br><button class="gc-btn" onclick="location.reload()">重试</button><div class="gc-ver">界面 v' + BUNDLE_VERSION + '</div></div>';
  });
  window.__GC_BUNDLE_VERSION__ = BUNDLE_VERSION;
})();
