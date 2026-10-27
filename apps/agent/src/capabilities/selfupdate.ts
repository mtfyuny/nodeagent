import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { CapabilityError, ErrorCodes } from '@nodeagent/protocol';
import { IS_WINDOWS } from '../util/exec.js';
import { agentDir } from '../config.js';
import { audit } from '../audit.js';
import { agentRestart } from './system.js';
import { httpGet, resolveProxy } from '../net/index.js';

type Args = Record<string, unknown>;

/**
 * 拉取式自更新（v19）：被控端**自己**从 URL 下载新版本并替换自身。
 *
 * ## 与 `nodeagent deploy`（推送式）的分工
 * - 推送式：控制端与被控端可达 → 逐块上传（简单、无需被控端能上网）
 * - 拉取式（本能力）：两者不可达，但被控端能上网 → 从 GitHub Release / 自建镜像拉取
 *   典型场景：被控端在老家、控制端在出差地；或跨网段/穿 NAT 失败。
 *
 * ## 安全（必须严格遵守，否则等于开放远程代码执行）
 * 1. **哈希必须钉死**：`sha256` 必填，且**逐字节校验下载内容**后才替换。
 *    没有它，GitHub 账号被盗 / DNS 被污染 / 中间人 = 直接拿下被控端。
 * 2. 只接受 http/https；拒绝 file:// 等其它 scheme。
 * 3. 大小上限（默认 64MB，content-length 预检 + 流式中断双闸）+ 下载超时。
 * 4. **先备份再替换**（同目录备份；Windows 上就地覆写，不用 rename —— 真机踩过），
 *    失败可回滚；写后校验不一致自动回滚。
 * 5. `dry_run` 只下载校验、不动现有文件 —— 用于「先确认能不能更新」。
 * 6. 动作全程进审计（能力调用本身已记录 `invoke`，这里再加一条 `agent.update`）。
 *
 * ## 出网：经 `net/proxy`（v2.1.0，已批准的方案 A）
 * 历史立场（v19~v2.0.3）是「改用镜像地址，而不是在 agent 里塞代理隧道」——
 * 真机教训证明该立场不成立：境内无透明代理的机器上，**即使配好了代理**，
 * Node 内置 fetch 也不读代理环境变量、更读不到 Windows/macOS 系统代理，
 * 「自更新」必然失败（与控制台 sidecar 2026-10-13 的同一缺陷）。
 * 故 v2.1.0 起复用 sidecar 已验证的出网方案（`apps/console/sidecar/proxy.mjs`
 * 的 TS 移植，见 `net/proxy.ts`）：
 *   `NA_PROXY` → 目标协议环境变量 → 系统代理（reg query / scutil）；
 *   PAC / socks **明确报错不静默降级**；整个重定向链共享一个超时预算。
 */

const MAX_BYTES = 64 * 1024 * 1024;

/** 出网诊断信息（返回结构与 CapabilityError.data 共用，保证成功/失败口径一致）。 */
interface OutboundInfo {
  via: string;
  proxy: string | null;
  proxy_source: string | null;
  notes: string[];
}

/** 组一条可操作的失败线索：走了哪条路、代理从哪来、为什么不走代理。 */
function outboundHint(o: OutboundInfo, timeoutMs: number): Record<string, unknown> {
  return {
    via: o.via,
    proxy: o.proxy,
    proxy_source: o.proxy_source,
    timeout_ms: timeoutMs,
    notes: o.notes,
    hint: o.proxy
      ? '代理已生效但仍失败：请确认代理本身能访问更新源（浏览器里试同一个地址）'
      : '未使用代理。若本机需要代理才能访问更新源，请在系统里开启「系统代理」，或设置环境变量 NA_PROXY=http://127.0.0.1:<端口> 后重启被控端',
  };
}

/**
 * 是否为「主动中止」类错误 —— **只认真正的 abort**。
 *
 * ⚠️ 别把 `ECONNRESET` 之类也塞进来（sidecar 第一版就这么写的，真机上立刻现形）：
 * 那次耗时 82.9s、预算 120s，连接是被对端**中途重置**的，却被报成
 * 「请求超时（120000ms 内未完成）」—— 一句话把用户引到完全错误的方向上。
 * 此处按 sidecar `main.mjs:146-151` **同款移植**，不许重新发明。
 */
export function isAbortLike(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name ?? '';
  const code = (err as { code?: string } | null)?.code ?? '';
  const msg = String((err as { message?: unknown } | null)?.message ?? '');
  return name === 'AbortError' || code === 'ABORT_ERR' || /\babort(ed)?\b/i.test(msg);
}

/**
 * 把底层网络错误翻译成「用户能据以行动」的一句话。
 *
 * 按 sidecar `main.mjs:154-165` **同款移植**（含真机教训：ECONNRESET 不是超时）。
 */
export function describeNetError(err: unknown, timeoutMs: number): string {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string } | null)?.code ?? '';
  if (isAbortLike(err)) return `请求超时（${timeoutMs}ms 内未完成）`;
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return `${msg}（连接被对端中途断开；若走了代理，多半是代理或线路的问题）`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ECONNREFUSED') {
    return `${msg}（域名解析失败或目标拒绝连接；若配了代理，请核对代理地址与端口）`;
  }
  // 2026-10-27 真机补：境内直连 GitHub 的**最常见**失败形态就是 TCP 层 ETIMEDOUT
  // （不是我们自己的 timeoutMs，也不是 ECONNRESET）。原先它落到下面兜底分支，
  // 用户只看到一串 IP:443 超时，不知道该干什么 —— 而这时唯一有效的动作就是配代理。
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return `${msg}（连接超时/网络不可达；若目标在境外或需要代理，请设置 NA_PROXY=<代理地址> 或配置系统代理后重试）`;
  }
  return msg;
}

/** 决议代理；任何异常都退化成「直连」—— 探测本身绝不该成为新的失败点。 */
async function resolveProxySafe(targetUrl: string): Promise<{ proxy: URL | null; info: OutboundInfo }> {
  try {
    const r = await resolveProxy({ targetUrl });
    return {
      proxy: r.proxy,
      info: {
        via: r.proxy ? `经代理 ${r.proxy.href}` : '直连',
        proxy: r.proxy ? r.proxy.href : null,
        proxy_source: r.source,
        notes: r.notes,
      },
    };
  } catch (err) {
    return {
      proxy: null,
      info: {
        via: '直连',
        proxy: null,
        proxy_source: null,
        notes: [`代理探测异常（${err instanceof Error ? err.message : String(err)}），按直连处理`],
      },
    };
  }
}

/**
 * 下载到内存（带大小上限与超时；经代理出网）。
 *
 * 超时语义：`timeoutMs` 是**整条重定向链的总预算**（与 sidecar 一致：链共享一个
 * AbortController，防 5 跳 × 30s 穿过 RPC 超时）。
 *
 * @returns 下载内容 + 出网诊断（成功/失败都带，保证「代理没配 / 哈希不符 / 超时」三类可分）
 */
async function download(
  url: string,
  timeoutMs: number,
): Promise<{ buf: Buffer; outbound: OutboundInfo }> {
  const { proxy, info } = await resolveProxySafe(url);
  let res;
  try {
    res = await httpGet(url, { proxy, timeoutMs, maxBytes: MAX_BYTES });
  } catch (err) {
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, `下载失败: ${describeNetError(err, timeoutMs)}`, {
      url,
      ...outboundHint(info, timeoutMs),
    });
  }
  if (res.status < 200 || res.status >= 300) {
    throw new CapabilityError(
      ErrorCodes.EXECUTION_FAILED,
      `下载失败: HTTP ${res.status} ${res.statusText}`,
      { url, ...outboundHint(info, timeoutMs) },
    );
  }
  const declared = Number(res.headers['content-length'] ?? '0');
  if (declared > MAX_BYTES) {
    throw new CapabilityError(
      ErrorCodes.PARAM_INVALID,
      `文件过大（${declared} 字节 > 上限 ${MAX_BYTES}）`,
      { url, ...outboundHint(info, timeoutMs) },
    );
  }
  if (res.body.length > MAX_BYTES) {
    throw new CapabilityError(
      ErrorCodes.PARAM_INVALID,
      `下载超过上限 ${MAX_BYTES} 字节，已中断`,
      { url, ...outboundHint(info, timeoutMs) },
    );
  }
  return { buf: res.body, outbound: info };
}

/**
 * 备份清理计划（纯函数，供单测）：
 * 按 mtime **新→旧**排序，保留最近 `keep` 个，返回**应删除**的名单。
 *
 * 为什么需要：selfupdate 的备份是 `<script>.bak-<ts>`、永不清理 ——
 * 推送式 deploy 踩过的坑（真机堆了 15+ 个 bak）在拉取式路径复发。
 * 保留最近 3 个：再往前的版本可由更早的备份或重新发布获得，磁盘不无限堆积。
 */
export function planBackupCleanup(files: { name: string; mtime_ms: number }[], keep = 3): string[] {
  const sorted = [...files].sort((a, b) => b.mtime_ms - a.mtime_ms);
  // 反过来给「最旧先删」：万一删到一半失败，已删掉的也是价值最低的那些
  return sorted.slice(Math.max(0, keep)).reverse().map((f) => f.name);
}

/**
 * 清理入口同目录的旧 selfupdate 备份（保留最近 3 个）。
 *
 * 删除失败一律忽略（被杀软占位的 .bak 删不掉不影响正确性）。
 * @returns 实际删除的文件名（供审计/返回值观察）
 */
function cleanupOldBackups(scriptPath: string, keep = 3): string[] {
  try {
    const dir = dirname(scriptPath);
    const prefix = `${basename(scriptPath)}.bak-`;
    const files: { name: string; mtime_ms: number }[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      try {
        files.push({ name, mtime_ms: statSync(join(dir, name)).mtimeMs });
      } catch {
        /* 文件可能已消失，跳过 */
      }
    }
    const removed: string[] = [];
    for (const name of planBackupCleanup(files, keep)) {
      try {
        unlinkSync(join(dir, name));
        removed.push(name);
      } catch {
        /* 删不掉不影响正确性 */
      }
    }
    return removed;
  } catch {
    return [];
  }
}

export async function agentUpdate(args: Args): Promise<unknown> {
  const url = args['url'] as string | undefined;
  const expect = (args['sha256'] as string | undefined)?.toLowerCase();
  const dryRun = args['dry_run'] === true;
  const doRestart = args['restart'] !== false;
  const timeoutMs = Math.max(5_000, Math.min(600_000, (args['timeout_ms'] as number | undefined) ?? 120_000));

  if (!url) throw new CapabilityError(ErrorCodes.PARAM_INVALID, '需要 url（更新包地址）');
  if (!expect || !/^[0-9a-f]{12,64}$/.test(expect)) {
    throw new CapabilityError(
      ErrorCodes.PARAM_INVALID,
      '需要 sha256（12~64 位十六进制）。**这是安全底线**：不校验哈希等于开放远程代码执行',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CapabilityError(ErrorCodes.PARAM_INVALID, `url 不是合法地址: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CapabilityError(ErrorCodes.PARAM_INVALID, `只支持 http/https，收到 ${parsed.protocol}`);
  }

  const scriptPath = process.argv[1] ?? '';
  if (!scriptPath) {
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, '无法定位自身入口路径，拒绝自更新');
  }

  const dir = join(agentDir(), 'update');
  mkdirSync(dir, { recursive: true });

  // ① 下载（经代理出网）+ ② 校验哈希（先校验再落盘，避免半成品污染）
  const t0 = Date.now();
  const { buf, outbound } = await download(url, timeoutMs);
  const got = createHash('sha256').update(buf).digest('hex');
  if (!got.startsWith(expect) && got !== expect) {
    audit({ type: 'agent.update', status: 'failed', reason: `hash mismatch url=${url} expect=${expect} got=${got.slice(0, 12)}` });
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, '哈希校验失败，已丢弃下载内容（未改动任何文件）', {
      expected: expect,
      actual: got.slice(0, 12),
      bytes: buf.length,
      ...outboundHint(outbound, timeoutMs),
    });
  }

  const staged = join(dir, `agent-${Date.now()}.mjs`);
  writeFileSync(staged, buf);

  const prevBytes = (() => {
    try {
      return statSync(scriptPath).size;
    } catch {
      return 0;
    }
  })();
  const prevHash = (() => {
    try {
      return createHash('sha256').update(readFileSync(scriptPath)).digest('hex').slice(0, 12);
    } catch {
      return 'unknown';
    }
  })();

  if (dryRun) {
    try {
      unlinkSync(staged);
    } catch {
      /* 忽略 */
    }
    audit({ type: 'agent.update', status: 'ok', reason: `dry_run url=${url} hash=${got.slice(0, 12)} via=${outbound.via}` });
    return {
      dry_run: true,
      verified: true,
      bytes: buf.length,
      incoming_hash: got.slice(0, 12),
      current_hash: prevHash,
      current_bytes: prevBytes,
      note: '仅下载并校验，未改动任何文件',
      via: outbound.via,
      proxy: outbound.proxy,
      proxy_source: outbound.proxy_source,
      outbound_notes: outbound.notes,
    };
  }

  // ③ 备份 + ④ 替换（同目录备份；就地覆写不用 rename —— Windows 不允许替换
  //    正被运行进程打开的文件，真机踩过：rename 必失败）
  const backup = `${scriptPath}.bak-${Date.now()}`;
  try {
    copyFileSync(scriptPath, backup);
  } catch (err) {
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, '备份现有脚本失败，已中止（不做无备份的替换）', {
      detail: err instanceof Error ? err.message : String(err),
    });
  }
  // ⚠️ 必须**就地覆写**，不能用 rename 覆盖 —— Windows 不允许重命名/替换「正被运行进程
  //    打开的文件」（EPERM/EBUSY），而 node.exe 正持有 agent.mjs。真机踩过：rename 必失败。
  //    覆写打开中的文件是允许的（只有删除/重命名被禁），这也正是推送式 deploy 能工作的原因。
  try {
    writeFileSync(scriptPath, buf);
  } catch (err) {
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, '写入脚本失败（已保留备份，可回滚）', {
      detail: err instanceof Error ? err.message : String(err),
      backup_path: backup,
      staged_path: staged,
    });
  }
  // 写后校验：内容必须与刚校验过的下载一致，否则立即回滚（防止截断/半写）
  const written = createHash('sha256').update(readFileSync(scriptPath)).digest('hex');
  if (written !== got) {
    try {
      copyFileSync(backup, scriptPath); // 回滚
    } catch {
      /* 回滚失败时靠 backup_path 人工兜底 */
    }
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, '写入后校验不一致，已自动回滚', {
      expected: got.slice(0, 12),
      actual: written.slice(0, 12),
      backup_path: backup,
    });
  }

  try {
    unlinkSync(staged); // 暂存文件已并入入口文件，及时清理
  } catch {
    /* 清理失败不影响正确性 */
  }

  // ⑤ 备份清理：保留最近 3 个，其余删（A-P0-3：selfupdate 路径此前永不清理）
  const removedBackups = cleanupOldBackups(scriptPath, 3);

  audit({
    type: 'agent.update',
    status: 'ok',
    reason:
      `url=${url} ${prevHash}->${got.slice(0, 12)} bytes=${buf.length} backup=${backup} via=${outbound.via}` +
      (removedBackups.length > 0 ? ` cleaned=${removedBackups.length}` : ''),
  });

  // ⑥ 受控重启（复用 v7；Windows 走计划任务、POSIX 走 detached，均不依赖本进程存活）
  let restarted = false;
  if (doRestart) {
    await agentRestart({ delay_ms: 1500, reason: 'self-update' });
    restarted = true;
  }

  return {
    updated: true,
    bytes: buf.length,
    previous: { hash: prevHash, bytes: prevBytes },
    current_hash: got.slice(0, 12),
    // CLI 靠它做「重启后复核」——漏了这个字段会导致复核被跳过（真机踩过）
    incoming_hash: got.slice(0, 12),
    backup_path: backup,
    restarted,
    elapsed_ms: Date.now() - t0,
    hint: doRestart
      ? '已替换并重启；请用 system.info 的 build.hash 复核（应等于 incoming_hash）。若异常，把 backup_path 覆盖回入口即可回滚'
      : '已替换但未重启（restart=false）；重启后才会生效',
    platform: IS_WINDOWS ? 'windows' : 'posix',
    // v2.1.0 新增（只增字段）：出网诊断
    via: outbound.via,
    proxy: outbound.proxy,
    proxy_source: outbound.proxy_source,
    outbound_notes: outbound.notes,
  };
}
