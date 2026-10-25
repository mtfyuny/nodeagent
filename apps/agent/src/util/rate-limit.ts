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

  return {
    allow(identity: string, limitPerMin: number | undefined, bucket: string): boolean {
      if (!limitPerMin || limitPerMin <= 0) return true;
      const key = `${identity}|${bucket}`;
      const t = now();

      // 清扫①：过期键直接删（只增不删 = 内存无界增长；自报 client_id 可枚举造键）
      for (const [k, times] of buckets) {
        if (times.length === 0 || t - times[times.length - 1]! >= WINDOW_MS) buckets.delete(k);
      }
      // 清扫②：容量上限，超出淘汰最旧（插入序 = 时间序，首键最旧）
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
    size(): number {
      return buckets.size;
    },
  };
}
