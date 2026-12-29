# 场景验签白名单补齐 + 错误码区分方案 v1

> 状态：方案送审（疯子已批准「补白名单+错误码区分」）。双确认前不实现。
> 涉及仓库：群聊仓库（本仓库，主修复）+ 场景仓库 `jaml87/muse-3d-office`（错误码区分）。

## 1. 背景与根因（已实测）

2026-12-30 凌晨疯子真机下命令提示「鉴权服务暂不可用」，重试仍失败。
服务器日志只读定位（场景/群聊两容器近 40 分钟）：

- 每次 `POST /command` 前场景容器一行 `group verify status 422`，
  与下命令时刻吻合；无 unreachable / circuit breaker / bootstrap
  unavailable——不是超时、熔断或连不上（场景→群聊是 docker 内网直连，
  非公网回环）。
- 根因：群聊 `backend/app/main.py` 的 `_SCENE_ROUTE_PATTERNS` 是
  contract-freeze-v1 时冻结的验签路由白名单，只有读接口
  （bootstrap/state/manifest、models file/thumb）与旧写接口
  （assignments、assignments/swap）。第二步/库存/NPC 新增的 5 条写路由
  从未同步进白名单，`verify_forwarded_signature` 在验签前对白名单外
  method+path 直接回 `422 invalid_request`。
- 场景侧 `scene_service/group_client.py` `_verify` 对非 200/401/403/
  服务凭据错误一律 `_record_verify_failure()` + `auth_unavailable`(503)，
  422 被误报成「鉴权暂不可用」，且累计熔断计数（连续 5 次开 30 秒熔断，
  期间签名读也会被挡）。

受影响（上线以来真机从未成功过）：

| 功能 | 签名路径 |
|---|---|
| 下命令 | `POST /scene/command` |
| 删队列命令 | `DELETE /scene/command/<character_key>/<command_id>` |
| 汇报「现在听」 | `POST /scene/report/listen` |
| 补货加急 | `POST /scene/inventory/expedite` |
| NPC 昵称/班次保存 | `PUT /scene/npc-profiles/<npc_id>` |

测试缺口：场景侧测试 mock 了 group client，群聊侧
`test_scene_source.py` 只覆盖冻结时路由，没有一条用例走
「新写路由经真实 verify」的链路，所以两边测试全绿、真机全挂。

## 2. 方案文档放哪个仓库

放本仓库（群聊仓库）。理由：主修复（白名单）在此仓库、发版也以群聊
先行；场景侧改动是配套的错误码区分，在本方案 §4 一并定死，场景仓库
实现 PR 引用本方案，不再另出方案文档，避免两份方案口径漂移。

## 3. 群聊侧：白名单补 5 条

`backend/app/main.py` `_SCENE_ROUTE_PATTERNS` 追加（保持 fullmatch、
无前缀技巧的冻结口径）：

```python
("POST",   re.compile(r"/scene/command")),
("DELETE", re.compile(r"/scene/command/[^/]+/[^/]+")),
("POST",   re.compile(r"/scene/report/listen")),
("POST",   re.compile(r"/scene/inventory/expedite")),
("PUT",    re.compile(r"/scene/npc-profiles/[^/]+")),
```

形状说明：

- 与场景侧路由逐条对齐（`scene_service/service.py` 的
  `/command`、`/report/listen`、`/inventory/expedite`、
  `/command/([^/]+)/([^/]+)`、`/npc-profiles/([^/]+)`，签名路径带
  `/scene` 前缀），不多放一条。
- `character_key` 含冒号（如 `manager:<id>` 形态）：冒号不是 `/`，
  `[^/]+` 天然覆盖；canonical 规则不变（冒号不做 URL 编码、原样拼入
  签名路径），本方案不改任何编码口径。
- `command_id` / `npc_id` 同为单段 `[^/]+`，与场景侧 fullmatch 一致；
  多段路径、尾斜杠、method 不符仍 422。
- 不放宽为通配 `/scene/.*`：白名单的意义就是冻结形状，新增场景写接口
  今后必须同步登记（见 §6 防复发）。

### 3.1 群聊侧测试（`backend/tests/test_scene_source.py` 新增）

1. 5 条新路由各一条：合法签名 forwarded verify 回 200 且身份/管理员
   标记正确；DELETE 用含冒号的 character_key 形状。
2. 白名单外仍 422：新路由的错 method（如 `GET /scene/command`）、
   多段路径（`POST /scene/command/x`、
   `DELETE /scene/command/a/b/c`）、尾斜杠、未知写路由
   （`POST /scene/unknown`）。
3. 既有用例全过（冻结路由、重放、时间窗、服务凭据口径不变）。

## 4. 场景侧：422 区分错误码，不计熔断

`scene_service/group_client.py` `_verify` 在现有分支后、兜底
`_record_verify_failure()` 前新增：

- verify 回 **422**（契约/配置错误：路由未登记或请求形状不符）→
  不计熔断（`_record_verify_success()` 同 401/403 口径，群聊服务是活的）、
  打 `log.error`（带 method+path，便于定位哪条路由没登记）、
  抛新错误码 **`auth_misconfigured`**。
- `scene_service/errors.py` 新增 `auth_misconfigured()`：
  状态码 503（仍是服务端问题，不让客户端误判成自己没权限），
  code `auth_misconfigured`，detail 说明「scene route not registered
  for verify」一类可定位文案（不带凭据/内部地址）。
- 其余未知状态（5xx 等）保持现状：计熔断 + `auth_unavailable`。
- toast 文案（`ui/scene/logic.js` 错误码映射）新增：
  `auth_misconfigured` → 「鉴权配置错误（路由未登记），请联系管理员」，
  与「鉴权服务暂时不可用，稍后自动重试」明确区分——配置错误重试无用，
  不再误导主人反复点。bundle 随场景发版升一版（v25）。
- 场景侧测试新增：mock verify 回 422 → 抛 `auth_misconfigured`、
  熔断计数不增加（连打 6 次仍不熔断）；verify 回 500 仍
  `auth_unavailable` 且计熔断（防改过头）。

## 5. 真实签名链路集成测试补位

本次事故的本质是跨仓库契约没人测。补一层确定性集成测试，归场景仓库
（它持有全部签名路径清单）：

- 场景仓库新增契约测试：枚举场景侧全部签名路由形状（读+写，含冒号
  character_key 样例），逐条构造 forwarded verify 请求打到**真实群聊
  后端**（TestClient 起群聊 app，临时库、临时密钥，沿用
  `test_scene_source.py` 的 Identity 造法），断言无一 422。
- 群聊后端以何种方式被场景测试引用（子模块/相对路径/CI 检出第二仓库）
  实现时定，原则：不复制白名单正则到场景仓库（复制即漂移，正是本次
  成因）；引用不到真实后端时退而求其次——群聊侧测试枚举本方案 §3 的
  5 条 + 冻结路由全集，场景侧 PR 描述附路由清单逐条核对记录。
  哪种落地，实现 PR 里写明并请审查判定。
- 今后新增场景签名写接口的 PR 必须同步：群聊白名单登记 + 本集成测试
  路由清单更新，写进场景仓库 `shell/SPEC.md` 或方案模板备注（实现时
  选一处落字）。

## 6. 发版顺序与回滚

1. **群聊先发**：白名单 PR 合并、发版部署（群聊版本号按其惯例升版 +
   护栏版本口径由上线8787 定）。发完即恢复 5 个功能，场景侧/薄壳
   不用动——这是止血步，可独立上线验收（疯子真机下一次命令）。
2. **场景后发**：错误码区分 + toast + 集成测试 PR 合并，发版
   （服务端小版本 + bundle v25）。此步不改变功能可用性，只改报错
   口径与防复发。
3. 薄壳三家：action 已齐全，无需同步；bundle v25 上线后按惯例通知
   重开确认。
4. 回滚：群聊回滚到上一版即回到 422 现状（功能再挂但无数据风险，
   命令队列/库存数据在场景侧不受影响）；场景回滚 bundle v24 +
   服务端上一版。两步互不阻塞，可单独回滚。

## 7. 验收

- 群聊发版后：疯子真机下命令成功（头顶图标/队列出现）、删队列命令、
  NPC 班次保存各验一次；补货加急与「现在听」可顺手验（加急消耗当日
  次数，不强求）。
- 场景发版后：构造未登记路由（测试环境）确认 toast 为配置错误文案、
  不熔断；正常命令不受影响。
- 两仓库测试全过，集成测试路由清单与 §3 表格逐条对齐。

## 8. 不做

- 不放宽验签超时、不改熔断参数、不改内网直连（都不是本次原因）。
- 不把白名单改成通配或配置化（冻结形状是安全口径，登记动作走 PR）。
- 不顺带改命令/库存/NPC 的业务逻辑。
