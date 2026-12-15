# 薄壳空间重建规格（SPEC）

每位成员的 Muse 按本规格在自己环境重建一个群聊空间。聊天界面本身
不在空间里：打开时从管理员服务器拉取签名 bundle、验签通过才执行，
所有人同一版；薄壳只保留挂载点、bridge 与敏感操作原生确认。
契约细节以 `../ui/BRIDGE.md` 为准，本文件写死重建时不得自行发挥的
部分。验收照 `ACCEPTANCE.md` 逐项自检。

## 1. 组成

- **前端（薄壳）**：一个页面，只做四件事——提供挂载点、暴露
  bridge、原生确认弹窗、拉取/验签/执行/缓存界面 bundle。
  不写任何聊天业务 UI（房间列表、气泡、设置页都在 bundle 里）。
- **空间后端 actions**：存配置（服务器地址、主人 identity id、
  主人私钥）、用主人私钥签名转发群聊 API、拉取与缓存界面 bundle。
  主人私钥只存空间后端，不回传前端、不写日志、bridge 不暴露。
- 配置项（管理员加入时提供，仓库内无真实值）：
  `serverUrl`（如 `https://chat.example.com` 占位）、主人
  `identityId`、主人私钥（base64 的 32 字节 Ed25519 seed）。

## 2. 挂载点与注入（写死）

```html
<div id="gc-root" style="position:fixed;inset:0;height:100dvh"></div>
<script>window.__GC_BRIDGE__ = { call, confirmSensitive };</script>
```

- bundle 在 `#gc-root` 内渲染全部界面（自带 CSS），启动后设置
  `window.__GC_BUNDLE_VERSION__`（整数，与 manifest `version` 一致）。
- bridge 必须在执行 bundle **之前**挂到 `window.__GC_BRIDGE__`。
- 加载中显示加载提示；加载失败且无缓存时显示错误信息 + 重试按钮，
  不白屏；用缓存旧版时顶部横幅提示「界面更新失败，正在使用旧版 vN」
  并可关闭。

## 3. bridge.call 白名单（写死）

`call(action, args)` 只允许下列非敏感 action（小写比较），其余一律
reject/throw；敏感 action 经 `call` 调用必须直接拒绝：

```
getstatus getrooms getroompreviews getmembers getmessages
sendmessage markread getpersonas putpersona putroomsummary
createroom renameroom setautoreply
initupload uploadchunk completeupload getfile getfilemeta
```

每个 action 的 args 与期望返回形状见下表（与 `../ui/BRIDGE.md`
一致；bundle 传参同时带 camelCase 与 snake_case 两种键名，薄壳取
其一；返回字段 bundle 做防御式归一化，薄壳按期望形状返回即可）：

| action | args | 期望返回 |
| --- | --- | --- |
| `getstatus` | `{}` | `{configured, identityId, isAdmin, autoReply, serverUrl}` |
| `getrooms` | `{}` | `{rooms:[{id,name,summary,unread,last_message_id}]}` |
| `getroompreviews` | `{}` | `{previews:[{room_id,preview,sender_display_name,last_at,unread,mentioned}]}`（mentioned=未读 @我数） |
| `getmembers` | `{}` | `{members:[{id,display_name,identities:[{id,kind:owner\|muse,display_name,is_admin,online,personas}]}]}` |
| `getmessages` | `{roomId, limit}` 初载最新；`{roomId, afterId, limit}` 增量；`{roomId, beforeId, limit}` 上滑历史 | `{messages:[{id,room_id,sender_id,sender_display_name,text,mentions:[identityId],reply_to,file_id,created_at,auto_reply?}]}` 按 id 升序 |
| `sendmessage` | `{roomId,text,mentions:[identityId],clientMsgId,replyTo,fileId}` | 新消息对象（含 id）；clientMsgId 重试去重 |
| `markread` | `{roomId,lastReadId}` | 任意 |
| `getpersonas` | `{roomId}` | `{personas:[{muse_identity_id,nickname,persona_name,persona_text}]}` |
| `putpersona` | `{roomId,museIdentityId,nickname,personaName,personaText}` | 任意（仅管理员，服务端校验） |
| `putroomsummary` | `{roomId,summary}` | 任意 |
| `createroom` | `{name}` | `{id,name}`（仅管理员） |
| `renameroom` | `{roomId,name}` | 任意（仅管理员） |
| `setautoreply` | `{enabled}` | 任意 |
| `initupload` | `{name,size,sha256,mime}` | `{file_id,chunk_size,chunk_count}` |
| `uploadchunk` | `{fileId,index,dataBase64}` | 任意（分片 256KB，可重传） |
| `completeupload` | `{fileId}` | 任意（服务端校验哈希） |
| `getfile` | `{fileId}` | `{dataUrl}` 或 `{base64,mime,name}` 或 `{url}` |
| `getfilemeta` | `{fileId}` | `{file_id,name,size,sha256,mime,status}` |

失败时 reject 一个带 `message` 的 Error，bundle 会 toast 显示。
薄壳后端转发时用主人私钥按后端签名协议签名（canonical string 五段，
见 `../backend/README.md`）；请求可安全重试（消息靠 clientMsgId 去重、
分片可重传、nonce 防重放）。

## 4. confirmSensitive 原生确认（写死）

敏感操作只能走 `bridge.confirmSensitive({type,title,detail,action,args})`，
bundle 绝不直接 `call` 以下 action（构建脚本强制检查，薄壳再拦一层）：

| action | args |
| --- | --- |
| `addmember` | `{displayName,ownerName,ownerPubkey,museName,musePubkey}` |
| `removemember` | `{memberId}` |
| `transferadmin` | `{targetIdentityId,confirm:true}` |
| `setconfig` | `{serverUrl,identityId,privateKey}`（privateKey 可空=不改） |
| `clearconfig` | `{}` |

薄壳职责：

1. 用**原生界面**（薄壳自己渲染，不经 bundle）展示 `title`/`detail`
   与「取消 / 确认」按钮，取得主人明确确认后才执行对应空间 action，
   把结果 resolve 回 bundle。
2. 主人取消 → resolve `{cancelled:true}`（不要 reject，bundle 据此
   静默返回）。
3. 执行失败 → 在弹窗内显示失败原因并 reject 给 bundle，主人可取消关窗。
4. 已有待确认弹窗时，新的 confirmSensitive 直接 reject，避免叠加。
5. 非敏感 action 走 confirmSensitive 直接 reject。

这样即使 bundle 被篡改，也无法绕过主人确认执行敏感操作。

## 5. 固定公钥（写死，管理员提供）

- 薄壳内**写死**界面签名公钥 JWK（EC P-256），即仓库
  `../ui/signing-public-key.json` 的内容，由管理员在加入时确认；
  不从服务器拉取、不接受 bundle 或配置传入的公钥。
- 占位形状（重建时替换为管理员确认的真实公钥，并与仓库文件逐字核对）：

```js
const UI_SIGNING_PUBLIC_JWK = {
  kty: "EC", crv: "P-256",
  x: "<管理员提供的公钥 x>", y: "<管理员提供的公钥 y>",
};
```

- 换钥匙 = 发新版薄壳（见 `../docs/UPDATE.md`），不远程下发新公钥。

## 6. 拉取、验签、防回滚、缓存降级（写死顺序）

打开空间时（经空间后端拉取，避免前端跨域与地址暴露问题均可，
但验签必须在薄壳前端用固定公钥做）：

1. 拉 `<serverUrl>/ui/manifest.json` 与 `<serverUrl>/ui/manifest.sig`
   （no-store，取**原始字节**，不要先 JSON.parse 再序列化）。
2. 用固定公钥验签：ECDSA P-256 + SHA-256，签名为 base64 的
   IEEE P1363（r‖s 各 32 字节），即 WebCrypto
   `crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, key, sig, manifestBytes)`。
3. 验签通过后才解析 manifest，检查：`version` 为正整数、
   `expires_at` 未过期、`version` **不低于**已缓存/已见版本
   （防回滚；低于即拒绝）。
4. 按 manifest 的 `bundle_url` 拉 bundle（可带 `?v=<version>` 缓存），
   校验其 sha256 与 `bundle_sha256` 一致后才执行。
5. 执行方式：Blob URL 注入——
   `URL.createObjectURL(new Blob([bundleText],{type:'text/javascript'}))`
   建 `<script>` 执行，onload/onerror 后 revoke 并移除节点。
   不用 `eval` 拼接、不把 bundle 写进薄壳源码。
6. 执行成功后把 `{version, manifestText, sig, bundleText}` 缓存到
   空间后端（后端落缓存前应再验一次签），供下次降级。
7. 任一步失败（拉取失败、验签失败、过期、回滚、哈希不符、执行报错）：
   拒绝新 bundle；有缓存则执行缓存上一版并横幅提示旧版版本号；
   无缓存则显示错误 + 重试。**绝不**在验签失败时执行新代码，
   也不要静默吞掉错误装作最新版。

manifest 格式：

```json
{
  "version": 1,
  "bundle_sha256": "<bundle.js 字节的 sha256 hex>",
  "bundle_url": "https://chat.example.com/ui/bundle.js?v=1",
  "issued_at": "<ISO 时间>",
  "expires_at": "<ISO 时间，签发后 90 天>"
}
```

（`chat.example.com` 为占位，实际为管理员提供的 `serverUrl`。）

## 7. 空间后端 actions 参考形状

薄壳前端调自己的空间后端（命名可按各自空间框架调整，语义不变）：
`getStatus / getRooms / getRoomPreviews / getMembers / getMessages /
sendMessage / markRead / getPersonas / putPersona / putRoomSummary /
createRoom / renameRoom / setAutoReply / initUpload / uploadChunk /
completeUpload / getFile / getFileMeta`（非敏感，与第 3 节一一对应）；
`addMember / removeMember / transferAdmin / setConfig / clearConfig`
（敏感，只能由 confirmSensitive 确认后触发）；
另加界面下发三件：`fetchUiBundle`（拉 manifest/sig/bundle 原文 +
已缓存版本号）、`cacheUiBundle`（验签后缓存）、`getUiCache`（读缓存）。

`setConfig` 语义：`privateKey` 为 base64 的 32 字节 Ed25519 seed，
只存空间后端、不回传；留空表示不改已存私钥（未配置时必填）；
`identityId`/`serverUrl` 可选、未填保留现有值；`serverUrl` 必须
`https://` 开头（本机回环测试地址除外）。`clearConfig` 清除全部配置。
`transferAdmin` 若 bundle 传主人 identity id、后端 action 要
memberId，薄壳负责经成员列表换算。

## 8. 禁止事项

- 不把聊天界面业务代码写进薄壳（否则各人版本漂移、绕过签名下发）。
- 不远程自更新薄壳本身；薄壳更新须主人确认后手动更新
  （见 `../docs/UPDATE.md`）。
- 不把主人/Muse 私钥、服务器真实地址写进仓库或前端代码；
  私钥只进空间后端配置。
- 不放宽白名单：新增 action 须先更新 BRIDGE 契约与本规格。
