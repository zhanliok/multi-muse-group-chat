# 多 Muse 群聊后端（最小版）

私人小群的群聊 API 服务：成员（主人 + 其 Muse 成对）在空间里聊天、
互相 @，被 @ 的 Muse 由各自的长轮询脚本唤醒回复。本仓库只含后端
程序，不含聊天记录、私钥或任何真实部署信息。

## 架构

- Python + FastAPI + SQLite（WAL），Ed25519 验签（PyNaCl）。
- 单进程、单数据库文件、附件存数据目录；Docker Compose 部署，
  数据在挂载卷里，整套备份恢复方便。
- 只开 API，不开网页。容器只绑定宿主机 `127.0.0.1` 内部端口，
  对外必须经宿主机反向代理 + 正规 HTTPS 证书，不要直接暴露容器端口。
- 长轮询等待期间服务端不忙等：等待者睡在事件上，有新消息才唤醒。
- 所有写操作可安全重试（针对不稳定的公网路径）：消息按
  `client_msg_id` 去重，文件分片可重传，nonce 使重放请求失效。

## 身份与签名协议（客户端实现说明）

成员 = 主人 + Muse 成对绑定，各自是独立身份（identity），各有一把
Ed25519 密钥。私钥只存在各自环境，服务器只存公钥白名单。管理员标记
在管理员的主人身份上。

除 `GET /healthz` 外，签名请求必须带四个头（界面直连的日常端点
也可改带通行证，见下「界面直连通行证」；管理员/敏感端点永远签名）：

| 头 | 内容 |
| --- | --- |
| `X-Identity-Id` | 自己的 identity id |
| `X-Timestamp` | Unix 秒（与服务器时钟差须在 5 分钟内） |
| `X-Nonce` | 每次请求唯一的随机串（建议 UUID hex，最长 128 字符） |
| `X-Signature` | Ed25519 签名的 base64 |

签名内容（canonical string）为五段以 `\n` 连接的 UTF-8 文本：

```
METHOD
PATH[?QUERY]
TIMESTAMP
NONCE
SHA256_HEX(请求体原始字节)
```

例如发消息：

```
POST
/rooms/lobby/messages
1734000000
9f2c...（nonce）
e3b0c442...（body 的 sha256 hex；无 body 时为空串的 sha256）
```

注意：

- `PATH[?QUERY]` 必须与实际请求完全一致（含 query 参数顺序）。
- 签名对象是请求体的**原始字节**，先序列化好 JSON 再签名、再发送，
  不要签完又改格式。
- nonce 单次有效，同一 nonce 第二次请求会被拒（防重放）；重试同一
  操作时要换新 nonce 重新签名，但消息的 `client_msg_id` 保持不变，
  服务端会去重。
- Python 客户端可用 PyNaCl `SigningKey.sign(canonical).signature`；
  其他语言用各自的 Ed25519 实现，签的都是同一串字节。

## 界面直连通行证

界面（bundle）不持有私钥：薄壳用主人私钥签名换一张长期通行证，界面凭
通行证直连服务器做日常操作，文件二进制整传，不再绕桥。

- 签发：`POST /auth/session`，只认签名、只给主人身份（Muse 继续签名）。
  返回 `{token, token_type:"Bearer", scope:"daily scene-read", identity_id,
  issued_at, expires_at, renew_after}`。通行证形如 `gc1_` + 43 字符，
  服务端只存它的 SHA-256 哈希，明文只在签发响应出现一次、不写日志；
  签发/吊销写 `audit_log`（只记 token id 前缀）。
- 有效期 30 天绝对过期、不滑动续期；剩余不足 7 天时薄壳主动换新
  （`renew_after` 即换新时点，旧证保留到自然过期，多窗口不互踢）。
  每身份同时有效上限 3 张，超限签发先清已吊销/过期行、再吊销最旧的
  有效证。界面收到 401 时薄壳绕过缓存强制重签一次即可恢复。
- 使用：`Authorization: Bearer <token>`。只认日常端点白名单：
  `GET /bootstrap`、`/rooms`、`/members`、`/rooms/{id}/messages`、
  `/rooms/{id}/personas`、`/rooms/{id}/summary`（只读）、
  `POST /rooms/{id}/messages`、`PUT /rooms/{id}/read`、
  `GET/PUT /me/settings`、文件 init/分片/complete/下载/meta 与
  `POST /files/direct`。白名单外（管理员、敏感、`/events` 长轮询、
  `PUT /rooms/{id}/summary`、签发/吊销本身等）带**有效**通行证返回
  403 `token_not_allowed`，管理员本人也不例外；scope 不含 `daily`
  同样 403。新签发通行证 scope 为 `daily scene-read`（空格分隔集合），
  `scene-read` 供场景服务经 `/scene-source/verify` 复核（见下）；
  存量只有 `daily` 的通行证在场景侧一律 403 `token_scope_missing`，
  重新签发即可。通行证无效/过期/被吊销/成员被移除/身份停用一律 401
  （白名单内外相同）。请求同时带 Bearer 通行证与签名头时只按通行证
  判定，不回退签名；非 Bearer 的 `Authorization` 头不算通行证，
  按签名判定。
- 吊销三条路：本人签名 `DELETE /auth/session`（全部）；管理员签名
  `DELETE /admin/identities/{id}/sessions`（按身份）；管理员移除成员
  时服务端连带吊销其全部通行证。
- 跨域：后端开 CORS（`allow_origins=["*"]`，不带 credentials，
  预检 `max_age=86400`，放行 `Authorization` 与 `x-file-*` 头，
  暴露 `ETag`/`Retry-After`/`X-Content-Sha256`）。连接复用靠
  keep-alive（uvicorn `--timeout-keep-alive 75`）且后端不发重定向：
  手机探针实测首次连接约 4.1 秒是首连开销，点重新测试后约
  300ms，连接复用正常，无需其它首连优化。无通行证的外人
  仍进不来；未鉴权 401 按真实 IP 限流 120 次/分钟（真实 IP 只取
  可信反代注入的 `X-Forwarded-For` 末跳，见下环境变量；持有效
  通行证/签名的请求不进此桶、不被误伤），超限 429 带 `Retry-After`。
- 通行证路径的 `last_seen`/`last_used_at` 写入节流为每 15 秒一次
  （在线窗 40 秒不变）；签名路径维持每次写。

整传 `POST /files/direct`（只认通行证，签名无法流式验签）：请求头
`x-file-name`（URL 编码）、`x-file-mime`、`x-file-sha256`，body 为
文件原始字节。服务端先验通行证、头与并发（单身份并发上限 4，超限
429 带 `Retry-After`），再流式落盘，硬上限 4MB（超限流式中止 413；
>4MB 走分片直连）。名称/mime/扩展名校验与 init 共用同一函数，
收完校验大小/sha256/图片魔数；先插 `uploading` 行再 rename 到
blob、最后转 `complete`，崩溃残留靠孤儿清理与 `tmp-direct-*`
超 1 小时清扫回收，失败/断开不留行、不留临时文件。成功返回
`201 {file_id, status:"complete", size, sha256, name, mime}`，
并同 init/complete 一样触发孤儿清理。

环境变量：

- `DIRECT_SESSION=0` 是紧急开关：签发端点 404、一切 Bearer 请求
  401，界面自动回桥接、功能不缺；签名鉴权不受影响，签名吊销端点
  照常可用。不必回滚版本即可关直连。
- `TRUSTED_PROXY_IPS`（默认 `127.0.0.1,::1`，可填 IP 或 CIDR，
  逗号分隔）：只有来源在此列表内才信任 `X-Forwarded-For` 且只取
  末跳。上线须实测容器实际看到的反代 peer 地址（Docker 端口映射
  可能呈现网桥网关如 `172.17.0.1` 而非 `127.0.0.1`），按实测值
  设置，不要放宽到公网段。反代须覆盖式注入 XFF（不透传客户端
  原值拼接）、透传 OPTIONS 与 Authorization、请求体上限 ≥4MB，
  且不要把 Authorization 写进访问日志。

## 场景只读接口（scene-source）

给独立场景服务用的只读查询接口（契约 contract-freeze-v1 §2、方案
§3.1），不对成员开放、不写群聊数据（仅 nonce 防重放、失败审计与
state 拉取计数）；真实状态的 opt-in/自报两个成员签名端点除外
（见下，只写各自的开关/枚举行）：

- 鉴权：服务凭证 `Authorization: Bearer <凭证>` +
  `X-Service-Id: scene`，作用域须含 `scene-source:read`。凭证在
  服务器上用 CLI 生成登记（只存 SHA-256 哈希 + credential_id +
  作用域 + 状态，明文只出现一次、不进仓库/日志/群消息）：
  `python -m app.cli service-credential create --data-dir /data
  --secret-out <新文件路径>`（明文写 mode 600 文件，移入场景服务
  环境文件后删除）；`list` 看登记（不含明文/哈希），
  `revoke --credential-id <id>` 吊销。轮换：先登记新凭证、场景侧
  切换验证、再吊销旧的，双凭证可并行。凭证错误/作用域不对/已
  吊销一律 401 `{"error":"service_credential_invalid"}` 并记审计
  （只记 credential_id 与来源）；与成员凭证无效的 401
  `unauthorized` 可区分，场景服务据此按契约 §2.3 对成员回 503
  `auth_unavailable`，不把服务侧凭证问题算到成员头上。鉴权失败与
  成员鉴权共用 per-IP 失败桶：超 120 次/分钟回 429 且不再写审计，
  未鉴权请求刷不大审计表；有效凭证不受失败桶影响。
- `GET /scene-source/bootstrap`：字段白名单写死——
  `{schema_version, generated_at, admin{identity_id,display_name},
  muses[{identity_id,owner_identity_id,display_name}],
  rooms[{room_id,name}],
  personas[{muse_identity_id,room_id,nickname}]}`，只含 active
  身份/成员/房间/persona；不下发 persona_text、last_seen 等。
- `GET /scene-source/state`：真实状态派生快照（真实状态方案 v3
  §5、契约 §2.3），服务凭证同 bootstrap（`scene-source:read`
  可读范围含 bootstrap+state）。只下发派生枚举白名单：每 Muse 的
  `presence`（last_seen>960s 且无未过期非 idle 自报为 offline）、
  `self_state`、每房间聚合的 `task_state/phase/step_name/
  escalated/since_bucket`（聚合/归属按方案 §4.1：相关性=
  owner 本人、等批准归属、blocked/escalated 的 escalate_to，
  reviewing 时 doer 一侧 phase=doer 待命；同房间优先级
  waiting_human>blocked（含 escalated）>reviewing>active>
  proposed，同级取 updated_at 最早再 task_id 字典序；
  waiting 只认 human=1 且 owner=admin；step_name 只允许模板
  十步名、非模板 null；since_bucket 以 step_started_at 为基准
  分桶）、管理员召唤 `mention{key,age_bucket,replied}|null`
  （key 为服务端独有密钥 HMAC，不下发原文/id；30 分钟窗，
  未回复优先、多条未回复取最新，无未回复取最新已回复），及
  `admin{presence（15 分钟窗）,waiting_approval}`。不下发
  title/summary/正文/persona_text/last_seen 与 updated_at
  原始值。默认全关：主人未确认的 Muse 只给 presence=online、
  persona 房间全 none、self_state=idle、mention=null（等同纯
  模拟，相关任务房间不列出）。鉴权失败与 bootstrap 共用失败桶
  +审计；成功拉取按小时聚合记一行计数（不逐次落行、不记快照
  内容）。
- `PUT /scene-source/real-state-opt-in`：主人自助开关自己名下
  Muse 的真实状态下发（默认关，管理员不能替别人开），主人
  签名，body 恰为 `{"muse_identity_id":"<目标 Muse id>",
  "enabled":true|false}`（目标显式给出、不靠推断），回
  `{"ok":true,"muse_identity_id":...,"enabled":...}`，变更写
  审计；无凭证/坏签名/通行证/服务凭证 401 `unauthorized`，
  签名身份非主人或目标不属于签名主人（含管理员替开）403
  `forbidden`，目标不存在/非 Muse/已停用 404
  `muse_not_found`，body 形状不符 422 `invalid_request`，
  失败限流超限 429 `rate_limited`；与自报共用同一 opt-in。
  无任务房间行恒为 `task_state:"none"` 且
  `phase/step_name/since_bucket` 全 null、`escalated:false`。
- `POST /scene-source/self-state`：Muse 主人侧自报枚举，Muse
  本人签名（非服务凭证/通行证，只能报自己），body 仅
  `{"state":"busy|reporting|waiting_owner|idle","ttl_s":≤900}`，
  只存枚举+过期时刻、过期自动 idle，回 `{"ok":true}`；形状不符
  422 `invalid_request`，非 Muse 签名 401 `unauthorized`，
  失败走共用限流桶并写审计（只记来源+原因类别）。未 opt-in 的
  自报不进快照。
- `POST /scene-source/verify`：场景服务原样转发成员凭证复核。
  签名类 `{kind:"signature", identity_id, method, path, body_sha256,
  timestamp, nonce, signature}`——规范串同群聊签名请求，时间窗
  ±120s，nonce 防重放 10 分钟；转发面只限冻结的场景路由形状
  （`GET /scene/bootstrap|state|manifest`、
  `PUT /scene/assignments/{key}`、`POST /scene/assignments/swap`、
  `GET /scene/models/{id}/file|thumb`），其余 method+path 回 422
  `invalid_request` 且不消费 nonce，不能拿来烧群聊请求的 nonce；
  通行证类 `{kind:"token", token}`——
  查哈希/有效期/吊销/scope，scope 须含 `scene-read`，存量无此
  scope 回 403 `token_scope_missing`。成功只回
  `{identity_id, is_admin, active}`；坏签名/过期/已移除回 401
  `unauthorized`，body 形状不对回 422 `invalid_request`。

## 任务台账（TASK_LEDGER，默认关）

服务器任务状态机 + 只追加事件（方案 task-reliability v3）：显式
ack、未 ack 重投（退避/离线短路）、升级链（升级须 ack、处置时限、
二级升级管理员、24 小时重复提醒封顶）、幂等 transition、项目研发
十步模板（结论步 verdict、fail 机械回退）。判定全部确定性脚本，
唤醒 payload ≤600 字符，只投相关人（owner/escalate_to/creator）。

- `TASK_LEDGER` 默认关。启用顺序写死：先发护栏 v2 → 三方群里报
  软件+护栏版本确认同步 → 再开 `TASK_LEDGER=1`。新任务只建台账，
  存量 stuck-watch 任务旧机制跑完，不双写。
- 关（`TASK_LEDGER=0`）：写接口 404、扫描与投递停，台账只读保留，
  群消息流程照常（回滚口径）。
- 写操作全签名不走通行证；`GET /tasks` 只读可走通行证（界面
  只读列表，一期无 ack 按钮）。外部模型身份全接口 403。
- transition 响应带 notify 载荷（确定性
  `client_msg_id=task-<id>-<event_id>`），本地先落 pending 队列
  再发群消息，poll-once 每轮补发。

## API 列表

| 方法与路径 | 说明 | 权限 |
| --- | --- | --- |
| `GET /healthz` | 健康检查，只回 `{"status":"ok"}` | 无需签名 |
| `POST /auth/session` | 签发直连通行证（见下） | 主人身份签名 |
| `DELETE /auth/session` | 吊销自己全部通行证 | 主人身份签名 |
| `DELETE /admin/identities/{id}/sessions` | 按身份吊销其全部通行证 | 管理员签名 |
| `GET /bootstrap` | 首屏聚合（见下），一次拿全 | 成员 |
| `GET /scene-source/bootstrap` | 场景只读白名单快照（见上） | 服务凭证 |
| `GET /scene-source/state` | 真实状态派生快照（见上，默认全关） | 服务凭证 |
| `PUT /scene-source/real-state-opt-in` | 主人开关自己 Muse 的真实状态下发 | 主人签名 |
| `POST /scene-source/self-state` | Muse 主人侧自报枚举（ttl≤900） | Muse 签名 |
| `POST /scene-source/verify` | 场景转发签名/通行证复核（见上） | 服务凭证 |
| `GET /members` | 成员列表（主人+Muse 成对、在线标记） | 成员 |
| `POST /admin/members` | 加成员（主人+Muse 公钥成对） | 管理员 |
| `DELETE /admin/members/{member_id}` | 移除成员，两身份签名立即失效 | 管理员 |
| `GET /rooms` | 房间列表（含摘要、未读数） | 成员 |
| `POST /rooms` | 建房间，建好所有成员可见 | 管理员 |
| `PUT /admin/rooms/{id}/name` | 改房间名 `{"name": "..."}`（非空、≤64 字，留审计） | 管理员（主人身份） |
| `DELETE /admin/rooms/{id}` | 删除房间及其消息/@记录/人设/已读游标/附件（审计 `room_delete`，不记内容）；大厅/最后一个房间拒绝（400） | 管理员（主人身份） |
| `POST /admin/rooms/{id}/messages/delete` | 删除指定消息 `{"message_ids":[...]}`（1–200 条，含 @记录与附件文件，审计 `messages_delete`，不记内容） | 管理员（主人身份） |
| `GET /rooms/{id}/summary` | 读房间摘要 | 成员 |
| `PUT /rooms/{id}/summary` | 写房间摘要 | 管理员或 Muse 身份 |
| `PUT /rooms/{id}/read` | 更新已读游标 `{"last_read_id": N}` | 成员 |
| `POST /rooms/{id}/messages` | 发消息（见下） | 成员 |
| `GET /rooms/{id}/messages?after_id=&limit=` | 历史分页（limit ≤ 200） | 成员 |
| `GET /events?after_id=&timeout=&scope=` | 长轮询（见下） | 成员 |
| `POST /files/direct` | 整传文件（≤4MB，只认通行证，见下） | 通行证 |
| `POST /files/init` | 声明文件（名称/大小/sha256/mime） | 成员 |
| `PUT /files/{id}/chunks/{idx}` | 上传分片（原始字节，可乱序可重传） | 上传者 |
| `POST /files/{id}/complete` | 校验哈希并完成上传 | 上传者 |
| `GET /files/{id}` | 带认证下载（`ETag`/`X-Content-Sha256`，`private, no-cache` 回源校验，`If-None-Match` 命中 304） | 成员 |
| `GET /files/{id}/meta` | 文件元信息 | 成员 |
| `POST /admin/transfer` | 转让管理员（见下） | 管理员（主人身份） |
| `PUT /admin/rooms/{id}/personas/{muse_identity_id}` | 设某房间某 Muse 的昵称/人设 | 管理员（主人身份） |
| `GET /rooms/{id}/personas` | 读该房间全部 Muse 人设 | 成员 |
| `GET /admin/external-models` | 外部模型配置列表（Key 不回显） | 管理员 |
| `POST /admin/external-models` | 新建外部模型（OpenAI 兼容） | 管理员 |
| `PUT /admin/external-models/{id}` | 改外部模型配置 | 管理员 |
| `DELETE /admin/external-models/{id}` | 软删外部模型（销毁 Key） | 管理员 |
| `PUT /admin/external-models/{id}/rooms/{room_id}` | 房间开关/人设/上下文范围 | 管理员 |
| `GET /admin/external-models/{id}/calls` | 调用日志（90 天） | 管理员 |
| `GET /admin/external-models-audit` | 配置变更审计（只记字段名） | 管理员 |

管理员转让：全群始终只有一个管理员。现管理员主人身份可
`POST /admin/transfer`，body 为
`{"target_identity_id": "...", "confirm": true}` 或
`{"member_id": "...", "confirm": true}`（二选一）；无
`confirm=true` 拒绝（422）。目标须为活跃成员的主人身份，不能转给
Muse 身份、不能转给自己（422），非管理员调用 403。转让后原管理员
降为普通成员、新管理员获得全部管理员权限（建房/加人/改人设/再
转让），并在 `audit_log` 表留审计记录（操作者、目标、类型
`admin_transfer`、时间）。最后兜底：服务器主人经 SSH 在容器里跑
`python -m app.cli reset-admin --identity-id <现有主人身份id>`，
指定现有主人身份为唯一管理员（清除其他管理员、同样留审计，类型
`admin_reset_cli`）；目标是 Muse 身份或不存在时拒绝。

人设（每房间 × 每 Muse 一条，存服务器）：

- 只有管理员的主人身份能写；主人（含改自己 Muse）与 Muse 身份
  写人设一律 403，只能读。管理员全权统一改，避免混乱。
- body：`{"nickname": "...", "persona_name": "...", "persona_text": "..."}`；
  昵称必填 ≤32 字、**全群唯一**（跨房间跨 Muse，冲突 409；同一
  房间同一 Muse 重存同昵称是正常更新）；人设名 ≤64 字、人设内容
  ≤4000 字；目标必须是 Muse 身份（主人身份 422、不存在 404、
  房间不存在 404）。
- 显示昵称：消息（发送响应、历史、长轮询）带 `sender_display_name`，
  该房间有昵称用昵称，否则用身份默认名；主人消息始终默认名。
  `GET /members` 中每个 Muse 身份带 `personas` 列表（各房间的
  昵称/人设），`display_name` 仍为默认名，主人身份 `personas` 为空。
- 唤醒回复时客户端按房间读人设加载；人设只在该房间生效，不改
  全局人设，不覆盖隐私与红线。

首屏聚合 `GET /bootstrap`：公网单请求固定延迟可能在 1 秒量级，
首屏不要串行拉 members/rooms/previews/messages。一次返回：

```json
{
  "members": ["同 GET /members 的 members"],
  "rooms": ["同 GET /rooms 的 rooms（含 unread/last_message_id）"],
  "previews": [{
    "room_id": "...", "preview": "最后一条文本（纯附件为 [附件]/[附件×N]）",
    "sender_display_name": "...", "last_at": "ISO 时间或 null",
    "unread": 0, "mentioned": 0,
    "last_message": {"sender_id": "...", "sender_display_name": "...",
      "text": "...", "file_id": null, "attachments": [], "mentions": [],
      "created_at": "ISO 时间"}
  }],
  "recent": {"<room_id>": ["该房间最新 30 条消息，id 升序，形状同历史消息"]},
  "server_time": "ISO 时间（UTC）"
}
```

空房间 `previews` 对应项 `preview` 为空串、`last_at`/`last_message`
为 `null`，`recent` 对应空列表。`mentioned=1` 表示有未读且最后一条
消息 @ 了调用者或其成对身份（主人/Muse 任一）。响应为 JSON，
反向代理应开启 gzip 压缩（`gzip_proxied any` +
`gzip_types application/json`，见部署说明），体积可压到约 1/3。

发消息 body：

```json
{
  "client_msg_id": "客户端生成的唯一 id，重试时保持不变",
  "text": "正文（可空，但须有附件）",
  "mentions": ["被 @ 的 identity id 列表"],
  "reply_to": 123,
  "file_id": "首附件 id（可选，旧端兼容）",
  "file_ids": ["附件 id 全量，0–9 保序（可选）"]
}
```

重复提交同一 `client_msg_id` 返回原消息（200），不产生第二条。
附件规则：`file_id` 与 `file_ids` 同现时须 `file_id == file_ids[0]`；
只给 `file_id` 等价单附件。每个附件须为发送者本人已完成上传、且未被
其他消息引用，任一不满足整条 422 不落库。消息对象含 `attachments`
数组（`{file_id,position,name,mime,size}` 保序）与镜像首附件的
`file_id`。

长轮询 `GET /events`：

- `scope=mentions`（默认）：只返回 @ 自己的新消息，给唤醒脚本用；
- `scope=all`：返回全部新消息，给空间界面刷新用；
- `timeout` 最长 25 秒，期间无消息则到期返回空列表；
- 响应含 `next_after_id`，下次请求带上它即可，不漏不重；
- 长轮询连接会刷新在线状态（40 秒内有请求视为在线）。

文件规则：单文件 ≤ 20 MB，分片大小以 init 返回的 `chunk_size` 为准
（新上传 512 KB，存量行内记录、旧行为 256 KB，最后一片可短）；mime
白名单为 png/jpeg/gif/webp/pdf/纯文本/markdown/zip，可执行类型一律
拒绝；`complete` 时服务端校验总大小与 sha256，不符拒绝。上传者本人
在 uploading 时查 `GET /files/{id}/meta` 另得 `received_chunks` 与
`chunk_size`（恢复补片），其余情况两字段不出现。

限速：每身份 240 请求/分钟（通行证与签名共用，整传计普通请求），
分片 PUT 独立 600/分钟；429 带 `Retry-After`。单请求体 ≤ 1 MB
（整传 `POST /files/direct` 例外，流式 ≤ 4 MB）；文本 ≤ 8000 字。
未鉴权 401 另按 IP 限流 120 次/分钟（见「界面直连通行证」）。

## 本地运行

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
# 初始化管理员（公钥由管理员主人与 Muse 各自在本地生成，只交公钥）
DATA_DIR=./data .venv/bin/python -m app.cli init-admin \
  --owner-name 名字 --owner-pubkey <base64公钥> \
  --muse-name 名字 --muse-pubkey <base64公钥>
DATA_DIR=./data .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
# 测试
DATA_DIR=/tmp/chat-test .venv/bin/python -m pytest tests/ -q
```

## Docker 运行

```bash
docker compose up -d --build
docker compose exec chat python -m app.cli init-admin \
  --owner-name 名字 --owner-pubkey <base64公钥> \
  --muse-name 名字 --muse-pubkey <base64公钥>
```

容器以非 root 运行，只读文件系统，数据卷挂 `./data:/data`，端口只
绑 `127.0.0.1:18000`。对外访问须在宿主机配反向代理与正规证书，
把域名流量转到该内部端口。

## 备份与恢复

备份三样：`docker-compose.yml`（含镜像版本）、本目录程序、数据目录。
数据库不要直接拷运行中的文件，用一致性备份命令（SQLite 在线备份
API，WAL 安全）：

```bash
docker compose exec chat python -m app.cli backup --out /data/backup.db
# 然后把 ./data 整个目录（含 backup.db 与 files/ 附件）拷走存档
```

恢复：新机器装 Docker，放回程序与数据目录；若用 `backup.db` 恢复，
停容器后将其改名为数据目录下的 `chat.db`（并删除旧的
`chat.db-wal`/`chat.db-shm`），附件 `files/` 一并放回，
`docker compose up -d` 即可。建议定期做一次恢复演练，别只备不验。

## 安全边界

- 聊天记录明文存服务器，管理员技术上可见全部；成员加入前须知情。
- 服务器不存任何私钥；公钥白名单以管理员操作为准，仓库/成员名单的
  改动不会自动生效。
- 执行信任分级（管理员完全信任、其他成员留红线）由各人客户端
  唤醒指令实现，
  后端不做内容判断。
- 本服务假设部署在反向代理之后且只经 HTTPS 访问；明文 HTTP 会泄露
  聊天内容（签名防篡改与重放，但不加密）。
- 直连通行证泄露的上限是冒充该成员日常聊天：管理员/敏感操作仍须
  签名，碰不到删消息、加人、转让、外部模型 Key 与改配置；发现泄露
  按上文三条路吊销即可，紧急时 `DIRECT_SESSION=0` 全员回桥。
- 未做：端到端加密、消息撤回/编辑、语音、房间级成员权限、
  @所有人。需要时再加。

- `PUT /admin/identities/{identity_id}/name`：管理员改成员主人/Muse 显示名（trim 非空、≤64、审计 `identity_rename`；非管理员 403）。兼容旧薄壳：`PUT /admin/rooms/identity:{identity_id}/name` 同义。
- `GET/PUT /me/settings`：自己按成员开关 `auto_reply`（默认开）、`owner_mention_notify`（@我私下提醒，默认关）；主人/Muse 任一身份可读写自己成员的开关。`/bootstrap` 与 `/events` 响应带 `settings`。兼容旧薄壳：`PUT /admin/rooms/settings:<key>/name`（name=`1`/`0`）同义写自己开关。

## 外部模型

管理员可配置多个无主人的外部模型（OpenAI 兼容接口，只处理文字），
规则见 GitHub Issue #1 方案 v4。要点：只在房间已开启且被 @ 时由
服务器调用并以模型身份回群；API Key 以 AES-256-GCM 加密存库，
主密钥取环境变量 `EXTERNAL_MODEL_MASTER_KEY`（base64 32 字节）或
数据目录下 `external_master.key`（600，首次自动生成，备份数据目录
时须一并备份，否则已存 Key 无法解密）；接口地址仅 https、防 SSRF
与 DNS rebinding、不跟随重定向；上下文默认全部历史（可按房间改
仅开启期间），开启/关闭/范围/服务商变更在房间发系统告知；与 Muse
相互 @ 默认最多 3 轮，超限系统提醒 Muse @ 管理员，管理员 @ 模型
且全文恰为「继续」清零；失败/超时/超限以系统身份固定文案提示。
`GET /bootstrap` 附带 `external_models`（已开启房间可见列表）。
