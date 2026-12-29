#!/usr/bin/env node
// mock bridge 冒烟渲染：不连正式群、不发真消息
// 用法: NODE_PATH=/tmp/gc-smoke/node_modules node test/smoke.mjs
import { readFileSync} from 'node:fs';
import { createRequire} from 'node:module';
import { dirname, join} from 'node:path';
import { fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
let JSDOM;
try { ({ JSDOM} = require('jsdom'));}
catch { ({ JSDOM} = require('/tmp/gc-smoke/node_modules/jsdom'));}

const here = dirname(fileURLToPath(import.meta.url));
const bundle = readFileSync(join(here, '../dist/bundle.js'), 'utf8');

const calls = [], sensitiveCalls = [], callArgs = [];
const now = new Date().toISOString();
const data = {
getstatus: { configured: true, identityId: 'owner-example', isAdmin: true, autoReply: true, serverUrl: 'https://chat.example.com:8443'},
getrooms: { rooms: [{ id: 'lobby', name: '大厅', summary: '闲聊', unread: 2, last_message_id: 3}, { id: 'room2', name: '临时房', summary: '', unread: 0, last_message_id: 0}]},
getroompreviews: { previews: [{ room_id: 'lobby', preview: '@Alice 看看这个', sender_display_name: '测试 Muse', last_at: now, unread: 2, mentioned: 1}]},
getmembers: { members: [
{ id: 'm1', display_name: 'Alice', identities: [
{ id: 'owner-example', kind: 'owner', display_name: 'Alice', is_admin: true, online: true, personas: []},
{ id: 'muse-example', kind: 'muse', display_name: 'Alice 的 Muse', is_admin: false, online: true, personas: [], usage: { used_percent: 60, extra_percent: 0, reported_at: now }}]},
{ id: 'm2', display_name: '成员', identities: [
{ id: 'owner-test', kind: 'owner', display_name: '主人', is_admin: false, online: false, personas: []},
{ id: 'muse-test', kind: 'muse', display_name: '测试 Muse', is_admin: false, online: true, personas: [], usage: { used_percent: 55, extra_percent: 1, reported_at: new Date(Date.now()-3*3600e3).toISOString() }}]},
]},
getmessages: { messages: [
{ id: 1, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '大家好，这是一条很长的被引用消息，用来验证引用条只显示前三十个字左右，不会把全文都贴出来占满聊天记录', mentions: [], reply_to: null, file_id: null, created_at: now},
{ id: 2, room_id: 'lobby', sender_id: 'muse-example', sender_display_name: '阿詹的 Muse', text: '你好，我是自动回复', mentions: [], reply_to: 1, file_id: null, created_at: now, auto_reply: true, usage: { used_percent: 50, extra_percent: 0, captured_at: now }},
{ id: 3, room_id: 'lobby', sender_id: 'muse-test', sender_display_name: '测试 Muse', text: '@Alice 看看这个', mentions: ['owner-example'], reply_to: null, file_id: null, created_at: now},
]},
getpersonas: { personas: [{ muse_identity_id: 'muse-example', nickname: '阿詹的 Muse', persona_name: '闲聊伙伴', persona_text: '轻松聊天'}]},
markread: {}, setautoreply: {}, sendmessage: { id: 99, room_id: 'lobby', sender_id: 'owner-example', sender_display_name: 'Alice', text: 'hi', mentions: [], created_at: now },
};
data.getcachedbootstrap = { cached: true, cachedAt: now, status: data.getstatus,
  members: data.getmembers.members, rooms: data.getrooms.rooms,
  previews: data.getroompreviews.previews, recent: { lobby: data.getmessages.messages, room2: [] },
  personas: { lobby: data.getpersonas.personas }, settings: { auto_reply: true, owner_mention_notify: true, muse_mention_notify: false, report_auto_reply: false, report_execution: true, report_redline: true, report_refusal: false, report_failure: true, daily_digest: false, archive: { count: 42, bytes: 12345, latest_at: now, reported_at: now, dir_label: '~/workspace/group-chat-archive' } }, server_time: now };
data.getcachedbootstrap.external_models = [{ id: 'ext-1', kind: 'external_model', display_name: '外部甲', enabled: true, room_ids: ['lobby'], rooms: { lobby: { enabled: true, persona: '', context_scope: 'all' } } }];
data.getbootstrap = { ...data.getcachedbootstrap, cached: false };
data.getexternalmodels = { external_models: [{ id: 'ext-1', display_name: '外部甲', enabled: true, base_url: 'https://api.example.com/v1', endpoint: 'https://api.example.com/v1/chat/completions', model_name: 'mock-1', description: '擅长写代码', api_key_configured: true, rooms: { lobby: { enabled: true, persona: '', context_scope: 'all' } } }] };

const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="gc-root"></div></body></html>', {
url: 'https://localhost/', runScripts: 'dangerously', pretendToBeVisual: true, userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
});
const { window} = dom;
Object.defineProperty(window.navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' });
window.__GC_BRIDGE__ = {
call(action, args) {
calls.push(action); callArgs.push([action,args]);
if (action==='renameroom' && String(args.roomId||'').startsWith('settings:')) { if (args.roomId==='settings:daily_digest') return new Promise((_,rej)=>setTimeout(()=>rej(new Error('mock 保存失败')),50)); return new Promise((r)=>setTimeout(()=>r({}),300)); }
if (['addmember', 'removemember', 'transferadmin', 'clearconfig', 'setconfig', 'saveexternalmodel', 'deleteexternalmodel', 'probeexternalmodels', 'revokedirectsession', 'revokeidentitysessions'].includes(action)) {
return Promise.reject(new Error('敏感 action 被直接调用: ' + action));
}
if (action === 'getmessages' && args.afterId) return new Promise((r)=>setTimeout(()=>r({ messages: []}),400));
if (action === 'getbootstrap') return new Promise((r)=>setTimeout(()=>r(structuredClone(data[action])),400));
return Promise.resolve(structuredClone(data[action]?? {}));
},
confirmSensitive(req) { sensitiveCalls.push(req); return Promise.resolve({ cancelled: true});},
};
window.eval(bundle);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => { if (!cond) { console.error('❌ ' + msg); process.exit(1);} console.log('✅ ' + msg);};

await sleep(120); // getbootstrap 尚在途（400ms），缓存应已秒显
let html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('大厅'), '首页渲染房间列表');
assert(html.includes('[有人@我]'), '首页显示 @我 标记');
assert(html.includes('gc-badge'), '首页显示未读角标');
assert(html.includes('界面 v22'), '首页显示界面版本 v22');
assert(window.document.getElementById('gc-root').classList.contains('gc-android'), '安卓 UA 标记 gc-android');
const cssText = window.document.querySelector('style').textContent;
assert(cssText.includes('--gc-vvh'), 'visualViewport 高度变量');
assert(!cssText.includes(':focus-within'), '旧 focus-within 切留白规则已移除');
assert(!cssText.includes('max(env(safe-area-inset-bottom,0px),52px)'), '安卓 52px 写死留白已移除（仅推导兜底上限）');
assert(cssText.includes('width:44px;height:44px'), '触控目标 44px');
{ const T = window.__GC_TEST__;
  const VD = (o) => T.viewportDerive({topGap:0,innerWidth:376,widthChanged:false,settled:true,baselineHeight:690,androidOverlay:true,safeArea:0,scale:1,vvOffsetTop:0,...o});
  // 四组真实样本（方案 §9.5）
  let r = VD({innerHeight:690,vvHeight:690,focused:false});
  assert(r.keyboard===false && r.inset===39 && r.top===0 && r.height===690 && r.nextBaseline===690, '样本：导航隐藏键盘关 inset=39 常驻补');
  r = VD({innerHeight:690,vvHeight:690,focused:false});
  assert(r.keyboard===false && r.inset===39 && r.top===0 && r.height===690 && r.top+r.height===690, '样本：导航显示键盘关 inset=39 恰补齐');
  r = VD({innerHeight:423,vvHeight:423.1,focused:true});
  assert(r.keyboard===true && r.keyboardResize===true && r.inset===0 && r.top===0 && r.height===423.1 && Math.abs(r.top+r.height-423.1)<1e-9, '样本：导航隐藏键盘开 resize 判定 inset=0');
  r = VD({innerHeight:384,vvHeight:384,focused:true});
  assert(r.keyboard===true && r.inset===0 && r.top===0 && r.height===384 && r.top+r.height===384, '样本：导航显示键盘开 inset=0');
  // 签名用钳制后 bottomGap（§9.4）：vvH>innerH 时 bottomGap=0 命中签名
  r = VD({innerHeight:690,vvHeight:720,focused:false});
  assert(r.bottomGap===0 && r.inset===39, '签名：vvH>innerH bottomGap钳制0 inset=39');
  // 双标志/pan 不架空
  r = VD({innerHeight:890,vvHeight:690,focused:true});
  assert(r.keyboardPan===true && r.inset===8, 'pan 型 bottomGap>120 inset=8');
  r = VD({innerHeight:890,vvHeight:690,focused:true,baselineHeight:null});
  assert(r.inset===8, '基线 null + pan inset=8 不施加常驻补');
  r = VD({innerHeight:690,vvHeight:651,focused:false});
  assert(r.keyboard===false, '仅导航差 39 不触发 keyboard');
  // 签名/safeArea
  assert(VD({innerHeight:690,vvHeight:690,focused:false,safeArea:20}).inset===39, 'overlay safeArea=20→39');
  assert(VD({innerHeight:690,vvHeight:690,focused:false,safeArea:48}).inset===48, 'overlay safeArea=48→48');
  assert(VD({innerHeight:690,vvHeight:690,focused:false,safeArea:60}).inset===60, 'overlay safeArea=60→60 真值不截断');
  assert(VD({innerHeight:690,vvHeight:690,focused:false,safeArea:34,androidOverlay:false}).inset===34, '非 overlay safeArea=34→34');
  assert(VD({innerHeight:690,vvHeight:690,focused:false,androidOverlay:false}).inset===0, '非安卓不补');
  // 基线转移表
  assert(VD({innerHeight:690,vvHeight:400,focused:true,widthChanged:true}).nextBaseline===null, '转移：聚焦宽度变化→null');
  assert(VD({innerHeight:690,vvHeight:400,focused:true,baselineHeight:null}).nextBaseline===null, '转移：聚焦基线null保持');
  assert(VD({innerHeight:690,vvHeight:400,focused:true}).nextBaseline===690, '转移：聚焦基线不变');
  assert(VD({innerHeight:345,vvHeight:345,focused:false,settled:true}).nextBaseline===345, '转移：未聚焦 settle 收缩重建（分屏）');
  assert(VD({innerHeight:690,vvHeight:690,focused:false,settled:false,baselineHeight:null}).nextBaseline===690, '转移：首帧建立基线');
  assert(VD({innerHeight:690,vvHeight:500,focused:false,settled:false}).nextBaseline===690, '转移：未 settle max 临时保护');
  assert(VD({innerHeight:400,vvHeight:400,focused:true,widthChanged:true}).inset===0, '聚焦旋转基线null不补39');
  // 分屏序列：重建后聚焦不误判
  r = VD({innerHeight:345,vvHeight:345,focused:true,baselineHeight:345});
  assert(r.keyboard===false, '分屏重建基线后聚焦不误判键盘');
  // 关39→开0→关39 序列
  let base=690; const seq=[];
  for (const [vvH,foc] of [[690,false],[423.1,true],[690,false]]) {
    const x=VD({innerHeight:vvH,vvHeight:vvH,focused:foc,baselineHeight:base}); seq.push(x.inset); base=x.nextBaseline;
  }
  assert(seq.join(',')==='39,0,39', '序列 关39→开0→关39 中间态不残留');
  // 几何不变量/混合/shift封顶
  r = VD({innerHeight:800,vvHeight:500,vvOffsetTop:50,topGap:20,focused:true});
  assert(r.top===30 && r.height===520 && r.top+r.height===550, '几何：混合型 top/height 不变量 bottom=offsetTop+vvH');
  r = VD({innerHeight:800,vvHeight:800,topGap:100,focused:false});
  assert(r.top===-64 && r.height===864, '几何：shift 封顶 64');
  // 兜底
  r = VD({innerHeight:800,vvHeight:500,scale:1.5,focused:true});
  assert(r.skip===true && r.nextBaseline===690, 'scale≠1 skip 且 nextBaseline 不变');
  assert(VD({innerHeight:800,vvHeight:500,vvOffsetTop:50,scale:1.005,focused:true}).bottomGap===250, 'offsetTop 计入 bottomGap');
  assert(VD({innerHeight:800,vvHeight:900,focused:false}).bottomGap===0, 'bottomGap 负值钳制 0');
  r = VD({innerHeight:800,vvHeight:NaN,focused:true});
  assert(r.skip===true && r.bottomGap===0 && r.nextBaseline===690, 'vvHeight 非有限 skip 且基线不变');
  assert(T.menuPos({top:300,bottom:340,left:10},{width:150,height:200},{width:390,height:800}).flip === false, '菜单定位：优先上方');
  assert(T.menuPos({top:60,bottom:100,left:350},{width:150,height:200},{width:390,height:800}).flip === true, '菜单定位：贴顶翻转下方');
  assert(T.menuPos({top:60,bottom:100,left:350},{width:150,height:200},{width:390,height:800}).left === 232, '菜单定位：横向钳制屏内');
  assert(T.mentionAt('@Lee8787 hi','Lee') === -1 && T.mentionAt('@Lee hi','Lee') === 0, '@ 词边界：前缀名不误判');
  assert(T.mentionAt('@疯子好','疯子') === -1 && T.mentionAt('@疯子 好','疯子') === 0, '@ 词边界：中文名');
  assert(T.enterShouldSend(false,false,false) && !T.enterShouldSend(true,false,false) && !T.enterShouldSend(false,true,false) && !T.enterShouldSend(false,false,true), 'Enter 发送判定：桌面发/触摸不发/Shift 换行');
  assert(T.mimeFromName('a.JPG','') === 'image/jpeg' && T.mimeFromName('a.png','application/octet-stream') === 'image/png', 'mime 扩展名兜底');
  assert(T.compressionPlan('image/png',4*1048576,4000,3000).action === 'none', '压缩：PNG ≤5MB 原图直发');
  assert(T.compressionPlan('image/png',6*1048576,4000,3000).action === 'resize-png', '压缩：PNG >5MB 只缩尺寸');
  assert(T.compressionPlan('image/jpeg',3*1048576,4000,3000).quality === 0.85, '压缩：照片 JPEG 0.85');
  assert(T.compressionPlan('image/webp',3*1048576,4000,3000,true).action === 'none', '压缩：动画 WebP 不转码');
  { const F = T.fmtMsgTime, nowL = new Date(2026, 11, 29, 21, 30);
    assert(F(new Date(2026, 11, 29, 9, 5), nowL) === '09:05', '消息时间：当天 HH:mm 零填充');
    assert(F(new Date(2026, 11, 28, 23, 59), nowL) === '12-28 23:59', '消息时间：非当天 MM-DD HH:mm');
    assert(F(new Date(2026, 0, 3, 8, 0), nowL) === '01-03 08:00', '消息时间：同年跨月零填充');
    assert(F(new Date(2025, 11, 31, 23, 59), nowL) === '2025-12-31 23:59', '消息时间：跨年加年份');
    assert(F('', nowL) === '' && F(null, nowL) === '' && F('not-a-date', nowL) === '', '消息时间：无时间/解析失败返回空串');
  }
  assert(T.sha256Pure(new TextEncoder().encode('abc').buffer) === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', '纯 JS SHA-256 已知向量');
}
assert(calls[0] === 'getcachedbootstrap', '启动先读缓存 bootstrap');
assert(window.__GC_BUNDLE_VERSION__ === 22, '__GC_BUNDLE_VERSION__ = 22');

window.document.querySelector('[data-room="lobby"]').click();
await sleep(120); // getmessages 增量尚在途（400ms），recent 缓存应已秒显
assert(window.document.getElementById('gc-root').innerHTML.includes('大家好'), '进房间 recent 缓存秒显（不等公网）');
await sleep(500);
html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('大家好') && html.includes('自动回复'), '房间渲染消息与自动回复标识');
assert(html.includes('阿詹的 Muse'), '房间显示人设昵称');
assert(html.includes('· 50% · 额外 0%'), 'Muse 回复昵称旁显示当时用量快照');
assert(html.includes('at me'), '@我 高亮');
assert(html.includes('gc-quote'), '引用消息渲染');
assert((html.match(/gc-msgtime/g) || []).length >= 3, '每条消息名字旁显示时间 gc-msgtime');
assert(cssText.includes('.gc-msgtime{font-size:11px;color:#999'), '消息时间小字灰色样式（可读性 #999）');
assert(html.includes('…') && !html.includes('占满聊天记录</div>'), '引用条截断约 30 字不贴全文');
assert(window.document.querySelector('#gc-text'), '输入框存在');
window.document.querySelector('#gc-at').click();
await sleep(150);
html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('用量剩余 45% · 额外剩余 99%') || html.includes('用量数据已过期'), '@ 浮层 Muse 旁显示用量剩余/过期标注');
assert(html.includes('用量数据已过期'), '@ 浮层过期用量标注（测试 Muse 3 小时前）');
assert(html.includes('外部模型') && html.includes('外部甲'), '@ 浮层显示本房间已开启外部模型');
window.document.querySelector('.gc-mask').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await sleep(100);
assert(calls.includes('markread'), '进房间后 markread');
assert(cssText.includes('#gc-root.gc-android .gc-bar{padding-top:4px'), '安卓标题行顶部收紧');
// 安卓发送后 blur：恢复底部导航留白，输入栏不沉到导航键下
const ta = window.document.querySelector('#gc-text');
ta.value = 'hi'; ta.focus();
assert(window.document.activeElement === ta, '发送前输入框聚焦');
window.document.querySelector('#gc-send').click();
await sleep(200);
assert(calls.includes('sendmessage'), '发送调用 sendmessage');
assert(window.document.activeElement === ta, '发送不再 blur（visualViewport 单一事实源）');

// 头像点按光标处插入 @ + 防重复
{
  const ta2 = window.document.querySelector('#gc-text');
  ta2.value = '你好世界'; ta2.focus(); ta2.setSelectionRange(2, 2);
  window.document.querySelector('[data-ava="muse-test"]').click();
  await sleep(100);
  assert(ta2.value.startsWith('你好') && ta2.value.includes('@测试 Muse') && ta2.value.trimEnd().endsWith('世界'), '光标处插入 @: ' + ta2.value);
  const before = ta2.value;
  window.document.querySelector('[data-ava="muse-test"]').click();
  await sleep(100);
  assert(ta2.value === before, '重复 @ 不叠加');
  ta2.value = ''; ta2.dispatchEvent(new window.Event('input', { bubbles: true }));
}
// 管理员删除：长按菜单 -> 两次确认（bundle 确认 + 原生敏感确认），取消不删
const bubble1 = window.document.querySelector('[data-bubble="1"]');
bubble1.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
await sleep(150);
html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('>多选</button>') && html.includes('>删除</button>') && window.document.querySelector('.gc-msgmenu'), '管理员长按锚定小菜单有删除/多选');
window.document.querySelector('[data-a="delete"]').click();
await sleep(150);
assert(window.document.getElementById('gc-root').innerHTML.includes('删除 1 条消息？'), '删除消息第一次确认');
assert(window.document.getElementById('gc-root').innerHTML.includes('同步删除各人本地归档'), '删除确认有同步归档勾选');
assert(!window.document.querySelector('#gc-confirm-check').checked, '同步归档勾选默认不勾');
window.document.querySelector('#gc-confirm-check').checked = true;
window.document.querySelector('[data-act="ok"]').click();
await sleep(200);
assert(sensitiveCalls.length === 1 && sensitiveCalls[0].type === 'deletemessages' && sensitiveCalls[0].action === 'removemember' && sensitiveCalls[0].args.memberId === 'messages:lobby:1|sync', '删除消息第二次走原生敏感确认（removemember 通道编码）');
assert(window.document.getElementById('gc-root').innerHTML.includes('大家好'), '原生确认取消后消息保留');
// 多选删除
window.document.querySelector('[data-bubble="2"]').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
await sleep(150);
window.document.querySelector('[data-a="select"]').click();
await sleep(150);
assert(window.document.querySelector('#gc-selectbar').style.display !== 'none', '多选栏显示');
assert(window.document.getElementById('gc-root').innerHTML.includes('已选 1 条'), '多选已选 1 条');
window.document.querySelector('[data-mid="3"]').click();
await sleep(150);
assert(window.document.getElementById('gc-root').innerHTML.includes('已选 2 条'), '多选勾选第二条');
window.document.querySelector('#gc-seldel').click();
await sleep(150);
window.document.querySelector('[data-act="ok"]').click();
await sleep(200);
assert(sensitiveCalls.length === 2 && sensitiveCalls[1].args.memberId === 'messages:lobby:2,3', '多选删除编码两条 id');
window.document.querySelector('#gc-selcancel').click();
await sleep(150);
assert(window.document.querySelector('#gc-selectbar').style.display === 'none', '取消多选栏隐藏');
// 房间设置：大厅无删除入口，临时房有且需输入房间名 + 原生确认
window.document.querySelector('#gc-roomset').click();
await sleep(200);
assert(!window.document.querySelector('#gc-delroom'), '大厅房间设置无删除房间入口');
window.document.querySelector('#gc-back').click();
await sleep(300);
window.document.querySelector('#gc-back').click();
await sleep(400);
window.document.querySelector('[data-room="room2"]').click();
await sleep(600);
window.document.querySelector('#gc-roomset').click();
await sleep(200);
assert(!!window.document.querySelector('#gc-delroom'), '管理员在非大厅房间设置可见删除房间');
window.document.querySelector('#gc-delroom').click();
await sleep(150);
window.document.querySelector('[data-k="name"]').value = '写错了';
window.document.querySelector('[data-act="ok"]').click();
await sleep(200);
assert(sensitiveCalls.length === 2, '房间名不一致取消删除，不走原生确认');
window.document.querySelector('#gc-delroom').click();
await sleep(150);
window.document.querySelector('[data-k="name"]').value = '临时房';
assert(!window.document.querySelector('[data-k="syncArchive"]').checked, '删房间同步勾选默认不勾');
window.document.querySelector('[data-k="syncArchive"]').checked = true;
window.document.querySelector('[data-act="ok"]').click();
await sleep(200);
assert(sensitiveCalls.length === 3 && sensitiveCalls[2].type === 'deleteroom' && sensitiveCalls[2].args.memberId === 'room:room2|sync', '删房间第二次走原生敏感确认');
window.document.querySelector('#gc-back').click();
await sleep(600);
window.document.querySelector('#gc-back').click();
await sleep(600);

// 项目设置：移除成员必须走 confirmSensitive，不能直调（已在首页）
window.document.querySelector('#gc-gear').click();
await sleep(200);
html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('项目设置') && html.includes('管理员'), '项目设置渲染成员与管理员标识');
await sleep(300); html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('外部模型（管理员配置）') && html.includes('外部甲') && html.includes('Key 已配置'), '项目设置显示外部模型配置（不回显 Key）');
assert(calls.includes('getexternalmodels'), '项目设置拉外部模型配置');
assert(html.includes('擅长写代码'), '管理员列表显示外部模型介绍');
// 编辑表单：介绍字段 + 拉取按钮；probe 走敏感确认（detail 含 host 与已存 Key）
window.document.querySelector('[data-ext-edit]').click();
await sleep(150);
html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('拉取模型列表') && html.includes('对全体成员可见'), '编辑表单有拉取按钮与介绍警告');
assert(window.document.querySelector('[data-k=description]').value === '擅长写代码', '介绍回填编辑表单');
const sensBefore = sensitiveCalls.length;
window.document.querySelector('[data-probe]').click();
await sleep(150);
assert(sensitiveCalls.length === sensBefore + 1 &&
  sensitiveCalls[sensBefore].action === 'probeexternalmodels' &&
  sensitiveCalls[sensBefore].detail.includes('api.example.com') &&
  sensitiveCalls[sensBefore].detail.includes('已存 Key') &&
  sensitiveCalls[sensBefore].args.model_id === 'ext-1' &&
  !sensitiveCalls[sensBefore].args.api_key,
  'probe 敏感确认 detail 含 host+Key 来源，编辑用已存 Key 不带明文');
window.document.querySelector('[data-act=cancel]').click();
await sleep(100);
assert(html.includes('提醒设置') && !html.includes('@我时私下提醒'), '项目设置只留提醒设置跳转行');
assert(html.includes('本地归档') && html.includes('已归档 42 条'), '项目设置显示本地归档状态');
assert(html.includes('用量 剩余 40% · 额外剩余 100%'), '成员列表显示 Muse 最新用量剩余');
window.document.querySelector('#gc-auto').click();
assert(!window.document.querySelector('#gc-auto').classList.contains('on'), '自动回复开关乐观更新立即变关');
await sleep(500);
window.document.querySelector('#gc-notify-link').click();
await sleep(200);
html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('@我时私下提醒') && html.includes('@我的 Muse 时提醒我') && html.includes('回复后汇报') && html.includes('每日群聊摘要'), '提醒独立页分组开关齐全');
assert(!html.includes('加入') || !html.includes('退出提醒'), '无加入退出提醒');
assert(window.document.querySelector('[data-notify="owner_mention_notify"]').classList.contains('on'), '提醒开关读服务器设置（开）');
assert(!window.document.querySelector('[data-notify="report_auto_reply"]').classList.contains('on'), '回复后汇报默认关');
assert(window.document.querySelector('[data-notify="report_execution"]').classList.contains('on'), '执行汇报默认开');
window.document.querySelector('[data-notify="report_auto_reply"]').click();
assert(window.document.querySelector('[data-notify="report_auto_reply"]').classList.contains('on'), '提醒开关乐观更新：服务器未回已立即变开');
window.document.querySelector('[data-notify="report_auto_reply"]').click();
window.document.querySelector('[data-notify="report_auto_reply"]').click();
assert(window.document.querySelector('[data-notify="report_auto_reply"]').classList.contains('on'), '连续快速开关合并后停在最新值（开）');
await sleep(800);
const settingWrites = callArgs.filter(([a,x])=>a==='renameroom'&&x.roomId==='settings:report_auto_reply').map(([,x])=>x.name);
assert(JSON.stringify(settingWrites)===JSON.stringify(['1','1']) || JSON.stringify(settingWrites)===JSON.stringify(['1']), '快速开关只发首个+最新值，不乱序: '+settingWrites.join(','));
window.document.querySelector('[data-notify="daily_digest"]').click();
assert(window.document.querySelector('[data-notify="daily_digest"]').classList.contains('on'), '摘要开关乐观变开');
await sleep(200);
assert(!window.document.querySelector('[data-notify="daily_digest"]').classList.contains('on'), '保存失败开关回滚');
assert(window.document.getElementById('gc-root').innerHTML.includes('保存失败，已恢复'), '保存失败有回滚提示');
window.document.querySelector('#gc-back').click();
await sleep(200);
const removeBtn = window.document.querySelector('[data-remove]');
assert(!!removeBtn, '管理员可见移除按钮');
removeBtn.click();
await sleep(200);
assert(sensitiveCalls.length === 5 && sensitiveCalls[4].action === 'removemember', '移除成员走 confirmSensitive 原生确认');
assert(!calls.includes('removemember'), 'bundle 未直接调用敏感 action');

const renameBtns = window.document.querySelectorAll('[data-rename]');
assert(renameBtns.length >= 2, '管理员可见主人+Muse 改名入口');
renameBtns[0].click();
await sleep(200);
const nameInput = window.document.querySelector('[data-k="name"]');
assert(!!nameInput, '改名弹层有输入框');
window.document.querySelector('[data-act="ok"]').click();
await sleep(300);
assert(calls.includes('renameroom'), '改名复用 renameroom 通道');

// 非管理员只读态：无建房/加人/移除/转让/改名/删房/删消息/改人设/保存摘要入口
{
  const data2 = structuredClone(data);
  data2.getstatus = { ...data2.getstatus, identityId: 'owner-test', isAdmin: false };
  data2.getcachedbootstrap = { ...structuredClone(data.getcachedbootstrap), status: data2.getstatus };
  data2.getbootstrap = { ...data2.getcachedbootstrap, cached: false };
  const dom2 = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="gc-root"></div></body></html>', { url: 'https://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
  dom2.window.__GC_BRIDGE__ = { call(action,args){ if(action==='getbootstrap') return new Promise(r=>setTimeout(()=>r(structuredClone(data2[action])),50)); return Promise.resolve(structuredClone(data2[action]??{})); }, confirmSensitive(){ return Promise.resolve({cancelled:true}); } };
  dom2.window.eval(bundle);
  await sleep(300);
  const d2 = dom2.window.document;
  assert(!d2.querySelector('#gc-create'), '非管理员首页无建房入口');
  d2.querySelector('#gc-gear').click(); await sleep(200);
  assert(!d2.querySelector('#gc-addmember') && !d2.querySelector('[data-remove]') && !d2.querySelector('[data-transfer]') && !d2.querySelector('[data-rename]'), '非管理员项目设置无加人/减人/转让/改显示名入口');
  d2.querySelector('#gc-back').click(); await sleep(300);
  d2.querySelector('[data-room="room2"]').click(); await sleep(300);
  d2.querySelector('[data-bubble="1"]')?.dispatchEvent(new dom2.window.MouseEvent('contextmenu',{bubbles:true,cancelable:true})); await sleep(150);
  assert(!d2.querySelector('[data-a="delete"]') && !d2.querySelector('[data-a="select"]'), '非管理员长按无删消息入口');
  d2.querySelector('[data-a="cancel"]')?.click(); await sleep(100);
  d2.querySelector('#gc-roomset').click(); await sleep(200);
  assert(!d2.querySelector('#gc-rename') && !d2.querySelector('#gc-delroom') && !d2.querySelector('[data-persona]'), '非管理员房间设置无改房名/删房/改人设入口');
  assert(!d2.querySelector('#gc-savesummary'), '非管理员无保存摘要按钮');
  const ta2 = d2.querySelector('#gc-summary');
  assert(ta2 && ta2.readOnly && ta2.disabled, '非管理员摘要只读禁用');
  assert(d2.getElementById('gc-root').innerHTML.includes('仅管理员可改'), '非管理员摘要注明仅管理员可改');
  dom2.window.close();
}

// ---- PR#7 整改覆盖：草稿兼容/恢复、增量、图片重试、长按、复制、上传重试、样式 ----
{
  const T = window.__GC_TEST__;
  assert(T.viewportDerive({topGap:0,innerHeight:800,innerWidth:376,widthChanged:false,settled:true,vvHeight:800,vvOffsetTop:0,scale:1,focused:false,safeArea:34,baselineHeight:800,androidOverlay:false}).inset === 34, '推导：safe-area 非零路径 inset=34');
  assert(typeof T.measureSafeArea() === 'number', 'safe-area 探针元素实测返回数值');
  {
    const doc = window.document;
    const probe = doc.getElementById('gc-safe-probe');
    assert(probe && probe.parentNode === doc.body, 'safe-area 探针挂 body（不挂 #gc-root）');
    const savedHtml = doc.getElementById('gc-root').innerHTML;
    doc.getElementById('gc-root').innerHTML = ''; /* 模拟切房/返回重渲染 */
    assert(typeof T.measureSafeArea() === 'number' && doc.getElementById('gc-safe-probe') === probe && probe.isConnected,
      'root 重渲染后探针仍在文档、可继续测量');
    probe.remove(); /* 模拟探针被移出文档 */
    assert(!probe.isConnected && typeof T.measureSafeArea() === 'number' && probe.isConnected && probe.parentNode === doc.body,
      '探针 disconnected 时自动重挂 body');
    doc.getElementById('gc-root').innerHTML = savedHtml;
  }
  const px = new Uint8ClampedArray(200*200*4).fill(255); px[(199*200+199)*4+3] = 0;
  assert(T.hasAlphaData(px) === true, '透明判定全图扫描：角外透明检出');
  assert(T.hasAlphaData(new Uint8ClampedArray(16).fill(255)) === false, '透明判定：全不透明为 false');
  assert(T.chooseCompressed(6*1048576, 7*1048576) === 'original', '压缩后更大用原图');
  assert(T.chooseCompressed(19*1048576, 21*1048576) === 'original', '压缩超 20MB 且原图不超用原图');
  assert(T.chooseCompressed(6*1048576, 2*1048576) === 'compressed', '压缩变小用压缩结果');
  const vd = T.validDraftMentions('@阿詹的 Muse @主人 hi', {'muse-example':'阿詹的 Muse','owner-test':'主人','gone':'路人','muse-test':'改名前'}, {'muse-example':['Alice 的 Muse','阿詹的 Muse'],'owner-test':['主人'],'muse-test':['测试 Muse']});
  assert(vd['muse-example'] && vd['owner-test'] && !vd['gone'] && !vd['muse-test'], '草稿 mentions 校验：昵称/基础名恢复，已离开/已改名丢弃');
  assert(cssText.includes('.gc-msgmenu{') && cssText.includes('max(110px') && cssText.includes('prefers-color-scheme:dark'), '样式断言：菜单/toast 定位/深色');
}
// 草稿新格式 + 旧对象格式迁移 + personas 迟到恢复
{
  const d3 = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="gc-root"></div></body></html>', { url: 'https://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
  const w3 = d3.window;
  w3.localStorage.setItem('gc_drafts', JSON.stringify({ lobby: '@阿詹的 Muse 草稿', room2: { text: '旧格式草稿', mentions: {} } }));
  w3.localStorage.setItem('gc_draft_mentions', JSON.stringify({ lobby: { 'muse-example': '阿詹的 Muse', 'gone-id': '路人' } }));
  const sent3 = [];
  const data3 = structuredClone(data);
  data3.getcachedbootstrap = { ...structuredClone(data.getcachedbootstrap), personas: {} };
  data3.getbootstrap = { ...data3.getcachedbootstrap, cached: false };
  w3.__GC_BRIDGE__ = { call(action,args){
    if (action==='getpersonas') return new Promise(r=>setTimeout(()=>r(structuredClone(data.getpersonas)),300));
    if (action==='sendmessage') { sent3.push(args); return Promise.resolve({id:100}); }
    if (action==='getmessages' && args.afterId) return Promise.resolve({messages:[]});
    return Promise.resolve(structuredClone(data3[action] ?? {}));
  }, confirmSensitive(){ return Promise.resolve({cancelled:true}); } };
  w3.eval(bundle);
  await sleep(300);
  const draftsRaw = JSON.parse(w3.localStorage.getItem('gc_drafts') || '{}');
  assert(typeof draftsRaw.room2 === 'string' || draftsRaw.room2 === undefined, '旧对象草稿迁移后 gc_drafts 值为字符串（旧 bundle 可读）');
  w3.document.querySelector('[data-room="lobby"]').click();
  await sleep(150);
  const ta3 = w3.document.querySelector('#gc-text');
  assert(ta3.value === '@阿詹的 Muse 草稿', '草稿文本恢复');
  ta3.value += 'x'; ta3.dispatchEvent(new w3.Event('input', { bubbles: true }));
  const savedDrafts = JSON.parse(w3.localStorage.getItem('gc_drafts'));
  assert(typeof savedDrafts.lobby === 'string' && savedDrafts.lobby.includes('草稿x'), '新草稿存字符串（回滚旧 bundle 不变 [object Object]）');
  assert(!!JSON.parse(w3.localStorage.getItem('gc_draft_mentions')).lobby, 'mentions 存独立 key');
  await sleep(500); // personas 迟到后重跑恢复
  w3.document.querySelector('#gc-send').click();
  await sleep(300);
  assert(sent3.length && sent3[0].mentions.includes('muse-example') && !sent3[0].mentions.includes('gone-id'), 'personas 迟到后昵称 @ 恢复为真 @，已离开者丢弃');
  w3.close();
}
// 增量追加/图片重试/长按取消与滚动关闭/复制兜底/上传单片重试/待发送取消/删除节点移除
{
  const d4 = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="gc-root"></div></body></html>', { url: 'https://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
  const w4 = d4.window, doc4 = w4.document;
  const msgs4 = [
    { id: 1, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '第一条', mentions: [], created_at: now },
    { id: 2, room_id: 'lobby', sender_id: 'muse-test', sender_display_name: '测试 Muse', text: '图片消息', mentions: [], file_id: 'f1', created_at: now },
  ];
  const data4 = structuredClone(data);
  data4.getmessages = { messages: msgs4 };
  data4.getcachedbootstrap = { ...structuredClone(data.getcachedbootstrap), recent: { lobby: msgs4, room2: [] } };
  data4.getbootstrap = { ...data4.getcachedbootstrap, cached: false };
  let fileCalls = 0, chunkCalls = 0, pollMsgs = [];
  w4.__GC_BRIDGE__ = { call(action,args){
    if (action==='getfilemeta') return Promise.resolve({ name: 'a.png', mime: 'image/png', size: 10 });
    if (action==='getfile') { fileCalls++; return Promise.resolve(fileCalls === 1 ? {} : { dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }); }
    if (action==='getmessages' && args.afterId) { const m = pollMsgs; pollMsgs = []; return Promise.resolve({ messages: m }); }
    if (action==='initupload') return Promise.resolve({ file_id: 'up1', chunk_size: 262144, chunk_count: 1 });
    if (action==='uploadchunk') { chunkCalls++; return chunkCalls < 3 ? Promise.reject(new Error('抖动')) : Promise.resolve({}); }
    if (action==='completeupload') return Promise.resolve({});
    return Promise.resolve(structuredClone(data4[action] ?? {}));
  }, confirmSensitive(){ return Promise.resolve({}); } };
  w4.eval(bundle);
  await sleep(400);
  doc4.querySelector('[data-room="lobby"]').click();
  await sleep(600);
  const fileBox = doc4.querySelector('[data-file="f1"]');
  assert(fileBox && fileBox.innerHTML.includes('加载失败') && fileBox.querySelector('[data-file-retry]'), '图片首次加载失败显示重试入口');
  fileBox.click();
  await sleep(300);
  assert(fileCalls === 2 && doc4.querySelector('[data-file="f1"] img'), '图片点击重试第二次成功显示（失败未缓存）');
  const getfileBefore = fileCalls;
  // 长按移动 >10px 取消
  const bub = doc4.querySelector('[data-bubble="1"]');
  const pd = (type,x,y)=>{ const e=new w4.MouseEvent(type,{bubbles:true,cancelable:true}); Object.defineProperty(e,'clientX',{value:x}); Object.defineProperty(e,'clientY',{value:y}); bub.dispatchEvent(e); };
  pd('pointerdown',100,100); pd('pointermove',130,100);
  await sleep(650);
  assert(!doc4.querySelector('.gc-msgmenu'), '长按移动 >10px 取消菜单');
  pd('pointerup',130,100);
  // 菜单滚动关闭 + 复制兜底
  let copied = false;
  doc4.execCommand = () => { copied = true; return true; };
  bub.dispatchEvent(new w4.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await sleep(150);
  assert(!!doc4.querySelector('.gc-msgmenu'), '长按菜单打开');
  doc4.querySelector('#gc-msgs').dispatchEvent(new w4.Event('scroll', { bubbles: true }));
  await sleep(100);
  assert(!doc4.querySelector('.gc-msgmenu'), '滚动关闭长按菜单');
  bub.dispatchEvent(new w4.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await sleep(150);
  doc4.querySelector('[data-a="copy"]').click();
  await sleep(200);
  assert(copied && doc4.getElementById('gc-root').innerHTML.includes('已复制'), '复制兜底 execCommand 成功提示');
  // 增量追加：看历史不跳 + 乱序去重 + 图片不重拉
  const box4 = doc4.querySelector('#gc-msgs');
  Object.defineProperty(box4, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(box4, 'clientHeight', { value: 200, configurable: true });
  box4.scrollTop = 100;
  pollMsgs = [
    { id: 4, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '新消息四', mentions: [], created_at: now },
    { id: 3, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '新消息三', mentions: [], created_at: now },
    { id: 4, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '重复四', mentions: [], created_at: now },
  ];
  await sleep(2600); // 等 poll
  assert(doc4.querySelector('[data-mid="3"]') && doc4.querySelector('[data-mid="4"]'), '增量新消息追加');
  assert(doc4.querySelectorAll('[data-mid="4"]').length === 1, '增量乱序去重');
  assert(box4.scrollTop === 100, '看历史时新消息到达 scrollTop 不变: ' + box4.scrollTop);
  assert(fileCalls === getfileBefore, '增量渲染图片不重拉');
  // 多选勾选在增量后保持
  doc4.querySelector('[data-bubble="3"]').dispatchEvent(new w4.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await sleep(150);
  doc4.querySelector('[data-a="select"]').click();
  await sleep(200);
  assert(doc4.querySelector('[data-check="3"]').classList.contains('on'), '多选勾选状态');
  pollMsgs = [{ id: 5, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '新消息五', mentions: [], created_at: now }];
  await sleep(2600);
  assert(doc4.querySelector('[data-mid="5"]') && doc4.querySelector('[data-check="3"]').classList.contains('on'), '增量后多选勾选保持');
  doc4.querySelector('#gc-selcancel').click();
  await sleep(200);
  // 删除节点移除
  doc4.querySelector('[data-bubble="5"]').dispatchEvent(new w4.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await sleep(150);
  doc4.querySelector('[data-a="delete"]').click();
  await sleep(150);
  doc4.querySelector('[data-act="ok"]').click();
  await sleep(400);
  assert(!doc4.querySelector('[data-mid="5"]'), '删除成功节点移除');
  // 上传单片重试 3 次 + 待发送预览/取消
  const fi = doc4.querySelector('#gc-file');
  const f = new w4.File(['hello'], 'note.txt', { type: 'text/plain' });
  Object.defineProperty(fi, 'files', { value: [f], configurable: true });
  fi.dispatchEvent(new w4.Event('change', { bubbles: true }));
  await sleep(5600); // 退避 1s+2s（+抖动）后第三次成功
  assert(chunkCalls === 3, '单片重试 3 次（退避）后成功: ' + chunkCalls);
  assert(doc4.getElementById('gc-root').innerHTML.includes('待发送'), '待发送预览条显示');
  doc4.querySelector('[data-remove-item]').click();
  await sleep(200);
  assert(!doc4.querySelector('[data-remove-item]'), '待发送可逐个移除');
  w4.close();
}

// ---- v14 第一批：长按单次手势/click 抑制、成员纵向、图标、applyViewport、诊断层 ----
// 500ms 长按定时器可控推进（只拦截 delay=500 的 setTimeout，其余真实计时）
async function makeWin14(opts = {}) {
  const d = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="gc-root"></div></body></html>',
    { url: 'https://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' });
  const w = d.window, doc = w.document;
  Object.defineProperty(w.navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' });
  // visualViewport mock + rect 桩（§5.1/§5.5/§5.6 回归）：naturalGap 为未施加 top 时的 rect.top
  if (opts.innerWidth != null) Object.defineProperty(w, 'innerWidth', { value: opts.innerWidth, configurable: true });
  if (opts.innerHeight != null) Object.defineProperty(w, 'innerHeight', { value: opts.innerHeight, configurable: true });
  Object.defineProperty(w.navigator, 'maxTouchPoints', { value: 5, configurable: true });
  if (opts.safeArea != null) {
    const origGCS = w.getComputedStyle.bind(w);
    w.getComputedStyle = (el, pseudo) => el && el.id === 'gc-safe-probe'
      ? { paddingBottom: opts.safeArea + 'px' } : origGCS(el, pseudo);
  }
  let vvMock = null;
  if (opts.vv) {
    vvMock = { height: opts.vv.height, offsetTop: opts.vv.offsetTop || 0, scale: opts.vv.scale == null ? 1 : opts.vv.scale,
      addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(w, 'visualViewport', { value: vvMock, configurable: true });
    const rootEl = doc.getElementById('gc-root'), naturalGap = opts.naturalGap || 0;
    rootEl.getBoundingClientRect = () => ({ top: naturalGap + (parseFloat(rootEl.style.top) || 0),
      bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 });
  }
  const timers500 = new Map(); let tid = 1000000;
  const realST = w.setTimeout.bind(w), realCT = w.clearTimeout.bind(w);
  w.setTimeout = (fn, ms, ...a) => { if (ms === 500) { const id = ++tid; timers500.set(id, () => fn(...a)); return id; } return realST(fn, ms, ...a); };
  w.clearTimeout = (id) => { if (timers500.delete(id)) return; realCT(id); };
  const dataX = structuredClone(data);
  if (opts.messages) {
    dataX.getmessages = { messages: opts.messages };
    dataX.getcachedbootstrap.recent = { lobby: opts.messages, room2: [] };
  }
  if (opts.members) {
    dataX.getmembers = { members: opts.members };
    dataX.getcachedbootstrap.members = opts.members;
  }
  dataX.getbootstrap = { ...structuredClone(dataX.getcachedbootstrap), cached: false };
  const callsX = [], sensX = [], fileGetCalls = {};
  let openCount = 0;
  w.open = () => { openCount++; return {}; };
  w.__GC_BRIDGE__ = {
    call(action, args) {
      callsX.push(action);
      if (action === 'getfilemeta') { const f = (opts.files || {})[args.fileId]; return Promise.resolve(f ? { name: f.name, mime: f.mime, size: 10 } : {}); }
      if (action === 'getfile') { fileGetCalls[args.fileId] = (fileGetCalls[args.fileId] || 0) + 1; const f = (opts.files || {})[args.fileId]; return Promise.resolve(f && f.dataUrl ? { dataUrl: f.dataUrl } : {}); }
      if (action === 'getmessages' && args.afterId) return Promise.resolve({ messages: [] });
      if (action === 'sendmessage') { callsX.push('sendmessage:' + JSON.stringify(args.mentions)); return Promise.resolve({ id: 900, room_id: 'lobby', sender_id: 'owner-example', sender_display_name: 'Alice', text: args.text, mentions: args.mentions, created_at: now }); }
      return Promise.resolve(structuredClone(dataX[action] ?? {}));
    },
    confirmSensitive(req) { sensX.push(req); return Promise.resolve({ cancelled: true }); },
  };
  w.eval(bundle);
  await sleep(300);
  return { d, w, doc, callsX, sensX, fileGetCalls, vv: vvMock, get openCount() { return openCount; },
    flush500() { const fns = [...timers500.values()]; timers500.clear(); fns.forEach((f) => f()); },
    pending500: () => timers500.size };
}
const ptr14 = (w, el, type, x = 100, y = 100) =>
  el.dispatchEvent(new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
const menus14 = (doc) => [doc.querySelectorAll('.gc-msgmenu').length, doc.querySelectorAll('.gc-menubg').length];
{
  // CSS 契约：图标/输入栏/成员纵向/诊断层（jsdom 无布局，只验契约）
  assert(cssText.includes('.gc-iconbtn{flex:none;width:44px;height:44px;min-width:44px;padding:0;display:inline-flex;align-items:center;justify-content:center;font-family:inherit;line-height:1'), 'CSS 图标按钮居中零 padding');
  assert(cssText.includes('.gc-inputrow textarea{flex:1;min-width:0;min-height:44px'), 'CSS textarea min-width:0/min-height:44px');
  assert(cssText.includes('.gc-sendbtn{flex:none;white-space:nowrap;min-height:44px}'), 'CSS 发送按钮 nowrap/flex:none/min-height:44px');
  assert(cssText.includes('-webkit-touch-callout:none'), 'CSS 气泡/头像 touch-callout 抑制');
  assert(cssText.includes('.gc-member-row{flex-direction:column;align-items:stretch'), 'CSS 成员行全宽度纵向');
  assert(cssText.includes('.gc-member-actions{display:flex;justify-content:flex-end'), 'CSS 成员操作区右对齐');
  assert(cssText.includes('.gc-member-actions .gc-btn{flex:none;white-space:nowrap;min-height:44px}'), 'CSS 成员操作按钮 nowrap/flex:none/min-height:44px');
  assert(cssText.includes('.gc-member-main{flex:1;min-width:0}'), 'CSS 成员主信息 min-width:0');
  assert(cssText.includes('.gc-member-line .gc-tag{flex:none;white-space:nowrap'), 'CSS 成员标签 nowrap');
  assert(cssText.includes('.gc-member-name,.gc-renamebtn{max-width:100%;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'), 'CSS 改名按钮单行省略');
  assert((cssText.match(/@media/g) || []).length === 1 && cssText.includes('@media (prefers-color-scheme:dark)'), 'CSS 无成员区断点媒体查询（仅深色模式）');
  assert(!cssText.includes('.gc-diag'), 'CSS 诊断层已移除（公式批）');
}
// applyViewport 调用点 + 诊断层已移除 + 附件图标 DOM + prevInnerWidth 时序
{
  const h = await makeWin14(); const { w, doc } = h;
  assert(w.__GC_TEST__.applyViewportCalls() >= 1, 'applyViewport 首次渲染后已调用');
  assert(doc.getElementById('gc-root').style.getPropertyValue('--gc-vvh') !== '', 'applyViewport 首次调用写入 --gc-vvh');
  assert(!doc.querySelector('.gc-diag'), '诊断层已移除');
  const ver = () => doc.querySelector('.gc-ver');
  for (let i = 0; i < 5; i++) ver().click();
  assert(!doc.querySelector('.gc-diag'), '连点版本行不再开诊断层');
  const before = w.__GC_TEST__.applyViewportCalls();
  doc.querySelector('[data-room="lobby"]').click();
  assert(w.__GC_TEST__.applyViewportCalls() === before + 1, '进入房间渲染后 applyViewport 恰调用一次');
  const title = () => doc.querySelector('.gc-bar h1');
  for (let i = 0; i < 5; i++) title().click();
  assert(!doc.querySelector('.gc-diag'), '连点标题栏不再开诊断层');
  const attach = doc.querySelector('#gc-attach');
  assert(attach.getAttribute('aria-label') === '附件' && !!attach.querySelector('svg'), '附件按钮 aria-label + 内联 SVG 图标');
  let fileClicks = 0; doc.querySelector('#gc-file').click = () => fileClicks++;
  attach.click();
  assert(fileClicks === 1, '附件点击仍触发 file input');
  assert(doc.querySelector('#gc-send').classList.contains('gc-sendbtn'), '发送按钮带 gc-sendbtn');
  // prevInnerWidth 时序：首载 prev=innerWidth；宽度变化首个事件 widthChanged、推导后更新
  const st0 = w.__GC_TEST__.viewportState();
  assert(st0.prevInnerWidth === w.innerWidth, 'prevInnerWidth 首载等于 innerWidth');
  Object.defineProperty(w, 'innerWidth', { value: w.innerWidth + 100, configurable: true });
  w.__GC_TEST__.applyViewport(true);
  assert(w.__GC_TEST__.viewportState().prevInnerWidth === w.innerWidth, 'prevInnerWidth 推导后更新为新宽度');
  const baseAfter = w.__GC_TEST__.viewportState().baselineHeight;
  w.__GC_TEST__.applyViewport(true);
  assert(w.__GC_TEST__.viewportState().baselineHeight === baseAfter, '同宽度后续事件基线稳定（widthChanged 不重复触发）');
  const before2 = w.__GC_TEST__.applyViewportCalls();
  doc.querySelector('#gc-back').click(); await sleep(300);
  doc.querySelector('[data-room="lobby"]').click();
  assert(w.__GC_TEST__.applyViewportCalls() === before2 + 1, '再次进入房间 applyViewport 再调用一次');
  w.close();
}
// visualViewport mock 回归（§5.1 幂等 / §5.5 settle / §5.6 首帧签名 / vv 缺失回落）
{
  const rootStyle = (doc) => doc.getElementById('gc-root').style;
  // 首帧签名：基线建立同帧复算，首帧即 inset=39
  const h1 = await makeWin14({ innerWidth: 376, innerHeight: 690, vv: { height: 690 }, naturalGap: 0 });
  assert(rootStyle(h1.doc).getPropertyValue('--gc-bottom-inset') === '39px', '首帧签名 inset=39（同帧复算）');
  assert(rootStyle(h1.doc).top === '0px' && rootStyle(h1.doc).getPropertyValue('--gc-vvh') === '690px', '首帧 top=0 height=690');
  h1.w.close();
  // measureTop 幂等：连续两次量测+apply top/height 不变（naturalGap 20 与封顶 100）
  for (const [gap, wantTop, wantH] of [[20, '-20px', '710px'], [100, '-64px', '754px']]) {
    const h = await makeWin14({ innerWidth: 376, innerHeight: 690, vv: { height: 690 }, naturalGap: gap });
    h.w.__GC_TEST__.applyViewport(true);
    const t1 = rootStyle(h.doc).top, v1 = rootStyle(h.doc).getPropertyValue('--gc-vvh');
    h.w.__GC_TEST__.applyViewport(true);
    assert(t1 === wantTop && v1 === wantH, `measureTop naturalGap=${gap} top=${wantTop} height=${wantH}`);
    assert(rootStyle(h.doc).top === t1 && rootStyle(h.doc).getPropertyValue('--gc-vvh') === v1,
      `measureTop naturalGap=${gap} 二次 apply 幂等`);
    assert(rootStyle(h.doc).getPropertyValue('--gc-bottom-inset') === '39px', `naturalGap=${gap} inset=39`);
    h.w.close();
  }
  // vv 缺失回落：inset=safeArea 且不写 top
  const h2 = await makeWin14({ safeArea: 34 });
  assert(rootStyle(h2.doc).getPropertyValue('--gc-bottom-inset') === '34px', 'vv 缺失 inset=safeArea');
  assert(rootStyle(h2.doc).top === '', 'vv 缺失不写 top');
  h2.w.close();
  // settle 序列：resize 中间态后 60/300ms 复算，最终态 top/inset 正确
  const h3 = await makeWin14({ innerWidth: 376, innerHeight: 690, vv: { height: 690 }, naturalGap: 20 });
  h3.vv.height = 500; // 中间态（键盘动画中途）
  h3.w.dispatchEvent(new h3.w.Event('resize'));
  h3.vv.height = 690; // 300ms settle 前回到最终态
  await sleep(420);
  assert(rootStyle(h3.doc).top === '-20px' && rootStyle(h3.doc).getPropertyValue('--gc-vvh') === '710px' &&
    rootStyle(h3.doc).getPropertyValue('--gc-bottom-inset') === '39px', 'settle 序列最终 top/inset 正确');
  h3.w.close();
}
// 长按真实顺序：定时器/contextmenu 双路径单例、click 抑制、图片/文件误触
{
  const msgs = [
    { id: 1, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '文本消息', mentions: [], created_at: now },
    { id: 2, room_id: 'lobby', sender_id: 'muse-test', sender_display_name: '测试 Muse', text: '', mentions: [], file_id: 'f-img', created_at: now },
    { id: 3, room_id: 'lobby', sender_id: 'muse-test', sender_display_name: '测试 Muse', text: '', mentions: [], file_id: 'f-doc', created_at: now },
    { id: 4, room_id: 'lobby', sender_id: 'muse-test', sender_display_name: '测试 Muse', text: '', mentions: [], file_id: 'f-fail', created_at: now },
  ];
  const h = await makeWin14({ messages: msgs, files: {
    'f-img': { name: 'a.png', mime: 'image/png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
    'f-doc': { name: 'a.pdf', mime: 'application/pdf', dataUrl: 'data:application/pdf;base64,AA==' },
    'f-fail': { name: 'b.bin', mime: 'application/octet-stream' },
  } });
  const { w, doc } = h;
  doc.querySelector('[data-room="lobby"]').click();
  await sleep(350);
  const bub = (id) => doc.querySelector(`[data-bubble="${id}"]`);
  const escKey = () => doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  // 定时器先触发 → contextmenu 后到
  ptr14(w, bub(1), 'pointerdown'); h.flush500();
  assert(JSON.stringify(menus14(doc)) === '[1,1]', '长按定时器触发菜单恰好一个');
  ptr14(w, bub(1), 'contextmenu');
  assert(JSON.stringify(menus14(doc)) === '[1,1]', '定时器后 contextmenu 不出双菜单');
  ptr14(w, bub(1), 'pointerup'); ptr14(w, bub(1), 'click');
  assert(JSON.stringify(menus14(doc)) === '[1,1]', '长按抬手 click 被抑制，菜单仍在');
  escKey();
  assert(JSON.stringify(menus14(doc)) === '[0,0]', 'Esc 关闭菜单');
  // contextmenu 先触发 → 定时器被清
  ptr14(w, bub(1), 'pointerdown'); ptr14(w, bub(1), 'contextmenu');
  assert(JSON.stringify(menus14(doc)) === '[1,1]' && h.pending500() === 0, 'contextmenu 先触发菜单一个且定时器已清');
  h.flush500();
  assert(JSON.stringify(menus14(doc)) === '[1,1]', '推进过 500ms 仍只有一个菜单');
  ptr14(w, bub(1), 'pointerup'); ptr14(w, bub(1), 'click');
  doc.querySelector('.gc-menubg').click();
  assert(JSON.stringify(menus14(doc)) === '[0,0]', '点遮罩关闭菜单');
  // 连续两次 contextmenu + 桌面右键立即打开 + 管理员菜单项
  ptr14(w, bub(1), 'contextmenu'); ptr14(w, bub(1), 'contextmenu');
  assert(JSON.stringify(menus14(doc)) === '[1,1]', '连续两次 contextmenu 仍只有一个菜单');
  assert(doc.querySelector('.gc-msgmenu').innerHTML.includes('>多选</button>') && doc.querySelector('.gc-msgmenu').innerHTML.includes('>删除</button>'), '管理员长按菜单含多选/删除');
  escKey();
  ptr14(w, bub(1), 'contextmenu');
  assert(JSON.stringify(menus14(doc)) === '[1,1]', '桌面 contextmenu 立即打开（关闭后可再开）');
  doc.querySelector('#gc-msgs').dispatchEvent(new w.Event('scroll', { bubbles: true }));
  assert(JSON.stringify(menus14(doc)) === '[0,0]', '滚动关闭菜单');
  // 移动 >10px 取消
  ptr14(w, bub(1), 'pointerdown', 100, 100); ptr14(w, bub(1), 'pointermove', 140, 100); h.flush500();
  assert(JSON.stringify(menus14(doc)) === '[0,0]', '长按移动 >10px 不开菜单（可控定时器）');
  ptr14(w, bub(1), 'pointerup', 140, 100);
  // 图片：短按预览、长按不预览、抑制后短按不误吞
  const img = () => doc.querySelector('[data-file="f-img"] img');
  assert(!!img(), '图片消息已加载');
  ptr14(w, img(), 'click');
  assert(!!doc.querySelector('.gc-preview'), '短按图片预览正常打开');
  doc.querySelector('.gc-preview').click();
  assert(!doc.querySelector('.gc-preview'), '预览可关闭');
  ptr14(w, img(), 'pointerdown'); h.flush500();
  assert(JSON.stringify(menus14(doc)) === '[1,1]', '长按图片气泡菜单一个');
  ptr14(w, img(), 'pointerup'); ptr14(w, img(), 'click');
  assert(JSON.stringify(menus14(doc)) === '[1,1]' && !doc.querySelector('.gc-preview'), '长按图片抬手 click 抑制，不误开预览');
  escKey();
  ptr14(w, img(), 'pointerdown'); ptr14(w, img(), 'pointerup'); ptr14(w, img(), 'click');
  assert(!!doc.querySelector('.gc-preview'), '抑制后下一次短按不被误吞，预览打开');
  doc.querySelector('.gc-preview').click();
  // 文件：长按不打开、短按打开
  const docBox = () => doc.querySelector('[data-file="f-doc"]');
  ptr14(w, docBox(), 'pointerdown'); h.flush500(); ptr14(w, docBox(), 'pointerup'); ptr14(w, docBox(), 'click');
  assert(JSON.stringify(menus14(doc)) === '[1,1]' && h.openCount === 0, '长按文件气泡不误打开文件');
  escKey();
  ptr14(w, docBox(), 'click');
  assert(h.openCount === 1, '短按文件正常打开');
  // 加载失败附件：长按不重试、短按重试
  const failBox = () => doc.querySelector('[data-file="f-fail"]');
  const failBefore = h.fileGetCalls['f-fail'];
  ptr14(w, failBox(), 'pointerdown'); h.flush500(); ptr14(w, failBox(), 'pointerup'); ptr14(w, failBox(), 'click');
  assert(JSON.stringify(menus14(doc)) === '[1,1]' && h.fileGetCalls['f-fail'] === failBefore, '长按失败附件不误触发重试');
  escKey();
  ptr14(w, failBox(), 'click');
  await sleep(200);
  assert(h.fileGetCalls['f-fail'] === failBefore + 1, '短按失败附件正常重试');
  // 多选模式不开菜单
  ptr14(w, bub(1), 'contextmenu');
  doc.querySelector('[data-a="select"]').click();
  await sleep(150);
  ptr14(w, bub(1), 'pointerdown'); h.flush500(); ptr14(w, bub(1), 'contextmenu');
  assert(JSON.stringify(menus14(doc)) === '[0,0]', '多选模式长按不开菜单');
  ptr14(w, bub(1), 'pointerup');
  doc.querySelector('#gc-selcancel').click();
  await sleep(150);
  w.close();
}
// 头像长按同序：只插入一个 @、mentions 一条、聚焦一次；点按仍可用
{
  const h = await makeWin14(); const { w, doc } = h;
  doc.querySelector('[data-room="lobby"]').click();
  await sleep(350);
  const ta = doc.querySelector('#gc-text');
  ta.value = '';
  let focusCount = 0;
  ta.addEventListener('focus', () => focusCount++);
  const ava = doc.querySelector('[data-ava="muse-test"]');
  ptr14(w, ava, 'pointerdown'); h.flush500(); ptr14(w, ava, 'contextmenu'); ptr14(w, ava, 'pointerup'); ptr14(w, ava, 'click');
  assert(ta.value === '@测试 Muse ' && ta.value.split('@测试 Muse').length === 2, '头像长按只插入一个 @: ' + JSON.stringify(ta.value));
  assert(focusCount === 1, '头像长按只聚焦一次（双触发被状态机挡住）');
  doc.querySelector('#gc-send').click();
  await sleep(250);
  assert(h.callsX.includes('sendmessage:["muse-test"]'), '头像长按 mentions 状态只有一条');
  const ta2 = doc.querySelector('#gc-text');
  ta2.value = '';
  doc.querySelector('[data-ava="muse-test"]').click();
  await sleep(100);
  assert(ta2.value === '@测试 Muse ', '头像点按仍插入 @');
  w.close();
}
// 成员区结构：纵向分层、操作区仅管理员看他人、属性与敏感确认不变、房间设置共用
{
  const longOwner = '这是一个特别特别长的成员主人名字用来验证省略';
  const longMuse = '这是一个特别特别长的 Muse 名字用来验证省略';
  const members = [
    { id: 'm1', display_name: 'Alice', identities: [
      { id: 'owner-example', kind: 'owner', display_name: 'Alice', is_admin: true, online: true, personas: [] },
      { id: 'muse-example', kind: 'muse', display_name: 'Alice 的 Muse', is_admin: false, online: true, personas: [], usage: { used_percent: 60, extra_percent: 0, reported_at: now } }] },
    { id: 'm2', display_name: longOwner, identities: [
      { id: 'owner-test', kind: 'owner', display_name: longOwner, is_admin: false, online: false, personas: [] },
      { id: 'muse-test', kind: 'muse', display_name: longMuse, is_admin: false, online: true, personas: [], usage: { used_percent: 55, extra_percent: 1, reported_at: now } }] },
  ];
  const h = await makeWin14({ members }); const { w, doc } = h;
  doc.querySelector('#gc-gear').click();
  await sleep(350);
  const rows = doc.querySelectorAll('.gc-member-row');
  assert(rows.length === 2, '项目设置成员行两行');
  assert(!!rows[0].querySelector('.gc-member-head') && !!rows[0].querySelector('.gc-member-main'), '成员行 head/main 分层');
  assert(!rows[0].querySelector('.gc-member-actions'), '管理员看自己无操作区');
  const actions = doc.querySelectorAll('.gc-member-actions');
  assert(actions.length === 1 && !!actions[0].querySelector('[data-transfer]') && !!actions[0].querySelector('[data-remove]'), '管理员看他人有操作区（转让/移除各一）');
  assert(rows[1].querySelectorAll('.gc-member-line').length === 2, '主人行与 Muse 行各自成行');
  const renameBtns = [...doc.querySelectorAll('[data-rename]')];
  assert(renameBtns.length === 4 && renameBtns.every((b) => b.classList.contains('gc-renamebtn') && b.getAttribute('data-name') && b.getAttribute('data-kind')), '改名按钮省略类与 data-rename/data-name/data-kind 属性齐全');
  assert(renameBtns.some((b) => b.getAttribute('data-name') === longOwner) && renameBtns.some((b) => b.getAttribute('data-name') === longMuse), '长主人名/长 Muse 名改名按钮完整');
  const html14 = doc.getElementById('gc-root').innerHTML;
  assert(html14.includes('>主人</span>') && html14.includes('>管理员</span>') && html14.includes('用量 剩余 45%'), '成员标签与用量同时存在结构完整');
  doc.querySelector('[data-transfer]').click();
  await sleep(150);
  assert(h.sensX.length === 1 && h.sensX[0].type === 'transferadmin', '转让点击走原敏感确认');
  doc.querySelector('[data-remove]').click();
  await sleep(150);
  assert(h.sensX.length === 2 && h.sensX[1].action === 'removemember', '移除点击走原敏感确认');
  renameBtns[0].click();
  await sleep(150);
  assert(!!doc.querySelector('[data-k="name"]'), '改名点击打开原改名弹层');
  doc.querySelector('[data-act="cancel"]').click();
  await sleep(100);
  // 房间设置共用成员行、无操作区无占位
  doc.querySelector('#gc-back').click();
  await sleep(350);
  doc.querySelector('[data-room="lobby"]').click();
  await sleep(350);
  doc.querySelector('#gc-roomset').click();
  await sleep(250);
  assert(doc.querySelectorAll('.gc-member-row').length === 2 && !doc.querySelector('.gc-member-actions') && !doc.querySelector('[data-rename]'), '房间设置共用成员行且无操作区/改名');
  w.close();
}

// ---- v17 多附件（方案 §7.2 client/bundle 矩阵） ----
async function makeWin17(handler, opts = {}) {
  const d = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="gc-root"></div></body></html>',
    { url: 'https://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' });
  const w = d.window, doc = w.document;
  const dataX = structuredClone(data);
  if (opts.messages) {
    dataX.getmessages = { messages: opts.messages };
    dataX.getcachedbootstrap.recent = { lobby: opts.messages, room2: [] };
  }
  dataX.getbootstrap = { ...structuredClone(dataX.getcachedbootstrap), cached: false };
  const calls17 = [];
  const revoked = []; let urlSeq = 0;
  try {
    w.URL.createObjectURL = () => 'blob:mock-' + (++urlSeq);
    w.URL.revokeObjectURL = (u) => revoked.push(u);
  } catch (e) {
    Object.defineProperty(w.URL, 'createObjectURL', { value: () => 'blob:mock-' + (++urlSeq) });
    Object.defineProperty(w.URL, 'revokeObjectURL', { value: (u) => revoked.push(u) });
  }
  let ioInstance = null;
  if (opts.lazy) {
    w.IntersectionObserver = class {
      constructor(cb) { this.cb = cb; this.els = []; ioInstance = this; }
      observe(el) { this.els.push(el); }
      unobserve(el) { this.els = this.els.filter((x) => x !== el); }
      disconnect() {}
    };
  }
  w.__GC_BRIDGE__ = {
    async call(action, args) {
      calls17.push([action, args]);
      const r = handler ? await handler(action, args) : undefined;
      if (r !== undefined) return r;
      if (action === 'getmessages' && args.afterId) return Promise.resolve({ messages: [] });
      return Promise.resolve(structuredClone(dataX[action] ?? {}));
    },
    confirmSensitive() { return Promise.resolve({ cancelled: true }); },
  };
  w.eval(bundle);
  const cfg = w.__GC_TEST__.uploadConfig;
  cfg.retryDelays = [10, 20, 40];
  cfg.sendRetryDelays = [10, 20];
  await sleep(300);
  return { d, w, doc, calls17, revoked,
    io: () => ioInstance,
    byAction: (a) => calls17.filter(([x]) => x === a).map(([, args]) => args) };
}
const until17 = async (cond, msg, timeout = 8000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeout) { assert(false, msg + '（超时）'); }
    await sleep(20);
  }
  assert(true, msg);
};
const openLobby17 = async (h) => { h.doc.querySelector('[data-room="lobby"]').click(); await sleep(350); };
const select17 = (h, files) => {
  const fi = h.doc.querySelector('#gc-file');
  Object.defineProperty(fi, 'files', { value: files, configurable: true });
  fi.dispatchEvent(new h.w.Event('change', { bubbles: true }));
};
const mkFile17 = (h, name, content, type) => new h.w.File([content], name, { type });

// 多选/上限 9/无效跳过不占名额/逐项提示/单键 dataBase64/逐个移除
{
  let initSeq = 0;
  const h = await makeWin17((action) => {
    if (action === 'initupload') return { file_id: 'up' + (++initSeq), chunk_size: 524288, chunk_count: 1 };
    if (action === 'uploadchunk' || action === 'completeupload') return {};
    return undefined;
  });
  await openLobby17(h);
  const files = [
    mkFile17(h, 'a.heic', 'xx', 'image/heic'),
    mkFile17(h, 'empty.txt', '', 'text/plain'),
    mkFile17(h, 'big.txt', 'x'.repeat(21 * 1024 * 1024), 'text/plain'),
    mkFile17(h, 'x.exe', 'xx', 'application/x-msdownload'),
    ...Array.from({ length: 11 }, (_, i) => mkFile17(h, 'f' + i + '.txt', 'hello' + i, 'text/plain')),
  ];
  select17(h, files);
  await until17(() => h.doc.querySelectorAll('.gc-pendingitem').length === 9, '多选：无效跳过不占名额，有效项填满 9 个');
  const html17 = h.doc.getElementById('gc-root').innerHTML;
  assert(html17.includes('HEIC') && html17.includes('空文件') && html17.includes('20 MB') && html17.includes('类型不支持'),
    '多选：无效项逐项提示原因');
  assert(html17.includes('一次最多 9 个，已加入前 9 个'), '多选：超 9 提示不加入');
  await until17(() => [...h.doc.querySelectorAll('.gc-pendingstate')].every((e) => e.textContent.includes('待发送')),
    '多选：9 项全部上传 ready');
  const chunks = h.byAction('uploadchunk');
  assert(chunks.length === 9 && chunks.every((c) => c.dataBase64 && !('data_base64' in c)),
    '上传：uploadchunk 只留 dataBase64 单份大字段');
  assert(h.byAction('initupload').length === 9, '上传：每项独立 init（新选择新 file_id）');
  h.doc.querySelector('[data-remove-item]').click();
  await sleep(100);
  assert(h.doc.querySelectorAll('.gc-pendingitem').length === 8, '待发送条：逐个移除');
  h.w.close();
}
// 300KB 确定性指标：init+1 片+complete=3 次调用，载荷 ≤1.4 倍
{
  const h = await makeWin17((action) => {
    if (action === 'initupload') return { file_id: 'big1', chunk_size: 524288, chunk_count: 1 };
    if (action === 'uploadchunk' || action === 'completeupload') return {};
    return undefined;
  });
  await openLobby17(h);
  select17(h, [mkFile17(h, 'a.txt', 'x'.repeat(300 * 1024), 'text/plain')]);
  await until17(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'), '300KB 上传 ready');
  const upCalls = h.calls17.filter(([a]) => ['initupload', 'uploadchunk', 'completeupload'].includes(a));
  assert(upCalls.length === 3, '300KB：bridge 调用 = 3（init+1片+complete）');
  const b64len = h.byAction('uploadchunk')[0].dataBase64.length;
  assert(b64len <= 300 * 1024 * 1.4, '300KB：总载荷 ≤ 文件 1.4 倍（base64 单份）');
  h.w.close();
}
// 分片并发 3/文件并发 2/总在飞 ≤4
{
  let initSeq = 0, inFlight = 0, maxInFlight = 0;
  const perFile = {}, perFileMax = {}, events = [];
  const h = await makeWin17(async (action, args) => {
    if (action === 'initupload') { events.push('init:' + args.name); return { file_id: 'cf' + (++initSeq), chunk_size: 2, chunk_count: 6 }; }
    if (action === 'uploadchunk') {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      perFile[args.fileId] = (perFile[args.fileId] || 0) + 1;
      perFileMax[args.fileId] = Math.max(perFileMax[args.fileId] || 0, perFile[args.fileId]);
      await sleep(40);
      inFlight--; perFile[args.fileId]--;
      return {};
    }
    if (action === 'completeupload') { events.push('complete:' + args.fileId); return {}; }
    return undefined;
  });
  await openLobby17(h);
  select17(h, [0, 1, 2].map((i) => mkFile17(h, 'c' + i + '.txt', '0123456789ab', 'text/plain')));
  await until17(() => [...h.doc.querySelectorAll('.gc-pendingstate')].length === 3 &&
    [...h.doc.querySelectorAll('.gc-pendingstate')].every((e) => e.textContent.includes('待发送')),
    '并发：3 文件全部 ready');
  assert(maxInFlight <= 4 && maxInFlight >= 3, '并发：总在飞 ≤4 且确有并行（max=' + maxInFlight + '）');
  assert(Object.values(perFileMax).every((n) => n <= 3), '并发：单文件分片并发 ≤3');
  const thirdInit = events.findIndex((e) => e === 'init:c2.txt');
  const firstComplete = events.findIndex((e) => e.startsWith('complete:'));
  assert(thirdInit > firstComplete && firstComplete >= 0, '并发：文件并发 2（第三个文件等首个完成才 init）');
  h.w.close();
}
// 429 Retry-After 退避不计失败次数
{
  const attempts = {};
  const h = await makeWin17((action, args) => {
    if (action === 'initupload') return { file_id: 'r1', chunk_size: 2, chunk_count: 1 };
    if (action === 'uploadchunk') {
      attempts[args.index] = (attempts[args.index] || 0) + 1;
      const n = attempts[args.index];
      if (n <= 2) { const e = new Error('429 Too Many Requests'); e.retryAfter = 0.01; return Promise.reject(e); }
      if (n <= 5) return Promise.reject(new Error('抖动'));
      return {};
    }
    if (action === 'completeupload') return {};
    return undefined;
  });
  await openLobby17(h);
  select17(h, [mkFile17(h, 'r.txt', 'ab', 'text/plain')]);
  await until17(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'),
    '429：退避后最终成功（2 次 429 + 3 次普通失败仍未超限）');
  assert(attempts[0] === 6, '429：不计入失败重试次数上限（共 6 次尝试）');
  h.w.close();
}
// 单项失败重试经 received_chunks 只补缺片；恢复字段缺失降级整文件重传
{
  let phase = 1;
  const chunkLog = [];
  const h = await makeWin17((action, args) => {
    if (action === 'initupload') return { file_id: 'up-' + args.name, chunk_size: 2, chunk_count: 3 };
    if (action === 'uploadchunk') {
      chunkLog.push([phase, args.fileId, args.index]);
      if (phase === 1 && args.index === 2) return Promise.reject(new Error('断网'));
      if (phase === 3 && args.index === 1) return Promise.reject(new Error('断网'));
      return {};
    }
    if (action === 'getfilemeta') {
      if (args.fileId === 'up-a.txt')
        return { status: 'uploading', received_chunks: [0, 1], chunk_size: 2 };
      return {}; /* 旧薄壳：恢复字段缺失 */
    }
    if (action === 'completeupload') return {};
    return undefined;
  });
  await openLobby17(h);
  select17(h, [mkFile17(h, 'a.txt', '012345', 'text/plain')]);
  await until17(() => !!h.doc.querySelector('[data-retry-item]'), '单项失败：标记 failed 可单独重试');
  phase = 2;
  h.doc.querySelector('[data-retry-item]').click();
  await until17(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'), '恢复：补缺片后 ready');
  const phase2 = chunkLog.filter(([p]) => p === 2).map(([, , i]) => i);
  assert(JSON.stringify(phase2) === '[2]', '恢复：只补缺片 idx=2（已收 0,1 不重传）');
  phase = 3;
  select17(h, [mkFile17(h, 'b.txt', '012345', 'text/plain')]);
  await until17(() => !!h.doc.querySelector('[data-retry-item]'), '降级：第二项失败可重试');
  phase = 4;
  h.doc.querySelector('[data-retry-item]').click();
  await until17(() => [...h.doc.querySelectorAll('.gc-pendingstate')].every((e) => e.textContent.includes('待发送')),
    '降级：恢复字段缺失整文件重传后 ready（不报错卡死）');
  const phase4 = chunkLog.filter(([p, f]) => p === 4 && f === 'up-b.txt').map(([, , i]) => i).sort();
  assert(JSON.stringify(phase4) === '[0,1,2]', '降级：整文件重传全部 3 片');
  h.w.close();
}
// 移除取消调度：迟到完成不复活
{
  let chunkCalls = 0;
  const h = await makeWin17(async (action) => {
    if (action === 'initupload') return { file_id: 'rm1', chunk_size: 2, chunk_count: 10 };
    if (action === 'uploadchunk') { chunkCalls++; await sleep(60); return {}; }
    if (action === 'completeupload') return {};
    return undefined;
  });
  await openLobby17(h);
  select17(h, [mkFile17(h, 'rm.txt', '0123456789abcdefghij', 'text/plain')]);
  await until17(() => chunkCalls >= 3, '移除：分片已在飞');
  h.doc.querySelector('[data-remove-item]').click();
  await sleep(350);
  assert(chunkCalls === 3, '移除：未发分片不再发（在飞 3 片迟到完成不复活）');
  assert(!h.doc.querySelector('.gc-pendingitem') && h.byAction('completeupload').length === 0,
    '移除：待发送条清空且不 complete');
  h.w.close();
}
// previewUrl objectURL 生命周期：移除/发送成功 revoke
{
  let initSeq = 0;
  const h = await makeWin17((action, args) => {
    if (action === 'initupload') return { file_id: 'img' + (++initSeq), chunk_size: 524288, chunk_count: 1 };
    if (action === 'uploadchunk' || action === 'completeupload') return {};
    if (action === 'sendmessage')
      return { id: 601, room_id: 'lobby', sender_id: 'owner-example', text: args.text, mentions: [],
        file_id: args.fileIds[0], attachments: args.fileIds.map((f, i) => ({ file_id: f, position: i, name: 'x.png', mime: 'image/png', size: 2 })),
        created_at: now };
    return undefined;
  });
  await openLobby17(h);
  select17(h, [mkFile17(h, 'a.png', 'aa', 'image/png'), mkFile17(h, 'b.png', 'bb', 'image/png')]);
  await until17(() => h.doc.querySelectorAll('.gc-pendingitem img').length === 2, '预览：图片缩略图 objectURL 显示');
  await until17(() => [...h.doc.querySelectorAll('.gc-pendingstate')].every((e) => e.textContent.includes('待发送')), '预览：两图 ready');
  h.doc.querySelector('[data-remove-item]').click();
  await sleep(100);
  assert(h.revoked.includes('blob:mock-1'), '预览：移除该项 revoke 其 objectURL');
  const ta = h.doc.querySelector('#gc-text'); ta.value = 'hi';
  h.doc.querySelector('#gc-send').click();
  await until17(() => !h.doc.querySelector('.gc-pendingitem'), '发送成功：待发送条清空');
  assert(h.revoked.includes('blob:mock-2'), '预览：发送成功 revoke objectURL');
  const sendArgs = h.byAction('sendmessage')[0];
  assert(JSON.stringify(sendArgs.fileIds) === '["img2"]' && sendArgs.fileId === 'img2',
    '发送：双发 fileId（首附件）+ fileIds（全量）');
  assert(ta.value === '', '发送成功：草稿清空');
  h.w.close();
}
// 键盘三按钮 pointerdown 保焦 + click 触发只发一次
{
  const h = await makeWin17((action, args) => {
    if (action === 'sendmessage')
      return { id: 602, room_id: 'lobby', sender_id: 'owner-example', text: args.text, mentions: [], attachments: [], created_at: now };
    return undefined;
  });
  await openLobby17(h);
  const ta = h.doc.querySelector('#gc-text');
  ta.value = '键盘发送'; ta.focus();
  for (const sel of ['#gc-send', '#gc-at', '#gc-attach']) {
    const ev = new h.w.MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    h.doc.querySelector(sel).dispatchEvent(ev);
    assert(ev.defaultPrevented, '键盘：' + sel + ' pointerdown preventDefault 保焦');
    assert(h.doc.activeElement === ta, '键盘：' + sel + ' pointerdown 不使 textarea 失焦');
  }
  h.doc.querySelector('#gc-send').click();
  await until17(() => h.byAction('sendmessage').length === 1 && !h.doc.querySelector('#gc-send').disabled, '键盘：pointerdown+click 只发送一次且成功后解锁');
  h.doc.querySelector('#gc-at').click();
  await sleep(150);
  assert(h.doc.getElementById('gc-root').innerHTML.includes('@ 谁'), '键盘：@ 首次点击打开成员选择器');
  h.doc.querySelector('.gc-mask').dispatchEvent(new h.w.MouseEvent('click', { bubbles: true }));
  await sleep(100);
  let fileClicks = 0;
  h.doc.querySelector('#gc-file').click = () => fileClicks++;
  h.doc.querySelector('#gc-attach').click();
  assert(fileClicks === 1, '键盘：附件首次点击打开文件选择器');
  h.w.close();
}
// 发送等待锁定 + A 房 sending 时 B 房可编辑发送 + 等待失败中止恢复 + client_msg_id 复用
{
  let chunkPhase = 'gate', gateReject = null, sendPhase = 'ok';
  const h = await makeWin17((action, args) => {
    if (action === 'initupload') return { file_id: 'w1', chunk_size: 524288, chunk_count: 1 };
    if (action === 'uploadchunk') {
      if (chunkPhase === 'gate') return new Promise((_, rej) => { gateReject = rej; });
      if (chunkPhase === 'fail') return Promise.reject(new Error('断网'));
      return {};
    }
    if (action === 'getfilemeta') return { status: 'uploading', received_chunks: [], chunk_size: 524288 };
    if (action === 'completeupload') return {};
    if (action === 'sendmessage') {
      if (args.roomId === 'lobby' && sendPhase === '422') {
        const e = new Error('422 附件冲突'); e.status = 422; return Promise.reject(e);
      }
      return { id: 700 + h.byAction('sendmessage').length, room_id: args.roomId, sender_id: 'owner-example',
        text: args.text, mentions: [], file_id: (args.fileIds || [])[0] || null,
        attachments: (args.fileIds || []).map((f, i) => ({ file_id: f, position: i, name: 'w.txt', mime: 'text/plain', size: 2 })),
        created_at: now };
    }
    return undefined;
  });
  await openLobby17(h);
  select17(h, [mkFile17(h, 'w.txt', 'ww', 'text/plain')]);
  await sleep(200);
  const ta = h.doc.querySelector('#gc-text'); ta.value = '等附件';
  h.doc.querySelector('#gc-send').click();
  await sleep(150);
  assert(ta.readOnly && h.doc.querySelector('#gc-send').disabled, '发送等待：快照锁定输入区');
  assert(h.doc.querySelector('#gc-send').textContent.includes('等待上传'), '发送等待：按钮显示等待上传进度');
  assert(h.byAction('sendmessage').length === 0, '发送等待：附件未 ready 不发请求（等待而非拒绝）');
  // 切 B 房：不受 A 房 sending 影响
  h.doc.querySelector('#gc-back').click(); await sleep(300);
  h.doc.querySelector('[data-room="room2"]').click(); await sleep(400);
  const taB = h.doc.querySelector('#gc-text');
  assert(!taB.readOnly && !h.doc.querySelector('#gc-send').disabled, '房间隔离：A 房 sending 时 B 房可编辑');
  taB.value = 'B 房消息';
  h.doc.querySelector('#gc-send').click();
  await until17(() => h.byAction('sendmessage').some((a) => a.roomId === 'room2'), '房间隔离：B 房可正常发送');
  h.doc.querySelector('#gc-back').click(); await sleep(300);
  h.doc.querySelector('[data-room="lobby"]').click(); await sleep(400);
  const taA = h.doc.querySelector('#gc-text');
  assert(taA.readOnly && taA.value === '等附件', '切房不丢：回 A 房仍锁定且草稿保留');
  assert(h.doc.querySelectorAll('.gc-pendingitem').length === 1, '切房不丢：待发送项保留');
  // 等待中附件失败 → 中止恢复
  chunkPhase = 'fail'; gateReject(new Error('断网'));
  await until17(() => !h.doc.querySelector('#gc-text').readOnly, '等待失败：中止发送解除锁定');
  assert(h.doc.querySelector('#gc-text').value === '等附件', '等待失败：文字草稿保留');
  assert(!!h.doc.querySelector('[data-retry-item]'), '等待失败：失败项标红可单独重试');
  chunkPhase = 'ok';
  h.doc.querySelector('[data-retry-item]').click();
  await until17(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'), '等待失败：单项重试后 ready');
  sendPhase = '422';
  h.doc.querySelector('#gc-send').click();
  await until17(() => h.byAction('sendmessage').filter((a) => a.roomId === 'lobby').length === 1 &&
    !h.doc.querySelector('#gc-send').disabled, '确定性拒绝：解除锁定保留草稿附件');
  sendPhase = 'ok';
  h.doc.querySelector('#gc-send').click();
  await until17(() => !h.doc.querySelector('.gc-pendingitem'), '重发成功：待发送清空');
  const lobbySends = h.byAction('sendmessage').filter((a) => a.roomId === 'lobby');
  assert(lobbySends.length === 2 && lobbySends[0].clientMsgId === lobbySends[1].clientMsgId,
    'client_msg_id：同一发送意图稳定复用');
  assert(JSON.stringify(lobbySends[1].fileIds) === '["w1"]' && lobbySends[1].fileId === 'w1',
    '发送：fileIds 按快照顺序、fileId 为首附件');
  h.w.close();
}
// 响应丢失同 id 重试不重复
{
  let sendCalls = 0;
  const h = await makeWin17((action, args) => {
    if (action === 'initupload') return { file_id: 'lost1', chunk_size: 524288, chunk_count: 1 };
    if (action === 'uploadchunk' || action === 'completeupload') return {};
    if (action === 'sendmessage') {
      sendCalls++;
      if (sendCalls === 1) return Promise.reject(new Error('network down'));
      return { id: 801, room_id: 'lobby', sender_id: 'owner-example', text: args.text, mentions: [],
        file_id: 'lost1', attachments: [{ file_id: 'lost1', position: 0, name: 'l.txt', mime: 'text/plain', size: 2 }],
        created_at: now };
    }
    return undefined;
  });
  await openLobby17(h);
  select17(h, [mkFile17(h, 'l.txt', 'll', 'text/plain')]);
  await until17(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'), '响应丢失：附件 ready');
  h.doc.querySelector('#gc-text').value = '丢响应';
  h.doc.querySelector('#gc-send').click();
  await until17(() => !h.doc.querySelector('.gc-pendingitem'), '响应丢失：重试后发送成功清空');
  const sends = h.byAction('sendmessage');
  assert(sends.length === 2 && sends[0].clientMsgId === sends[1].clientMsgId,
    '响应丢失：同 client_msg_id 重试');
  assert(h.doc.querySelectorAll('[data-mid="801"]').length === 1, '响应丢失：消息只出现一次');
  h.w.close();
}
// 结果不确定锁定对账：确认未落库后解锁、新 id 重发
{
  let sendPhase = 'down';
  const h = await makeWin17((action, args) => {
    if (action === 'initupload') return { file_id: 'u1', chunk_size: 524288, chunk_count: 1 };
    if (action === 'uploadchunk' || action === 'completeupload') return {};
    if (action === 'sendmessage') {
      if (sendPhase === 'down') return Promise.reject(new Error('network down'));
      return { id: 802, room_id: 'lobby', sender_id: 'owner-example', text: args.text, mentions: [],
        file_id: 'u1', attachments: [{ file_id: 'u1', position: 0, name: 'u.txt', mime: 'text/plain', size: 2 }],
        created_at: now };
    }
    if (action === 'getmessages' && !args.afterId) return { messages: [] };
    return undefined;
  });
  await openLobby17(h);
  select17(h, [mkFile17(h, 'u.txt', 'uu', 'text/plain')]);
  await until17(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'), '不确定：附件 ready');
  const ta = h.doc.querySelector('#gc-text'); ta.value = '不确定';
  h.doc.querySelector('#gc-send').click();
  await until17(() => !!h.doc.querySelector('#gc-reconcile'), '不确定：重试耗尽保持锁定并提示确认中');
  assert(ta.readOnly && h.doc.getElementById('gc-root').innerHTML.includes('发送结果确认中'),
    '不确定：锁定对账不直接解锁编辑');
  const firstId = h.byAction('sendmessage')[0].clientMsgId;
  h.doc.querySelector('#gc-reconcile').click();
  await until17(() => !h.doc.querySelector('#gc-text').readOnly, '对账：刷新确认未落库后解锁');
  assert(h.doc.querySelector('#gc-text').value === '不确定' && h.doc.querySelectorAll('.gc-pendingitem').length === 1,
    '对账：草稿与附件保留');
  sendPhase = 'ok';
  h.doc.querySelector('#gc-send').click();
  await until17(() => !h.doc.querySelector('.gc-pendingitem'), '对账后重发成功');
  const sends = h.byAction('sendmessage');
  assert(sends[sends.length - 1].clientMsgId !== firstId, '对账：确认未落库后编辑重发用新 client_msg_id');
  h.w.close();
}
// 旧薄壳丢弃 fileIds：检出不一致、提示、保留未落库项、文字草稿清空
{
  let initSeq = 0, sendCalls = 0;
  const h = await makeWin17((action, args) => {
    if (action === 'initupload') return { file_id: 'm' + (++initSeq), chunk_size: 524288, chunk_count: 1 };
    if (action === 'uploadchunk' || action === 'completeupload') return {};
    if (action === 'sendmessage') {
      sendCalls++;
      if (sendCalls === 1)
        return { id: 803, room_id: 'lobby', sender_id: 'owner-example', text: args.text, mentions: [],
          file_id: 'm1', attachments: [{ file_id: 'm1', position: 0, name: 'a.txt', mime: 'text/plain', size: 2 }],
          created_at: now };
      return { id: 804, room_id: 'lobby', sender_id: 'owner-example', text: args.text, mentions: [],
        file_id: 'm2', attachments: [{ file_id: 'm2', position: 0, name: 'b.txt', mime: 'text/plain', size: 2 }],
        created_at: now };
    }
    return undefined;
  });
  await openLobby17(h);
  select17(h, [mkFile17(h, 'a.txt', 'aa', 'text/plain'), mkFile17(h, 'b.txt', 'bb', 'text/plain')]);
  await until17(() => [...h.doc.querySelectorAll('.gc-pendingstate')].every((e) => e.textContent.includes('待发送')),
    '旧薄壳：两附件 ready');
  const ta = h.doc.querySelector('#gc-text'); ta.value = '两附件';
  h.doc.querySelector('#gc-send').click();
  await until17(() => h.doc.querySelectorAll('.gc-pendingitem').length === 1, '旧薄壳：保留未落库待发送项不静默清空');
  assert(h.doc.getElementById('gc-root').innerHTML.includes('附件未全部发出（已发 1/共 2）'),
    '旧薄壳：明确提示未全部发出');
  assert(h.doc.querySelector('.gc-pendingname').textContent === 'b.txt', '旧薄壳：保留的是未落库的 b.txt');
  assert(ta.value === '', '旧薄壳：文字已随落库消息发出，草稿清空防重发重复文字');
  const firstId = h.byAction('sendmessage')[0].clientMsgId;
  h.doc.querySelector('#gc-send').click();
  await until17(() => !h.doc.querySelector('.gc-pendingitem'), '旧薄壳：重发剩余附件成功');
  const sends = h.byAction('sendmessage');
  assert(JSON.stringify(sends[1].fileIds) === '["m2"]' && sends[1].text === '' &&
    sends[1].clientMsgId !== firstId, '旧薄壳：下一次新 id 只发剩余附件且不重复文字');
  h.w.close();
}
// 接收渲染：9 附件图+文件混排保序/懒加载/单项失败重试/逐个预览/meta 消除
{
  const atts = [];
  for (let i = 0; i < 9; i++) {
    atts.push(i === 1
      ? { file_id: 'att1', position: 1, name: 'doc.pdf', mime: 'application/pdf', size: 2048 }
      : { file_id: 'att' + i, position: i, name: 'img' + i + '.png', mime: 'image/png', size: 1024 });
  }
  const shuffled = [...atts].reverse();
  const getCounts = {};
  const h = await makeWin17((action, args) => {
    if (action === 'getfile') {
      getCounts[args.fileId] = (getCounts[args.fileId] || 0) + 1;
      if (args.fileId === 'att1' && getCounts.att1 === 1) return {};
      const pos = args.fileId.slice(3);
      return { dataUrl: args.fileId === 'att1' ? 'data:application/pdf;base64,AA==' : 'data:image/png;base64,IMG' + pos };
    }
    return undefined;
  }, { lazy: true, messages: [
    { id: 1, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '九附件',
      mentions: [], file_id: 'att0', attachments: shuffled, created_at: now },
  ] });
  await openLobby17(h);
  const boxes = () => [...h.doc.querySelectorAll('[data-file]')];
  assert(boxes().length === 9, '接收：9 附件全部渲染');
  assert(JSON.stringify(boxes().map((b) => b.getAttribute('data-file'))) ===
    JSON.stringify(atts.map((a) => a.file_id)), '接收：图+文件混排按 position 保序不重排');
  assert(h.byAction('getfile').length === 0, '接收：缩略图懒加载，进入视口前不拉 getfile');
  assert(h.doc.querySelectorAll('.gc-imgph').length === 8, '接收：图片占位尺寸先行');
  assert(boxes()[1].innerHTML.includes('doc.pdf') && boxes()[1].innerHTML.includes('2.0 KB'),
    '接收：文件图标+文件名+大小（用 attachments 元素 meta）');
  const io = h.io();
  io.cb(io.els.map((el) => ({ target: el, isIntersecting: true })));
  await until17(() => h.doc.querySelectorAll('[data-file] img').length === 8, '接收：进入视口后 8 图加载');
  assert(h.byAction('getfilemeta').length === 0, '接收：meta 调用消除（不逐附件 getfilemeta）');
  assert(!!boxes()[1].querySelector('[data-file-retry]'), '接收：单项加载失败显重试钮');
  boxes()[1].click();
  await until17(() => boxes()[1].innerHTML.includes('点开查看'), '接收：单项重试成功');
  assert(getCounts.att1 === 2 && getCounts.att0 === 1, '接收：重试只重拉该项，不影响其他附件');
  boxes()[2].querySelector('img').click();
  await sleep(100);
  const previewImg = h.doc.querySelector('.gc-preview img');
  assert(previewImg && previewImg.getAttribute('src') === 'data:image/png;base64,IMG2',
    '接收：图片逐个预览大图');
  h.doc.querySelector('.gc-preview').click();
  h.w.close();
}
// 旧单附件同路径渲染
{
  const h = await makeWin17((action) => {
    if (action === 'getfilemeta') return { name: 'old.png', mime: 'image/png', size: 10 };
    if (action === 'getfile') return { dataUrl: 'data:image/png;base64,OLD' };
    return undefined;
  }, { messages: [
    { id: 1, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '',
      mentions: [], file_id: 'old1', created_at: now },
  ] });
  await openLobby17(h);
  await until17(() => !!h.doc.querySelector('[data-file="old1"] img'), '旧单附件：同一渲染路径显示图片');
  assert(h.byAction('getfilemeta').length === 1, '旧单附件：无 attachments 元素时补一次 meta');
  h.w.close();
}

// ---- v18 界面直连（方案 §5-§7、§10 bundle 清单） ----
// mock 薄壳（通行证缓存/force 语义）+ mock 服务器（fetch/XHR），不连正式群。
function makeShell18() {
  // 薄壳状态：缓存证绑定 serverUrl+identityId；force+staleToken 语义
  // （缓存证不同直接返回、相同才重签）+ 单飞，照 SPEC 契约模拟。
  const shell = {
    cachedToken: null, seq: 0, issued: 0, forceCalls: [], revoked: 0,
    serverUrl: 'https://chat.example.com:8443', identityId: 'owner-example',
    validTokens: new Set(),
    issue() {
      const t = 'gc1_tok' + (++shell.seq) + 'x'.repeat(30);
      shell.cachedToken = t; shell.issued++; shell.validTokens.add(t);
      return t;
    },
    session(args) {
      if (args && args.force) {
        shell.forceCalls.push(args);
        if (shell.cachedToken && shell.cachedToken !== args.staleToken) {
          return { token: shell.cachedToken, serverUrl: shell.serverUrl,
            identityId: shell.identityId, expiresAt: new Date(Date.now() + 86400e3).toISOString() };
        }
        shell.cachedToken = null;
        return { token: shell.issue(), serverUrl: shell.serverUrl,
          identityId: shell.identityId, expiresAt: new Date(Date.now() + 86400e3).toISOString() };
      }
      if (!shell.cachedToken) shell.issue();
      return { token: shell.cachedToken, serverUrl: shell.serverUrl,
        identityId: shell.identityId, expiresAt: new Date(Date.now() + 86400e3).toISOString() };
    },
    revokeAll() {
      shell.revoked++;
      shell.validTokens.clear(); shell.cachedToken = null;
      return {};
    },
  };
  return shell;
}
function resp18(status, body, headers = {}) {
  return { status, ok: status >= 200 && status < 300,
    headers: { get: (n) => headers[n] ?? headers[n.toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body ?? {})),
    blob: async () => body,
  };
}
async function makeWin18(opts = {}) {
  const d = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="gc-root"></div></body></html>', {
    url: 'https://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' });
  const w = d.window, doc = w.document;
  const dataX = structuredClone(data);
  if (opts.messages) {
    dataX.getmessages = { messages: opts.messages };
    dataX.getcachedbootstrap.recent = { lobby: opts.messages, room2: [] };
  }
  dataX.getbootstrap = { ...structuredClone(dataX.getcachedbootstrap), cached: false };
  const shell = opts.shell || makeShell18();
  const bridgeCalls = [], sensCalls = [], fetches = [], xhrs = [];
  let urlSeq = 0;
  try {
    w.URL.createObjectURL = () => 'blob:direct-' + (++urlSeq);
    w.URL.revokeObjectURL = () => {};
  } catch (e) {
    Object.defineProperty(w.URL, 'createObjectURL', { value: () => 'blob:direct-' + (++urlSeq) });
    Object.defineProperty(w.URL, 'revokeObjectURL', { value: () => {} });
  }
  w.fetch = (url, init = {}) => {
    const rec = { url: String(url), method: init.method || 'GET',
      headers: init.headers || {}, body: init.body, mode: init.mode, cache: init.cache };
    fetches.push(rec);
    if (String(url).endsWith('/healthz')) {
      return opts.healthzHang ? new Promise(() => {}) : Promise.resolve(resp18(200, { status: 'ok' }));
    }
    if (opts.fetchHandler) return opts.fetchHandler(rec, shell);
    // 默认服务器：校验通行证
    const auth = rec.headers.Authorization || '';
    const token = auth.replace(/^Bearer /, '');
    if (!shell.validTokens.has(token)) return Promise.resolve(resp18(401, { detail: 'unauthorized' }));
    const path = String(url).replace(shell.serverUrl, '');
    if (path === '/bootstrap') return Promise.resolve(resp18(200, structuredClone(dataX.getbootstrap)));
    if (path === '/rooms') return Promise.resolve(resp18(200, structuredClone(dataX.getrooms)));
    if (path === '/members') return Promise.resolve(resp18(200, structuredClone(dataX.getmembers)));
    if (path.startsWith('/rooms/lobby/messages') && rec.method === 'GET')
      return Promise.resolve(resp18(200, { messages: [] }));
    if (path === '/me/settings') return Promise.resolve(resp18(200, { settings: {} }));
    return Promise.resolve(resp18(200, {}));
  };
  w.XMLHttpRequest = class {
    constructor() { this.headers = {}; this.upload = {}; xhrs.push(this); }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    getResponseHeader(n) { return (this._respHeaders || {})[n] ?? null; }
    abort() { this._aborted = true; if (this.onabort) this.onabort(); }
    send(body) {
      this.body = body;
      const rec = { url: this.url, method: this.method, headers: this.headers, body };
      const finish = (r) => {
        if (this._aborted) return;
        if (r && r.progress && this.upload.onprogress) {
          for (const loaded of r.progress) this.upload.onprogress({ lengthComputable: true, loaded, total: body.byteLength || body.size });
        }
        if (r && r.error) { if (this.onerror) this.onerror(); return; }
        this.status = (r && r.status) || 200;
        this._respHeaders = (r && r.headers) || {};
        this.responseText = JSON.stringify((r && r.body) || {});
        if (this.onload) this.onload();
      };
      if (opts.xhrHandler) {
        Promise.resolve(opts.xhrHandler(rec, shell)).then(finish, () => finish({ error: true }));
      } else {
        const token = (this.headers.Authorization || '').replace(/^Bearer /, '');
        if (!shell.validTokens.has(token)) finish({ status: 401, body: { detail: 'unauthorized' } });
        else finish({ status: 201, progress: [Math.floor((body.byteLength || 0) / 2), body.byteLength || 0],
          body: { file_id: 'direct-file-1', status: 'complete', size: body.byteLength } });
      }
    }
  };
  w.__GC_BRIDGE__ = {
    call(action, args) {
      bridgeCalls.push([action, args]);
      if (opts.bridgeHandler) {
        const r = opts.bridgeHandler(action, args, shell);
        if (r !== undefined) return Promise.resolve(r);
      }
      if (action === 'getdirectsession') {
        if (opts.noDirect) return Promise.reject(new Error('未知 action: getdirectsession（不在白名单）'));
        return Promise.resolve(shell.session(args));
      }
      if (action === 'cachebootstrap') return Promise.resolve({});
      if (action === 'getmessages' && args.afterId) return Promise.resolve({ messages: [] });
      return Promise.resolve(structuredClone(dataX[action] ?? {}));
    },
    confirmSensitive(req) {
      sensCalls.push(req);
      if (opts.sensHandler) return Promise.resolve(opts.sensHandler(req, shell));
      if (req.action === 'revokedirectsession') return Promise.resolve(shell.revokeAll());
      return Promise.resolve({ cancelled: true });
    },
  };
  w.eval(bundle);
  const cfg = w.__GC_TEST__.uploadConfig;
  cfg.retryDelays = [10, 20, 40]; cfg.sendRetryDelays = [10, 20];
  await sleep(opts.settleMs ?? 450);
  return { d, w, doc, shell, bridgeCalls, sensCalls, fetches, xhrs,
    byBridge: (a) => bridgeCalls.filter(([x]) => x === a).map(([, args]) => args),
    apiFetches: () => fetches.filter((f) => !f.url.endsWith('/healthz')) };
}
const until18 = until17;

// 映射表：仅 §3 ✅ 类；敏感/管理员无直连路径；renameroom 三路
{
  const h = await makeWin18();
  const T = h.w.__GC_TEST__;
  const forbidden = ['addmember', 'removemember', 'transferadmin', 'clearconfig', 'setconfig',
    'saveexternalmodel', 'deleteexternalmodel', 'revokedirectsession', 'revokeidentitysessions',
    'createroom', 'putpersona', 'putroomsummary', 'getexternalmodels', 'saveexternalroom',
    'getstatus', 'getcachedbootstrap', 'getdirectsession', 'cachebootstrap',
    'createdecision', 'updatedecision', 'withdrawdecision'];
  assert(forbidden.every((a) => !T.directActions.includes(a) && T.directRoute(a, {}) === null),
    '直连映射：敏感/管理员/本地 action 无直连路径');
  const nine = ['owner_mention_notify', 'auto_reply', 'muse_mention_notify', 'report_auto_reply',
    'report_execution', 'report_redline', 'report_refusal', 'report_failure', 'daily_digest'];
  assert(nine.every((k) => {
    const r = T.directRoute('renameroom', { roomId: 'settings:' + k, name: '1' });
    return r && r.method === 'PUT' && r.path === '/me/settings' && r.body[k] === true &&
      Object.keys(r.body).length === 1;
  }), 'renameroom 三路①：settings 九键白名单直连 PUT /me/settings（body 只带该键）');
  assert(T.directRoute('renameroom', { roomId: 'identity:owner-test', name: 'x' }) === null,
    'renameroom 三路②：identity:<id> 改成员名走 bridge');
  assert(T.directRoute('renameroom', { roomId: 'lobby', name: 'x' }) === null,
    'renameroom 三路③：真实 roomId 改房名走 bridge');
  assert(T.directRoute('renameroom', { roomId: 'settings:unknown_key', name: '1' }) === null,
    'renameroom：未知 settings 键走 bridge 不直连猜测');
  assert(T.directRoute('getmessages', { roomId: 'lobby', afterId: 3, limit: 50 }).path === '/rooms/lobby/messages?after_id=3&limit=50' &&
    T.directRoute('getmessages', { roomId: 'lobby', beforeId: 3, limit: 50 }).path.indexOf('before_id=3') >= 0 &&
    T.directRoute('getmessages', { roomId: 'lobby', limit: 50 }).path.indexOf('latest=1') >= 0,
    'getmessages：增量/上滑历史/初载最新均直连');
  assert(T.directRoute('getbootstrap', {}).path === '/bootstrap' &&
    T.directRoute('sendmessage', { roomId: 'lobby', text: 'hi', clientMsgId: 'c1', fileIds: [] }).path === '/rooms/lobby/messages' &&
    T.directRoute('markread', { roomId: 'lobby', lastReadId: 3 }).body.last_read_id === 3 &&
    T.directRoute('getpersonas', { roomId: 'lobby' }).path === '/rooms/lobby/personas',
    '直连映射：bootstrap/sendmessage/markread/personas 端点正确');
  // 启动直连：bootstrap 走 fetch 带证，bridge 不拉 getbootstrap；cachebootstrap 写回一次
  assert(h.apiFetches().some((f) => f.url.endsWith('/bootstrap') &&
    /^Bearer gc1_/.test(f.headers.Authorization || '')), '启动直连：bootstrap 凭通行证直连');
  assert(h.byBridge('getbootstrap').length === 0, '启动直连：bridge 不再拉 getbootstrap');
  assert(h.byBridge('getdirectsession').length === 1 && h.byBridge('getstatus').length >= 1,
    '启动：getdirectsession+getstatus 取证');
  assert(h.byBridge('cachebootstrap').length === 1 &&
    h.byBridge('cachebootstrap')[0].bootstrap.rooms.length === 2,
    'cachebootstrap：直连 bootstrap 写回空间缓存');
  assert(T.directState().channel === 'direct', '直连状态：channel=direct');
  // 预热：healthz 无凭证简单请求（探针首连约 4.1s、复测约 300ms，连接复用正常；预热不阻塞）
  const hz = h.fetches.filter((f) => f.url.endsWith('/healthz'));
  assert(hz.length === 1 && !hz[0].headers.Authorization && hz[0].mode === 'no-cors',
    '预热：healthz 无凭证简单请求只发一次');
  // 通行证不落盘不进 DOM
  const token = h.shell.cachedToken;
  const stored = JSON.stringify({ ...h.w.localStorage });
  assert(!stored.includes(token) && !h.doc.getElementById('gc-root').innerHTML.includes(token),
    '通行证仅内存：不进 localStorage/DOM');
  // cachebootstrap 节流：server_time 变不写、内容变才写、60 秒兜底
  const before = h.byBridge('cachebootstrap').length;
  await T.callAction('getbootstrap', {});
  assert(h.byBridge('cachebootstrap').length === before,
    'cachebootstrap 节流：内容不变（仅 server_time 变）不重复写回');
  const fp1 = T.bootstrapFingerprint({ rooms: [], server_time: 'a' });
  const fp2 = T.bootstrapFingerprint({ rooms: [], server_time: 'b' });
  assert(fp1 === fp2 && T.shouldCacheBootstrap(fp1, 100000, fp1, 0) === true &&
    T.shouldCacheBootstrap(fp1, 30000, fp1, 0) === false,
    'cachebootstrap：指纹排除 server_time，60 秒节流判定');
  h.w.close();
}
// 预热不阻塞首屏：healthz 挂起时 bootstrap 直连照常完成
{
  const h = await makeWin18({ healthzHang: true });
  assert(h.apiFetches().some((f) => f.url.endsWith('/bootstrap')),
    '预热不阻塞：healthz 挂起时 bootstrap 仍直连完成');
  assert(h.doc.getElementById('gc-root').innerHTML.includes('大厅'), '预热不阻塞：首屏照常渲染');
  h.w.close();
}
// 拿不到证（旧薄壳）整会话 bridge
{
  const h = await makeWin18({ noDirect: true });
  assert(h.byBridge('getbootstrap').length >= 1, '旧薄壳：拿不到证回退 bridge 拉 bootstrap');
  assert(h.apiFetches().length === 0, '旧薄壳：无带证直连请求');
  assert(h.w.__GC_TEST__.directState().channel === 'bridge', '旧薄壳：channel=bridge');
  h.doc.querySelector('#gc-gear').click(); await sleep(200);
  assert(h.doc.getElementById('gc-root').innerHTML.includes('当前通道：桥接'),
    '设置页通道显示：桥接');
  h.w.close();
}
// 401 force 重取一次（携带 staleToken）+ 并发单飞
{
  const shell = makeShell18();
  let bootstrap401 = 1;
  const h = await makeWin18({ shell, fetchHandler(rec, sh) {
    const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
    if (rec.url.endsWith('/bootstrap') && bootstrap401 > 0) { bootstrap401--; return Promise.resolve(resp18(401, { detail: 'expired' })); }
    if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, { detail: 'unauthorized' }));
    if (rec.url.endsWith('/bootstrap')) return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
    return Promise.resolve(resp18(200, {}));
  } });
  // 启动 bootstrap 401 后应 force 重取并重试成功（bootstrap401 在 force 后关掉）
  assert(shell.forceCalls.length === 1, '401：启动 force 重取一次后重试成功');
  assert(h.w.__GC_TEST__.directState().channel === 'direct', '401 恢复后仍直连（启动）');
  h.w.close();
  // 并发双请求 401 只发一次 force
  const shell2 = makeShell18();
  let valid = true;
  const h2 = await makeWin18({ shell: shell2, fetchHandler(rec, sh) {
    const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
    if (!valid || !sh.validTokens.has(token)) return Promise.resolve(resp18(401, { detail: 'unauthorized' }));
    if (rec.url.endsWith('/bootstrap')) return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
    if (rec.url.endsWith('/rooms')) return Promise.resolve(resp18(200, structuredClone(data.getrooms)));
    return Promise.resolve(resp18(200, {}));
  } });
  const oldToken = shell2.cachedToken;
  shell2.validTokens.delete(oldToken); // 证被吊销
  const [r1, r2] = await Promise.all([
    h2.w.__GC_TEST__.callAction('getrooms', {}),
    h2.w.__GC_TEST__.callAction('getmembers', {}),
  ]);
  assert(shell2.forceCalls.length === 1 && shell2.forceCalls[0].staleToken === oldToken,
    '401 并发：单飞 force 一次且携带失效证标识 staleToken');
  assert(r1.rooms && r2 !== undefined, '401：换新证后两请求重试成功');
  assert(h2.w.__GC_TEST__.directState().channel === 'direct', '401 恢复后仍直连');
  h2.w.close();
}
// 429 退避重试（Retry-After）
{
  let rooms429 = 2;
  const h = await makeWin18({ fetchHandler(rec, sh) {
    const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
    if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
    if (rec.url.endsWith('/rooms') && rooms429 > 0) {
      rooms429--;
      return Promise.resolve(resp18(429, { detail: 'slow down' }, { 'Retry-After': '0' }));
    }
    if (rec.url.endsWith('/bootstrap')) return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
    if (rec.url.endsWith('/rooms')) return Promise.resolve(resp18(200, structuredClone(data.getrooms)));
    return Promise.resolve(resp18(200, {}));
  } });
  const r = await h.w.__GC_TEST__.callAction('getrooms', {});
  assert(r.rooms.length === 2 && rooms429 === 0, '429：按 Retry-After 退避重试后成功');
  assert(h.w.__GC_TEST__.parseRetryAfter('3') === 3, '429：Retry-After 秒解析');
  h.w.close();
}
// 设置页通道直连 + 作废重签入口文案 + 作废后本机重签仍直连
{
  const h = await makeWin18();
  const oldToken = h.shell.cachedToken;
  h.doc.querySelector('#gc-gear').click(); await sleep(250);
  const html = h.doc.getElementById('gc-root').innerHTML;
  assert(html.includes('当前通道：直连'), '设置页通道显示：直连');
  assert(html.includes('作废并重签') && html.includes('不是关闭直连'),
    '作废入口文案：写清作废泄露证、本机重签、非关闭直连');
  h.doc.querySelector('#gc-revoke-direct').click(); await sleep(350);
  assert(h.sensCalls.length === 1 && h.sensCalls[0].action === 'revokedirectsession' &&
    h.sensCalls[0].detail.includes('作废') && h.sensCalls[0].detail.includes('重新签发') &&
    h.sensCalls[0].detail.includes('不是关闭直连'),
    '作废走原生敏感确认，确认文案写清三件事');
  assert(h.shell.revoked === 1 && h.shell.cachedToken && h.shell.cachedToken !== oldToken,
    '作废后本机自动重签新证');
  assert(h.doc.getElementById('gc-root').innerHTML.includes('当前通道：直连'),
    '作废重签后仍显示直连（非关闭直连）');
  h.w.close();
}
// 双窗口吊销恢复：A 作废重签，B 持旧证 401→force+staleToken 拿到新证不重复签发
{
  const shell = makeShell18();
  const a = await makeWin18({ shell });
  const b = await makeWin18({ shell });
  const oldToken = shell.cachedToken;
  assert(shell.issued === 1, '双窗口：两窗口共用薄壳缓存证');
  a.doc.querySelector('#gc-gear').click(); await sleep(250);
  a.doc.querySelector('#gc-revoke-direct').click(); await sleep(350);
  const newToken = shell.cachedToken;
  assert(newToken && newToken !== oldToken && shell.issued === 2, '双窗口：A 作废后重签新证');
  const r = await b.w.__GC_TEST__.callAction('getrooms', {});
  assert(r.rooms && r.rooms.length === 2, '双窗口：B 旧证 401 后自动换新证重试成功');
  assert(shell.forceCalls.length === 1 && shell.forceCalls[0].staleToken === oldToken,
    '双窗口：B force 携带失效证标识');
  assert(shell.issued === 2, '双窗口：缓存证已不同直接返回，不重复签发互踢');
  a.w.close(); b.w.close();
}
// 上传整传 ≤4MB：XHR 真实进度、自定义头、无 bridge 分片
{
  const h = await makeWin18();
  h.doc.querySelector('[data-room="lobby"]').click(); await sleep(350);
  const fi = h.doc.querySelector('#gc-file');
  Object.defineProperty(fi, 'files', { value: [new h.w.File(['hello direct'], 'note.txt', { type: 'text/plain' })], configurable: true });
  fi.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await until18(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'),
    '整传：≤4MB XHR 整传 ready');
  assert(h.xhrs.length === 1 && h.xhrs[0].url.endsWith('/files/direct') &&
    h.xhrs[0].headers['x-file-name'] === 'note.txt' &&
    h.xhrs[0].headers['x-file-mime'] === 'text/plain' &&
    /^[0-9a-f]{64}$/.test(h.xhrs[0].headers['x-file-sha256']) &&
    /^Bearer gc1_/.test(h.xhrs[0].headers.Authorization),
    '整传：POST /files/direct 带 x-file-* 头与通行证');
  assert(h.byBridge('initupload').length === 0 && h.byBridge('uploadchunk').length === 0,
    '整传：不走 bridge 分片');
  h.w.close();
}
// 整传失败重试一次→分片直连二进制
{
  let xhrAttempts = 0;
  const h = await makeWin18({
    xhrHandler() { xhrAttempts++; return { error: true }; },
    fetchHandler(rec, sh) {
      const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
      if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
      if (rec.url.endsWith('/bootstrap')) return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
      if (rec.url.endsWith('/files/init')) return Promise.resolve(resp18(201, { file_id: 'chunk1', chunk_size: 524288, chunk_count: 1 }));
      if (rec.url.includes('/chunks/')) return Promise.resolve(resp18(200, { file_id: 'chunk1', idx: 0, received: 5 }));
      if (rec.url.endsWith('/complete')) return Promise.resolve(resp18(200, { file_id: 'chunk1', status: 'complete' }));
      return Promise.resolve(resp18(200, {}));
    },
  });
  h.doc.querySelector('[data-room="lobby"]').click(); await sleep(350);
  const fi = h.doc.querySelector('#gc-file');
  Object.defineProperty(fi, 'files', { value: [new h.w.File(['hello'], 'a.txt', { type: 'text/plain' })], configurable: true });
  fi.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await until18(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'),
    '整传回退：失败重试后分片直连 ready', 12000);
  assert(xhrAttempts === 2, '整传回退：整传先重试一次（共 2 次尝试）');
  const chunkFetch = h.apiFetches().find((f) => f.url.includes('/chunks/'));
  assert(chunkFetch && chunkFetch.body && chunkFetch.body.byteLength === 5 &&
    !chunkFetch.headers['Content-Type'],
    '分片直连：二进制整片、无多余 Content-Type 头');
  assert(h.byBridge('initupload').length === 0, '分片直连：不走 bridge');
  h.w.close();
}
// 整传+分片直连失败→bridge 回退
{
  const h = await makeWin18({
    xhrHandler() { return { error: true }; },
    fetchHandler(rec, sh) {
      if (rec.url.endsWith('/bootstrap')) {
        const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
        if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
        return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
      }
      return Promise.reject(new TypeError('network down'));
    },
    bridgeHandler(action) {
      if (action === 'initupload') return { file_id: 'bridge1', chunk_size: 524288, chunk_count: 1 };
      if (action === 'uploadchunk' || action === 'completeupload') return {};
      return undefined;
    },
  });
  h.doc.querySelector('[data-room="lobby"]').click(); await sleep(350);
  const fi = h.doc.querySelector('#gc-file');
  Object.defineProperty(fi, 'files', { value: [new h.w.File(['hello'], 'a.txt', { type: 'text/plain' })], configurable: true });
  fi.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await until18(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'),
    '三级回退：整传→分片直连失败后 bridge ready', 15000);
  assert(h.byBridge('initupload').length === 1 &&
    h.byBridge('uploadchunk')[0].dataBase64 &&
    !('_rawBytes' in h.byBridge('uploadchunk')[0]),
    '三级回退：bridge 分片只带 dataBase64 单份字段');
  h.w.close();
}
// >4MB 分片直连（不整传）
{
  const h = await makeWin18({
    fetchHandler(rec, sh) {
      const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
      if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
      if (rec.url.endsWith('/bootstrap')) return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
      if (rec.url.endsWith('/files/init')) return Promise.resolve(resp18(201, { file_id: 'big1', chunk_size: 1048576, chunk_count: 5 }));
      if (rec.url.includes('/chunks/')) return Promise.resolve(resp18(200, {}));
      if (rec.url.endsWith('/complete')) return Promise.resolve(resp18(200, { file_id: 'big1', status: 'complete' }));
      return Promise.resolve(resp18(200, {}));
    },
  });
  h.doc.querySelector('[data-room="lobby"]').click(); await sleep(350);
  const fi = h.doc.querySelector('#gc-file');
  const big = new h.w.File(['x'.repeat(4 * 1048576 + 1)], 'big.txt', { type: 'text/plain' });
  Object.defineProperty(fi, 'files', { value: [big], configurable: true });
  fi.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await until18(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'),
    '>4MB：分片直连 ready', 15000);
  assert(h.xhrs.length === 0, '>4MB：不走整传');
  assert(h.apiFetches().filter((f) => f.url.includes('/chunks/')).length === 5,
    '>4MB：分片直连二进制 5 片');
  h.w.close();
}
// 下载直连：fetch blob + objectURL，不走 bridge getfile
{
  const dlMsg = { id: 1, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人',
    text: '', mentions: [], file_id: 'img1', created_at: now,
    attachments: [{ file_id: 'img1', position: 0, name: 'a.png', mime: 'image/png', size: 10 }] };
  const h = await makeWin18({
    messages: [dlMsg],
    fetchHandler(rec, sh) {
      const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
      if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
      if (rec.url.endsWith('/bootstrap')) {
        const boot = structuredClone(data.getbootstrap);
        boot.recent = { lobby: [dlMsg], room2: [] };
        return Promise.resolve(resp18(200, boot));
      }
      if (rec.url.endsWith('/files/img1')) {
        return Promise.resolve(resp18(200, new h.w.Blob(['pngbytes'], { type: 'image/png' })));
      }
      return Promise.resolve(resp18(200, { messages: [] }));
    },
  });
  h.doc.querySelector('[data-room="lobby"]').click(); await sleep(500);
  const img = h.doc.querySelector('[data-file="img1"] img');
  assert(img && img.getAttribute('src').startsWith('blob:direct-'),
    '下载直连：fetch blob + objectURL 渲染');
  assert(h.byBridge('getfile').length === 0, '下载直连：不走 bridge getfile/base64');
  const dl = h.apiFetches().find((f) => f.url.endsWith('/files/img1'));
  assert(dl && dl.cache === 'no-cache', '下载直连：no-cache 回源校验（ETag 304 由浏览器处理）');
  h.w.close();
}
// 尺寸头解析：PNG/JPEG+EXIF/GIF/WebP/动图/截断头 + 头判定
{
  const h = await makeWin18();
  const T = h.w.__GC_TEST__;
  const png = (w, ht, extra = []) => {
    const b = new Uint8Array(33 + extra.length);
    b.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    b.set([0, 0, 0, 13], 8); b.set([73, 72, 68, 82], 12); // IHDR
    b[16] = w >>> 24; b[17] = w >>> 16; b[18] = w >>> 8; b[19] = w;
    b[20] = ht >>> 24; b[21] = ht >>> 16; b[22] = ht >>> 8; b[23] = ht;
    b.set(extra, 33);
    return b.buffer;
  };
  let hd = T.parseImageHeader(png(800, 600), 'image/png');
  assert(hd.width === 800 && hd.height === 600 && !hd.animated, '头解析：PNG IHDR 宽高');
  assert(T.imageHeaderDecision('image/png', 300 * 1024, hd).action === 'skip-decode',
    '头判定：小图跳过完整解码');
  hd = T.parseImageHeader(png(20000, 20000), 'image/png');
  assert(T.imageHeaderDecision('image/png', 100 * 1024, hd).action === 'decode',
    '头判定：小体积超大尺寸 PNG 判压缩（防解码炸弹）');
  assert(T.parseImageHeader(png(800, 600).slice(0, 10), 'image/png') === null,
    '头解析：截断 PNG 头返回 null 回落解码');
  // JPEG SOF + EXIF orientation=6（宽高换算，长边不变）
  const jpeg = (() => {
    const exif = [0xFF, 0xE1, 0, 34, 69, 120, 105, 102, 0, 0, // APP1 Exif
      73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0];
    const sof = [0xFF, 0xC0, 0, 17, 8, 0x0B, 0xB8, 0x0F, 0xA0, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
    return new Uint8Array([0xFF, 0xD8, ...exif, ...sof]).buffer;
  })();
  hd = T.parseImageHeader(jpeg, 'image/jpeg');
  assert(hd && hd.width === 3000 && hd.height === 4000 && hd.orientation === 6,
    '头解析：JPEG SOF + EXIF 方向换算宽高');
  assert(T.parseImageHeader(jpeg.slice(0, 12), 'image/jpeg') === null,
    '头解析：截断 JPEG 头返回 null 回落解码');
  const gif = new Uint8Array([71, 73, 70, 56, 57, 97, 0x20, 0x03, 0x58, 0x02]).buffer;
  hd = T.parseImageHeader(gif, 'image/gif');
  assert(hd.width === 800 && hd.height === 600, '头解析：GIF 头宽高');
  const webpAnim = (() => {
    const b = new Uint8Array(30);
    b.set([82, 73, 70, 70], 0); b.set([87, 69, 66, 80], 8);
    b.set([86, 80, 56, 88], 12); b[20] = 0x02; // VP8X + animation flag
    const w = 799, ht = 599;
    b[24] = w & 255; b[25] = (w >> 8) & 255; b[26] = (w >> 16) & 255;
    b[27] = ht & 255; b[28] = (ht >> 8) & 255; b[29] = (ht >> 16) & 255;
    return b.buffer;
  })();
  hd = T.parseImageHeader(webpAnim, 'image/webp');
  assert(hd.width === 800 && hd.height === 600 && hd.animated, '头解析：WebP VP8X 动图判定');
  assert(T.imageHeaderDecision('image/webp', 300 * 1024, hd).action === 'skip-decode',
    '头判定：animated WebP 不转码跳过解码');
  const webpHuge = { width: 4000, height: 3000, animated: true };
  assert(T.imageHeaderDecision('image/webp', 300 * 1024, webpHuge).action === 'reject',
    '头判定：超长边动图拒绝（不转码不放行）');
  assert(T.imageHeaderDecision('image/jpeg', 300 * 1024, null).action === 'decode',
    '头判定：头未知回落完整解码');
  h.w.close();
}
// 小图跳过完整解码（集成）：createImageBitmap 不被调用
{
  const h = await makeWin18();
  let decodeCalls = 0;
  h.w.createImageBitmap = () => { decodeCalls++; return Promise.reject(new Error('不应解码')); };
  h.doc.querySelector('[data-room="lobby"]').click(); await sleep(350);
  const pngBytes = new Uint8Array(64);
  pngBytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  pngBytes.set([0, 0, 0, 13], 8); pngBytes.set([73, 72, 68, 82], 12);
  pngBytes[18] = 3; pngBytes[19] = 32; pngBytes[22] = 2; pngBytes[23] = 88; // 800x600
  const fi = h.doc.querySelector('#gc-file');
  Object.defineProperty(fi, 'files', { value: [new h.w.File([pngBytes], 'small.png', { type: 'image/png' })], configurable: true });
  fi.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await until18(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'),
    '小图：头判定后整传 ready');
  assert(decodeCalls === 0, '小图：跳过完整解码（createImageBitmap 未调用）');
  h.w.close();
}

// 二次 401：force 重取后仍 401 → 弃证整会话 bridge，本次请求 bridge 回退成功
{
  let rooms401 = false;
  const h = await makeWin18({ fetchHandler(rec, sh) {
    const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
    if (rec.url.endsWith('/rooms') && rooms401) return Promise.resolve(resp18(401, { detail: 'revoked' }));
    if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
    if (rec.url.endsWith('/bootstrap')) return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
    if (rec.url.endsWith('/rooms')) return Promise.resolve(resp18(200, structuredClone(data.getrooms)));
    return Promise.resolve(resp18(200, {}));
  } });
  assert(h.w.__GC_TEST__.directState().channel === 'direct', '二次401前置：直连');
  rooms401 = true; // 薄壳缓存证已被吊销：force 拿到的证重试仍 401
  const bridgeBefore = h.byBridge('getrooms').length;
  const r = await h.w.__GC_TEST__.callAction('getrooms', {});
  assert(r.rooms && r.rooms.length === 2, '二次401：本次请求 bridge 回退成功');
  assert(h.shell.forceCalls.length === 1, '二次401：只 force 重取一次');
  assert(h.byBridge('getrooms').length === bridgeBefore + 1, '二次401：回退走 bridge getrooms');
  assert(h.w.__GC_TEST__.directState().channel === 'bridge', '二次401：弃证整会话 channel=bridge');
  h.w.close();
}
// 整传二次 401：force 后仍 401 → 回退分片/bridge，不作确定性失败
{
  const h = await makeWin18({
    xhrHandler() { return { status: 401, body: { detail: 'revoked' } }; },
    bridgeHandler(action) {
      if (action === 'initupload') return { file_id: 'bridge401', chunk_size: 524288, chunk_count: 1 };
      if (action === 'uploadchunk' || action === 'completeupload') return {};
      return undefined;
    },
  });
  h.doc.querySelector('[data-room="lobby"]').click(); await sleep(350);
  const fi = h.doc.querySelector('#gc-file');
  Object.defineProperty(fi, 'files', { value: [new h.w.File(['hello'], 'a.txt', { type: 'text/plain' })], configurable: true });
  fi.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await until18(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'),
    '整传二次401：回退 bridge 分片 ready', 12000);
  assert(h.xhrs.length === 2 && h.shell.forceCalls.length === 1,
    '整传二次401：整传尝试两次（401→force→重试）、force 一次');
  assert(h.byBridge('initupload').length === 1, '整传二次401：回退 bridge 分片');
  assert(h.w.__GC_TEST__.directState().channel === 'bridge', '整传二次401：弃证 channel=bridge');
  h.w.close();
}
// 管理员按身份吊销：成员管理入口走敏感确认；对方旧证 401、force 后恢复直连
{
  const memberShell = makeShell18();
  const member = await makeWin18({ shell: memberShell });
  const memberOldToken = memberShell.cachedToken;
  assert(member.w.__GC_TEST__.directState().channel === 'direct', '管理员吊销前置：成员直连');
  const admin = await makeWin18({ sensHandler(req) {
    if (req.action === 'revokeidentitysessions') {
      memberShell.validTokens.delete(memberOldToken); // 服务端吊销该成员全部证
      return { identity_id: req.args.identityId, revoked: 1 };
    }
    return { cancelled: true };
  } });
  admin.doc.querySelector('#gc-gear').click(); await sleep(300);
  const btn = admin.doc.querySelector('[data-revoke-sessions="owner-test"]');
  assert(!!btn, '管理员吊销：成员管理有「作废通行证」入口');
  assert(!admin.doc.querySelector('[data-revoke-sessions="owner-example"]'),
    '管理员吊销：不对自己显示（本人走作废并重签）');
  btn.click(); await sleep(300);
  assert(admin.sensCalls.length === 1 && admin.sensCalls[0].action === 'revokeidentitysessions' &&
    admin.sensCalls[0].args.identityId === 'owner-test' &&
    admin.sensCalls[0].detail.includes('旧证立即失效') &&
    admin.sensCalls[0].detail.includes('不是移除成员'),
    '管理员吊销：走原生敏感确认且 args/文案正确');
  // 对方旧证已失效：下次请求 401 → force 重签 → 恢复直连
  const r = await member.w.__GC_TEST__.callAction('getrooms', {});
  assert(r.rooms && r.rooms.length === 2, '管理员吊销后：成员 force 换新证恢复');
  assert(memberShell.forceCalls.length === 1 &&
    memberShell.forceCalls[0].staleToken === memberOldToken &&
    memberShell.cachedToken !== memberOldToken,
    '管理员吊销后：旧证 401 触发 force 且拿到新证');
  assert(member.w.__GC_TEST__.directState().channel === 'direct',
    '管理员吊销后：成员恢复 channel=direct');
  admin.w.close(); member.w.close();
}
// 2xx 非 JSON（代理异常页）：抛错触发 bridge 回退，不返回 {} 掩盖
{
  let roomsHtml = false;
  const h = await makeWin18({ fetchHandler(rec, sh) {
    const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
    if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
    if (rec.url.endsWith('/bootstrap')) return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
    if (rec.url.endsWith('/rooms') && roomsHtml) return Promise.resolve(resp18(200, '<html>proxy error</html>'));
    if (rec.url.endsWith('/rooms')) return Promise.resolve(resp18(200, structuredClone(data.getrooms)));
    return Promise.resolve(resp18(200, {}));
  } });
  roomsHtml = true;
  const r = await h.w.__GC_TEST__.callAction('getrooms', {});
  assert(r.rooms && r.rooms.length === 2, '2xx非JSON：bridge 回退成功');
  assert(h.w.__GC_TEST__.directState().channel === 'bridge', '2xx非JSON：弃证 channel=bridge');
  h.w.close();
}
// 通行证响应无 expiresAt：弃证整会话 bridge
{
  const h = await makeWin18({ bridgeHandler(action) {
    if (action === 'getdirectsession') return {
      token: 'gc1_' + 'a'.repeat(40),
      serverUrl: 'https://chat.example.com:8443', identityId: 'owner-example' };
    return undefined;
  } });
  assert(h.w.__GC_TEST__.directState().channel === 'bridge', '无expiresAt：弃证 channel=bridge');
  assert(h.byBridge('getbootstrap').length >= 1, '无expiresAt：回退 bridge 拉 bootstrap');
  h.w.close();
}
// 整传回退分片进度重算：XHR 已发 100% 后失败，分片阶段按已确认字节显示不提前 100%
{
  const h = await makeWin18({
    xhrHandler(rec) { return { error: true, progress: [rec.body.byteLength] }; },
    fetchHandler(rec, sh) {
      const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
      if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
      if (rec.url.endsWith('/bootstrap')) return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
      if (rec.url.endsWith('/files/init')) return Promise.resolve(resp18(201, { file_id: 'prog1', chunk_size: 524288, chunk_count: 1 }));
      if (rec.url.includes('/chunks/')) return new Promise((res) =>
        setTimeout(() => res(resp18(200, { file_id: 'prog1', idx: 0, received: 5 })), 1800));
      if (rec.url.endsWith('/complete')) return Promise.resolve(resp18(200, { file_id: 'prog1', status: 'complete' }));
      return Promise.resolve(resp18(200, {}));
    },
  });
  h.doc.querySelector('[data-room="lobby"]').click(); await sleep(350);
  const fi = h.doc.querySelector('#gc-file');
  Object.defineProperty(fi, 'files', { value: [new h.w.File(['hello'], 'a.txt', { type: 'text/plain' })], configurable: true });
  fi.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await until18(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('上传中 0%'),
    '进度重算：整传回退后按分片确认显示 0%（不保留 XHR 100%）', 12000);
  await until18(() => h.doc.querySelector('.gc-pendingstate')?.textContent.includes('待发送'),
    '进度重算：分片确认后 ready', 12000);
  h.w.close();
}
// getfile objectURL 回收：缓存上限淘汰与删除时 revoke
{
  const h = await makeWin18();
  const T = h.w.__GC_TEST__;
  const revoked = [];
  h.w.URL.revokeObjectURL = (u) => revoked.push(u);
  for (let i = 0; i < 61; i++)
    T.cacheFile('f' + i, { meta: {}, dataUrl: 'blob:direct-x' + i, objectUrl: true });
  assert(T.fileCacheSize() === 60 && revoked.length === 1 && revoked[0] === 'blob:direct-x0',
    'objectURL：缓存超上限淘汰最旧并 revoke');
  T.dropCachedFile('f60');
  assert(T.fileCacheSize() === 59 && revoked.includes('blob:direct-x60'),
    'objectURL：删除缓存时 revoke');
  h.w.close();
}

// ---- v19 任务台账只读列表（直连 GET /tasks，一期无 ack 按钮） ----
async function openTasksPage(h) {
  h.doc.querySelector('#gc-gear').click();
  await sleep(50);
  const link = h.doc.querySelector('#gc-tasks-link');
  assert(!!link, '项目设置有「任务」入口');
  link.click();
}
// 列表渲染：标题/状态/步骤/摘要/到期齐全，null 到期不显示，无 ack 按钮，不走 bridge 新 action
{
  const due = new Date(Date.now() + 86400e3).toISOString();
  const payload = { tasks: [
    { id: 't1', title: '直连提速上线', state: 'active', step: '真机验收', owner_id: 'muse-example',
      summary: '后端已部署，等验收结果', updated_at: now, next_due_at: due, room_id: 'lobby' },
    { id: 't2', title: '<b>注入</b>标题', state: 'blocked', step: '', owner_id: 'muse-test',
      summary: '', updated_at: now, next_due_at: null, room_id: null },
  ] };
  const h = await makeWin18({ fetchHandler(rec, sh) {
    const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
    if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, { detail: 'unauthorized' }));
    const path = rec.url.replace(sh.serverUrl, '');
    if (path.startsWith('/tasks')) return Promise.resolve(resp18(200, structuredClone(payload)));
    if (path === '/bootstrap') return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
    if (path === '/rooms') return Promise.resolve(resp18(200, structuredClone(data.getrooms)));
    return Promise.resolve(resp18(200, {}));
  } });
  const T = h.w.__GC_TEST__;
  assert(T.taskStateLabel('active') === '进行中' && T.taskStateLabel('proposed') === '已提出' &&
    T.taskStateLabel('reviewing') === '审查中' && T.taskStateLabel('weird') === 'weird' && T.taskStateLabel(null) === '',
    '任务状态标签：已知映射中文、未知原样、空为空');
  assert(T.taskRowHtml({ title: 'x', state: 'open', next_due_at: new Date(Date.now() - 3600e3).toISOString() })
    .includes('已到期'), '任务行：过期到期标注已到期');
  await openTasksPage(h);
  await until18(() => h.doc.querySelectorAll('.gc-task').length === 2, '任务列表渲染两行');
  const taskFetches = h.fetches.filter((f) => f.url.includes('/tasks'));
  assert(taskFetches.length === 1 && taskFetches[0].method === 'GET' &&
    taskFetches[0].url.endsWith('/tasks?state=open&limit=50') &&
    /^Bearer gc1_/.test(taskFetches[0].headers.Authorization || ''),
    '任务列表：凭通行证直连 GET /tasks?state=open&limit=50');
  assert(!h.bridgeCalls.some(([a]) => /task/i.test(a)), '任务列表：不走 bridge 新 action');
  const rows = [...h.doc.querySelectorAll('.gc-task')];
  const r0 = rows[0].textContent, r1 = rows[1].innerHTML;
  assert(r0.includes('直连提速上线') && r0.includes('进行中') && r0.includes('步骤：真机验收') &&
    r0.includes('后端已部署，等验收结果') && r0.includes('到期：'),
    '任务行：标题/状态/步骤/摘要/到期齐全');
  assert(r1.includes('&lt;b&gt;注入&lt;/b&gt;标题') && r1.includes('已阻塞') && !r1.includes('到期：'),
    '任务行：标题转义、状态映射、null 到期不显示');
  assert(rows.every((r) => !r.querySelector('button')), '任务列表：一期只读，无 ack/操作按钮');
  h.doc.querySelector('#gc-back').click();
  await sleep(50);
  assert(h.doc.getElementById('gc-root').innerHTML.includes('项目设置'), '任务页返回项目设置');
  h.w.close();
}
// 空态：接口不存在（旧服务器 404）显示空态不报错、不弃证
{
  const h = await makeWin18({ fetchHandler(rec, sh) {
    const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
    if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, { detail: 'unauthorized' }));
    const path = rec.url.replace(sh.serverUrl, '');
    if (path.startsWith('/tasks')) return Promise.resolve(resp18(404, { detail: 'not found' }));
    if (path === '/bootstrap') return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
    if (path === '/rooms') return Promise.resolve(resp18(200, structuredClone(data.getrooms)));
    return Promise.resolve(resp18(200, {}));
  } });
  await openTasksPage(h);
  await until18(() => h.doc.getElementById('gc-root').innerHTML.includes('暂无进行中的任务'),
    '任务空态：接口 404 显示空态');
  assert(!h.doc.querySelector('.gc-toast'), '任务空态：404 不报错不 toast');
  assert(h.w.__GC_TEST__.directState().channel === 'direct', '任务空态：404 不弃证，聊天直连不受影响');
  h.w.close();
}
// 空态：直连不可用（旧薄壳拿不到证）显示空态，不发 /tasks 请求
{
  const h = await makeWin18({ noDirect: true });
  await openTasksPage(h);
  await until18(() => h.doc.getElementById('gc-root').innerHTML.includes('暂无进行中的任务'),
    '任务空态：无直连显示空态');
  assert(!h.fetches.some((f) => f.url.includes('/tasks')), '任务空态：无通行证不发 /tasks 请求');
  assert(!h.doc.querySelector('.gc-toast'), '任务空态：无直连不报错不 toast');
  h.w.close();
}


// ---- v20 房间抽屉页（重要决定 + 本房间任务） ----
{
  const h = await makeWin18();
  const T = h.w.__GC_TEST__;
  assert(T.codePointLen('😀😀a') === 3, '决定字数：码点口径 emoji 不多算');
  assert(!T.validateDecisionInput('   ', '', '', null).ok, '决定校验：trim 后空禁提交');
  assert(!T.validateDecisionInput('😀'.repeat(501), '', '', null).ok &&
    T.validateDecisionInput('😀'.repeat(500), '', '', null).ok, '决定校验：500 码点上限含 emoji');
  const pastIso = new Date(Date.now() - 86400e3).toISOString();
  const pastLocal = T.isoToLocalInput(pastIso);
  const unchanged = T.validateDecisionInput('改文字', pastLocal, pastLocal, pastIso);
  assert(unchanged.ok && unchanged.expiresAt === T.isoToEpoch(pastIso),
    '决定校验：已过期未改动回传原值放行（只改文字不丢过期）');
  assert(!T.validateDecisionInput('x', pastLocal, '', null).ok,
    '决定校验：新选过去时间禁提交');
  assert(T.validateDecisionInput('x', '', pastLocal, pastIso).expiresAt === null,
    '决定校验：清空过期=null');
  assert(['createdecision', 'updatedecision', 'withdrawdecision']
    .every((a) => !T.directActions.includes(a) && T.directRoute(a, {}) === null),
    '决定写三 action 永不直连');
  h.w.close();
}
{
  const pastIso = new Date(Date.now() - 86400e3).toISOString();
  let decisions = [
    { id: 'd1', room_id: 'lobby', text: '<script>alert(1)</script> 已定事项', source_type: 'message',
      source_msg_id: 1, created_by: 'm2', created_at: now, expires_at: null,
      display_status: 'active', version: 1 },
    { id: 'd2', room_id: 'lobby', text: '过期决定', source_type: 'manual', source_msg_id: null,
      created_by: 'm1', created_at: now, expires_at: pastIso, display_status: 'expired', version: 2 },
    { id: 'd3', room_id: 'lobby', text: '撤回决定', source_type: 'message', source_msg_id: 999,
      created_by: 'gone-member', created_at: now, expires_at: null,
      display_status: 'withdrawn', version: 3 },
  ];
  let histFails = 1;
  const writeCalls = [];
  const openTasks = Array.from({ length: 51 }, (_, i) => ({
    id: 't' + i, title: '任务' + i, state: i === 50 ? 'blocked' : 'active',
    step_name: '实现', summary: '', owner_id: 'muse-example', next_due_at: null,
    room_id: 'lobby', blocked_reason: i === 50 ? '等审查' : null }));
  const h = await makeWin18({
    fetchHandler(rec, sh) {
      const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
      if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, { detail: 'unauthorized' }));
      const path = rec.url.replace(sh.serverUrl, '');
      if (path === '/bootstrap') return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
      if (path === '/rooms') return Promise.resolve(resp18(200, structuredClone(data.getrooms)));
      if (path.startsWith('/rooms/lobby/decisions'))
        return Promise.resolve(resp18(200, { decisions: structuredClone(decisions), next_cursor: null }));
      if (path === '/decisions/d1/history') {
        if (histFails-- > 0) return Promise.resolve(resp18(500, { detail: 'boom' }));
        return Promise.resolve(resp18(200, { history: [
          { old_text: '<b>旧文</b>', old_expires_at: null, edited_by: 'm2', edited_at: now }] }));
      }
      if (path.startsWith('/tasks')) {
        const u = new URL('https://x' + path);
        const state = u.searchParams.get('state'), cursor = u.searchParams.get('cursor');
        assert(u.searchParams.get('room_id') === 'lobby', '抽屉任务只查本房间');
        if (state === 'open') return Promise.resolve(resp18(200,
          { tasks: cursor ? openTasks.slice(50) : openTasks.slice(0, 50) }));
        if (state === 'done') return Promise.resolve(resp18(200, { tasks: [
          { id: 'done1', title: '已完成任务', state: 'done', owner_id: 'gone-id',
            summary: '', next_due_at: null, room_id: 'lobby' }] }));
        return Promise.resolve(resp18(200, { tasks: [] }));
      }
      if (path === '/diagnostics') return Promise.resolve(resp18(200,
        { software_version: '0.4.9', ledger_enabled: true, events: [] }));
      if (path.startsWith('/rooms/lobby/messages')) return Promise.resolve(resp18(200, { messages: [] }));
      return Promise.resolve(resp18(200, {}));
    },
    bridgeHandler(action, args) {
      if (['createdecision', 'updatedecision', 'withdrawdecision'].includes(action)) {
        writeCalls.push([action, args]);
        return { decision: {} };
      }
      return undefined;
    },
  });
  h.doc.querySelector('[data-room="lobby"]').click();
  await sleep(300);
  assert(!!h.doc.querySelector('#gc-drawer'), '聊天顶栏有抽屉入口图标');
  // 长按文字消息有「存为重要决定」
  h.doc.querySelector('[data-bubble="1"]').dispatchEvent(
    new h.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await sleep(100);
  assert(!!h.doc.querySelector('[data-a="decision"]'), '长按文字消息菜单有存为重要决定');
  h.doc.querySelector('[data-a="decision"]').click();
  await sleep(100);
  assert(h.doc.querySelector('#gc-dec-text').value.includes('大家好'), '存决定编辑层预填原文');
  assert(h.doc.querySelector('#gc-dec-count').textContent.includes('/ 500'), '编辑层字数计数');
  h.doc.querySelector('[data-act="ok"]').click();
  await sleep(150);
  assert(writeCalls.length === 1 && writeCalls[0][0] === 'createdecision' &&
    writeCalls[0][1].sourceType === 'message' && writeCalls[0][1].sourceMsgId === 1,
    '存决定经 bridge createdecision（message 来源）');
  // 打开抽屉
  h.doc.querySelector('#gc-drawer').click();
  await until18(() => h.doc.querySelectorAll('.gc-dec').length === 3, '抽屉决定卡片渲染');
  await until18(() => h.doc.querySelectorAll('.gc-task').length === 51,
    '抽屉 open 任务游标续拉 >50 条不截断');
  const rootHtml = h.doc.getElementById('gc-root').innerHTML;
  assert(rootHtml.includes('&lt;script&gt;') && !rootHtml.includes('<script>alert'),
    '决定正文 esc 防注入');
  assert(rootHtml.includes('已过期') && rootHtml.includes('已撤回') && rootHtml.includes('已移除成员'),
    '决定状态标与移除成员兜底');
  assert(rootHtml.includes('主人 记录') || rootHtml.includes('主人'), '记录人 member_id 映射主人名');
  assert(h.doc.querySelector('.gc-task.gc-blocked') &&
    h.doc.querySelector('.gc-blocked-reason').textContent.includes('等审查'),
    'blocked 任务整卡标红带原因');
  assert(rootHtml.includes('软件 v0.4.9 · 界面 v22 · 台账已开'), '抽屉底部小字三项齐全');
  assert([...h.doc.querySelectorAll('.gc-task')].every((r) => !r.querySelector('button')),
    '抽屉任务纯只读无状态按钮');
  // history 失败重试
  h.doc.querySelector('[data-dec-hist="d1"]').click();
  await until18(() => h.doc.querySelector('[data-dec-hist-retry="d1"]'), 'history 失败显示重试');
  h.doc.querySelector('[data-dec-hist-retry="d1"]').click();
  await until18(() => h.doc.getElementById('gc-root').innerHTML.includes('&lt;b&gt;旧文&lt;/b&gt;'),
    'history 重试成功且旧文 esc');
  // 已完成折叠点开加载
  h.doc.querySelector('[data-task-fold="done"]').click();
  await until18(() => h.doc.getElementById('gc-root').innerHTML.includes('已完成任务'),
    '已完成折叠点开分页加载');
  assert(h.doc.getElementById('gc-root').innerHTML.includes('负责人：已移除成员'),
    '任务负责人移除兜底');
  // 编辑过期决定只改文字：回传原过期 epoch
  h.doc.querySelector('[data-dec-edit="d2"]').click();
  await sleep(100);
  const ta = h.doc.querySelector('#gc-dec-text');
  ta.value = '过期决定改名'; ta.dispatchEvent(new h.w.Event('input', { bubbles: true }));
  assert(!h.doc.querySelector('[data-act="ok"]').disabled, '过期决定只改文字可提交');
  h.doc.querySelector('[data-act="ok"]').click();
  await sleep(200);
  const upd = writeCalls.find(([a]) => a === 'updatedecision');
  assert(upd && upd[1].version === 2 &&
    upd[1].expiresAt === Math.floor(Date.parse(pastIso) / 1000),
    '修改决定带 version 且回传原过期 epoch 秒');
  // 源消息不存在：toast 停留抽屉
  h.doc.querySelector('[data-dec-src="999"]').click();
  await sleep(400);
  assert(h.doc.querySelector('#gc-drawer-back') &&
    [...h.doc.querySelectorAll('.gc-toast')].some((t) => t.textContent.includes('源消息已删除')),
    '源消息超范围 toast 并停留抽屉');
  // 源消息已加载：关抽屉滚动高亮
  h.doc.querySelector('[data-dec-src="1"]').click();
  await sleep(200);
  assert(h.doc.querySelector('[data-mid="1"]') &&
    h.doc.querySelector('[data-mid="1"]').classList.contains('gc-highlight'),
    '源消息跳转关抽屉滚动高亮');
  h.w.close();
}
// 决定恰好 20 条：加载更多空页隐藏按钮
{
  const page = Array.from({ length: 20 }, (_, i) => ({
    id: 'p' + i, room_id: 'lobby', text: '决定' + i, source_type: 'manual',
    source_msg_id: null, created_by: 'm1', created_at: now, expires_at: null,
    display_status: 'active', version: 1 }));
  let first = true;
  const h = await makeWin18({ fetchHandler(rec, sh) {
    const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
    if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
    const path = rec.url.replace(sh.serverUrl, '');
    if (path === '/bootstrap') return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
    if (path.startsWith('/rooms/lobby/decisions')) {
      if (first) { first = false; return Promise.resolve(resp18(200, { decisions: page, next_cursor: 'c1' })); }
      return Promise.resolve(resp18(200, { decisions: [], next_cursor: null }));
    }
    if (path.startsWith('/tasks')) return Promise.resolve(resp18(200, { tasks: [] }));
    if (path === '/diagnostics') return Promise.resolve(resp18(500, {}));
    return Promise.resolve(resp18(200, {}));
  } });
  h.doc.querySelector('[data-room="lobby"]').click();
  await sleep(300);
  h.doc.querySelector('#gc-drawer').click();
  await until18(() => h.doc.querySelector('#gc-dec-more'), '决定 20 条显示加载更多');
  assert(h.doc.getElementById('gc-root').innerHTML.includes('界面 v22') &&
    !h.doc.getElementById('gc-root').innerHTML.includes('台账已开'),
    'diagnostics 失败小字只显界面版本');
  h.doc.querySelector('#gc-dec-more').click();
  await until18(() => !h.doc.querySelector('#gc-dec-more'), '加载更多空页隐藏按钮不报错');
  assert(h.doc.querySelectorAll('.gc-dec').length === 20, '空页不丢已有决定');
  h.w.close();
}
// 旧薄壳写提示 + manual 来源 sourceMsgId=null
{
  const h = await makeWin18({
    fetchHandler(rec, sh) {
      const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
      if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
      const path = rec.url.replace(sh.serverUrl, '');
      if (path === '/bootstrap') return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
      if (path.startsWith('/rooms/lobby/decisions'))
        return Promise.resolve(resp18(200, { decisions: [], next_cursor: null }));
      if (path.startsWith('/tasks')) return Promise.resolve(resp18(200, { tasks: [] }));
      return Promise.resolve(resp18(200, {}));
    },
    bridgeHandler(action) {
      if (action === 'createdecision')
        return Promise.reject(new Error('未知 action: createdecision（不在白名单）'));
      return undefined;
    },
  });
  h.doc.querySelector('[data-room="lobby"]').click();
  await sleep(300);
  h.doc.querySelector('#gc-drawer').click();
  await until18(() => h.doc.getElementById('gc-root').innerHTML.includes('还没有重要决定'),
    '决定空态文案');
  h.doc.querySelector('#gc-dec-add').click();
  await sleep(100);
  const ta = h.doc.querySelector('#gc-dec-text');
  ta.value = '手动决定'; ta.dispatchEvent(new h.w.Event('input', { bubbles: true }));
  h.doc.querySelector('[data-act="ok"]').click();
  await sleep(200);
  assert([...h.doc.querySelectorAll('.gc-toast')]
    .some((t) => t.textContent.includes('薄壳需更新后才能记录重要决定')),
    '旧薄壳写决定提示更新不白屏');
  assert(h.doc.querySelector('#gc-dec-text').value === '手动决定', '写失败保留输入');
  h.w.close();
}


// v20 复审修订：异步重渲染保编辑层 / 409 冲突 / 撤回流程 / 源续拉 / 折叠重试
{
  let decisions = [
    { id: 'd1', room_id: 'lobby', text: '冲突决定', source_type: 'manual', source_msg_id: null,
      created_by: 'm1', created_at: now, expires_at: null, display_status: 'active', version: 1 },
    { id: 'd2', room_id: 'lobby', text: '源在旧页', source_type: 'message', source_msg_id: 0,
      created_by: 'm1', created_at: now, expires_at: null, display_status: 'active', version: 1 },
  ];
  let decGets = 0, doneFails = 1;
  const writeCalls = [];
  let releaseTasks;
  const tasksGate = new Promise((r) => { releaseTasks = r; });
  const h = await makeWin18({
    fetchHandler(rec, sh) {
      const token = (rec.headers.Authorization || '').replace(/^Bearer /, '');
      if (!sh.validTokens.has(token)) return Promise.resolve(resp18(401, {}));
      const path = rec.url.replace(sh.serverUrl, '');
      if (path === '/bootstrap') return Promise.resolve(resp18(200, structuredClone(data.getbootstrap)));
      if (path.startsWith('/rooms/lobby/decisions')) {
        decGets++;
        return Promise.resolve(resp18(200, { decisions: structuredClone(decisions), next_cursor: null }));
      }
      if (path.startsWith('/tasks')) {
        const u = new URL('https://x' + path);
        const state = u.searchParams.get('state');
        if (state === 'open') return tasksGate.then(() => resp18(200, { tasks: [] }));
        if (state === 'done') {
          if (doneFails-- > 0) return Promise.resolve(resp18(500, { detail: 'boom' }));
          return Promise.resolve(resp18(200, { tasks: [
            { id: 'done1', title: '重试后已完成', state: 'done', owner_id: 'muse-example',
              summary: '', next_due_at: null, room_id: 'lobby' }] }));
        }
        return Promise.resolve(resp18(200, { tasks: [] }));
      }
      if (path === '/diagnostics') return Promise.resolve(resp18(200,
        { software_version: '0.4.9', ledger_enabled: true, events: [] }));
      if (path.startsWith('/rooms/lobby/messages')) {
        if (path.includes('before_id='))
          return Promise.resolve(resp18(200, { messages: [{ id: 0, room_id: 'lobby',
            sender_id: 'owner-test', sender_display_name: '主人', text: '源消息在旧页',
            mentions: [], reply_to: null, file_id: null, created_at: now }] }));
        return Promise.resolve(resp18(200, structuredClone(data.getmessages)));
      }
      return Promise.resolve(resp18(200, {}));
    },
    bridgeHandler(action, args) {
      if (action === 'updatedecision') {
        writeCalls.push(action);
        return Promise.reject(new Error('请求失败（409）'));
      }
      if (action === 'withdrawdecision') {
        writeCalls.push(action);
        decisions = decisions.map((d) => d.id === 'd1'
          ? { ...d, display_status: 'withdrawn', version: 2 } : d);
        return { decision: {} };
      }
      if (action === 'getmessages' && args.beforeId) {
        return { messages: [{ id: 0, room_id: 'lobby', sender_id: 'owner-test',
          sender_display_name: '主人', text: '源消息在旧页', mentions: [], reply_to: null,
          file_id: null, created_at: now }] };
      }
      return undefined;
    },
  });
  h.doc.querySelector('[data-room="lobby"]').click();
  await sleep(300);
  h.doc.querySelector('#gc-drawer').click();
  await until18(() => h.doc.querySelectorAll('.gc-dec').length === 2, '复审块抽屉决定渲染');
  // 阻断1：任务响应未回时打开编辑层输入，放行后编辑层与输入保留
  h.doc.querySelector('#gc-dec-add').click();
  await sleep(100);
  const ta = h.doc.querySelector('#gc-dec-text');
  ta.value = '草稿保留'; ta.dispatchEvent(new h.w.Event('input', { bubbles: true }));
  releaseTasks();
  await until18(() => h.doc.getElementById('gc-root').innerHTML.includes('本房间暂无进行中任务'),
    'open 空态文案为暂无进行中任务');
  assert(h.doc.querySelector('#gc-dec-text') &&
    h.doc.querySelector('#gc-dec-text').value === '草稿保留',
    '异步重渲染不抹编辑层与输入');
  h.doc.querySelector('[data-act="cancel"]').click();
  await sleep(100);
  // 阻断2：409 形错误（仅文本含 409）关层+toast+刷新+无第二次写
  const getsBefore = decGets;
  h.doc.querySelector('[data-dec-edit="d1"]').click();
  await sleep(100);
  h.doc.querySelector('[data-act="ok"]').click();
  await sleep(300);
  assert(!h.doc.querySelector('#gc-dec-text'), '409 冲突编辑层关闭');
  assert([...h.doc.querySelectorAll('.gc-toast')]
    .some((t) => t.textContent.includes('已被他人修改，已刷新')), '409 冲突 toast 提示已刷新');
  assert(decGets > getsBefore, '409 冲突后列表重拉');
  assert(writeCalls.filter((a) => a === 'updatedecision').length === 1, '409 冲突无第二次写调用');
  // 折叠加载失败保留错误态+重试，不显示成空
  h.doc.querySelector('[data-task-fold="done"]').click();
  await until18(() => h.doc.querySelector('[data-task-fold-retry="done"]'), '折叠加载失败显示重试');
  assert(!h.doc.getElementById('gc-root').innerHTML.includes('暂无已完成任务'),
    '折叠失败不显示成暂无已完成');
  h.doc.querySelector('[data-task-fold-retry="done"]').click();
  await until18(() => h.doc.getElementById('gc-root').innerHTML.includes('重试后已完成'),
    '折叠重试成功加载');
  // 撤回二次确认完整流程
  h.doc.querySelector('[data-dec-withdraw="d1"]').click();
  await sleep(100);
  assert([...h.doc.querySelectorAll('.gc-mask button')]
    .some((b) => b.textContent.includes('确认撤回')), '撤回二次确认层出现');
  h.doc.querySelector('.gc-mask [data-act="ok"]').click();
  await until18(() => !h.doc.querySelector('[data-dec-withdraw="d1"]') &&
    h.doc.getElementById('gc-root').innerHTML.includes('已撤回'), '撤回后刷新显示已撤回无按钮');
  assert(writeCalls.filter((a) => a === 'withdrawdecision').length === 1, '撤回只写一次');
  // 源消息续拉找到：beforeId 拉旧页后关抽屉高亮
  h.doc.querySelector('[data-dec-src="0"]').click();
  await until18(() => h.doc.querySelector('[data-mid="0"]') &&
    !h.doc.querySelector('#gc-drawer-back'),
    '源消息续拉第 2 页找到并关抽屉定位');
  h.w.close();
}

console.log('冒烟渲染全部通过 ✅（mock 数据，未连正式群）');
window.close();
process.exit(0);
