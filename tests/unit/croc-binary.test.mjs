import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  CROC_VERSION,
  CROC_ASSETS,
  assetFor,
  cacheName,
  sha256File,
  verifySha256,
} from '../../scripts/lib/croc-binary.mjs';

/**
 * croc 分发模块单测（2026-12-04）：只测纯函数 + 可注入故障的 sha 校验，
 * 不触发网络下载（下载链路由 pack 脚本 + 工作日志的实测覆盖）。
 */

test('版本钉死：v11.6.8，资产表覆盖 6 个目标平台', () => {
  assert.equal(CROC_VERSION, 'v11.6.8', '升级须显式改版本 + 同步 sha256 表');
  assert.equal(Object.keys(CROC_ASSETS).length, 6);
  for (const key of ['win32-x64', 'win32-arm64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) {
    assert.ok(CROC_ASSETS[key], `缺资产 ${key}`);
  }
});

test('资产 sha256 均为 64 位 hex（官方校验表，非占位符）', () => {
  for (const [key, a] of Object.entries(CROC_ASSETS)) {
    assert.match(a.sha256, /^[0-9a-f]{64}$/, `${key} sha256 格式非法`);
    assert.ok(a.file.includes(CROC_VERSION), `${key} 资产名未含钉死版本`);
    assert.ok(a.binary === 'croc' || a.binary === 'croc.exe');
  }
});

test('assetFor：正确映射 + 不支持组合抛错（不静默跳过）', () => {
  assert.equal(assetFor('win32', 'x64').binary, 'croc.exe');
  assert.equal(assetFor('darwin', 'arm64').binary, 'croc');
  assert.throws(() => assetFor('freebsd', 'x64'), /不支持的 croc 分发目标/);
});

test('cacheName：含版本+平台+arch 全维度（防串包）', () => {
  const a = cacheName('win32', 'x64');
  const b = cacheName('win32', 'arm64');
  const c = cacheName('darwin', 'arm64');
  assert.match(a, /v11\.6\.8-win32-x64/);
  assert.notEqual(a, b, '架构不同缓存名必须不同（node 运行时踩过串包坑）');
  assert.notEqual(b, c, '平台不同缓存名必须不同');
});

test('sha256File + verifySha256：一致时通过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'croc-sha-ok-'));
  const f = join(dir, 'x.bin');
  writeFileSync(f, Buffer.from('croc-verify-ok'));
  const expected = createHash('sha256').update('croc-verify-ok').digest('hex');
  assert.equal(await sha256File(f), expected);
  assert.equal(await verifySha256(f, expected), expected);
});

test('verifySha256：篡改内容被拒（注入故障实测会红）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'croc-sha-bad-'));
  const f = join(dir, 'x.bin');
  writeFileSync(f, Buffer.from('original'));
  const expected = createHash('sha256').update('original').digest('hex');
  // 篡改一字节
  const buf = readFileSync(f);
  buf[0] = buf[0] ^ 0xff;
  writeFileSync(f, buf);
  await assert.rejects(
    () => verifySha256(f, expected),
    /sha256 校验失败/,
    '篡改必须被拒——不过不落盘是下载链路底线',
  );
});
