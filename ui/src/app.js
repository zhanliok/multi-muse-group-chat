/* 多 Muse 群聊界面 bundle v14 — 由薄壳空间加载，经 window.__GC_BRIDGE__ 调用空间 action。
   数据 stale-while-revalidate：先用薄壳缓存的 bootstrap 秒显，后台拉新数据增量合并。
   敏感操作只走 bridge.confirmSensitive，本文件不直接调用敏感 action。 */
(function () {
  'use strict';
  var BUNDLE_VERSION = 15;
  var SENSITIVE = { addmember: 1, removemember: 1, transferadmin: 1, clearconfig: 1, setconfig: 1, saveexternalmodel: 1, deleteexternalmodel: 1 };
  var bridge = window.__GC_BRIDGE__;
  var root = document.getElementById('gc-root') || document.body;
  var isAndroid = /Android/i.test(navigator.userAgent || '');
  if (isAndroid) {
    root.classList.add('gc-android');
    /* 安卓薄壳/宿主在挂载点上方留的空白不在 bundle padding 里（标题行仅 10px，
       safe-area-inset-top 在安卓为 0）：量挂载点实际偏移并上移抵消，上限 64px。 */
    var measureTop = function () {
      try {
        root.style.top = ''; var topGap = root.getBoundingClientRect().top;
        var shift = topGap > 4 ? Math.min(topGap, 64) : 0;
        root.style.setProperty('--gc-top-shift', shift + 'px');
        root.style.top = shift ? (-shift) + 'px' : '';
      } catch (e) {}
    };
    measureTop();
    var lastWinW = window.innerWidth, lastWinH = window.innerHeight;
    window.addEventListener('resize', function () {
      if (Math.abs(window.innerWidth - lastWinW) > 40 || Math.abs(window.innerHeight - lastWinH) > 160) {
        lastWinW = window.innerWidth; lastWinH = window.innerHeight; measureTop();
      }
    });
    window.addEventListener('orientationchange', function () { setTimeout(measureTop, 300); });
  }

  function call(action, args) {
    if (SENSITIVE[action]) return Promise.reject(new Error('敏感操作须经原生确认'));
    if (!bridge || !bridge.call) return Promise.reject(new Error('bridge 未就绪'));
    return Promise.resolve(bridge.call(action, args || {}));
  }
  function confirmSensitive(type, title, detail, action, args) {
    if (!bridge || !bridge.confirmSensitive) return Promise.reject(new Error('bridge 未就绪'));
    return Promise.resolve(bridge.confirmSensitive({ type: type, title: title, detail: detail, action: action, args: args || {} }));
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
  function fmtSize(n) { n = +n || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; }
  function uid() { return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
  function toast(msg) {
    var el = document.createElement('div'); el.className = 'gc-toast'; el.textContent = msg;
    root.appendChild(el); setTimeout(function () { el.classList.add('show'); }, 10);
    setTimeout(function () { el.remove(); }, 2600);
  }
  function errText(e) { return (e && (e.message || e.detail || e.error)) || String(e || '出错了'); }

  /* ---------- 纯函数（单测经 window.__GC_TEST__ 覆盖） ---------- */
  function viewportDerive(o) {
    var bottomGap = o.innerHeight - o.vvHeight - (o.vvOffsetTop || 0);
    if (Math.abs((o.scale == null ? 1 : o.scale) - 1) > 0.01) return { skip: true, bottomGap: bottomGap };
    var keyboard = !!o.focused && bottomGap > 120;
    var inset = keyboard ? 8 : Math.max(o.safeArea || 0, Math.min(Math.max(bottomGap, 0), 52));
    return { skip: false, keyboard: keyboard, bottomGap: bottomGap, height: o.vvHeight, inset: inset };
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
  window.__GC_TEST__ = { viewportDerive: viewportDerive, menuPos: menuPos, mentionAt: mentionAt,
    enterShouldSend: enterShouldSend, mimeFromName: mimeFromName, compressionPlan: compressionPlan, sha256Pure: sha256Pure,
    hasAlphaData: hasAlphaData, chooseCompressed: chooseCompressed, validDraftMentions: validDraftMentions,
    measureSafeArea: measureSafeArea, applyViewport: applyViewport,
    applyViewportCalls: function () { return applyViewportCalls; } };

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
  /* visualViewport 单一事实源：可视高度/底部留白写 CSS 变量 */
  function applyViewport() {
    applyViewportCalls++;
    var vv = window.visualViewport;
    var focused = !!(document.activeElement && /TEXTAREA|INPUT/.test(document.activeElement.tagName || ''));
    if (!vv) { root.style.setProperty('--gc-vvh', '100dvh'); return; }
    var safe = measureSafeArea();
    var r = viewportDerive({ innerHeight: window.innerHeight, vvHeight: vv.height, vvOffsetTop: vv.offsetTop, scale: vv.scale, focused: focused, safeArea: safe });
    if (r.skip) return;
    var box = root.querySelector('.gc-msgs');
    var wasBottom = box && box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    root.style.setProperty('--gc-vvh', 'calc(' + r.height + 'px + var(--gc-top-shift,0px))');
    root.style.setProperty('--gc-bottom-inset', r.inset + 'px');
    if (box && wasBottom) box.scrollTop = box.scrollHeight;
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', applyViewport);
    window.visualViewport.addEventListener('scroll', applyViewport);
  }
  window.addEventListener('resize', applyViewport);
  document.addEventListener('focusin', function () { setTimeout(applyViewport, 60); });
  document.addEventListener('focusout', function () { setTimeout(applyViewport, 60); });

  /* ---------- 临时诊断读数层（v14 量测步，公式批 v15 移除） ----------
     默认隐藏，连点版本行或聊天页标题栏房间名 5 次开关；顶部只读面板每 250ms 刷新，挂 body
     不随 root 重渲染消失、不拦截底部输入栏；关闭后完全移除并停定时器。
     只读量测，不改任何布局变量。 */
  var DIAG_STATES = ['导航显示·键盘关', '导航显示·键盘开', '导航隐藏·键盘关', '导航隐藏·键盘开'];
  var diagEl = null, diagTimer = null, diagState = DIAG_STATES[0];
  var verTapCount = 0, verTapAt = 0;
  function diagNum(n) { return (Math.round((+n || 0) * 10) / 10).toFixed(1); }
  function diagText() {
    var vv = window.visualViewport;
    var focused = !!(document.activeElement && /TEXTAREA|INPUT/.test(document.activeElement.tagName || ''));
    var derived = vv ? viewportDerive({ innerHeight: window.innerHeight, vvHeight: vv.height, vvOffsetTop: vv.offsetTop, scale: vv.scale, focused: focused, safeArea: measureSafeArea() })
      : { bottomGap: 0, keyboard: false };
    var insetRaw = '';
    try { insetRaw = getComputedStyle(root).getPropertyValue('--gc-bottom-inset').trim(); } catch (e) {}
    if (!insetRaw) insetRaw = root.style.getPropertyValue('--gc-bottom-inset') || '—';
    var rootRect = root.getBoundingClientRect();
    var inputbar = root.querySelector('.gc-inputbar');
    var inputrow = root.querySelector('.gc-inputrow');
    var barRect = inputbar ? inputbar.getBoundingClientRect() : null;
    var rowRect = inputrow ? inputrow.getBoundingClientRect() : null;
    return [
      '状态 ' + diagState,
      'bundle v' + BUNDLE_VERSION,
      'innerWidth=' + diagNum(window.innerWidth) + ' innerHeight=' + diagNum(window.innerHeight),
      'visualViewport height=' + (vv ? diagNum(vv.height) : '—') + ' offsetTop=' + (vv ? diagNum(vv.offsetTop) : '—') + ' scale=' + (vv ? diagNum(vv.scale) : '—'),
      'safe-area=' + diagNum(measureSafeArea()) + 'px',
      '--gc-bottom-inset=' + insetRaw + '（公式输出，非真值）',
      'devicePixelRatio=' + diagNum(window.devicePixelRatio || 1),
      'bottomGap=' + diagNum(derived.bottomGap) + ' keyboard=' + (derived.keyboard ? 'true（键盘开）' : 'false（键盘关）'),
      'root rect top=' + diagNum(rootRect.top) + ' bottom=' + diagNum(rootRect.bottom) + ' height=' + diagNum(rootRect.height),
      '输入栏 inputbar rect bottom=' + (barRect ? diagNum(barRect.bottom) : '—') + ' height=' + (barRect ? diagNum(barRect.height) : '—'),
      '输入行 inputrow rect bottom=' + (rowRect ? diagNum(rowRect.bottom) : '—')
    ].join('\n');
  }
  function renderDiag() {
    if (!diagEl) return;
    var body = diagEl.querySelector('.gc-diag-body');
    if (body) body.textContent = diagText();
    diagEl.querySelectorAll('[data-diag-state]').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-diag-state') === diagState);
    });
  }
  function closeDiag() {
    if (diagTimer) { clearInterval(diagTimer); diagTimer = null; }
    if (diagEl) { diagEl.remove(); diagEl = null; }
  }
  function toggleDiag() {
    if (diagEl) { closeDiag(); return; }
    diagEl = document.createElement('div');
    diagEl.className = 'gc-diag';
    diagEl.innerHTML = '<div class="gc-diag-body"></div><div class="gc-diag-labels">' +
      DIAG_STATES.map(function (s) { return '<button data-diag-state="' + esc(s) + '">' + esc(s) + '</button>'; }).join('') +
      '<button data-diag-close="1">关闭诊断</button></div>';
    (document.body || root).appendChild(diagEl);
    diagEl.querySelectorAll('[data-diag-state]').forEach(function (b) {
      b.onclick = function () { diagState = b.getAttribute('data-diag-state'); renderDiag(); };
    });
    diagEl.querySelector('[data-diag-close]').onclick = closeDiag;
    renderDiag();
    diagTimer = setInterval(renderDiag, 250);
  }
  root.addEventListener('click', function (e) {
    var v = e.target && e.target.closest ? e.target.closest('.gc-ver, .gc-bar h1') : null;
    if (!v) return;
    var now = Date.now();
    if (now - verTapAt > 3000) verTapCount = 0;
    verTapAt = now;
    if (++verTapCount >= 5) { verTapCount = 0; toggleDiag(); }
  });

  /* ---------- 状态 ---------- */
  var S = {
    view: 'home', status: null, rooms: [], previews: {}, members: [],
    roomId: null, messages: [], personas: [], replyTo: null,
    mentions: {}, /* identityId -> displayName */
    pendingFile: null, pendingByRoom: {}, /* 按房间保留待发送 */
    upload: null, /* {name,percent,failed,file} */
    recent: {}, /* roomId -> 最新约30条消息（bootstrap 预取，进房间秒显） */
    personasByRoom: {}, /* roomId -> personas（bootstrap 附带时） */
    bootstrapAt: null, noBootstrap: false, /* 旧薄壳无 bootstrap action 时回退旧链 */
    newCount: 0, loadingOlder: false, noOlder: false, pollTimer: null, sending: false,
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
    /* 临时诊断读数层（v14 量测步，公式批 v15 移除）：顶部只读面板，不拦截输入栏 */
    '.gc-diag{position:fixed;top:0;left:0;right:0;z-index:200;background:rgba(0,0,0,.88);color:#fff;font-family:monospace;font-size:12px;line-height:1.6;padding:8px 10px;max-height:48vh;overflow-y:auto}',
    '.gc-diag-body{white-space:pre-wrap;word-break:break-all}',
    '.gc-diag-labels{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}',
    '.gc-diag-labels button{border:1px solid #888;background:none;color:#fff;border-radius:6px;padding:6px 8px;font-size:12px;cursor:pointer}',
    '.gc-diag-labels button.on{background:#07c160;border-color:#07c160}',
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
    '.gc-bubble.gc-pressing{user-select:none;-webkit-user-select:none}',
    '.gc-row.gc-switchrow{cursor:pointer;min-height:56px}',
    '@media (prefers-color-scheme:dark){#gc-root{background:#111;color:#eee}.gc-bar,.gc-inputbar{background:#1c1c1c;border-color:#333}.gc-room,.gc-sec,.gc-bubble,.gc-sheet,.gc-input,.gc-textarea,.gc-inputrow textarea,.gc-replybar,.gc-attachbar,.gc-newbtn{background:#232323;color:#eee}.gc-room,.gc-row{border-color:#2c2c2c}.gc-input,.gc-textarea{border-color:#3a3a3a}.gc-msg.me .gc-bubble{background:#2f6b3a}.gc-menuitem{color:#eee}.gc-btn.ghost{background:#333;color:#eee}.gc-selectbar{background:#1c1c1c;border-color:#333;color:#eee}.gc-quote{background:rgba(255,255,255,.08);color:#bbb;border-color:#555}.gc-sender,.gc-sub,.gc-sec-t{color:#999}.gc-toast{background:rgba(60,60,60,.95)}.gc-msgmenu{background:#2a2a2a}.gc-msgmenu button{color:#eee}.gc-menuitem:active{background:#333}}'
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
  function formSheet(title, hint, fields, submitText) {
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
    var jobs = [loadStatus().catch(function () {})];
    if (!S.noBootstrap) jobs.push(loadBootstrap().catch(function () { return null; }));
    else jobs.push(Promise.all([loadMembers().catch(function () {}), loadRooms().catch(function () {})]));
    return Promise.all(jobs).then(function () {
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
        '<div class="gc-sub">' + esc(em.model_name || '') + ' · ' + esc(em.endpoint || '') + ' · Key ' + (em.api_key_configured ? '已配置' : '未配置') + '</div></div>' +
        '<button class="gc-btn ghost" data-ext-edit="' + esc(em.id) + '">编辑</button>' +
        '<button class="gc-btn ghost" data-ext-del="' + esc(em.id) + '" style="color:#fa5151">删除</button></div>';
    });
    html += '<button class="gc-btn block" id="gc-ext-add">＋ 添加外部模型</button></div>';
    return html;
  }
  function extModelForm(em) {
    em = em || {};
    return formSheet(em.id ? '编辑外部模型' : '添加外部模型',
      '接口填 OpenAI 兼容 base URL（如 https://api.example.com/v1），保存后显示完整端点。Key 留空表示不改；提交后弹原生确认。', [
      { key: 'displayName', label: '显示名（全群唯一，不能含空格或 @）', value: em.display_name || '' },
      { key: 'baseUrl', label: '接口地址 base URL（仅 https）', value: em.base_url || '', placeholder: 'https://api.example.com/v1' },
      { key: 'modelName', label: '模型名', value: em.model_name || '' },
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: em.api_key_configured ? '已配置，留空不改' : '填写 Key' },
      { key: 'enabled', label: '启用（全局）', checkbox: true, checked: em.id ? !!em.enabled : true },
      { key: 'temperature', label: 'temperature（0-2，留空不下发）', value: em.temperature == null ? '' : em.temperature },
      { key: 'maxInputTokens', label: '最大输入 token', value: em.max_input_tokens || 32768 },
      { key: 'reservedOutputTokens', label: '预留输出 token（256-8192）', value: em.reserved_output_tokens || 2048 },
      { key: 'timeoutSeconds', label: '单任务超时秒（10-180）', value: em.timeout_seconds || 90 },
      { key: 'dailyTokenBudget', label: '每日 token 预算（0=不限）', value: em.daily_token_budget == null ? 1000000 : em.daily_token_budget }
    ], '下一步确认').then(function (v) {
      if (!v) return null;
      if (!v.displayName || !v.baseUrl || !v.modelName) { toast('显示名、接口地址、模型名都要填'); return null; }
      var args = {
        modelId: em.id || null, model_id: em.id || null,
        displayName: v.displayName, display_name: v.displayName,
        baseUrl: v.baseUrl, base_url: v.baseUrl,
        modelName: v.modelName, model_name: v.modelName,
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
      '<div class="gc-row" id="gc-notify-link" style="cursor:pointer"><div class="gc-row-main"><div>提醒设置</div><div class="gc-sub">@提醒、自动回复汇报、每日摘要等开关</div></div><span style="color:#999;font-size:18px">›</span></div></div>' +
      extAdminSection() +
      archiveSection() +
      '<div class="gc-sec"><div class="gc-sec-t">连接信息</div>' +
      '<div class="gc-row"><div class="gc-row-main"><div>' + (configured() ? '已连接' : '未连接') + '</div><div class="gc-sub">' + esc(server || '—') + '</div>' +
      '<div class="gc-sub">我的身份：' + esc(myId() || '—') + (isAdmin() ? '（管理员）' : '') + '</div></div></div>' +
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
          .then(function (r) { if (r && r.cancelled) return; toast('连接已保存'); return loadStatus().then(renderProject); })
          .catch(function (e) { toast(errText(e)); });
      });
    };
    var clear = root.querySelector('#gc-clearconfig');
    if (clear) clear.onclick = function () {
      confirmSensitive('clearconfig', '确认清除连接', '清除后本空间将断开群聊，需要重新填写连接信息才能聊天。', 'clearconfig', {})
        .then(function (r) { if (r && r.cancelled) return; toast('连接已清除'); return loadStatus().then(renderProject); })
        .catch(function (e) { toast(errText(e)); });
    };
  }

  /* ---------- 房间聊天 ---------- */
  function openRoom(roomId) {
    S.roomId = roomId; S.replyTo = null; S.mentions = {}; S.pendingFile = S.pendingByRoom[roomId] || null; S.upload = null; S.newCount = 0; S.noOlder = false; S.selecting = false; S.selected = {};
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
      '<input type="file" id="gc-file" style="display:none" accept="image/png,image/jpeg,image/gif,image/webp,image/heic,image/heif,.heic,.heif,.pdf,.txt,.md,.zip"></div>';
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
    root.querySelector('#gc-at').onclick = function () { openAtPicker(false); };
    root.querySelector('#gc-send').onclick = sendCurrent;
    var fileInput = root.querySelector('#gc-file');
    root.querySelector('#gc-attach').onclick = function () { fileInput.click(); };
    fileInput.onchange = function () { if (fileInput.files[0]) uploadFile(fileInput.files[0]); fileInput.value = ''; };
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
    renderBars();
  }
  function autoGrow(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 110) + 'px'; }
  function updateNewBtn() {
    var b = root.querySelector('#gc-newbtn'); if (!b) return;
    b.style.display = S.newCount ? '' : 'none';
    b.textContent = S.newCount + ' 条新消息 ↓';
  }
  function renderBars() {
    var bars = root.querySelector('#gc-bars'); if (!bars) return;
    var html = '';
    if (S.replyTo) html += '<div class="gc-replybar"><span>引用 ' + esc(displayName(S.replyTo.sender_id, S.replyTo.sender_display_name)) + '：' + esc(quoteText(S.replyTo.text || '[附件]')) + '</span><button class="gc-iconbtn" id="gc-unreply">✕</button></div>';
    if (S.upload) {
      html += '<div class="gc-attachbar"><span>' + esc(S.upload.name) + (S.upload.failed ? ' 上传失败' : ' 上传中 ' + S.upload.percent + '%') + '</span>' +
        (S.upload.failed ? '<button class="gc-btn ghost" id="gc-retry">重发</button>' : '') +
        '<button class="gc-iconbtn" id="gc-unupload">✕</button></div>' +
        (S.upload.failed ? '' : '<div class="gc-progress"><i style="width:' + S.upload.percent + '%"></i></div>');
    } else if (S.pendingFile) {
      html += '<div class="gc-attachbar">' + (S.pendingFile.previewUrl ? '<img id="gc-pending-img" src="' + S.pendingFile.previewUrl + '" alt="待发送图片">' : '') +
        '<span>📎 ' + esc(S.pendingFile.name) + '（' + fmtSize(S.pendingFile.size) + '）待发送，点发送发出</span><button class="gc-iconbtn" id="gc-unfile">✕</button></div>';
    }
    bars.innerHTML = html;
    var u = bars.querySelector('#gc-unreply'); if (u) u.onclick = function () { S.replyTo = null; renderBars(); };
    var uf = bars.querySelector('#gc-unfile'); if (uf) uf.onclick = function () { S.pendingFile = null; delete S.pendingByRoom[S.roomId]; renderBars(); toast('已取消待发送'); };
    var pi = bars.querySelector('#gc-pending-img'); if (pi) pi.onclick = function () { showPreview(S.pendingFile.previewUrl); };
    var uu = bars.querySelector('#gc-unupload'); if (uu) uu.onclick = function () { S.upload = null; renderBars(); };
    var rt = bars.querySelector('#gc-retry'); if (rt) rt.onclick = function () { var f = S.upload.file; S.upload = null; uploadFile(f); };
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
  var lastRenderIds = [], lastRenderSelecting = false, lastRenderRoom = null;
  function renderMessages(scrollBottom) {
    var box = root.querySelector('#gc-msgs'); if (!box) return;
    var prevH = box.scrollHeight, prevTop = box.scrollTop;
    /* 增量追加：同房间、非多选进出、新列表以旧 id 序列为前缀时只追加新节点；
       进/切房间、删除、多选进出、引用变化等走全量重建（调用方改 S.messages 后
       前缀不匹配自然全量）。 */
    var ids = S.messages.map(function (m) { return m.id; });
    var canAppend = lastRenderRoom === S.roomId && lastRenderSelecting === S.selecting && lastRenderIds.length &&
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
      html += '<div class="gc-msg' + (me ? ' me' : '') + '" data-mid="' + m.id + '">' +
        (S.selecting ? '<div class="gc-check' + (S.selected[m.id] ? ' on' : '') + '" data-check="' + m.id + '">' + (S.selected[m.id] ? '✓' : '') + '</div>' : '') +
        '<div class="gc-ava ' + (isMuse ? 'muse' : 'owner') + '" data-ava="' + esc(senderId) + '" data-name="' + esc(name) + '">' + esc(String(name).slice(0, 1)) + '</div>' +
        '<div class="gc-bubblewrap"><div class="gc-sender">' + esc(name) +
        (isMuse ? '<span class="gc-tag">Muse</span>' : '') + (isExt ? '<span class="gc-tag">外部模型</span>' : '') + (isSys ? '<span class="gc-tag auto">系统</span>' : '') + (auto ? '<span class="gc-tag auto">自动回复</span>' : '') +
        (usageSnapshotText(m.usage) ? '<span class="gc-usage">· ' + esc(usageSnapshotText(m.usage)) + '</span>' : '') + '</div>' +
        '<div class="gc-bubble" data-bubble="' + m.id + '">';
      if (m.reply_to || m.replyTo) {
        var q = msgById(m.reply_to || m.replyTo);
        html += '<div class="gc-quote">' + (q ? esc(displayName(q.sender_id, q.sender_display_name) + '：' + quoteText(q.text || '[附件]')) : '引用消息') + '</div>';
      }
      if (m.file_id || m.fileId) html += '<div class="gc-filebox" data-file="' + esc(m.file_id || m.fileId) + '"><div class="gc-file"><span class="ic">📎</span><span>附件加载中…</span></div></div>';
      if (m.text) html += '<span>' + renderTextWithAt(m) + '</span>';
      html += '</div></div></div>';
    });
    if (canAppend) box.insertAdjacentHTML('beforeend', html); else box.innerHTML = html;
    lastRenderIds = ids; lastRenderSelecting = S.selecting; lastRenderRoom = S.roomId;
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
    box.querySelectorAll('[data-file]').forEach(function (el) { if (!el.dataset.bound) { el.dataset.bound = 1; loadFileBox(el, el.getAttribute('data-file')); } });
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
  /* 文件 */
  var fileCache = {};
  function loadFileBox(el, fileId) {
    function show(meta, dataUrl) {
      var mime = (meta && meta.mime) || '';
      if (dataUrl && mime.indexOf('image/') === 0) el.innerHTML = '<img src="' + dataUrl + '" alt="' + esc(meta.name || '图片') + '">';
      else if (!dataUrl) el.innerHTML = '<div class="gc-file"><span class="ic">⚠️</span><span>附件加载失败<br><small style="color:#888">点这里重试</small></span></div>';
      else el.innerHTML = '<div class="gc-file"><span class="ic">' + (mime === 'application/pdf' ? '📕' : '📄') + '</span><span>' + esc((meta && meta.name) || '附件') + '<br><small style="color:#888">' + fmtSize(meta && meta.size) + ' · 点开查看</small></span></div>';
      el.onclick = function () {
        if (dataUrl && mime.indexOf('image/') === 0) showPreview(dataUrl);
        else if (dataUrl) { var w = window.open(dataUrl, '_blank'); if (!w) toast('无法打开附件'); }
        else { delete fileCache[fileId]; el.innerHTML = '<div class="gc-file"><span class="ic">📎</span><span>附件加载中…</span></div>'; loadFileBox(el, fileId); }
      };
    }
    if (fileCache[fileId]) { show(fileCache[fileId].meta, fileCache[fileId].dataUrl); return; }
    Promise.all([
      call('getfilemeta', { fileId: fileId, file_id: fileId }).catch(function () { return {}; }),
      call('getfile', { fileId: fileId, file_id: fileId }).catch(function () { return {}; })
    ]).then(function (res) {
      var meta = res[0] || {}, f = res[1] || {};
      var dataUrl = f.dataUrl || f.data_url || (f.base64 ? 'data:' + (meta.mime || f.mime || 'application/octet-stream') + ';base64,' + f.base64 : null) || f.url || null;
      if (!meta.name && f.name) meta = f;
      if (dataUrl) fileCache[fileId] = { meta: meta, dataUrl: dataUrl }; /* 失败不缓存，可重试 */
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
  /* 选图→预览/压缩：返回 {blob,name,mime,previewUrl}；失败回退原图 */
  function prepareImage(file, mime) {
    if (mime.indexOf('image/') !== 0 || !window.createImageBitmap) {
      return Promise.resolve({ blob: file, name: file.name, mime: mime, previewUrl: null });
    }
    return file.arrayBuffer().then(function (buf) {
      var animated = mime === 'image/webp' && isAnimatedWebP(buf);
      return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return createImageBitmap(file); })
        .then(function (bmp) {
          var plan = compressionPlan(mime, file.size, bmp.width, bmp.height, animated, false);
          var preview = function (blob) {
            return new Promise(function (res) {
              var r = new FileReader();
              r.onload = function () { res(r.result); };
              r.onerror = function () { res(null); };
              r.readAsDataURL(blob);
            });
          };
          if (plan.action === 'none' || (plan.action === 'resize-png' && Math.max(bmp.width, bmp.height) <= plan.maxLong)) {
            /* 长边已达标的 PNG 重编码只会变大，直接原图 */
            return preview(file).then(function (u) { return { blob: file, name: file.name, mime: mime, previewUrl: u }; });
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
              return preview(file).then(function (u) { return { blob: file, name: file.name, mime: mime, previewUrl: u }; });
            }
            var name = file.name.replace(/\.[^.]+$/, '') + (outMime === 'image/jpeg' ? '.jpg' : '.png');
            return preview(blob).then(function (u) {
              toast('图片已压缩到 ' + fmtSize(blob.size) + '（原 ' + fmtSize(file.size) + '）');
              return { blob: blob, name: name, mime: outMime, previewUrl: u };
            });
          });
        });
    }).catch(function () {
      toast('图片压缩失败，已按原图发送');
      return { blob: file, name: file.name, mime: mime, previewUrl: null };
    });
  }
  function callWithRetry(action, args, stage) {
    var delays = [1000, 2000, 4000];
    function attempt(n) {
      var timeout = new Promise(function (_, rej) { setTimeout(function () { rej(new Error('超时')); }, 15000); });
      return Promise.race([call(action, args), timeout]).catch(function (e) {
        if (n >= 3) throw new Error(stage + '失败：' + errText(e));
        return new Promise(function (r) { setTimeout(r, delays[n]); }).then(function () { return attempt(n + 1); });
      });
    }
    return attempt(0);
  }
  function bufToB64(buf) {
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function uploadFile(file) {
    var mime = mimeFromName(file.name, file.type);
    if (/heic|heif/i.test(mime) || /\.(heic|heif)$/i.test(file.name)) {
      toast('暂不支持 HEIC 图片，请转成 JPG/PNG 后再发'); return;
    }
    if (file.size > 20 * 1024 * 1024) { toast('文件不能超过 20 MB'); return; }
    var roomId = S.roomId;
    S.upload = { name: file.name, percent: 0, failed: false, file: file }; renderBars();
    prepareImage(file, mime).then(function (prep) {
      var blob = prep.blob;
      return blob.arrayBuffer().then(function (buf) {
        return sha256Hex(buf).then(function (sha) {
          return call('initupload', { name: prep.name, size: blob.size, sha256: sha, mime: prep.mime }).then(function (init) {
            var fileId = init.file_id || init.fileId;
            var chunkSize = init.chunk_size || init.chunkSize || 262144;
            var count = init.chunk_count || init.chunkCount || Math.ceil(blob.size / chunkSize) || 1;
            var chain = Promise.resolve();
            for (var i = 0; i < count; i++) {
              (function (idx) {
                chain = chain.then(function () {
                  var slice = buf.slice(idx * chunkSize, Math.min((idx + 1) * chunkSize, blob.size));
                  var b64 = bufToB64(slice);
                  return callWithRetry('uploadchunk', { fileId: fileId, file_id: fileId, index: idx, idx: idx, dataBase64: b64, data_base64: b64 }, '上传第 ' + (idx + 1) + '/' + count + ' 片')
                    .then(function () {
                      if (S.upload && S.roomId === roomId) { S.upload.percent = Math.round((idx + 1) / count * 100); renderBars(); }
                    });
                });
              })(i);
            }
            return chain.then(function () {
              return call('completeupload', { fileId: fileId, file_id: fileId })
                .catch(function (e) { var t = errText(e); throw new Error('完成校验失败：' + (/does not match declared mime/.test(t) ? '图片内容与格式不一致，请换一张图再发' : t)); });
            }).then(function () {
              var pending = { fileId: fileId, name: prep.name, mime: prep.mime, size: blob.size, previewUrl: prep.previewUrl };
              S.pendingByRoom[roomId] = pending;
              if (S.roomId === roomId) { S.upload = null; S.pendingFile = pending; renderBars(); }
              toast('附件已上传，点发送发出');
            });
          });
        });
      });
    }).catch(function (e) {
      if (S.upload && S.roomId === roomId) { S.upload.failed = true; renderBars(); }
      toast(errText(e).indexOf('失败') >= 0 ? errText(e) : '上传失败：' + errText(e));
    });
  }
  function sendCurrent() {
    if (S.sending) return;
    var ta = root.querySelector('#gc-text');
    var text = ta.value.trim();
    if (!text && !S.pendingFile) { toast('先写点什么或加个附件'); return; }
    if (S.upload && !S.upload.failed) { toast('附件还在上传'); return; }
    var mentionIds = Object.keys(S.mentions).filter(function (id) { return mentionAt(text, S.mentions[id]) >= 0; });
    var args = {
      roomId: S.roomId, room_id: S.roomId, text: text, mentions: mentionIds,
      clientMsgId: uid(), client_msg_id: null, replyTo: S.replyTo ? S.replyTo.id : null, reply_to: S.replyTo ? S.replyTo.id : null,
      fileId: S.pendingFile ? S.pendingFile.fileId : null, file_id: S.pendingFile ? S.pendingFile.fileId : null
    };
    args.client_msg_id = args.clientMsgId;
    S.sending = true;
    call('sendmessage', args).then(function (m) {
      S.sending = false;
      ta.value = ''; saveDraft(S.roomId, '', {}); autoGrow(ta);
      S.mentions = {}; S.replyTo = null; S.pendingFile = null; delete S.pendingByRoom[S.roomId]; renderBars();
      if (m && m.id) { S.messages = sortMsgs(S.messages.concat([m])); syncRecent(S.roomId); renderMessages(true); markRead(); }
      else pollRoom();
    }).catch(function (e) { S.sending = false; toast('发送失败：' + errText(e)); });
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
          '<span class="gc-tag">外部模型</span></div><div class="gc-sub">@ 时调用，只看文字，看不到图片和文件</div></div></div>';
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
     getbootstrap+getstatus 增量更新。无缓存时骨架屏等 getbootstrap
     聚合（1 次薄壳 action）；旧薄壳无 bootstrap 时回退 v1 数据链。 */
  renderSkeletonHome();
  applyViewport(); /* 首次渲染后无条件校正一次，不等键盘/旋转事件 */
  loadCachedBootstrap().then(function (hit) {
    if (hit) {
      renderHome();
      return backgroundRefresh();
    }
    var statusJob = loadStatus().catch(function () { return null; });
    var bootJob = S.noBootstrap ? Promise.reject(new Error('旧薄壳')) : loadBootstrap();
    return bootJob.then(function () {
      return statusJob.then(function () { if (S.view === 'home') renderHome(); });
    }).catch(function () {
      /* 回退 v1 链：getstatus 后 members‖rooms‖previews */
      return statusJob.then(function () {
        if (!configured()) { S.rooms = []; renderHome(); return; }
        return Promise.all([loadMembers().catch(function () {}), loadRooms()]).then(function () {
          if (S.view === 'home') renderHome();
        });
      });
    });
  }).catch(function (e) {
    root.innerHTML = '<div class="gc-empty" style="padding-top:36dvh">加载失败：' + esc(errText(e)) + '<br><br><button class="gc-btn" onclick="location.reload()">重试</button><div class="gc-ver">界面 v' + BUNDLE_VERSION + '</div></div>';
  });
  window.__GC_BUNDLE_VERSION__ = BUNDLE_VERSION;
})();
