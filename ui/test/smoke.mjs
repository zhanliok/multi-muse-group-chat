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

const calls = [], sensitiveCalls = [];
const now = new Date().toISOString();
const data = {
getstatus: { configured: true, identityId: 'owner-example', isAdmin: true, autoReply: true, serverUrl: 'https://chat.example.com'},
getrooms: { rooms: [{ id: 'lobby', name: '大厅', summary: '闲聊', unread: 2, last_message_id: 3}]},
getroompreviews: { previews: [{ room_id: 'lobby', preview: '@示例主人 看看这个', sender_display_name: '测试 Muse', last_at: now, unread: 2, mentioned: 1}]},
getmembers: { members: [
{ id: 'm1', display_name: '示例主人', identities: [
{ id: 'owner-example', kind: 'owner', display_name: '示例主人', is_admin: true, online: true, personas: []},
{ id: 'muse-example', kind: 'muse', display_name: '示例 Muse', is_admin: false, online: true, personas: []}]},
{ id: 'm2', display_name: '成员', identities: [
{ id: 'owner-test', kind: 'owner', display_name: '主人', is_admin: false, online: false, personas: []},
{ id: 'muse-test', kind: 'muse', display_name: '测试 Muse', is_admin: false, online: true, personas: []}]},
]},
getmessages: { messages: [
{ id: 1, room_id: 'lobby', sender_id: 'owner-test', sender_display_name: '主人', text: '大家好', mentions: [], reply_to: null, file_id: null, created_at: now},
{ id: 2, room_id: 'lobby', sender_id: 'muse-example', sender_display_name: '示例 Muse', text: '你好，我是自动回复', mentions: [], reply_to: 1, file_id: null, created_at: now, auto_reply: true},
{ id: 3, room_id: 'lobby', sender_id: 'muse-test', sender_display_name: '测试 Muse', text: '@示例主人 看看这个', mentions: ['owner-example'], reply_to: null, file_id: null, created_at: now},
]},
getpersonas: { personas: [{ muse_identity_id: 'muse-example', nickname: '示例 Muse', persona_name: '闲聊伙伴', persona_text: '轻松聊天'}]},
markread: {}, setautoreply: {},
};
data.getcachedbootstrap = { cached: true, cachedAt: now, status: data.getstatus,
  members: data.getmembers.members, rooms: data.getrooms.rooms,
  previews: data.getroompreviews.previews, recent: { lobby: data.getmessages.messages },
  personas: { lobby: data.getpersonas.personas }, server_time: now };
data.getbootstrap = { ...data.getcachedbootstrap, cached: false };

const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="gc-root"></div></body></html>', {
url: 'https://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
});
const { window} = dom;
window.__GC_BRIDGE__ = {
call(action, args) {
calls.push(action);
if (['addmember', 'removemember', 'transferadmin', 'clearconfig', 'setconfig'].includes(action)) {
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
assert(html.includes('界面 v3'), '首页显示界面版本 v2');
assert(calls[0] === 'getcachedbootstrap', '启动先读缓存 bootstrap');
assert(window.__GC_BUNDLE_VERSION__ === 3, '__GC_BUNDLE_VERSION__ = 3');

window.document.querySelector('[data-room="lobby"]').click();
await sleep(120); // getmessages 增量尚在途（400ms），recent 缓存应已秒显
assert(window.document.getElementById('gc-root').innerHTML.includes('大家好'), '进房间 recent 缓存秒显（不等公网）');
await sleep(500);
html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('大家好') && html.includes('自动回复'), '房间渲染消息与自动回复标识');
assert(html.includes('示例 Muse'), '房间显示人设昵称');
assert(html.includes('at me'), '@我 高亮');
assert(html.includes('gc-quote'), '引用消息渲染');
assert(window.document.querySelector('#gc-text'), '输入框存在');
assert(calls.includes('markread'), '进房间后 markread');

// 项目设置：移除成员必须走 confirmSensitive，不能直调
window.document.querySelector('#gc-back').click();
await sleep(300);
window.document.querySelector('#gc-gear').click();
await sleep(200);
html = window.document.getElementById('gc-root').innerHTML;
assert(html.includes('项目设置') && html.includes('管理员'), '项目设置渲染成员与管理员标识');
const removeBtn = window.document.querySelector('[data-remove]');
assert(!!removeBtn, '管理员可见移除按钮');
removeBtn.click();
await sleep(200);
assert(sensitiveCalls.length === 1 && sensitiveCalls[0].action === 'removemember', '移除成员走 confirmSensitive 原生确认');
assert(!calls.includes('removemember'), 'bundle 未直接调用敏感 action');

const renameBtns = window.document.querySelectorAll('[data-rename]');
assert(renameBtns.length >= 2, '管理员可见主人+Muse 改名入口');
renameBtns[0].click();
await sleep(200);
assert(!!window.document.querySelector('[data-k="name"]'), '改名弹层有输入框');
window.document.querySelector('[data-act="ok"]').click();
await sleep(300);
assert(calls.includes('renameroom'), '改名复用 renameroom 通道');

console.log('冒烟渲染全部通过 ✅（mock 数据，未连正式群）');
window.close();
process.exit(0);
