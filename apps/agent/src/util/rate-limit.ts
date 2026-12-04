/**
 * 按调用方的滑动窗口限速器（每分钟）。
 *
 * ## 为什么从 server.ts 抽出来（A-P0-2，2026-10-25）
 * 原实现有两处缺陷，且逻辑埋在 `createAgentCore` 闭包里无法单测：
 *
 * 1. **桶 key 用错值**：原 `allowByRate(clientId, limit, String(limit))` 第三参
 *    （bucket）传的是**限速值本身**。于是「screen.capture ≤ 5/min」与
 *    「app.install ≤ 5/min」两条同值规则共用 `clientId|5` 一个桶：
 *    截图 5 次后装软件也被限速（误伤），且两者总量仍按 5/min（漏过）。
 *    正确口径：key = `${身份}:${能力名}`。
 * 2. **桶只增不删**：`rateBuckets` Map 无任何清扫，key 永久留存。而 psk 模式下
 *    `client_id` 由客户端**自报**（配置级约束）→ 外部可枚举任意 client_id 造键
 *    → 长期运行内存无界增长。现在：每次允许判定顺手删过期键 + 容量上限淘汰最旧。
 *
 * ## 语义
 * - 窗口 60s 滑动：只数「最近 60 秒内」的调用；
 * - `limitPerMin` 为空/≤0 表示不限速（直接放行，**不建桶** —— 与旧行为一致）；
 * - 身份用「认证身份 ?? 远端地址」：psk 自报 client_id 不可信，但限速键仍以它为纲
 *   （配了限速就说明该 client_id 已在 ACL 里登记），无身份的调用方退化按远端地址。
 */

/** 桶容量上限：超出淘汰最旧（Map 保持插入顺序，首键即最旧）。 */
const DEFAULT_MAX_KEYS = 10_000;

const WINDOW_MS = 60_000;

export interface RateLimiter {
  /**
   * 请求一次调用配额。
   *
   * @param identity  调用方身份（认证身份 ?? 远端地址）
   * @param limitPerMin 每分钟上限；空/≤0 = 不限速
   * @param bucket    桶名（能力名）—— 不同能力各占一桶，互不挤占
   */
  allow(identity: string, limitPerMin: number | undefined, bucket: string): boolean;
  /** 当前桶数（供测试与观测）。 */
  size(): number;
}

export interface RateLimiterOptions {
  /** 桶容量上限（超出淘汰最旧）。默认 10_000。 */
  maxKeys?: number;
  /** 时钟注入（单测用假时钟推进 60s 窗口，不必真等）。 */
  now?: () => number;
}

export function createRateLimiter(opts: RateLimiterOptions = {}): RateLimiter {
  const maxKeys = opts.maxKeys ?? DEFAULT_MAX_KEYS;
  const now = opts.now ?? Date.now;
  const buckets = new Map<string, number[]>();

  /**
   * 所有桶「最后活跃时间」的**保守下界**（只做快速否定，不是真源）。
   *
   * ⚠️ 为什么需要（性能，2026-12-04 实测）：原实现每次 `allow()` 都 `for (const [k, times] of buckets)`
   *    全量遍历做清扫。桶数 10 → 2.2µs/次，桶数 9000 → **43.2µs/次（慢 20 倍）**；
   *    而桶数可被外部推高（psk 模式 client_id 自报，容量上限 10000）→ 未认证即可放大成 CPU DoS。
   *
   * 判据：`t - oldestActiveAt < WINDOW_MS` 说明**连最旧的桶都还没过期** → 本次零遍历直接跳过清扫。
   * 这是**零漏判**的否定式判断 —— oldestActiveAt 只被「重算」和「取更小值」更新，
   * 永远不会大于真实最小值，故「它都没过期 ⇒ 没有桶过期」恒成立。宁可多扫一次，绝不漏扫。
   *
   * 与 audit.ts 的轮转计数短路同一套思路：**计数/下界只做否定，大小真源仍靠实际检查**。
   * 语义与改前逐字节一致：过期的桶仍会在第一次判定时被清掉（既有测试 A-P0-2③ 钉住这点）。
   */
  let oldestActiveAt = Number.POSITIVE_INFINITY;

  return {
    allow(identity: string, limitPerMin: number | undefined, bucket: string): boolean {
      if (!limitPerMin || limitPerMin <= 0) return true;
      const key = `${identity}|${bucket}`;
      const t = now();

      // 清扫①（快路径）：最旧的桶都还在窗口内 → 不可能有过期键，零遍历。
      if (t - oldestActiveAt >= WINDOW_MS) {
        for (const [k, times] of buckets) {
          if (times.length === 0 || t - times[times.length - 1]! >= WINDOW_MS) buckets.delete(k);
        }
        // 清扫后重算精确下界（此后只靠新桶/淘汰继续压低下界）
        oldestActiveAt = Number.POSITIVE_INFINITY;
        for (const times of buckets.values()) {
          const last = times[times.length - 1];
          if (last !== undefined && last < oldestActiveAt) oldestActiveAt = last;
        }
      }
      // 清扫②：容量上限，超出淘汰最旧（插入序 = 时间序，首键最旧）
      while (buckets.size >= maxKeys) {
        const oldest = buckets.keys().next();
        if (oldest.done) break;
        buckets.delete(oldest.value);
      }

      const isNewBucket = !buckets.has(key);
      const recent = (buckets.get(key) ?? []).filter((ts) => t - ts < WINDOW_MS);
      if (recent.length >= limitPerMin) {
        buckets.set(key, recent);
        return false;
      }
      recent.push(t);
      buckets.set(key, recent);
      // 新桶才可能把下界压低；已存在的桶活跃只会让真实值变大，故此处不更新（保守下界）
      if (isNewBucket || t < oldestActiveAt) oldestActiveAt = Math.min(oldestActiveAt, t);
      return true;
    },
    size(): number {
      return buckets.size;
    },
  };
}
