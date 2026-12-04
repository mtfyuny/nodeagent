import { createHash, X509Certificate } from 'node:crypto';

/**
 * 网络访问控制与证书指纹（v21 第一批加固）。
 *
 * 背景：这两个能力必须**两端用同一套算法**，否则控制端钉的指纹与被控端算的对不上、
 * 或白名单在 IPv4/IPv6 表示上出现分歧 → 所以放在 protocol 包里共享。
 */

/** 归一化 IP：去掉 IPv6 的 zone 后缀，并把 IPv4-mapped（::ffff:a.b.c.d）转成 4 字节。 */
function parseIp(ip: string): Uint8Array | null {
  let s = ip.trim();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone); // fe80::1%en0
  if (!s) return null;
  // Node 在 IPv6 监听上会把 IPv4 客户端报成 ::ffff:1.2.3.4
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (mapped) s = mapped[1] as string;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    const parts = s.split('.').map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
    return Uint8Array.from(parts);
  }
  if (!s.includes(':')) return null;
  // 完整展开 IPv6（:: 展开为全 0，末组按十六进制解析）
  const halves = s.split('::');
  const head = halves[0] ?? '';
  const tail = halves[1];
  const headParts = head.length > 0 ? head.split(':') : [];
  const tailParts = tail === undefined || tail.length === 0 ? [] : tail.split(':');
  const fill = 8 - headParts.length - tailParts.length;
  if (fill < 0) return null;
  const groups = [
    ...headParts,
    ...Array.from({ length: fill }, () => '0'),
    ...tailParts,
  ];
  if (groups.length !== 8) return null;
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const g = groups[i] as string;
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = Number.parseInt(g, 16);
    out[i * 2] = (n >> 8) & 0xff;
    out[i * 2 + 1] = n & 0xff;
  }
  return out;
}

function parseCidr(spec: string): { bytes: Uint8Array; bits: number } | null {
  const [addr, lenRaw] = spec.trim().split('/');
  const bytes = parseIp(addr ?? '');
  if (!bytes) return null;
  const max = bytes.length * 8;
  const bits = lenRaw === undefined ? max : Number.parseInt(lenRaw, 10);
  if (Number.isNaN(bits) || bits < 0 || bits > max) return null;
  return { bytes, bits };
}

/**
 * 判断来源 IP 是否在允许列表内。
 *
 * 语义：
 * - 列表**为空或未配置** → 放行全部（保持向后兼容；但 agent 会打印醒目告警，
 *   并在 system.info / CLI 里提示「未设白名单」）。
 * - 支持三种写法混用：CIDR（`192.168.0.0/16`）、单个 IP（`10.1.2.3`）、
 *   以及 `*` 表示全放行。
 *
 * 注意：比对是**按前缀比特**而不是字符串相等 —— 否则 `::ffff:192.168.0.5`
 * 与 `192.168.0.5` 会判不相等（前者是 IPv6-mapped，后者是 IPv4）。
 */
export function ipInAllowlist(remoteIp: string, list?: string[]): boolean {
  if (!list || list.length === 0) return true;
  if (list.some((x) => x.trim() === '*')) return true;
  const ip = parseIp(remoteIp);
  if (!ip) return false; // 解析不了来源地址 → 保守拒绝（配了白名单时）
  for (const spec of list) {
    const cidr = parseCidr(spec);
    if (!cidr) continue;
    if (cidr.bytes.length !== ip.length) continue; // v4 规则不匹配 v6 地址（除非显式写 ::/0）
    let ok = true;
    for (let i = 0; i < cidr.bytes.length; i += 1) {
      const remain = cidr.bits - i * 8;
      if (remain <= 0) break;
      const take = remain >= 8 ? 8 : remain;
      const mask = take === 8 ? 0xff : (0xff << (8 - take)) & 0xff;
      if (((cidr.bytes[i] as number) & mask) !== ((ip[i] as number) & mask)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * 计算 TLS 证书指纹：**sha256(DER) 的十六进制**（小写，64 位）。
 *
 * 为什么是 DER 而不是 PEM 文件的字节：PEM 里有多余的头尾/换行，两边算出来必然不同。
 * DER 是证书的规范二进制编码 —— Windows 的 `X509Certificate2.RawData` 也是它，
 * 所以 install.ps1 能用 .NET 算出完全相同的值（供带外核对）。
 */
export function certFingerprint(derOrPem: Uint8Array | string): string {
  const der =
    typeof derOrPem === 'string' ? new Uint8Array(new X509Certificate(derOrPem).raw) : derOrPem;
  return createHash('sha256').update(der).digest('hex');
}

/** 格式化便于人读/口述：前 16 位 + 后 8 位（带冒号分组）。 */
export function shortFingerprint(fp: string): string {
  const head = fp.slice(0, 16).toUpperCase();
  const tail = fp.slice(-8).toUpperCase();
  return `${head}:${tail.match(/.{1,4}/g)?.join(':')}`;
}

/**
 * 单条 WebSocket 消息的字节上限（被控端与 Hub 共用，两端必须一致）。
 *
 * ⚠️ 为什么必须有：ws 库的 `maxPayload` 默认是 **100MB**，而**未认证**连接就能发单帧消息。
 *    实测（ws 8.23.1）：不设时一条 2MB 未认证消息直接被接收、heap 涨 2.2MB；
 *    以被控端默认 `max_connections=8` 计，峰值可达 800MB —— 未认证即可放大成 DoS。
 *
 * 取 64MB 的依据（⚠️ 不能再小）：必须是**所有合法响应都能通过**的上界，否则会静默误杀功能。
 *    逐条核对（实测 + 源码）：
 *    - `fs.read` 的 `max_bytes` 上限是 8388608（files.ts manifest 与 MCP 工具描述都明确
 *      承诺「最大 8MB」），base64 编码后约 10.67MB；
 *    - `system.shell.exec` 的 stdout + stderr 各 10MB，合计约 20MB；
 *    - `screen.capture` 在 Windows 上的 base64 设计上界是 40MB（MAX_CAPTURE_BYTES，
 *      超限主动抛错，故 40MB 是设计内合法最大值）。
 *    64MB = 40MB 上界 + 1.6 倍余量，覆盖以上全部路径。POSIX 截屏路径无显式上限
 *    （region 限 32M 像素），极端 8K 高熵图可能超过 —— 那是既有缺陷（该路径缺 40MB 对齐），
 *    不在本次最小改动范围。
 *
 * ⚠️ 前车之鉴：最初取 8MB（只按 fs.write 的 512KB 分块估算），实测 Hub 收到 10.67MB 的
 *    fs.read 合法响应直接 1009 关闭 —— 安全改动绝不能静默砍掉合法功能。
 *
 * ⚠️ 配套要求：超限时 ws 会在 socket 上触发 `error`（`WS_ERR_UNSUPPORTED_MESSAGE_LENGTH`）
 *    并以 1009 关闭。承载连接的 ws 上**必须**有 `error` 监听，否则未捕获异常会崩掉进程 ——
 *    也就是说「只设 maxPayload 不补 error 监听」比不设更危险。
 */
export const MAX_WS_PAYLOAD_BYTES = 64 * 1024 * 1024;
