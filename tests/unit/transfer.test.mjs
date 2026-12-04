import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  generateTransferCode,
  pickRelay,
  buildCrocArgs,
  sha256File,
} from '../../apps/agent/dist/capabilities/transfer.js';

/**
 * croc 旁路数据面单测（v20）。
 * 只测纯函数与可注入故障的路径，不起真实 croc 进程（真机由 e2e 覆盖）。
 */

test('generateTransferCode：48 位十六进制、每次不同', async () => {
  const a = generateTransferCode();
  const b = generateTransferCode();
  assert.match(a, /^[0-9a-f]{48}$/);
  assert.notEqual(a, b, '两次生成必须不同（强随机，非短码）');
  assert.ok(a.length >= 24, '码长须 >= manifest 的 minLength=16');
});

test('pickRelay：显式指定优先，否则固定取列表第一项', () => {
  const relays = ['relay-a:9009', 'relay-b:9009'];
  assert.equal(pickRelay(relays), 'relay-a:9009', '不指定时固定取第一项（防重连地址漂移）');
  assert.equal(pickRelay(relays, 'relay-b:9009'), 'relay-b:9009');
  assert.equal(pickRelay(relays, ''), 'relay-a:9009', '空串等同未指定');
});

test('pickRelay：未配置且未指定 → 抛错（不静默走公共 relay）', () => {
  assert.throws(
    () => pickRelay(undefined),
    (e) => e?.name === 'E_PARAM_INVALID',
    '缺 relay 必须报错，绝不能回落到 croc 公共中继',
  );
  assert.throws(() => pickRelay([]), /未配置 croc relay/);
  assert.doesNotThrow(() => pickRelay(['x:9009']));
});

test('buildCrocArgs：code 绝不进 argv（v11.6.8 安全模式 + 防进程列表泄露）', () => {
  const code = 'a'.repeat(48);
  const send = buildCrocArgs({ role: 'send', relay: 'r:9009', transport: 'relay', path: '/data/big.bin' });
  const recv = buildCrocArgs({ role: 'recv', relay: 'r:9009', transport: 'derp', outDir: '/inbox' });
  assert.equal(send.includes(code), false, 'send 参数不得含 code');
  assert.equal(recv.includes(code), false, 'recv 参数不得含 code');
  assert.equal(send.join(' ').includes('CROC_SECRET'), false, 'code 只能走环境变量');
});

test('buildCrocArgs：--transport 是 send 子命令参数，接收端不得携带（真机取证守卫）', () => {
  const send = buildCrocArgs({ role: 'send', relay: 'r:9009', transport: 'derp', path: '/data/big.bin' });
  const recv = buildCrocArgs({ role: 'recv', relay: 'r:9009', transport: 'relay', outDir: '/inbox' });
  assert.ok(send.includes('--transport') && send.includes('derp'));
  // 真机 v11.6.8：--transport 只在 `croc send` 下定义，放全局会报
  // `flag provided but not defined: -transport`；接收端更不能带。
  assert.ok(send.indexOf('--transport') > send.indexOf('send'), '--transport 须在 send 子命令之后');
  assert.equal(send.at(-1), '/data/big.bin');
  assert.ok(recv.includes('--out') && recv.includes('/inbox'));
  assert.equal(recv.includes('--transport'), false, '接收端带 --transport 会被 croc 拒绝（真机实测）');
  assert.equal(recv.includes('send'), false, 'recv 不得带 send 子命令');
});

test('buildCrocArgs：不含 auto（PoC 证明大文件 auto 会静默降级到 relay）', () => {
  const all = [
    ...buildCrocArgs({ role: 'send', relay: 'r', transport: 'relay', path: 'p' }),
    ...buildCrocArgs({ role: 'recv', relay: 'r', transport: 'derp', outDir: 'o' }),
  ];
  assert.equal(all.includes('auto'), false);
});

test('sha256File：与已知摘要一致（Node crypto 基线）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'na-transfer-'));
  const f = join(dir, 'a.bin');
  writeFileSync(f, 'hello nodeagent transfer');
  // 期望值由 Node 自身基线算出，防止实现里漏 update 最后一块
  const { createHash } = await import('node:crypto');
  const expected = createHash('sha256').update('hello nodeagent transfer').digest('hex');
  assert.equal(await sha256File(f), expected);
});

test('sha256File：空文件也有稳定摘要（e3b0c442…）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'na-transfer-'));
  const f = join(dir, 'empty.bin');
  writeFileSync(f, '');
  assert.equal(await sha256File(f), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});
