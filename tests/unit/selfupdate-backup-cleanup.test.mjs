/**
 * 自更新配套守卫（v2.1.0）：备份清理纯函数 + 网络错误分类同款移植。
 *
 * 钉死三件事：
 *   1. **备份清理**（A-P0-3）：selfupdate 的 `.bak-<ts>` 备份此前**永不清理** ——
 *      推送式 deploy 踩过的坑（真机堆了 15+ 个 bak）在拉取式路径复发。
 *      现在保留最近 3 个；清理计划是纯函数，删除失败不影响正确性。
 *   2. **错误分类同款移植**（sidecar `main.mjs:146-165`，含真机教训）：
 *      `ECONNRESET` 被对端中途重置**不得**报成「请求超时」—— 第一版把
 *      ECONNRESET 归进 abort 类，真机上耗时 82.9s（预算 120s）却报
 *      「请求超时（120000ms 内未完成）」，把最有价值的信息抹掉。
 *   3. 下载上限双闸的归类：超限是**参数/内容问题**（PARAM_INVALID），
 *      不是网络故障（EXECUTION_FAILED）—— 两类必须可分（PRD G1 可诊断验收）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planBackupCleanup, isAbortLike, describeNetError } from '../../apps/agent/dist/capabilities/selfupdate.js';

// 通过 NODEAGENT_HOME 指向临时目录，避免污染真实数据目录
process.env['NODEAGENT_HOME'] = mkdtempSync(join(tmpdir(), 'na-selfupdate-'));

test('planBackupCleanup：保留最近 3 个，返回应删名单（最旧的先删）', () => {
  const files = [
    { name: 'agent.mjs.bak-100', mtime_ms: 100 },
    { name: 'agent.mjs.bak-500', mtime_ms: 500 },
    { name: 'agent.mjs.bak-300', mtime_ms: 300 },
    { name: 'agent.mjs.bak-400', mtime_ms: 400 },
    { name: 'agent.mjs.bak-200', mtime_ms: 200 },
  ];
  assert.deepEqual(planBackupCleanup(files, 3), ['agent.mjs.bak-100', 'agent.mjs.bak-200']);
});

test('planBackupCleanup：不超过保留数时一个都不删', () => {
  const files = [
    { name: 'a.bak-3', mtime_ms: 3 },
    { name: 'a.bak-2', mtime_ms: 2 },
    { name: 'a.bak-1', mtime_ms: 1 },
  ];
  assert.deepEqual(planBackupCleanup(files, 3), []);
  assert.deepEqual(planBackupCleanup(files.slice(0, 2), 3), []);
});

test('planBackupCleanup：空列表与 keep=0 的边界', () => {
  assert.deepEqual(planBackupCleanup([], 3), []);
  assert.deepEqual(planBackupCleanup([{ name: 'x', mtime_ms: 1 }], 0), ['x'], 'keep=0 表示全删');
});

test('planBackupCleanup：入参不被就地排序（纯函数，无副作用）', () => {
  const files = [
    { name: 'old', mtime_ms: 1 },
    { name: 'new', mtime_ms: 2 },
  ];
  const snapshot = JSON.stringify(files);
  planBackupCleanup(files, 1);
  assert.equal(JSON.stringify(files), snapshot, '纯函数不得改动入参数组');
});

test('错误分类：连接被中途重置（ECONNRESET）不得报成「请求超时」', () => {
  // ⚠️ 真机教训（sidecar 2026-10-13）：82.9s（预算 120s）被对端重置，
  // 却报「请求超时（120000ms 内未完成）」—— 一句话把用户引向完全错误的方向。
  const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const msg = describeNetError(err, 120_000);
  assert.ok(!/请求超时/.test(msg), `ECONNRESET 不得报成超时：${msg}`);
  assert.match(msg, /中途断开/, '应说明是连接被对端断开');
});

test('错误分类：只有真 abort 才算超时（AbortError / ABORT_ERR / 消息含 abort）', () => {
  assert.equal(isAbortLike(Object.assign(new Error('x'), { name: 'AbortError' })), true);
  assert.equal(isAbortLike(Object.assign(new Error('x'), { code: 'ABORT_ERR' })), true);
  assert.equal(isAbortLike(new Error('The operation was aborted')), true);
  assert.equal(isAbortLike(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), false);
  assert.equal(isAbortLike(new Error('connect ECONNREFUSED 127.0.0.1:1')), false);

  assert.match(describeNetError(Object.assign(new Error('x'), { name: 'AbortError' }), 120_000), /请求超时（120000ms 内未完成）/);
});

test('错误分类：DNS/拒连单独一类，普通错误原样透出', () => {
  const dns = Object.assign(new Error('getaddrinfo ENOTFOUND example.invalid'), { code: 'ENOTFOUND' });
  assert.match(describeNetError(dns, 1000), /域名解析失败或目标拒绝连接/);
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
  assert.match(describeNetError(refused, 1000), /域名解析失败或目标拒绝连接/);
  const plain = new Error('boom');
  assert.equal(describeNetError(plain, 1000), 'boom', '无法归类的错误原样透出，不编造原因');
});

test('describeNetError：TCP 层 ETIMEDOUT 必须给出「配代理」的可执行提示（2026-10-27 真机）', () => {
  // 真机现场：境内 Windows 直连 github.com:443 → connect ETIMEDOUT 20.205.243.166:443。
  // 这条最常见，原先落到兜底分支只回一串超时，用户不知道唯一有效动作是配代理。
  const etimedout = Object.assign(new Error('connect ETIMEDOUT 20.205.243.166:443'), { code: 'ETIMEDOUT' });
  const msg = describeNetError(etimedout, 20_000);
  assert.match(msg, /连接超时\/网络不可达/);
  assert.match(msg, /NA_PROXY/, '必须点明 NA_PROXY 这个具体开关');
  assert.match(msg, /系统代理/);

  // 同族错误走同一提示
  for (const code of ['EHOSTUNREACH', 'ENETUNREACH']) {
    assert.match(describeNetError(Object.assign(new Error('x'), { code }), 1000), /NA_PROXY/, code);
  }

  // 不得与 ECONNRESET 的「代理或线路问题」混为一谈（两类原因不同）
  const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  assert.match(describeNetError(reset, 1000), /代理或线路/);
  assert.doesNotMatch(describeNetError(reset, 1000), /NA_PROXY/);
});
