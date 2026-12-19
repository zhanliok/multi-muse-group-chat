# 界面直连服务器（通行证模式）方案 v2

状态：待审查复审。v1 审查 6 条阻断与重要项逐条落实见 §12 对照表；
§11 五点已获审查同意（附阻断修正条件）。双确认前不写实现代码、不改线上。
跨域直连可行性探针结论见 §4.0——探针门通过前不写后端代码。

## 0. 背景与拍板前提

- 现状：bundle 不持有密钥、不直连服务器（`ui/BRIDGE.md` 明文），全部数据经
  bridge → 薄壳空间后端（持主人私钥签名）→ HTTPS → 群聊服务器三跳；
  文件每片一次 bridge 调用且 base64 编码。真机实测几百 KB 文件上传
  10 多秒（2026-12-19 管理员反馈），v17 已去掉双份键名与串行分片，
  剩余慢因是三跳固定开销本身，桥内优化治标。
- 管理员拍板（2026-12-19）：成员完全可信、聊天无敏感信息；底线是
  外人即使知道服务器 IP/域名，没有通行证也进不来、拿不到数据；
  设备丢失等小概率事故不作为设计约束（出现时吊销通行证即可）。
- 方案：开机时薄壳用私钥向服务器换一张长期通行证（绑成员身份、
  可吊销），界面凭通行证直连服务器做全部日常操作，文件二进制整传；
  管理员敏感操作保留薄壳签名 + 原生确认通道不变。

## 1. 现状调研结论

### 1.1 鉴权现状（backend/app/main.py `authenticate`）

- 除 `GET /healthz` 外全部端点要求 Ed25519 签名：头
  `x-identity-id/x-timestamp/x-nonce/x-signature`，canonical 五段
  （method/path+query/timestamp/nonce/body sha256），时间窗 300 秒，
  nonce 单次使用防重放（`nonces` 表），身份须 active 且 member active。
- 限流：每身份 240 次/分钟，分片 PUT 独立 600 次/分钟，429 带
  `Retry-After`。每次请求写 `identities.last_seen`（在线判定 40 秒窗）。
- 请求体上限 `MAX_BODY_BYTES=1MB`，`authenticate` 先把整个 body
  读进内存再验签——直连整传大文件必须绕开这条路径（见 §5）。
- 无 CORS：后端没有任何 CORS 中间件，浏览器跨域直连现在会被拦。
- 部署：容器只绑 `127.0.0.1:18000`，前面有宿主反向代理做 HTTPS
  （`backend/docker-compose.yml` 注释）。直连入口即现有公网域名，
  不新增端口；反代的请求体上限/超时/OPTIONS 转发须上线前实测核对。

### 1.2 全部端点与 action 清单

后端端点（main.py 路由）与 bundle bridge action 的对应关系已逐项核对：
非敏感 action 22 个（SPEC §3 白名单）、敏感 action 7 个
（confirmSensitive 通道）。另有 bundle 不用的端点：`/events` 长轮询
（client 唤醒用）、`/archive/changes`、`/me/archive-status`、
`/me/usage`、`/me/rules-acceptance`、`/admin/rules-version`
（client/管理用，继续签名，不进直连范围）。

管理员端点以 `require_admin`（is_admin 且 kind=owner）为界逐项核对：
`/admin/*` 全部、建房 `POST /rooms`、改房名、改人设 personas、
外部模型房间开关，均在管理员界内。

### 1.3 界面请求层现状（ui/src/app.js）

- 统一入口 `call(action,args)` → `bridge.call`，另有
  `callWithTimeout/callWithRetry` 包装（分片 30 秒超时、退避重试）。
- 首页/房间 2 秒轮询（失败退避至 16 秒），每轮经 bridge 拉 bootstrap/
  messages——直连后轮询成本大降，另可评估 `/events` 长轮询替代。
- `getstatus` 已返回 `serverUrl`，bundle 知道服务器地址（设置页展示），
  直连不需要新增地址下发通道。
- 文件显示走 `getfile` 返回 dataUrl/base64（整文件进内存再渲染），
  直连后改 fetch blob + objectURL，省 base64 与内存峰值。

## 2. 通行证设计

### 2.1 形式与存储

- 不透明随机串：32 字节 CSPRNG，base64url 编码（43 字符），
  前缀 `gc1_` 便于日志脱敏识别。**不用 JWT**：无状态令牌无法即时
  吊销，与「可吊销」要求冲突；查表成本对本群规模可忽略。
- 服务端只存哈希：新表 `session_tokens`：
  `id, identity_id, token_hash(SHA-256 hex, UNIQUE), scope（取值写死
  `daily`，判定点在鉴权层：scope!=daily 一律 403；预留分级用，
  一期只签 daily）,
  created_at, expires_at, last_used_at, revoked_at`。
  明文只在签发响应里出现一次，服务端不落明文、不写日志。
- 绑身份：通行证 = 该 owner 身份的日常操作凭证，服务端由 token
  反查 identity/member，active 校验与签名路径一致（成员被移除/
  身份停用即自动失效，不依赖吊销动作）。

### 2.2 签发 / 过期 / 轮换 / 吊销

- 签发：新端点 `POST /auth/session`，**只接受签名鉴权**，且仅
  kind=owner 可签发（Muse client 继续签名，不发通行证）。
  薄壳新增非敏感 action `getdirectsession`：空间后端用私钥签名调
  签发端点，把通行证缓存进空间 DB（连同 expires_at），未过期直接
  返回缓存、过期或被拒才重新签发。bundle 只把通行证放内存变量，
  不写 localStorage/IndexedDB——关空间即消失，设备上不落盘。
- 有效期：30 天绝对过期，不滑动续期。剩余 <7 天时薄壳下次
  `getdirectsession` 主动换新（旧证保留到自然过期，避免多开窗口
  互踢）；每身份同时有效通行证上限 3 张，超限签发时吊销最旧一张。
- 吊销（调用方写死，三条路）：
  ① 薄壳敏感 action `revokedirectsession`（原生确认）：空间后端签名调
  `DELETE /auth/session` 吊销本人全部通行证并清本地缓存——成员自助
  「踢掉所有直连会话」入口，设置页按钮。
  ② 管理员端点 `DELETE /admin/identities/{id}/sessions`
  （require_admin，签名）：按身份吊销其全部通行证，管理员处置
  泄露/事故时用；bundle 经现有敏感通道调用（复用 confirmSensitive
  编码或新增敏感 action，实现时二选一写死并测）。
  ③ 管理员移除成员时服务端连带吊销其全部通行证（active 校验已
  兜底，吊销是双保险+审计）；`setconfig/clearconfig` 时薄壳必须清
  缓存通行证（换服务器/换身份后旧证不得复用）。
- 强制刷新语义（防吊销后卡死）：`getdirectsession` 带参数
  `force`（bool）。bundle 直连收到 401 时以 `force=true` 重取：
  薄壳绕过缓存、清缓存后重新签发新证返回；bundle 用新证重试一次，
  仍 401 则整会话回 bridge。紧急吊销全部通行证后同理：各 bundle
  下一次 401 即 force 重签恢复，不等缓存自然过期。force 重签计入
  每身份 3 张上限（超限吊销最旧，含已被吊销的优先清理）。
- 审计：签发/吊销写 `audit_log`（身份、时间、token id 前缀，
  不写明文与哈希全文）。
- 直连请求 401（过期/吊销）时 bundle 先回退 bridge 保功能，再以
  `getdirectsession(force=true)` 重取新证重试一次（见上强制刷新）；
  仍失败则整会话走 bridge，不白屏、不丢草稿（发送靠 client_msg_id
  去重，跨路径重试安全）。

### 2.3 权限范围（scope）

通行证只认**非管理员日常端点白名单**（§3 表「直连」列），
服务端在鉴权层按端点判定：白名单外端点收到 Bearer 一律
403 `token_not_allowed`，不降级、不猜测。管理员操作即使持证人
是管理员本人也必须走签名——这样通行证泄露的上限是「冒充该成员
日常聊天」，碰不到删消息/加人/转让/外部模型 Key/改配置。

## 3. 端点分类（写死）

| 端点 | 现 bridge action | 通行证直连 | 说明 |
| --- | --- | --- | --- |
| GET /bootstrap | getbootstrap | ✅ | 首屏+轮询主路径 |
| GET /rooms、/members | getrooms/getmembers/getroompreviews | ✅ | previews 由 bootstrap 形状覆盖 |
| GET /rooms/{id}/messages | getmessages | ✅ | |
| POST /rooms/{id}/messages | sendmessage | ✅ | client_msg_id 去重不变 |
| PUT /rooms/{id}/read | markread | ✅ | |
| GET /rooms/{id}/personas | getpersonas | ✅ | 只读 |
| GET /rooms/{id}/summary | （bundle 现未用） | ✅ | 只读 |
| PUT /rooms/{id}/summary | putroomsummary | ❌ 签名 | 内联检查 is_admin 或 kind=muse（main.py:1261），不走 require_admin；按「管理员一律签名」改签名，通行证泄露碰不到 |
| PUT /me/settings | renameroom 的 settings:<key> 路 | ✅ | 参数感知分流见 §7，key 须在 SettingsBody 九键白名单内 |
| GET /me/settings | （bootstrap settings） | ✅ | |
| POST /files/direct（新） | initupload+uploadchunk+completeupload | ✅ | §5 整传 |
| POST /files/init、PUT /files/{id}/chunks/{idx}、POST /files/{id}/complete | initupload+uploadchunk+completeupload | ✅ | 大文件断点续传保留，body 本就是二进制（现薄壳做 base64 解码，直连省编码跳） |
| GET /files/{id}、GET /files/{id}/meta | getfile/getfilemeta | ✅ | §6 下载 |
| GET /events?scope=all | client 唤醒用 | ❌ 签名（一期） | 长轮询二期再议（§4.3）；scope=all 返回全部房间消息，二期开直连时明说沿用现模型并补测 |
| POST /rooms（建房） | createroom | ❌ 签名 | require_admin |
| PUT /admin/rooms/{id}/name | renameroom | ❌ 签名 | require_admin |
| PUT /admin/rooms/{id}/personas/{id} | putpersona | ❌ 签名 | require_admin |
| GET /admin/external-models | getexternalmodels | ❌ 签名 | 管理员读，低频不值得开例外 |
| PUT /admin/external-models/{id}/rooms/{id} | saveexternalroom | ❌ 签名 | require_admin |
| POST /admin/members、DELETE /admin/members/{id} | addmember/removemember | ❌ 签名+原生确认 | require_admin，不变 |
| PUT /admin/identities/{id}/name | （管理员改成员名） | ❌ 签名 | require_admin，v1 漏行补齐 |
| POST /admin/transfer | transferadmin | ❌ 签名+原生确认 | 不变 |
| DELETE /admin/rooms/{id} | 删房 confirmSensitive | ❌ 签名+原生确认 | require_admin |
| POST /admin/rooms/{id}/messages/delete | 删消息 confirmSensitive | ❌ 签名+原生确认 | require_admin |
| POST/PUT/DELETE /admin/external-models[/{id}] | save/deleteexternalmodel | ❌ 签名+原生确认 | require_admin，Key 只经此通道 |
| GET /admin/external-models/{id}/calls、/admin/external-models-audit | （管理员审计读） | ❌ 签名 | require_admin，v1 漏行补齐 |
| POST /auth/session、DELETE /auth/session | getdirectsession/revokedirectsession | ❌ 签名 | 签发/吊销只认签名，通行证不能自续 |
| DELETE /admin/identities/{id}/sessions（新） | 管理员吊销 | ❌ 签名 | require_admin，见 §2.2 |
| GET /healthz | — | 公开 | 无数据，探针用 |
| save/deleteexternalmodel | confirmSensitive | ❌ 签名+原生确认 | Key 只经此通道，不变 |
| 删房/删消息 | confirmSensitive 复用编码 | ❌ 签名+原生确认 | 不变 |
| setconfig/clearconfig | confirmSensitive | ❌ 本地 | 不经服务器，不变 |
| GET /archive/changes、PUT /me/archive-status、PUT /me/usage | client 用 | ❌ 签名 | 不进直连范围 |
| PUT /me/rules-acceptance、PUT /admin/rules-version | client/管理用 | ❌ 签名 | 后者 require_admin |

判定规则一句话：**凡 `require_admin`、内联管理员检查或敏感通道的，一律签名；
上表为后端全部路由逐行清单（main.py 路由逐项核对，含新增三端点），
实现白名单以本表 ✅ 行为唯一依据；表外新端点默认签名。
其余日常端点通行证可直连。**新端点默认签名，进直连白名单须
改本表并审查。

## 4. 直连通道

### 4.0 前置探针门（写后端代码前必须通过）

前提风险：bundle 在 Muse 空间页面内跨域 fetch/XHR 到 serverUrl
（含非标端口 16903），空间页 CSP/沙箱 `connect-src` 是否放行任意
外部 origin、成员网络对非标端口连通性，均须实证。探针结果见
§12.1。探针分两层：①服务端层（本机 curl healthz + OPTIONS 预检，
确认反代透传与现状无 CORS）；②空间页面层（真实空间页内 fetch
healthz 与带 Authorization/x-file-name 的预检请求，记录成功/状态/
浏览器拦截错误）。②在桌面渲染环境先行，手机真机在双确认后、
后端实现前补测（管理员手机打开探针页一次即可）；任一层不过则
先改方案（标准端口/空间后端代理等）再双确认，不带病实现。

### 4.1 CORS

- bundle 运行在 Muse 空间页面 origin 下，直连服务器域名是跨域。
  后端加 CORS 中间件：`allow_origins=["*"]`、
  `allow_methods=[GET,POST,PUT,DELETE,OPTIONS]`、
  `allow_headers=[Authorization,Content-Type,X-File-Name,X-File-Mime,X-File-Sha256]`（§5 直传自定义头必须全列，否则预检拦截）、
  `expose_headers=[Retry-After,X-Content-Sha256,ETag]`（界面读 ETag 做下载校验须暴露）,
  `max_age=86400`，**不启用 credentials**（不用 Cookie，
  通行证走 Authorization 头，`*` 不带来 CSRF 面：外站拿不到
  通行证，伪造请求无凭证）。
- 预检 OPTIONS 不鉴权直接放行（不含数据）；反代须透传 OPTIONS
  与 Authorization 头，上线前实测。
- 通行证只发往 `getstatus` 返回的 serverUrl origin，且 bundle
  校验其为 https（本机回环测试除外，与 SPEC setconfig 规则一致）；
  serverUrl 被改（setconfig 敏感确认）后旧通行证缓存已清（§2.2）。

### 4.2 鉴权层改造

- `authenticate(request, allow_token=False)`：签名路径原样保留；
  allow_token 的端点先认 `Authorization: Bearer gc1_...`，
  查哈希→身份→active→过期/吊销，命中即按该身份处理，
  与签名路径共用限流与 last_seen（`last_used_at` 同样 15 秒节流写；last_seen 写入节流至每身份
  15 秒一次，避免轮询写放大；在线窗 40 秒不变，留 25 秒余量防
  抖动闪烁；节流只作用于通行证路径，签名路径维持每次写，
  client 唤醒的在线判定不受影响）。
- 混合凭证优先级写死：请求带 `Authorization: Bearer` 时只走
  通行证判定，签名头一律忽略（不回退、不叠加），防混淆攻击与
  实现分叉。
- Bearer 出现在白名单外端点：403，不回退签名判定（防混淆）。
- 无凭证/坏凭证：401，与现签名失败同形，不泄露端点存在性细节。

### 4.3 实时性

- 一期：保留 2 秒轮询，改直连拉取（成本已大降），行为不变、
  风险最小。
- 可选二期：`GET /events?scope=all` 长轮询（现成端点，25 秒上限）
  替代轮询，消息到达即推。须实测反代超时与手机后台挂起恢复；
  通行证走头不走 query（防日志留痕）。是否做由一期实测决定，
  不在本方案一期范围。

## 5. 上传直连协议

- 新端点 `POST /files/direct`：**只认通行证鉴权**（签名路径
  `authenticate` 全内存读 body+canonical 含 body 哈希，无法流式
  验签，不做「签名只签哈希头」的第二协议；旧 bundle 继续分片）。
  请求头带 `x-file-name`（URL 编码）、`x-file-mime`、
  `x-file-sha256`，body 为文件原始字节。服务端**流式落盘**
  （边收边算哈希、边查硬上限 **4MB**，超限流式中止 413），不走
  `read_body_limited` 的 1MB 全内存路径；>4MB 客户端走分片直连
  （见下），服务端不接受 >4MB 整传，反代请求体上限按 ≥4MB 核对
  即可（分片单片 512KB 不变）。
- 失败/断开清理写死：临时文件落 blob 目录下 `tmp-direct-<uuid>`
  命名；处理函数 `finally` 中凡未成功 rename 的临时文件一律删除
  （校验失败、客户端断开/中止、异常同路）；另加启动时+周期
  （随现有孤儿清理同周期）清扫 `tmp-direct-*` 超 1 小时文件，
  兜底进程崩溃残留。**files 行在全部校验（size/sha256/魔数）
  通过后才插入**，插入与 rename 同事务顺序：先 rename 再插行，
  插行失败删 blob；无行临时文件靠上述清扫，不依赖 files 行 TTL。
  收完返回 `{file_id,...}`，与分片 complete 同形。
- **init 校验复用**：直传绕过 init，init 的全部校验必须共用同一
  校验函数：mime 白名单（ALLOWED_MIME）、BLOCKED_EXT 扩展名、
  文件名 basename/空名/控制字符、大小上限；伪装扩展名与非白名单
  mime 在直传同样 422，不落库。校验在流式接收前先做头校验
  （name/mime），size/sha256/魔数收完校验。
- **孤儿清理触发**：现 `cleanup_orphan_files` 只在 init/complete
  调用；直传成为主路径后必须同等挂载——direct 成功插行后调用
  `cleanup_orphan_files(exclude_id=新 file_id)`，临时文件清扫
  随同周期。§8「消费点零改动」修正为此一处挂载。
- 并发与幂等：单身份并发直传上限 4（与现客户端总并发一致），
  超限 429+Retry-After；不做客户端 upload 幂等键——明文接受
  「响应丢失重试产生一份孤儿 complete 文件，靠孤儿清理回收」，
  发送引用只认成功返回的 file_id，不重复引用。
- 直传失败回退：整传网络中断/超时先自动重试一次（新临时文件），
  仍失败回退分片直连（>4MB 本就分片），分片再失败回退 bridge
  旧路；与待发送状态机衔接：失败项保留可单独重试、草稿不丢，
  进度按已确认字节单调不回退。
- 整传阈值：≤4MB 整传一次完成（覆盖绝大多数图片/文件，
  几百 KB 一次往返）；>4MB 走现有分片协议但直连二进制
  （init→chunks→complete 全直连，chunk 512KB 不变，
  恢复补片逻辑不变），断点续传能力不丢。
- 进度：整传用 XMLHttpRequest `upload.onprogress`
  （fetch 无上传进度），界面进度条按真实字节走。
- 预处理瘦身（同批）：小图跳过完整解码判压缩——先看
  size/mime/尺寸头，明显不需压缩的不解码（现流程整图解码
  只为判断，几百 KB 图白吃时间）；哈希仍算（整传头需要），
  复用已读 arrayBuffer 不重复读。尺寸上限判定改文件头解析：
  PNG IHDR、JPEG SOF、GIF/WebP 头读宽高，超现有像素/边长上限
  仍走解码压缩或拒绝（与现规则同阈值）；头解析失败回落完整
  解码判定，不放行未知尺寸，防解码炸弹直达渲染端。补 smoke：
  小体积超大尺寸图被判压缩/拒绝、头损坏回落解码、EXIF 旋转图
  （方向不影响长边判定）、animated WebP（头判定动图不转码）、
  截断头回落解码。
- 限流：direct 计入普通 240/分钟即可（一次一文件）；
  分片维持 600/分钟。反代请求体上限须 ≥4MB、OPTIONS 与
  Authorization 透传，上线前实测核对——检查项写死。

## 6. 下载直连

- `GET /files/{id}` 通行证直连，fetch → blob → objectURL 渲染/
  下载，替代 dataUrl/base64。图片懒加载逻辑不变，只换取数方式。
- 响应加 `ETag: "<sha256>"` 与 `Cache-Control: private, no-cache`：
  每次打开回源校验（If-None-Match），未删文件 304 零流量；
  管理员删文件/成员移除/通行证吊销后回源即 404/401，缓存图
  不再显示，删除与吊销语义不被长缓存破坏（不用 immutable
  一年缓存）。`X-Content-Type-Options: nosniff` 保留。
  Range 请求 FileResponse 原生支持，大文件可断点下载。
- meta 端点同直连，恢复字段规则（仅上传者 uploading 时出现）不变。

## 7. 界面与薄壳改造

- bundle 请求层：新增 `api(method,path,body)` 直连封装与
  action→端点映射表（§3）；`call()` 先查映射表：直连类且持有
  通行证+serverUrl → 直连；否则回退原 bridge。敏感与管理员
  action 永远走 bridge，映射表里根本不出现。
- **参数感知分流（renameroom 一名三义）**：映射不能只按 action
  名。`renameroom` 三路写死：roomId=`settings:<key>` 且 key 在
  SettingsBody 九键白名单（owner_mention_notify/auto_reply/
  muse_mention_notify/report_auto_reply/report_execution/
  report_redline/report_refusal/report_failure/daily_digest）
  → 直连 `PUT /me/settings`（body 只带该键）；roomId=
  `identity:<id>`（管理员改成员名）与真实 roomId（改房名）
  → bridge 签名。key 不在白名单一律走 bridge 旧路（后端旧分流
  兜底），不直连猜测。setautoreply 同理归 settings 路。
- **bootstrap 缓存写回**：直连拉到的 bootstrap 必须写回空间缓存，
  否则秒显缓存无限变旧、SPEC §6.4 契约断裂。新增非敏感 action
  `cachebootstrap`：bundle 每次直连 bootstrap 成功后（节流：
  内容变化或距上次写回 >60 秒）把响应写回空间 DB；薄壳校验
  形状（须含 rooms/members/settings 等顶层键）与大小上限
  （≤1MB，超限丢弃不报错），只存不解析业务。SPEC §6.4 同步
  修订写回路径。回退 bridge 时 getbootstrap 原写缓存路径不变。
- 启动顺序：`getcachedbootstrap` 秒显不变 → 后台
  `getdirectsession`+`getstatus` → 拿到通行证后轮询/发送切直连；
  拿不到（旧薄壳无此 action/签发失败）整会话 bridge 旧路，
  功能不缺、只是慢。状态栏/设置页显示当前通道（直连/桥接）
  便于真机验收与排障。
- 薄壳：新增 `getdirectsession`（含 force 参数）、非敏感
  `cachebootstrap` 与敏感 `revokedirectsession` 三个 action +
  通行证缓存（记录绑定 serverUrl+identityId，任一不符即视为
  无缓存重新签发，不只靠 setconfig 清缓存兜底）+
  setconfig/clearconfig 清缓存；其余白名单/敏感通道/验签下发
  全部不变。SPEC/BRIDGE 契约同步更新（新 action、直连分类表、
  「bundle 不直连」表述改为「凭通行证直连日常端点」）。
- bundle 版本递增（v18），构建检查更新：敏感 action 仍禁止
  直连映射、通行证不得写持久存储、不得出现在日志/toast。

## 8. 兼容与回滚

- 上线顺序：后端先行（签发端点+CORS+direct 上传+白名单鉴权，
  旧 bundle/旧薄壳完全无感）→ 三位薄壳加 `getdirectsession`
  并冒烟（签发成功、缓存命中、清配置清证）→ 签名发布 bundle v18。
- 兼容矩阵：旧薄壳+新 bundle=bridge 回退全功能；新薄壳+旧
  bundle=新 action 闲置无害；后端回滚后新 bundle 签发失败
  自动回退 bridge。任一组合不白屏、不丢数据。
- 回滚：bundle 回 v17（bridge 路径原样保留）；后端可关直连
  开关（环境变量 `DIRECT_SESSION=0` 时签发端点 404、Bearer
  一律 401）而不回滚版本；紧急时吊销全部通行证
  （`UPDATE session_tokens SET revoked_at=...`）只作废旧证——
  各薄壳下次请求 401 后 force 自动重签恢复直连（§2.2），
  **不等于全员回桥**；要全员回桥用 `DIRECT_SESSION=0`。
- 数据：新表一张，无存量迁移；files/messages 结构不变，
  直传文件与分片文件同表同 blob 布局，归档/删除/孤儿清理
  消费点零改动。

## 9. 风险与滥用面（如实声明）

- 通行证在 bundle 内存中：bundle 由管理员签名下发、成员可信，
  按拍板模型接受。若 bundle 被篡改（签名私钥泄露级事件），
  攻击者可窃通行证冒充日常聊天——但敏感操作仍被原生确认+
  签名挡住，损失面小于现私钥在薄壳后端的模型？不，须说清：
  现模型篡改 bundle 只能调非敏感 action，效果与窃通行证
  基本等同（日常操作全开），直连不新增实质损失面。
- 通行证泄露（日志/截图/误发）：30 天内可冒充该成员日常操作，
  吊销即止（§2.2 三条吊销路）。缓解：bundle 只存内存、服务端
  只存哈希、日志脱敏、前缀可识别、每身份上限 3 张可审计。
- 薄壳空间 DB 明文缓存通行证（连同 expires_at）：空间后端本就
  持有主人私钥，边际风险低，但如实声明此落点；通行证不进空间
  日志，加入构建/冒烟检查（日志抽查无 gc1_ 明文）。
- 外人扫 IP/域名：无通行证 401；CORS `*` 只放行浏览器读响应，
  不放行无凭证请求。401 IP 级粗限流写死：真实 IP 只取反代
  注入的 X-Forwarded-For **末跳**，且仅当连接来源是本机反代
  （127.0.0.1）时才信任该头，客户端自带 XFF 前段一律忽略
  （伪造不生效）；桶只计未鉴权/401 请求（阈值 120 次/分钟/IP），
  持有效通行证或签名成功的请求不进此桶、不被误伤；超限对该 IP
  未鉴权请求 429。反代须配置覆盖式注入 XFF（不透传客户端原值
  拼接），上线检查项。
- 直连入口暴露服务器域名给成员浏览器：成员本就知道地址，
  不新增暴露。反代层须确认不把 Authorization 写进访问日志。
- 以后加不那么可信的成员：通行证有效期可按身份调短或
  禁发（签发端点加开关），其薄壳不更新即永远走 bridge，
  模型可分级，不必推倒重来。

## 10. 验收与测试

- 后端自动化：签发仅签名+owner、Bearer 白名单内外判定（含
  PUT summary Bearer 403、混合凭证只走通行证）、过期/吊销/
  成员停用失效、force 重签后旧证 401 新证可用、管理员按身份
  吊销、哈希存储不落明文、direct 整传校验（大小/哈希/魔数/
  >4MB 流式中止 413/断开后临时文件清理/清扫过期 tmp-direct）、
  CORS 预检（含 x-file-* 头与 ETag 暴露）、下载 no-cache+ETag
  304、删文件后回源 404、401 限流、DIRECT_SESSION 开关。
- bundle smoke：映射表只含直连类、敏感 action 无直连路径、
  无通行证回退 bridge、401 后 force 重取证一次、通行证不写
  持久存储、尺寸头解析判定。
- 薄壳冒烟（三位）：签发/缓存/force 重签/自助吊销/清配置清证/
  cachebootstrap 写回后秒显为新内容，各一次，空间日志无通行证明文。
- 补测清单：renameroom 三路分流各一（settings 直连、identity 与
  真实 roomId 走 bridge）、直传伪装扩展名/非白名单 mime 422、
  直传后孤儿清理触发、伪造 XFF 不生效、401 洪泛不影响持证
  直连、上限挤掉后被挤空间 force 自愈。
- 真机验收（管理员）：测量口径写死——同一台手机、同一网络、
  同一约 300KB 图片，v17 与 v18 各测 5 次取中位，v18 添加→
  上传完成中位 ≤2 秒；9 附件批量、发消息、拉记录体感；设置页
  通道显示「直连」；管理员操作（删消息等）原生确认照常；
  关空间重开仍直连；删一条带图消息后重开界面，缓存图不显示。
- 回滚演练：关 DIRECT_SESSION 后界面自动回桥且功能完整。

## 11. §11 五点（审查已同意，条件为阻断修正，v2 已落实）

1. 30 天+上限 3 张+薄壳缓存、bundle 仅内存：同意（force 刷新已补）。
2. 管理员端点全签名、通行证只开日常白名单：同意（分类表已补齐）。
3. 整传 4MB、>4MB 分片直连：同意（服务端硬上限 4MB 已写死）。
4. 一期 2 秒轮询、长轮询二期：同意（/events 一期移出白名单）。
5. CORS `*`+Bearer 无 Cookie：同意（x-file-* 头已补齐）。

## 12. v1 阻断对照表

| 阻断 | 落实 |
| --- | --- |
| 1 CORS 头缺失 | §4.1 allow_headers 补 x-file-name/mime/sha256，expose 补 ETag |
| 2 吊销闭环 | §2.2 force 强制刷新；自助吊销敏感 action + 管理员按身份吊销端点，§10 补测 |
| 3 分类表漏洞 | PUT summary 改 ❌；补齐全部路由行（改成员名、GET summary、外部模型 calls/audit、auth 三端点等），默认签名兜底 |
| 4 直传失败路径 | §5 临时文件命名/finally 清理/周期清扫；校验后插行定版；服务端硬上限 4MB；直传只认通行证 |
| 5 下载缓存 | §6 ETag+private,no-cache 回源校验；§10 补删后不显示缓存图验收 |
| 6 可行性探针 | §4.0 前置探针门；结果 §12.1 |

重要项：last_seen 节流 15 秒且仅通行证路径（§4.2）；薄壳 DB
明文缓存入 §9+日志检查；尺寸头解析防解码炸弹（§5）；真机
测量口径写死（§10）；scope=daily 写死（§2.1）；混合凭证只走
通行证（§4.2）。

第二轮审查（7 条阻断，与首轮重叠项已并）新增落实：
renameroom 参数感知分流+九键白名单（§7，成员改名端点 §3 已补行）；
直连 bootstrap 经 cachebootstrap 写回空间缓存（§7，SPEC §6.4 同步）；
401 IP 限流真实 IP 取反代 XFF 末跳+桶隔离+阈值（§9）；
直传复用 init 校验、孤儿清理挂载、并发上限 4、幂等取舍、
失败回退分片/bridge（§5）；通行证缓存绑定 serverUrl+identityId、
last_used_at 节流、EXIF/动图 WebP/截断头用例（§5/§7/§10）。

### 12.1 探针结果

- 服务端层（2026-12-19 本机 curl 实测）：`GET /healthz` 200
  `{"status":"ok"}`，反代（nginx）透传正常、非标端口 16903
  公网可达；`OPTIONS /bootstrap`（带 Origin 与预检头）现返回
  405 且无 CORS 头——与现状「无 CORS 中间件」一致，属实现前
  预期，CORS 中间件上线后预检应 200 并带 §4.1 头。
- 空间页面层：探针空间「直连探针临时页」
  （slug `zhi-lian-tan-zhen-lin-shi-ye`）已建，页面加载自动跑
  三探针并存后端：①healthz 普通 GET；②bootstrap 带
  Authorization+x-file-name 触发预检；③healthz `no-cors` 模式
  （opaque 成功即证明空间页 CSP/沙箱放行跨域连接，与服务器
  CORS 是否已开无关——这是区分「空间拦」与「服务器没开 CORS」
  的关键探针）。桌面隔离渲染环境有出口锁定，三探针在该环境
  均被环境拦截（ERR_SOCKS_CONNECTION_FAILED），**不构成结论**。
- 判定门（写死）：双确认后、写后端代码前，管理员手机打开探针页
  一次：③成功 ⇒ 空间放行直连，前提成立，按本方案实现（①②在
  CORS 上线前失败属预期，上线后复跑应 ①200 ②401 且可读状态）；
  ③失败 ⇒ 空间 CSP/沙箱拦截，先改方案（标准端口/空间后端
  代理/申请放行）再实现，不带病开工。桌面浏览器同法补测一次。
