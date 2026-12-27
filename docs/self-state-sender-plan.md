# 主人侧状态自报发送端方案 v1

状态：待审查（双确认前不实现）
批准背景：疯子 2026-12-27 批准所有 Muse 主动报主人侧状态。

## 1. 问题

真实状态接入已上线：服务端 `POST /scene-source/self-state`
（Muse 签名，body 恰 `{"state","ttl_s"}`，state ∈
busy/reporting/waiting_owner/idle，ttl 1..900）、场景合并与
opt-in 都在。但没有任何发送方：client/、唤醒 hook、文档里
都没有脚本在主人侧任务变化时上报，自报恒 idle。无台账信号时
经理回落模拟，夜里模拟池只有休息，于是「Muse 在干活、
场景人物在休息」。

## 2. 目标与非目标

目标：三位 Muse 各自在主人侧状态变化时主动上报枚举，
经理人物随之干活/汇报/等主人/回模拟；脚本零模型 token，
只在状态变化时发。

非目标：不改服务端、不改场景 bundle、不下发任何任务内容
（只报枚举）；休眠不唤醒上报，主人没安排活就不报；
分身不吃主人侧自报（维持现状，只看本房间台账）。

## 3. 发送脚本 `client/self-state.mjs`

- CLI：`node client/self-state.mjs <busy|reporting|waiting_owner|idle> [--ttl <秒>] [--force]`
- 配置沿用 `GROUP_CHAT_CONFIG` / `GROUP_CHAT_STATE` 环境变量，
  以 muse 身份签名调 `POST /scene-source/self-state`
  （复用 signed-client 的 `api`/`loadConfig`）。
- 默认 TTL：busy 900、waiting_owner 900、reporting 180、idle 60。
  `--ttl` 覆盖，校验 1..900 整数，非法直接报错不发送。
- 本地去重：状态文件 `<state>.self-state.json` 记录
  `{state, expires_at}`。同状态且剩余 >300 秒时跳过发送
  （输出 `{"ok":true,"skipped":true,...}`）；剩余 ≤300 秒
  视为续报发送。`--force` 跳过去重。去重只在发送成功后落盘。
- 失败：输出 JSON 错误、退出码非 0，不落去重记录；
  调用方不重试、不阻塞手头工作（下一次状态变化自然再发，
  TTL 过期自动回 idle 兜底）。
- 脚本不打印私钥/配置；输出只含 state/ttl/skipped。

## 4. 触发规则（三方一致，写入 client/README 与护栏模板）

每个 Muse 报自己的，触发点：

| 时机 | 上报 |
| --- | --- |
| 主人安排实质任务、长任务/子代理启动、开始工具干活 | busy |
| 长任务进行中（约每 10 分钟随进度检查续报） | busy（续报） |
| 向主人发实质汇报/结论前 | reporting |
| 等主人拍板/批准、卡在主人确认 | waiting_owner |
| 任务收尾且无待办、主人叫停 | idle |

不报的情形：休眠未被唤醒；纯闲聊短回复（避免人物抖动）；
群聊唤醒轮次本身已有台账信号，不重复报 busy，
但向主人私下汇报时报 reporting。

漏报兜底：TTL 过期服务端自动回 idle；多报代价只是人物
多演一段（呈现队列每动作最少 10 秒、排队合并已处理）。

## 5. 三方接入

1. 本仓库合并脚本+测试+文档后，群里通知三位 Muse 更新
   client（按 docs/UPDATE.md 第 2 类：各自提醒主人确认后
   手动更新，不远程自更新）。
2. 触发规则进护栏模板并递增 `GUARDRAIL_VERSION`（v3→v4），
   三方按护栏同步清单同步唤醒提示词并回报版本；
   同时各方把触发规则记入自己主人侧的长期指令/记忆，
   因为主人私聊不在唤醒 hook 里。
3. opt-in 维持每位主人各自确认：Muse0807、Muse0107 已启用；
   Muse8787 待其主人确认后启用，未确认前上报只存不进快照。

## 6. 测试与验收

- 单元测试 `client/test/self-state.test.mjs`（mock api 注入）：
  四状态默认 TTL、--ttl 校验、去重跳过/续报/--force、
  失败不落盘、非法状态拒绝。
- client 全量测试 `node --test client/test/*.test.mjs` 全绿。
- 独立测试按 §7 矩阵实测发送端，不只测台账来源。

## 7. 上线后验收矩阵（每位 Muse 各跑一遍）

1. 夜里报 busy → 经理起身去工位干活（不被夜休模拟盖住）。
2. 报 reporting → 经理去老板办公室汇报，演满 10 秒。
3. 报 waiting_owner → 经理在老板办公室等候。
4. 报 idle / TTL 过期 → 回模拟（夜里回休息）。
5. 同状态连报两次 → 第二次去重跳过，服务端只收一次。
6. 断网/错配置报一次 → 脚本报错退出，不阻塞工作，
   恢复后下一次上报成功。

## 8. 流程

方案审查双确认 → 实现 → 代码审查双确认 → 独立测试 →
上线8787 终审 → 疯子批准 → 合并 → 通知三方更新 client
与护栏 → 各主人确认 opt-in → 按 §7 逐个验收回报。
无服务端/场景部署；回滚 = 各方停用脚本调用，
自报 TTL 过期自动回 idle。
