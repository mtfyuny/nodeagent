/**
 * 限速器守卫（`apps/agent/src/util/rate-limit.ts`，A-P0-2，2026-10-25）。
 *
 * ⚠️ 背景：原实现 `allowByRate(clientId, limit, String(limit))` 把**限速值**当桶名。
 *    ACL 支持按能力限速（`rateLimitFor`，精确 > glob > 全局），当某 client 配了
 *    「screen.capture ≤ 5/min、app.install ≤ 5/min」两条同值规则时，两者 key 都是
 *    `clientId|5` → 共用一个桶：截图 5 次后装软件也被限速（误伤），且两者总量
 *    仍按 5/min（漏过）。
 *    同时 `rateBuckets` 只增不删 + psk 模式 client_id 自报 → 外部可枚举任意
 *    client_id 造键 → 长期运行内存无界增长。
 *
 * 本文件钉死四条（均可用故障注入打红）：
 *   ① 桶名是**能力名**：同限速值的不同能力互不挤占；
 *   ② 身份进 key：不同调用方互不挤占；
 *   ③ 过期键被清扫（假时钟推进 61s，桶数归零、重新放行）；
 *   ④ 容量上限：自报 client_id 枚举造键 → 桶数有界。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from '../../apps/agent/dist/util/rate-limit.js';

test('A-P0-2①：桶名是能力名 —— 同限速值的不同能力互不挤占', () => {
  const rl = createRateLimiter();
  // 同一 client、同一限速值、两个能力
  assert.equal(rl.allow('c1', 2, 'screen.capture'), true);
  assert.equal(rl.allow('c1', 2, 'screen.capture'), true);
  assert.equal(rl.allow('c1', 2, 'screen.capture'), false, '第 3 次截图应被限');
  // 关键：app.install 不受截图影响（旧实现此处共桶 → 误伤）
  assert.equal(rl.allow('c1', 2, 'app.install'), true, '同限速值的另一能力不得被挤占');
  assert.equal(rl.allow('c1', 2, 'app.install'), true);
  assert.equal(rl.allow('c1', 2, 'app.install'), false, 'app.install 自己也按 2/min 限');
  // 两个能力各占一桶
  assert.equal(rl.size(), 2);
});

test('A-P0-2②：身份进 key —— 不同调用方互不挤占', () => {
  const rl = createRateLimiter();
  assert.equal(rl.allow('c1', 1, 'screen.capture'), true);
  assert.equal(rl.allow('c1', 1, 'screen.capture'), false);
  assert.equal(rl.allow('c2', 1, 'screen.capture'), true, '另一调用方有独立配额');
  assert.equal(rl.size(), 2);
});

test('A-P0-2③：不限速时不建桶（与旧行为一致：直接放行）', () => {
  const rl = createRateLimiter();
  for (let i = 0; i < 100; i += 1) assert.equal(rl.allow('c1', undefined, 'screen.capture'), true);
  assert.equal(rl.allow('c1', 0, 'screen.capture'), true, 'limit=0 同样视为不限速');
  assert.equal(rl.allow('c1', -1, 'screen.capture'), true);
  assert.equal(rl.size(), 0, '不限速的调用不得留下桶');
});

/**
 * 差分测试：把「每次无条件全量清扫」的朴素实现当语义基准（= 改前实现），
 * 随机推进时间逐轮比对桶数与放行结果。
 *
 * ⚠️ 为什么必须测：新增的 O(1) 快速否定只允许「多扫」，绝不允许「漏扫」。
 *    漏扫会让过期桶长期留存 → size 变大、容量上限被无效键占用。这里直接钉死
 *    「任何时刻桶数都与朴素实现逐轮相等」。
 */
function createNaiveLimiter(opts = {}) {
  const maxKeys = opts.maxKeys ?? 10_000;
  const now = opts.now ?? Date.now;
  const buckets = new Map();
  return {
    allow(identity, limitPerMin, bucket) {
      if (!limitPerMin || limitPerMin <= 0) return true;
      const key = `${identity}|${bucket}`;
      const t = now();
      for (const [k, times] of buckets) {
        if (times.length === 0 || t - times[times.length - 1] >= WINDOW_MS) buckets.delete(k);
      }
      while (buckets.size >= maxKeys) {
        const oldest = buckets.keys().next();
        if (oldest.done) break;
        buckets.delete(oldest.value);
      }
      const recent = (buckets.get(key) ?? []).filter((ts) => t - ts < WINDOW_MS);
      if (recent.length >= limitPerMin) {
        buckets.set(key, recent);
        return false;
      }
      recent.push(t);
      buckets.set(key, recent);
      return true;
    },
    size() {
      return buckets.size;
    },
  };
}

const WINDOW_MS = 60_000;

test('快速否定不漏扫：与朴素全量清扫实现逐轮等价（差分测试，含时间跳跃/跨窗口/容量淘汰）', () => {
  // 固定种子的 LCG，避免随机用例抖动导致 CI 偶发红
  let seed = 20261204;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };

  let t = 1_000_000;
  const clock = () => t;
  const fast = createRateLimiter({ now: clock, maxKeys: 8 });
  const naive = createNaiveLimiter({ now: clock, maxKeys: 8 });

  for (let round = 0; round < 400; round += 1) {
    // 时间步长覆盖三种情形：小步（窗口内）、跨越窗口、远超窗口的跳跃
    const r = rand();
    t += r < 0.55 ? Math.floor(rand() * 3000) : r < 0.85 ? Math.floor(rand() * 70_000) : Math.floor(rand() * 400_000);

    const key = `c${Math.floor(rand() * 6)}`;
    const limit = 1 + Math.floor(rand() * 3);
    const fastOk = fast.allow(key, limit, 'cap');
    const naiveOk = naive.allow(key, limit, 'cap');

    assert.equal(fastOk, naiveOk, `第 ${round} 轮放行结果不一致（t=${t}, key=${key}, limit=${limit}）`);
    assert.equal(
      fast.size(),
      naive.size(),
      `第 ${round} 轮桶数不一致：快速实现 ${fast.size()} vs 朴素 ${naive.size()}（t=${t}）—— 漏扫或多扫`,
    );
  }
});

test('快速否定：最旧桶未过期时不得误删（同桶重复活跃不得让下界失真）', () => {
  let t = 1_000_000;
  const rl = createRateLimiter({ now: () => t });

  // A 桶在 t 建，随后在窗口内反复活跃（其 last 不断变大，但下界仍停在 t）
  assert.equal(rl.allow('a', 100, 'cap'), true);
  t += 40_000;
  assert.equal(rl.allow('a', 100, 'cap'), true);
  // B 桶在 40s 建
  assert.equal(rl.allow('b', 100, 'cap'), true);
  assert.equal(rl.size(), 2);

  // t=61s：A 的 last=40s（未过期）、B 的 last=40s（未过期）→ 一个都不许删
  t = 1_000_000 + 61_000;
  assert.equal(rl.allow('a', 100, 'cap'), true);
  assert.equal(rl.size(), 2, '两个桶都还在窗口内，不得被误删');
});

test('A-P0-2③：过期键被清扫（假时钟推进 61s → 桶清空且重新放行）', () => {
  let t = 1_000_000;
  const rl = createRateLimiter({ now: () => t });
  assert.equal(rl.allow('c1', 1, 'screen.capture'), true);
  assert.equal(rl.allow('c1', 1, 'screen.capture'), false, '窗口内第 2 次被限');
  assert.equal(rl.size(), 1);

  // 滑动窗口边界，与旧实现逐字节同语义：`now - t < 60_000` 才算窗口内。
  t += 60_000 - 1; // 59.999s：仍在窗口内，第 2 次被限
  assert.equal(rl.allow('c1', 1, 'screen.capture'), false, '59.999s 仍算窗口内');

  t += 1; // 恰好 60s：`60_000 < 60_000` 为 false → 旧时间戳出窗 → 重新放行
  assert.equal(rl.allow('c1', 1, 'screen.capture'), true, '恰好 60s 出窗（沿用旧实现边界）');
  assert.equal(rl.size(), 1, '自己的桶重建');
  // 再来一个不相关的旧桶，它应在下次 allow 时被顺手清掉
  rl.allow('c2', 1, 'other');
  t += 61_000;
  rl.allow('c3', 1, 'x');
  assert.equal(rl.size(), 1, `过期键必须被清扫（只增不删 = 内存无界增长），实际 ${rl.size()}`);
});

test('A-P0-2④：容量上限 —— 自报 client_id 枚举造键，桶数有界', () => {
  let t = 0;
  const rl = createRateLimiter({ maxKeys: 100, now: () => (t += 1) });
  for (let i = 0; i < 1000; i += 1) {
    rl.allow(`attacker-${i}`, 5, 'screen.capture');
  }
  assert.ok(rl.size() <= 100, `桶数必须被容量上限约束，实际 ${rl.size()}`);
  // 最早的键已被淘汰：它若再来，配额从零开始（可接受：枚举者本就拿不到稳定配额）
  assert.equal(rl.allow('attacker-0', 5, 'screen.capture'), true);
});

test('A-P0-2：限速值与桶名解耦的结构证据（同值多能力各占一桶）', () => {
  const rl = createRateLimiter();
  const caps = ['a.x', 'b.x', 'c.x', 'd.x'];
  for (const c of caps) rl.allow('c1', 3, c);
  assert.equal(rl.size(), caps.length, '每个能力一个桶（key 里没有限速值）');
});
