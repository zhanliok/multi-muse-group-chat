# 薄壳 ↔ 界面 bundle 契约（BRIDGE）

界面 bundle（`dist/bundle.js`，当前 v20）由薄壳空间从服务器拉取、验签后注入页面运行。
bundle 不持有主人私钥；日常操作凭薄壳签发的**直连通行证**直连群聊服务器
（方案 `docs/direct-session-plan-v2.md` §3 白名单），敏感/管理员操作仍经
薄壳 bridge 走空间 action 签名。通行证只放 bundle 内存变量，不写
localStorage/IndexedDB、不进日志/toast，关空间即消失。拿不到通行证
（旧薄壳/签发失败）整会话自动回退 bridge，功能不缺、只是慢。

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
下列为期望形状，与后端 API 响应一致）。下表 action 中标「直连」的，
bundle 持有通行证时**不经 bridge**、直接请求服务器对应端点（见
「直连分类」）；无通行证或直连失败回退时才经 bridge 调用，薄壳须
继续实现全部 action 以保证回退与旧 bundle 兼容：

| action | args | 期望返回 |
| --- | --- | --- |
| `getstatus` | `{}` | `{configured, identityId, isAdmin, autoReply, serverUrl}` |
| `getcachedbootstrap` | `{}` | 立即返回薄壳缓存的 bootstrap（不走公网）：`{cached:true,cachedAt,members,rooms,previews,recent:{room_id:[最新30条升序]},personas,status,settings:{auto_reply,owner_mention_notify},server_time}（settings 须原样透传）`；无缓存 `{cached:false,...空列表}` |
| `getbootstrap` | `{}` | 单请求拉后端 `GET /bootstrap` 并写薄壳缓存，返回同上形状（`cached:false`）；形状与现有各接口一致，previews 含 `last_message`（**直连** `GET /bootstrap`，写回见 `cachebootstrap`） |
| `getrooms` | `{}` | `{rooms:[{id,name,summary,unread,last_message_id}]}`（**直连** `GET /rooms`） |
| `getroompreviews` | `{}` | `{previews:[{room_id,preview,sender_display_name,last_at,unread,mentioned}]}`（mentioned=未读 @我数；**直连**经 `GET /bootstrap` 的 previews） |
| `getmembers` | `{}` | `{members:[{id,display_name,identities:[{id,kind:owner\|muse,display_name,is_admin,online,personas}]}]}`（**直连** `GET /members`） |
| `getmessages` | `{roomId, limit}` 初载最新；`{roomId, afterId, limit}` 增量；`{roomId, beforeId, limit}` 上滑历史 | `{messages:[{id,room_id,sender_id,sender_display_name,text,mentions:[identityId],reply_to,file_id,created_at,auto_reply?}]}` 按 id 升序（直连 `GET /rooms/{id}/messages?after_id=|before_id=|latest=1&limit=` 三路均可） |
| `sendmessage` | `{roomId,text,mentions:[identityId],clientMsgId,replyTo,fileId,fileIds:[fileId]}` | 新消息对象（含 id、attachments）；clientMsgId 重试去重；fileId 为首附件、fileIds 全量（0–9 保序），薄壳映射为后端 `file_ids`，不得丢弃（**直连** `POST /rooms/{id}/messages`，body 为 snake_case 同名字段） |
| `markread` | `{roomId,lastReadId}` | 任意（**直连** `PUT /rooms/{id}/read` `{last_read_id}`） |
| `getpersonas` | `{roomId}` | `{personas:[{muse_identity_id,nickname,persona_name,persona_text}]}`（**直连** `GET /rooms/{id}/personas`，只读） |
| `putpersona` | `{roomId,museIdentityId,nickname,personaName,personaText}` | 任意（仅管理员，服务端校验；**永不直连**，走 bridge 签名） |
| `putroomsummary` | `{roomId,summary}` | 任意（管理员内联检查，**永不直连**，走 bridge 签名） |
| `createroom` | `{name}` | `{id,name}`（仅管理员；**永不直连**） |
| `renameroom` | `{roomId,name}` | 任意；**参数感知三路**：`roomId=settings:<key>` 且 key 在 SettingsBody 九键白名单（owner_mention_notify/auto_reply/muse_mention_notify/report_auto_reply/report_execution/report_redline/report_refusal/report_failure/daily_digest）、name=`1`/`0` 时为写自己按成员开关，**直连** `PUT /me/settings`（body 只带该键布尔值）；`roomId=identity:<identityId>` 改成员显示名与真实 roomId 改房名均为管理员操作，**走 bridge 签名**；未知 settings 键走 bridge 旧分流兜底，不直连猜测 |
| `setautoreply` | `{enabled}` | 任意（**直连**归 settings 路 `PUT /me/settings` `{auto_reply}`；与 renameroom `settings:auto_reply` 双写同值幂等） |
| `initupload` | `{name,size,sha256,mime}` | `{file_id,chunk_size,chunk_count}`（**直连** `POST /files/init`；≤4MB 整传不经此 action，见「上传/下载直连」） |
| `uploadchunk` | `{fileId,index,dataBase64}` | 任意（分片按 init 返回 chunk_size，现 512KB，可重传；只发规范键 dataBase64，不发 data_base64 双份；**直连** `PUT /files/{id}/chunks/{idx}` 二进制整片，不经 bridge 时无 base64） |
| `completeupload` | `{fileId}` | 任意（服务端校验哈希；**直连** `POST /files/{id}/complete`） |
| `getfile` | `{fileId}` | `{dataUrl}` 或 `{base64,mime,name}` 或 `{url}`（**直连** `GET /files/{id}` fetch blob + objectURL，不经 bridge） |
| `getfilemeta` | `{fileId}` | `{file_id,name,size,sha256,mime,status}`；上传者本人且 uploading 时另有 `received_chunks`、`chunk_size`（恢复补片用），其余情况两字段不出现，薄壳须透传（**直连** `GET /files/{id}/meta`） |
| `getexternalmodels` | `{}` | `{external_models:[{id,display_name,enabled,base_url,endpoint,model_name,description,api_key_configured,rooms:{roomId:{enabled,persona,context_scope}},...限额}]}`（仅管理员；Key 永不回显，只给 `api_key_configured`；**永不直连**） |
| `saveexternalroom` | `{modelId,roomId,enabled,persona,contextScope}` | 任意（仅管理员；开关/范围变更服务端在房间发告知；**永不直连**） |
| `getdirectsession` | `{}` 或 `{force:true, staleToken}` | `{token, expiresAt, serverUrl, identityId}`；薄壳用私钥签名调 `POST /auth/session` 签发/返回缓存通行证（见「直连分类」force 语义）；旧薄壳无此 action 时 bundle 整会话 bridge |
| `cachebootstrap` | `{bootstrap}` | 任意；bundle 直连拉到 bootstrap 后写回空间缓存（节流见下），薄壳校验形状与大小后只存不解析 |
| `createdecision` | `{roomId,text,sourceType,sourceMsgId,expiresAt}` | `{decision}`；非敏感、**永不直连**，薄壳签名转发 `POST /rooms/{roomId}/decisions`，键名转换在薄壳层完成（`sourceType→source_type`、`sourceMsgId→source_msg_id`、`expiresAt→expires_at`，epoch 秒或 null）；`sourceType=manual` 时 `source_msg_id` 必须传 null 或省略（带值后端 422），`message` 时为源消息 id。旧薄壳无此 action 时 bundle toast「薄壳需更新后才能记录重要决定」 |
| `updatedecision` | `{decisionId,text,expiresAt,version}` | `{decision}`；非敏感、**永不直连**，签名转发 `PUT /decisions/{decisionId}`（全量替换，`expiresAt` epoch 秒或 null，省略即清除过期；`version` 乐观锁，冲突后端 409） |
| `withdrawdecision` | `{decisionId,version}` | `{decision}`；非敏感、**永不直连**，签名转发 `POST /decisions/{decisionId}/withdraw`（撤回终态，界面二次确认后调用） |

`getbootstrap`/`getcachedbootstrap` 返回另含 `external_models`
（本群已开启房间可见的外部模型：`[{id,display_name,model_name,description,enabled,room_ids,rooms}]`，
薄壳须原样透传；@ 选择器按 `room_ids` 过滤，未开启房间不显示）。

失败时 reject 一个带 `message` 的 Error，bundle 会 toast 显示。**薄壳转发后端失败时，Error message 必须保留后端 HTTP 状态码与 detail**（如「请求失败（409）：version conflict」），bundle 据此识别 409 版本冲突等状态；只回泛化文案视为不合契约。

数据加载 stale-while-revalidate（v2 起）：打开先 `getcachedbootstrap`
秒显房间列表，后台 `getdirectsession`+`getstatus` 并行取证（不阻塞
首屏），拿到通行证后 `getbootstrap` 直连增量更新，拿不到整会话
bridge；点进房间先用 `recent[room_id]` 缓存秒显消息，后台
`getmessages`（afterId 增量，直连）+`getpersonas` 刷新合并（按 id
去重、不打断滚动位置）；无缓存时骨架屏。首页停留期间 2 秒轮询
`getbootstrap` 预取 recent，轮询在途不堆积、失败退避（2→4→8→16
秒封顶）。旧薄壳无 bootstrap action 时 bundle 自动回退 v1 数据链
（getstatus→members‖rooms‖previews），不白屏；旧薄壳无
`getdirectsession` 时整会话 bridge，功能完整。

## 直连分类与通行证（v18）

- **直连白名单**（方案 §3 ✅ 类，bundle 映射表写死）：getbootstrap、
  getrooms、getmembers、getroompreviews（经 bootstrap）、getmessages
  、sendmessage、markread、getpersonas、
  renameroom 的 settings 九键路、setautoreply、initupload、
  uploadchunk、completeupload、getfile、getfilemeta。映射表外
  action 一律 bridge；敏感与管理员 action（createroom、putpersona、
  putroomsummary、getexternalmodels、saveexternalroom、createdecision、updatedecision、
  withdrawdecision（重要决定写操作仅签名）、renameroom 的
  identity/真实 roomId 路及全部敏感 action）**永不直连**，即使持证人
  是管理员本人。构建脚本强制检查映射表不含禁止 action。
- **取证与绑定**：启动后台 `getdirectsession`+`getstatus` 并行；
  返回 `{token,expiresAt,serverUrl,identityId}`，bundle 校验 token
  格式（`gc1_` 前缀）、未过期、serverUrl 为 https（本机回环 http
  除外）且与 getstatus 的 serverUrl/identityId 一致，任一不符弃证
  整会话 bridge。通行证只发往该 serverUrl，请求带
  `Authorization: Bearer <token>`，不用 Cookie。配置变更
  （setconfig/clearconfig）后 bundle 弃旧证重新取证；薄壳缓存证
  绑定 serverUrl+identityId，任一不符视为无缓存重新签发，
  setconfig/clearconfig 必须清缓存证（见 SPEC）。
- **401 force 重取（审查①）**：直连收到 401 时 bundle 以
  `getdirectsession {force:true, staleToken:<失效证>}` 重取一次再
  重试原请求；仍 401 弃证整会话 bridge 并以 bridge 回退本次请求
  保功能。薄壳 force 语义写死：缓存证与 `staleToken` **不同**
  （另一窗口已重签/作废后重签）直接返回缓存证、不重签；**相同**
  才清缓存重新签发；薄壳内 force 单飞（并发同 staleToken 只签
  一次），bundle 内亦单飞（并发 401 只发一次 force）。双窗口
  吊销恢复：A 作废全部证并重签新证后，B 持旧证下次请求 401 →
  force+staleToken=旧证 → 拿到新证重试，不互踢。
- **失败分类**：401 先 force 重取一次重试，仍 401 则弃证整会话
  回 bridge 并以 bridge 回退本次请求（整传二次 401 同样回退
  分片/bridge，不作确定性失败）；403/网络错误/超时弃证并 bridge 回退本次请求；
  5xx 本次 bridge 回退但保留证；429 按 `Retry-After` 退避重试
  （上限 15 秒、最多 3 次，之后抛给上层退避，不切 bridge 绕
  限流）；其余 4xx 确定性错误原样抛出。发送/分片/complete 回退
  bridge 靠 client_msg_id 与分片幂等，不重复落库。
- **cachebootstrap 写回（审查⑤）**：直连 bootstrap 成功后写回
  空间缓存，否则秒显缓存无限变旧。节流：内容指纹变化（排除
  `server_time`，它每轮都变）或距上次写回 >60 秒才写；薄壳校验
  形状（含 rooms/members/settings 等顶层键）与大小（≤1MB，
  超限丢弃不报错），只存不解析业务。bridge 拉 bootstrap 时
  薄壳原写缓存路径不变，不重复写回。
- **房间抽屉页读（v20）**：重要决定列表/history、本房间任务、
  diagnostics 凭通行证直连 GET（`/rooms/{id}/decisions`、
  `/decisions/{id}/history`、`/tasks?room_id=`、`/diagnostics`），
  不新增 bridge 读 action；无证/失败抽屉空态+重试且不弃证（401
  force 重取一次），聊天不受影响。决定写三 action 见上表，永远 bridge。
- **连接复用与预热**：同 origin 请求走浏览器连接池复用；除
  Authorization 与 JSON 的 Content-Type 外不加自定义头（自定义头
  仅直传 `x-file-*`，分片二进制不设 Content-Type），预检由服务端
  CORS `max_age` 缓存。探针实测首连约 4.1 秒为首连开销
  （DNS/TCP/TLS/冷连接）、重新测试约 300ms、连接复用正常；
  bundle 在缓存秒显后与取证并行发一个无凭证简单请求
  `GET /healthz`（no-cors、无预检）预热连接，**不 await、不阻塞
  首屏**，每 serverUrl 一次，失败静默。
- **设置页**：连接信息显示当前通道「直连/桥接」；作废入口文案
  写清作废泄露证、本机自动重签、非关闭直连（审查④），走
  `revokedirectsession` 原生敏感确认，成功后 bundle 立即重新
  取证保持直连（取证失败则桥接）。

## 上传/下载直连（v18）

- **整传**：≤4MB 且持有通行证时 XHR `POST /files/direct`，
  头带 `x-file-name`（URL 编码）、`x-file-mime`、`x-file-sha256`
  与 Authorization，body 为文件原始字节；`upload.onprogress`
  真实字节进度（单调不回退）。失败重试一次，仍失败回退分片
  直连，分片每步直连失败再 bridge 回退（同 fileId 续传）；
  422 等确定性校验错误不回退掩盖。401/429 处理同直连层。
- **分片**：>4MB 走 init→chunks→complete 全直连二进制
  （chunk 512KB 不变，断点续传/恢复补片不变）；无通行证时
  bridge 分片（base64）旧路不变。
- **下载**：`GET /files/{id}` fetch blob + objectURL 渲染/打开，
  `cache:'no-cache'` 回源校验（ETag/304 由浏览器处理，删文件/
  吊销后回源 404/401 不再显示缓存图）；直连失败回退 bridge
  `getfile`。meta 同直连，恢复字段规则不变。
- **图片预处理**：先读 arrayBuffer 做尺寸头解析（PNG IHDR、
  JPEG SOF+EXIF 方向、GIF、WebP VP8/VP8L/VP8X 动图），明显
  不需压缩的小图跳过完整解码；长边 >2560 的静态图判压缩、
  动图拒绝（不转码不放行解码炸弹）；头解析失败/截断头回落
  完整解码判定。哈希与直传复用已读 buffer，不重复读。

## bridge.confirmSensitive({type,title,detail,action,args}) → Promise<result>

敏感操作**只能**走这里，bundle 绝不直接 `call` 以下 action（构建脚本强制检查）：

- `addmember`：args `{displayName,ownerName,ownerPubkey,museName,musePubkey}`
- `removemember`：args `{memberId}`；bundle v7+ 删除房间/消息复用此敏感通道编码目标：`memberId="room:<roomId>"` 删房间、`memberId="messages:<roomId>:<id,id,...>"` 删消息（薄壳原样转发 `DELETE /admin/members/{memberId}`，服务端仅管理员可删；旧薄壳无需更新）。删除前 bundle 先做第一次确认（删房间须输入房间名），原生弹窗为第二次确认
- `transferadmin`：args `{targetIdentityId,confirm:true}`
- `setconfig`：args `{serverUrl,identityId,privateKey}`（privateKey 可空=不改）
- `clearconfig`：args `{}`
- `saveexternalmodel`：args `{modelId(空=新建),displayName,baseUrl,modelName,description?(可选,缺失=保留现值,空串=清空,薄壳缺失时不得转发该键),apiKey(空=不改),enabled,temperature,maxInputTokens,reservedOutputTokens,maxTokensParam,timeoutSeconds,globalConcurrency,hourlyLimit,dailyLimit,dailyTokenBudget}`；薄壳转发 `POST /admin/external-models`（新建）或 `PUT /admin/external-models/{modelId}`（编辑），apiKey 只经此通道、不得记录日志
- `probeexternalmodels`：args `{baseUrl,apiKey?(本次填写) | modelId?(编辑用已存 Key),二者互斥,均缺=不带 Key}`；**敏感**（modelId 路径服务端解密已存 Key 发往 baseUrl，确认 detail 须写目标 host 与 Key 来源）；薄壳签名转发 `POST /admin/external-models/probe-models`，返回 `{models:[...],truncated}`，apiKey 不得记日志，永不直连。旧薄壳无此 action 时 bundle 提示更新、可先手动填写
- `deleteexternalmodel`：args `{modelId}`；薄壳转发 `DELETE /admin/external-models/{modelId}`（软删，Key 销毁）
- `revokedirectsession`：args `{}`；薄壳签名转发 `DELETE /auth/session` 吊销本人全部直连通行证并清本地缓存证。确认文案由 bundle 给出（作废泄露证、本机自动重签、非关闭直连）；成功后 bundle 立即 `getdirectsession` 重新取证保持直连，其他窗口靠 401 force 自动换证
- `revokeidentitysessions`：args `{identityId}`；仅管理员（项目设置成员管理里对其他成员的「作废通行证」入口），薄壳签名转发 `DELETE /admin/identities/{identityId}/sessions` 吊销该成员全部直连通行证。确认文案由 bundle 给出（旧证立即失效、对方自动重签、非移除/非封禁）；对方旧证下次请求 401 后 force 自动换新证恢复直连。旧薄壳无此 action 时 bundle 提示薄壳需更新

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
