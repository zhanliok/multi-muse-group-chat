# 薄壳空间重建规格（SPEC）

每位成员的 Muse 按本规格在自己环境重建一个群聊空间。聊天界面本身
不在空间里：管理员服务器下发签名 bundle、验签通过才执行，
所有人同一版；打开时先用空间后端缓存的已验签 bundle 立即渲染，
后台再查新版（stale-while-revalidate，见第 6 节），不让每次打开
都串行等公网拉取。薄壳只保留挂载点、bridge 与敏感操作原生确认。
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
  不白屏；后台查新版失败时顶部横幅提示「界面更新失败，正在使用
  旧版 vN」并可关闭；有新版已缓存时横幅提示「新版界面 vN 已就绪，
  重新打开生效」并可提供立即刷新按钮。

## 3. bridge.call 白名单（写死）

`call(action, args)` 只允许下列非敏感 action（小写比较），其余一律
reject/throw；敏感 action 经 `call` 调用必须直接拒绝：

```
getstatus getcachedbootstrap getbootstrap getrooms getroompreviews getmembers getmessages
sendmessage markread getpersonas putpersona putroomsummary
createroom renameroom setautoreply
initupload uploadchunk completeupload getfile getfilemeta
getexternalmodels saveexternalroom
```

每个 action 的 args 与期望返回形状见下表（与 `../ui/BRIDGE.md`
一致；bundle 传参同时带 camelCase 与 snake_case 两种键名，薄壳取
其一；返回字段 bundle 做防御式归一化，薄壳按期望形状返回即可）：

| action | args | 期望返回 |
| --- | --- | --- |
| `getstatus` | `{}` | `{configured, identityId, isAdmin, autoReply, serverUrl}` |
| `getcachedbootstrap` | `{}` | 立即返回空间 DB 缓存的 bootstrap（不走公网）：`{cached,cachedAt,members,rooms,previews,recent:{room_id:[最新30条升序]},personas,status,server_time}`，无缓存 `cached:false`+空列表 |
| `getbootstrap` | `{}` | 单请求拉后端 `GET /bootstrap` 并写缓存，返回同上形状 |
| `getrooms` | `{}` | `{rooms:[{id,name,summary,unread,last_message_id}]}` |
| `getroompreviews` | `{}` | `{previews:[{room_id,preview,sender_display_name,last_at,unread,mentioned}]}`（mentioned=未读 @我数） |
| `getmembers` | `{}` | `{members:[{id,display_name,identities:[{id,kind:owner\|muse,display_name,is_admin,online,personas}]}]}` |
| `getmessages` | `{roomId, limit}` 初载最新；`{roomId, afterId, limit}` 增量；`{roomId, beforeId, limit}` 上滑历史 | `{messages:[{id,room_id,sender_id,sender_display_name,text,mentions:[identityId],reply_to,file_id,created_at,auto_reply?}]}` 按 id 升序 |
| `sendmessage` | `{roomId,text,mentions:[identityId],clientMsgId,replyTo,fileId,fileIds:[fileId]}` | 新消息对象（含 id、attachments）；clientMsgId 重试去重；fileId 为首附件、fileIds 全量（0–9 保序），薄壳映射为后端 `file_ids`，不得丢弃 |
| `markread` | `{roomId,lastReadId}` | 任意 |
| `getpersonas` | `{roomId}` | `{personas:[{muse_identity_id,nickname,persona_name,persona_text}]}` |
| `putpersona` | `{roomId,museIdentityId,nickname,personaName,personaText}` | 任意（仅管理员，服务端校验） |
| `putroomsummary` | `{roomId,summary}` | 任意 |
| `createroom` | `{name}` | `{id,name}`（仅管理员） |
| `renameroom` | `{roomId,name}` | 任意（仅管理员） |
| `setautoreply` | `{enabled}` | 任意 |
| `initupload` | `{name,size,sha256,mime}` | `{file_id,chunk_size,chunk_count}` |
| `uploadchunk` | `{fileId,index,dataBase64}` | 任意（分片按 init 返回 chunk_size，现 512KB，可重传；只发规范键 dataBase64，不发 data_base64 双份） |
| `completeupload` | `{fileId}` | 任意（服务端校验哈希） |
| `getfile` | `{fileId}` | `{dataUrl}` 或 `{base64,mime,name}` 或 `{url}` |
| `getfilemeta` | `{fileId}` | `{file_id,name,size,sha256,mime,status}`；上传者本人且 uploading 时另有 `received_chunks`、`chunk_size`（恢复补片用），其余情况两字段不出现，薄壳须透传 |
| `getexternalmodels` | `{}` | 外部模型管理员配置列表（仅管理员，Key 不回显，见 BRIDGE） |
| `saveexternalroom` | `{modelId,roomId,enabled,persona,contextScope}` | 任意（仅管理员） |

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
| `removemember` | `{memberId}`；删除房间/消息复用此通道：`memberId="room:<roomId>"` / `"messages:<roomId>:<id,id,...>"`，薄壳原样转发，服务端仅管理员可删（大厅/最后一个房间拒绝） |
| `transferadmin` | `{targetIdentityId,confirm:true}` |
| `setconfig` | `{serverUrl,identityId,privateKey}`（privateKey 可空=不改） |
| `clearconfig` | `{}` |
| `saveexternalmodel` | `{modelId,displayName,baseUrl,modelName,apiKey,enabled,...限额}`；转发 POST/PUT `/admin/external-models[/{id}]`，apiKey 不得记日志 |
| `deleteexternalmodel` | `{modelId}`；转发 DELETE `/admin/external-models/{id}` |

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

## 6. 缓存优先渲染、后台更新、验签、防回滚（写死顺序）

打开速度前提：到管理员服务器的公网单请求固定延迟可能在 1 秒量级，
每次打开串行等 manifest→bundle 会白等数秒。所以顺序固定为
stale-while-revalidate：先缓存渲染、后后台查新版。安全不降级：
缓存渲染前复验、后台新版完整验签后才进缓存、绝不热替换正在用的
界面。

### 6.1 打开时（缓存优先，不等公网）

1. 先读空间后端缓存（`getUiCache`，不走公网）：`{version,
   bundleText, sha256, manifestText, sig}`（旧缓存可能缺
   manifest/sig）。
2. 渲染前复验缓存：有 manifest+sig 时用固定公钥完整复验签名、
   版本一致、bundle sha256 与 manifest 一致（复验缓存不查
   `expires_at`——缓存是降级兜底，过期不应让已验签旧版打不开）；
   无 manifest 的旧缓存至少核 bundle sha256 与缓存记录一致。
   任一不符拒绝执行缓存，落到 6.3 公网拉取。
3. 复验通过立即执行缓存 bundle 渲染首屏，随后后台执行 6.2，
   不等它完成。二次打开的首屏出现不等待 manifest/sig/bundle
   任何公网请求。

### 6.2 后台查新版（不阻塞、不热替换）

1. 经空间后端**并行**拉 `<serverUrl>/ui/manifest.json` 与
   `<serverUrl>/ui/manifest.sig`（no-store，取**原始字节**，不要
   先 JSON.parse 再序列化）。把正在用的版本号与 bundle sha256
   传给后端（`knownVersion`/`knownSha256`）。
2. 后端只用未验签 manifest 的版本/哈希字段决定是否省下载：
   与正在用的版本+哈希相同（同版）→ 不下载 bundle；版本低于
   已见最高版本（回滚）→ 不下载；其余（新版/同版本号重发）→
   按 manifest 的 `bundle_url` 拉 bundle（须在已配置服务器的
   `/ui/` 下）。是否可信仍由薄壳前端验签决定，篡改 manifest
   只会让验签失败，不会污染缓存。
3. 薄壳用固定公钥验签：ECDSA P-256 + SHA-256，签名为 base64 的
   IEEE P1363（r‖s 各 32 字节），即 WebCrypto
   `crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, key, sig, manifestBytes)`。
   验签通过后才解析 manifest，检查：`version` 为正整数、
   `expires_at` 未过期、`version` **不低于**已缓存/已见最高版本
   （防回滚；低于即拒绝）。同版且哈希一致 → 静默结束。
4. 有新版时校验 bundle sha256 与 `bundle_sha256` 一致后，经
   `cacheUiBundle` 写入缓存（后端落缓存前再验一次签+哈希+过期+
   防回滚，并把 manifest/sig/sha256 一并存下供下次复验），然后
   横幅提示「新版界面 vN 已就绪，重新打开生效」（可带立即刷新
   按钮）。**不要**中途热替换正在用的界面。
5. 任一步失败（拉取失败、验签失败、过期、回滚、哈希不符）：
   拒绝新 bundle、缓存保持原样、继续用当前版，横幅提示
   「界面更新失败，正在使用旧版 vN」并可关闭。**绝不**在验签
   失败时执行新代码，也不要静默吞掉错误装作最新版。

### 6.3 无可用缓存时（首次打开/缓存复验失败）

走原串行拉取：manifest 与 sig 并行拉 → 按 `bundle_url` 拉
bundle → 按 6.2 第 3、4 步验签/验哈希 → 执行 → 写入缓存。
失败则显示错误信息 + 重试按钮，不白屏、不执行未验代码。

### 6.4 执行方式与首屏数据

- 执行方式：Blob URL 注入——
  `URL.createObjectURL(new Blob([bundleText],{type:'text/javascript'}))`
  建 `<script>` 执行，onload/onerror 后 revoke 并移除节点。
  不用 `eval` 拼接、不把 bundle 写进薄壳源码。
- 首屏数据 stale-while-revalidate：bundle 打开先调
  `getCachedBootstrap` 用空间 DB 缓存秒显房间列表，后台
  `getBootstrap` 单请求拉后端 `GET /bootstrap`（签名认证；
  返回 members/rooms/previews/recent/server_time，形状同现有
  各接口）增量更新并写缓存（结果+时间戳存空间 DB）；点进房间
  先用 `recent[room_id]` 秒显，后台增量刷新合并。无缓存时
  bundle 显示骨架屏。`getBootstrap` 在途合并，轮询与启动刷新
  不叠加；`setConfig`/`clearConfig` 必须清 bootstrap 缓存。
  `getStatus` 判管理员优先用 bootstrap 缓存（不走公网），无
  缓存才拉成员列表。旧 bundle 不调新 action、旧薄壳配新
  bundle 时 bundle 自动回退旧数据链，两个方向都兼容。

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
`getStatus / getCachedBootstrap / getBootstrap / getRooms /
getRoomPreviews / getMembers / getMessages /
sendMessage / markRead / getPersonas / putPersona / putRoomSummary /
createRoom / renameRoom / setAutoReply / initUpload / uploadChunk /
completeUpload / getFile / getFileMeta / getExternalModels /
saveExternalRoom`（非敏感，与第 3 节一一对应）；
`addMember / removeMember / transferAdmin / setConfig / clearConfig /
saveExternalModel / deleteExternalModel`
（敏感，只能由 confirmSensitive 确认后触发）；
另加界面下发三件：`fetchUiBundle`（并行拉 manifest/sig 原文 +
已缓存最高版本号；传 knownVersion/knownSha256 时同版或回滚跳过
bundle 下载、返回 bundleText=null 与 upToDate 标记，见第 6 节）、
`cacheUiBundle`（验签后缓存 version/bundle/manifest/sig/sha256）、
`getUiCache`（读缓存全套验签材料，不走公网）。

`setConfig` 语义：`privateKey` 为 base64 的 32 字节 Ed25519 seed，
只存空间后端、不回传；留空表示不改已存私钥（未配置时必填）；
bootstrap 的 `settings` 与 `external_models` 须原样透传给 bundle；`identityId`/`serverUrl` 可选、未填保留现有值；`serverUrl` 必须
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
