#!/usr/bin/env node
// 本地验签（模拟薄壳）：验 manifest.sig + bundle 哈希 + 过期，并做篡改拒绝测试
// 用法: node verify.mjs [dist目录]   默认 ./dist
import { readFileSync } from 'node:fs';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = process.argv[2] || join(here, 'dist');
const pub = createPublicKey({ key: JSON.parse(readFileSync(join(here, 'signing-public-key.json'), 'utf8')), format: 'jwk' });
const manifestBytes = readFileSync(join(dist, 'manifest.json'));
const sig = Buffer.from(readFileSync(join(dist, 'manifest.sig'), 'utf8').trim(), 'base64');
const bundle = readFileSync(join(dist, 'bundle.js'));

function check(mBytes, s, b, label) {
  const sigOk = verify('sha256', mBytes, { key: pub, dsaEncoding: 'ieee-p1363' }, s);
  let hashOk = false, expOk = false, version = null;
  try {
    const m = JSON.parse(mBytes.toString('utf8'));
    version = m.version;
    hashOk = createHash('sha256').update(b).digest('hex') === m.bundle_sha256;
    expOk = Date.parse(m.expires_at) > Date.now();
  } catch {}
  const ok = sigOk && hashOk && expOk;
  console.log(`${label}: 验签=${sigOk} 哈希=${hashOk} 未过期=${expOk} version=${version} => ${ok ? '通过' : '拒绝'}`);
  return ok;
}

const normal = check(manifestBytes, sig, bundle, '正常文件');
const tamperedManifest = Buffer.from(manifestBytes); tamperedManifest[20] ^= 1;
const tamper1 = check(tamperedManifest, sig, bundle, '篡改 manifest 一字节');
const tamperedBundle = Buffer.from(bundle); tamperedBundle[100] ^= 1;
const tamper2 = check(manifestBytes, sig, tamperedBundle, '篡改 bundle 一字节');
const tamperedSig = Buffer.from(sig); tamperedSig[0] ^= 1;
const tamper3 = check(manifestBytes, tamperedSig, bundle, '篡改签名一字节');

if (normal && !tamper1 && !tamper2 && !tamper3) console.log('验签测试全部符合预期 ✅');
else { console.error('验签测试不符合预期 ❌'); process.exit(1); }
