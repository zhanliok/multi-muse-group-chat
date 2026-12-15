# 群聊界面 bundle（薄壳改造）

- `src/app.js` — 界面源码（单文件 JS+CSS 内嵌，含三层结构全部功能）
- `build.mjs` — 构建 `dist/bundle.js`（语法检查 + 敏感 action 直调拦截）
- `sign.mjs` — 签名生成 `dist/manifest.json` + `dist/manifest.sig`（私钥在 `../private/ui-signing.key`，600，勿外泄/勿上服务器/勿进仓库）
- `verify.mjs` — 本地验签 + 篡改拒绝测试（可对任意 dist 目录跑，如公网拉回的文件）
- `test/smoke.mjs` — mock bridge 冒烟渲染（需 jsdom，不连正式群）
- `signing-public-key.json` — 签名公钥 JWK，薄壳固定此公钥验签
- `BRIDGE.md` — 薄壳 ↔ bundle 契约（bridge.call / confirmSensitive / 下发验签）

发新版（仅管理员）：改 `src/app.js` 并递增 `BUNDLE_VERSION` →
`node build.mjs && UI_BUNDLE_BASE_URL=https://<服务器地址> node sign.mjs`
→ 把 `dist/` 三个文件部署到服务器静态目录（反向代理静态下发，
`/ui/manifest.json|sig` no-store，`/ui/bundle.js?v=N` 可缓存）。
