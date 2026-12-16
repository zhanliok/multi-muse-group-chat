#!/usr/bin/env node
// 签名界面 bundle：生成 dist/manifest.json + dist/manifest.sig
// 私钥: ../private/ui-signing.key（ECDSA P-256，PKCS8 PEM，600；缺失直接报错，绝不自动生成）
// 首次初始化生成新密钥: node sign.mjs --init（会覆盖公钥，所有薄壳须同步新公钥）
// 公钥: ./signing-public-key.json（JWK，供薄壳固定）
// 用法: UI_BUNDLE_BASE_URL=https://<服务器地址> node sign.mjs [--days=90]
// bundle_url 的域名来自配置项 UI_BUNDLE_BASE_URL，仓库内只留 example 占位。
import { readFileSync, writeFileSync, existsSync, chmodSync, statSync, mkdirSync } from 'node:fs';
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const privPath = join(here, '../private/ui-signing.key');
const pubPath = join(here, 'signing-public-key.json');
const days = Number((process.argv.find((a) => a.startsWith('--days=')) || '--days=90').split('=')[1]) || 90;

const init = process.argv.includes('--init');
if (!existsSync(privPath)) {
  if (!init) {
    console.error('错误: 找不到签名私钥 ' + privPath);
    console.error('已终止，未生成新密钥、未改动公钥。私钥丢失时请从独立备份恢复；');
    console.error('确需轮换密钥（所有薄壳须同步新公钥）才运行: node sign.mjs --init');
    process.exit(1);
  }
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  chmodSync(privPath, 0o600);
  console.log('已生成签名私钥（仅存本机 private/，勿外泄；请立即做独立备份）');
}
const priv = createPrivateKey(readFileSync(privPath, 'utf8'));
const pubJwk = createPublicKey(priv).export({ format: 'jwk' });
const pubJson = JSON.stringify({ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, y: pubJwk.y }, null, 2) + '\n';
if (existsSync(pubPath) && !init) {
  const existing = JSON.parse(readFileSync(pubPath, 'utf8'));
  if (existing.x !== pubJwk.x || existing.y !== pubJwk.y) {
    console.error('错误: 私钥与现有 signing-public-key.json 不匹配，已终止，未覆盖公钥。');
    console.error('这通常意味着私钥被换过；确认轮换请用 --init 并同步所有薄壳公钥。');
    process.exit(1);
  }
}
writeFileSync(pubPath, pubJson);
const fp = createHash('sha256').update(createPublicKey(priv).export({ type: 'spki', format: 'der' })).digest('hex');

const expectFp = (process.argv.find((a) => a.startsWith('--expect-fingerprint=')) || '').split('=')[1];
if (expectFp && !fp.startsWith(expectFp)) {
  console.error(`错误: 公钥指纹 ${fp} 与期望 ${expectFp} 不符，已终止。`);
  process.exit(1);
}
const bundle = readFileSync(join(here, 'dist/bundle.js'));
const version = Number(bundle.toString('utf8').match(/bundle v(\d+)/)[1]);
const now = new Date();
const manifest = {
  version,
  bundle_sha256: createHash('sha256').update(bundle).digest('hex'),
  bundle_url: `${(process.env.UI_BUNDLE_BASE_URL || 'https://chat.example.com').replace(/\/$/, '')}/ui/bundle.js?v=${version}`,
  issued_at: now.toISOString(),
  expires_at: new Date(now.getTime() + days * 864e5).toISOString(),
};
const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
// dsaEncoding ieee-p1363 = WebCrypto 原生格式（r‖s）
const sig = sign('sha256', manifestBytes, { key: priv, dsaEncoding: 'ieee-p1363' });
if (!verify('sha256', manifestBytes, { key: createPublicKey(priv), dsaEncoding: 'ieee-p1363' }, sig)) {
  throw new Error('自验签失败，拒绝输出');
}
writeFileSync(join(here, 'dist/manifest.json'), manifestBytes);
writeFileSync(join(here, 'dist/manifest.sig'), sig.toString('base64') + '\n');
console.log(`已签名 manifest v${version}（有效期 ${days} 天，至 ${manifest.expires_at}）`);
console.log(`bundle ${statSync(join(here, 'dist/bundle.js')).size} bytes sha256=${manifest.bundle_sha256}`);
console.log(`公钥指纹 SHA256(SPKI DER)=${fp}`);
