#!/usr/bin/env node
// 构建界面 bundle：src/app.js -> dist/bundle.js（单文件，JS+CSS 内嵌）
// 用法: node build.mjs
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, 'src/app.js'), 'utf8');
const m = src.match(/BUNDLE_VERSION\s*=\s*(\d+)/);
if (!m) throw new Error('src/app.js 里找不到 BUNDLE_VERSION');
const version = Number(m[1]);

// 安全自查：bundle 不得直接调用敏感 action（只能经 confirmSensitive）
for (const a of ['addmember', 'removemember', 'transferadmin', 'clearconfig', 'setconfig', 'saveexternalmodel', 'deleteexternalmodel']) {
  const re = new RegExp(`call\\(\\s*['"]${a}['"]`);
  if (re.test(src)) throw new Error(`bundle 直接调用了敏感 action: ${a}，构建拒绝`);
}

mkdirSync(join(here, 'dist'), { recursive: true });
const banner = `/* 多 Muse 群聊界面 bundle v${version} | 构建于 ${new Date().toISOString()} | 契约见 ui/BRIDGE.md */\n`;
const out = banner + src;
const outPath = join(here, 'dist/bundle.js');
writeFileSync(outPath, out);
execFileSync(process.execPath, ['--check', outPath], { stdio: 'inherit' }); // 语法检查
const sha = createHash('sha256').update(out).digest('hex');
console.log(`bundle v${version} 已构建: dist/bundle.js ${statSync(outPath).size} bytes sha256=${sha}`);
