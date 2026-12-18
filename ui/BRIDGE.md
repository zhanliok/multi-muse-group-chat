# 薄壳 ↔ 界面 bundle 契约（BRIDGE）

界面 bundle（`dist/bundle.js`，当前 v12）由薄壳空间从服务器拉取、验签后注入页面运行。
bundle 本身不持有任何密钥、不直连群聊服务器；所有数据经薄壳的 bridge 走空间 action。

## 注入方式

薄壳页面须提供挂载点与 bridge，然后执行 bundle：

```html
<div id="gc-root"></div>
<script>window.__GC_BRIDGE__ = { call, confirmSensitive };</script>
<!-- 验签通过后注入 bundle.js 内容 -->
```

bundle 启动后在 `#gc-root` 内渲染全部界面（自带 CSS），并设置
`window.__GC_BUNDLE_VERSION__`（整数，与 manifest 的 `version` 一致）。

## bridge.call(action, args) → Promise<result>

调用空间 action。bundle 只会调用以下非敏感 action（参数同时带 camelCase 与
snake_case 两种键名，薄壳取其一即可；返回值字段 bundle 做防御式归一化，
下列为期望形状，与后端 API 响应一致）：

| action | args | 期望返回 |
| --- | --- | --- |
| `getstatus` | `{}` | `{configured, identityId, isAdmin, autoReply, serverUrl}` |
| `getcachedbootstrap` | `{}` | 立即返回薄壳缓存的 bootstrap（不走公网）：`{cached:true,cachedAt,members,rooms,previews,recent:{room_id:[最新30条升序]},personas,status,settings:{auto_reply,owner_mention_notify},server_time}（settings 须原样透传）`；无缓存 `{cached:false,...空列表}` |
| `getbootstrap` | `{}` | 单请求拉后端 `GET /bootstrap` 并写薄壳缓存，返回同上形状（`cached:false`）；形状与现有各接口一致，previews 含 `last_message` |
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
| `renameroom` | `{roomId,name}` | 任意（仅管理员）；`roomId` 传 `identity:<identityId>` 时为改成员显示名（管理员校验）；传 `settings:auto_reply` / `settings:owner_mention_notify` 且 name=`1`/`0` 时为写自己按成员开关（复用通道，旧薄壳无需更新） |
| `setautoreply` | `{enabled}` | 任意 |
| `initupload` | `{name,size,sha256,mime}` | `{file_id,chunk_size,chunk_count}` |
| `uploadchunk` | `{fileId,index,dataBase64}` | 任意（分片按 init 返回 chunk_size，现 512KB，可重传；只发规范键 dataBase64，不发 data_base64 双份） |
| `completeupload` | `{fileId}` | 任意（服务端校验哈希） |
| `getfile` | `{fileId}` | `{dataUrl}` 或 `{base64,mime,name}` 或 `{url}` |
| `getfilemeta` | `{fileId}` | `{file_id,name,size,sha256,mime,status}`；上传者本人且 uploading 时另有 `received_chunks`、`chunk_size`（恢复补片用），其余情况两字段不出现，薄壳须透传 |
| `getexternalmodels` | `{}` | `{external_models:[{id,display_name,enabled,base_url,endpoint,model_name,api_key_configured,rooms:{roomId:{enabled,persona,context_scope}},...限额}]}`（仅管理员；Key 永不回显，只给 `api_key_configured`） |
| `saveexternalroom` | `{modelId,roomId,enabled,persona,contextScope}` | 任意（仅管理员；开关/范围变更服务端在房间发告知） |

`getbootstrap`/`getcachedbootstrap` 返回另含 `external_models`
（本群已开启房间可见的外部模型：`[{id,display_name,enabled,room_ids,rooms}]`，
薄壳须原样透传；@ 选择器按 `room_ids` 过滤，未开启房间不显示）。

失败时 reject 一个带 `message` 的 Error，bundle 会 toast 显示。

数据加载 stale-while-revalidate（v2 起）：打开先 `getcachedbootstrap`
秒显房间列表，后台 `getbootstrap`+`getstatus` 增量更新；点进房间先用
`recent[room_id]` 缓存秒显消息，后台 `getmessages`（afterId 增量）+
`getpersonas` 刷新合并（按 id 去重、不打断滚动位置）；无缓存时骨架屏。
首页停留期间 2 秒轮询 `getbootstrap` 预取 recent，轮询在途不堆积、
失败退避（2→4→8→16 秒封顶）。旧薄壳无 bootstrap action 时 bundle
自动回退 v1 数据链（getstatus→members‖rooms‖previews），不白屏。

## bridge.confirmSensitive({type,title,detail,action,args}) → Promise<result>

敏感操作**只能**走这里，bundle 绝不直接 `call` 以下 action（构建脚本强制检查）：

- `addmember`：args `{displayName,ownerName,ownerPubkey,museName,musePubkey}`
- `removemember`：args `{memberId}`；bundle v7+ 删除房间/消息复用此敏感通道编码目标：`memberId="room:<roomId>"` 删房间、`memberId="messages:<roomId>:<id,id,...>"` 删消息（薄壳原样转发 `DELETE /admin/members/{memberId}`，服务端仅管理员可删；旧薄壳无需更新）。删除前 bundle 先做第一次确认（删房间须输入房间名），原生弹窗为第二次确认
- `transferadmin`：args `{targetIdentityId,confirm:true}`
- `setconfig`：args `{serverUrl,identityId,privateKey}`（privateKey 可空=不改）
- `clearconfig`：args `{}`
- `saveexternalmodel`：args `{modelId(空=新建),displayName,baseUrl,modelName,apiKey(空=不改),enabled,temperature,maxInputTokens,reservedOutputTokens,maxTokensParam,timeoutSeconds,globalConcurrency,hourlyLimit,dailyLimit,dailyTokenBudget}`；薄壳转发 `POST /admin/external-models`（新建）或 `PUT /admin/external-models/{modelId}`（编辑），apiKey 只经此通道、不得记录日志
- `deleteexternalmodel`：args `{modelId}`；薄壳转发 `DELETE /admin/external-models/{modelId}`（软删，Key 销毁）

薄壳职责：用**原生界面**（不经 bundle 渲染）向主人展示 `title`/`detail` 并取得
明确确认；确认后才以 `args` 执行空间 action `action`，把结果 resolve 回 bundle；
主人取消则 resolve `{cancelled:true}`（不要 reject，bundle 据此静默返回）。
这样即使 bundle 被篡改，也无法绕过主人确认执行敏感操作。

## 下发与验签（薄壳拉取 bundle 时）

端点（`<serverUrl>` 为管理员加入时提供的服务器地址配置项，下例用 example 占位）：

- `GET <serverUrl>/ui/manifest.json`（no-store）
- `GET <serverUrl>/ui/manifest.sig`（no-store）
- `GET <serverUrl>/ui/bundle.js?v=<version>`（可缓存，带版本查询）

manifest 格式：

```json
{
  "version": 1,
  "bundle_sha256": "<bundle.js 字节的 sha256 hex>",
  "bundle_url": "<serverUrl>/ui/bundle.js?v=2",
  "issued_at": "2026-12-16T00:00:00.000Z",
  "expires_at": "2027-03-16T00:00:00.000Z"
}
```

签名：`manifest.sig` 是对 **manifest.json 原始字节**的 ECDSA P-256 + SHA-256 签名，
base64 编码，签名格式为 IEEE P1363（r‖s 各 32 字节），即 WebCrypto
`crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, key, sig, manifestBytes)` 的原生格式。

薄壳验签步骤（任一失败都拒绝加载新 bundle，回退到内置/上一版界面并提示）：

1. 拉 manifest.json 与 manifest.sig（原始字节，不要先 JSON.parse 再序列化）。
2. 用薄壳内固定的公钥（`ui/signing-public-key.json` 的 JWK，EC P-256）验签。
3. 检查 `expires_at` 未过期、`version` 不低于已加载版本（防回滚，按薄壳策略）。
4. 按 `bundle_url` 拉 bundle，校验 sha256 与 `bundle_sha256` 一致后才执行。

签名私钥只存在管理员本机 `private/ui-signing.key`（600），不进仓库、不上服务器；
服务器只下发已签名的 manifest 与 bundle，服务器被攻陷也无法伪造新界面
（除非拿到私钥）。换钥匙须发新版薄壳（公钥固定在薄壳里）。

## 版本规则

- `version` 为单调递增整数；每次改界面递增 `src/app.js` 的 `BUNDLE_VERSION`，
  重新 `node build.mjs && node sign.mjs` 后部署 dist 三个文件。
- 界面首页底部与设置页显示「界面 vN」，方便主人核对当前版本。
