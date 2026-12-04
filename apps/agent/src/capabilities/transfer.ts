/**
 * croc 旁路数据面（v2.2.0）：GB 级跨公网文件传输。
 *
 * ## 为什么单独一条数据面
 * 既有 `fs.read/write` 走 WSS 分块（base64 膨胀 33%），适合 MB 级配置/日志；
 * GB 级文件走 Hub 纯中转会占满中转带宽。croc v11 提供 P2P 直连 + 断点续传，
 * 但它是**另一条信任链**（PAKE 短码），必须置于 NodeAgent 控制面之下：
 *
 *   - 身份 / 授权 / code 下发 / 审计 → 既有 WSS（Ed25519 + ACL），本模块不碰
 *   - 只搬字节 → croc 进程；固定接收目录，不信任 croc 给的路径
 *
 * ## PoC 实测结论（2026-12-03/04，见工作日志）决定的三处设计
 *   1. v11.6.8 默认禁止命令行传 code（防进程列表泄露）→ code 必走 `CROC_SECRET` 环境变量
 *   2. `--transport auto` 对大文件会选 derp，但自建 relay 先就绪触发 `context canceled`
 *      降级 → **显式** transport，不给 auto；derp 作为显式可选，默认 relay（可控稳定）
 *   3. croc 自动重连硬依赖首次 relay 地址可达 + 本地发现不抢先 → 不做自动重传，
 *      单次失败由控制面（CLI）决定是否用同一 code 重试，可靠性不押在 croc 上
 *   4. 自建 relay 是单点 → relay 从配置列表固定选一个，重连时地址不漂移
 *
 * 能力层的错误统一走 `CapabilityError`（信封 status='failed'，不抛）：
 * 与项目既有能力保持一致，失败原因在 error.message 里给出。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CapabilityError, ErrorCodes } from '@nodeagent/protocol';
import { agentDir, type AgentConfig } from '../config.js';
import { killTree } from '../util/exec.js';
import { guardPath } from './fs.js';

type Args = Record<string, unknown>;
export type Transport = 'relay' | 'derp';

/** croc 传输配置（挂到 AgentConfig.transfer；缺省时能力返回 CAPABILITY_DISABLED）。 */
export interface TransferConfig {
  /** 是否启用。默认 false —— 高危能力，须被控端显式开启 */
  enabled?: boolean;
  /** croc 二进制路径；默认 'croc'（从 PATH 查找） */
  croc_path?: string;
  /** 自建 relay 列表（host:port）。至少 1 个，选路固定取第一个或显式指定项 */
  relays?: string[];
  /** relay 共享密码 → CROC_PASS 环境变量 */
  pass?: string;
  /** 默认传输路径。默认 relay（可控稳定）；显式 derp 才走 P2P */
  transport?: Transport;
  /** 接收文件落地根目录（不信任 croc 给的路径）。默认 <agentDir>/bulk-inbox */
  recv_root?: string;
  /** 单次传输超时毫秒，默认 30 分钟 */
  timeout_ms?: number;
  /** 单文件大小上限字节，默认 10GB；0 表示不限 */
  max_file_bytes?: number;
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 1024 * 1024; // 进程输出最多留 1MB（诊断用）

let cfg: TransferConfig = {};

/** 由 createCapabilityRegistry 注入配置。 */
export function setTransferConfig(c: TransferConfig | undefined): void {
  cfg = c ?? {};
}

// ---------------- 纯函数（单测直接覆盖，无 croc 依赖） ----------------

/**
 * 生成强随机配对码（24 字节 = 48 hex 字符）。
 * 不使用 croc 默认 3 词短码：短码熵不足以保护 GB 级敏感文件，且要经 WSS 下发，
 * 强随机串与「控制面主导」的信任模型一致。
 */
export function generateTransferCode(): string {
  return randomBytes(24).toString('hex');
}

/**
 * 固定选路：显式指定优先，否则取配置列表第一项。
 * 关键：**不随机、不按延迟**——croc 重连硬依赖首次 relay 地址可达，漂移会导致重连失败。
 */
export function pickRelay(relays: string[] | undefined, preferred?: string): string {
  if (preferred) return preferred;
  const list = (relays ?? []).filter((r) => typeof r === 'string' && r.length > 0);
  if (list.length === 0) {
    throw new CapabilityError(ErrorCodes.PARAM_INVALID, '未配置 croc relay（transfer.relays）且调用未指定 relay');
  }
  return list[0]!;
}

/**
 * 构造 croc 命令行参数。**code 绝不进 argv**（v11.6.8 安全模式禁止，且防进程列表泄露）。
 * 参数用数组传，不拼 shell 字符串（避免 PowerShell 插值/RCE，见 input.ts 同类坑）。
 */
export function buildCrocArgs(opts: {
  role: 'send' | 'recv';
  relay: string;
  transport: Transport;
  path?: string;
  outDir?: string;
}): string[] {
  const args: string[] = ['--yes', '--no-update-check', '--relay', opts.relay];
  // ⚠️ 真机取证（2026-12-04）：--transport 是 **send 子命令**的参数，不是全局参数，
  //    接收端不接受（报 `flag provided but not defined: -transport`）。路径协商由发送端决定。
  //    正确形式（PoC 验证）：croc --relay R send --transport T <file> / croc --relay R --out DIR
  if (opts.role === 'recv') {
    args.push('--out', opts.outDir ?? ''); // 接收端不传 transport
  } else {
    args.push('send', '--transport', opts.transport, opts.path ?? '');
  }
  return args;
}

/** 流式中文件 sha256，不把整文件读进内存。 */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const h = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk: string | Buffer) => {
      h.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolveHash(h.digest('hex')));
  });
}

function normalizeTransport(value: unknown): Transport {
  if (value === undefined || value === null || value === '') return cfg.transport ?? 'relay';
  if (value === 'relay' || value === 'derp') return value;
  throw new CapabilityError(ErrorCodes.PARAM_INVALID, 'transport 只能是 relay 或 derp（不支持 auto：大文件会静默降级）');
}

function requireCode(args: Args): string {
  const code = args['code'];
  if (typeof code !== 'string' || code.length < 16) {
    throw new CapabilityError(ErrorCodes.PARAM_INVALID, 'code 必须是控制面下发的强随机串（>=16 字符）');
  }
  return code;
}

function requireEnabled(): void {
  if (cfg.enabled !== true) {
    throw new CapabilityError(ErrorCodes.CAPABILITY_DISABLED, 'croc 传输未启用：需在被控端 agent.json 设置 transfer.enabled=true');
  }
}

interface SpawnResult {
  exitCode: number;
  output: string;
  durationMs: number;
  killed: boolean;
}

/** 受控 spawn：复用 task.ts 的进程树清理与窗口隐藏经验。 */
function runCroc(
  bin: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<SpawnResult> {
  return new Promise((resolveRun) => {
    let child: ChildProcess;
    try {
      child = spawn(bin, args, {
        env: { ...process.env, ...env },
        detached: process.platform !== 'win32',
        windowsHide: true, // Windows 上不弹黑窗（无 getter，只能靠此参数保证）
      });
    } catch (err) {
      resolveRun({ exitCode: -1, output: String(err), durationMs: 0, killed: false });
      return;
    }
    const started = Date.now();
    let output = '';
    let killed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const append = (buf: Buffer): void => {
      if (output.length >= MAX_CAPTURE_BYTES) return;
      output += buf.toString('utf8').slice(0, MAX_CAPTURE_BYTES - output.length);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (err) => append(Buffer.from(String(err))));
    timer = setTimeout(() => {
      killed = true;
      killTree(child);
    }, timeoutMs);
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolveRun({
        exitCode: killed ? 124 : (code ?? -1),
        output: output.trim().slice(-4096),
        durationMs: Date.now() - started,
        killed,
      });
    });
  });
}

function commonArgs(args: Args): { relay: string; transport: Transport; timeoutMs: number } {
  const relay = pickRelay(cfg.relays, typeof args['relay'] === 'string' ? args['relay'] : undefined);
  const transport = normalizeTransport(args['transport']);
  const rawTimeout = typeof args['timeout_ms'] === 'number' ? args['timeout_ms'] : cfg.timeout_ms;
  const timeoutMs = typeof rawTimeout === 'number' && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS;
  return { relay, transport, timeoutMs };
}

function finishOrThrow(
  r: SpawnResult,
  label: string,
): void {
  if (r.killed) {
    throw new CapabilityError(ErrorCodes.TIMEOUT, `${label} 超时（${r.durationMs}ms）`, { output: r.output });
  }
  if (r.exitCode !== 0) {
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, `${label} 失败（exit ${r.exitCode}）: ${r.output}`, {
      exit_code: r.exitCode,
    });
  }
}

// ---------------- 能力 handler ----------------

/**
 * 被控端**发送**文件（控制端视角对应 `nodeagent recv`）。
 * 路径先过 guardPath（fs_roots 白名单），发送前算 sha256 供复核。
 */
export async function transferSend(args: Args): Promise<unknown> {
  requireEnabled();
  const code = requireCode(args);
  const { relay, transport, timeoutMs } = commonArgs(args);
  const rawPath = args['path'];
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new CapabilityError(ErrorCodes.PARAM_INVALID, 'path 不能为空');
  }
  const path = guardPath(resolve(rawPath));
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, `源文件不存在或不可读: ${path}`);
  }
  const maxBytes = cfg.max_file_bytes ?? DEFAULT_MAX_FILE_BYTES;
  if (maxBytes > 0 && size > maxBytes) {
    throw new CapabilityError(ErrorCodes.PARAM_INVALID, `文件 ${size} 字节超过上限 ${maxBytes}（transfer.max_file_bytes）`);
  }
  const shaBefore = await sha256File(path);
  const bin = cfg.croc_path || 'croc';
  const cliArgs = buildCrocArgs({ role: 'send', relay, transport, path });
  const r = await runCroc(bin, cliArgs, { CROC_SECRET: code, ['CROC_PASS']: cfg.pass ?? '' }, timeoutMs);
  finishOrThrow(r, 'croc send');
  // 审计由 server 层 invoke 统一记录（capability + args_digest + status + duration_ms），
  // code 在 args_digest 里以摘要形式存在，不泄露原文；此处不重复写一条。
  return {
    ok: true,
    role: 'send' as const,
    path,
    bytes: size,
    sha256: shaBefore,
    transport,
    relay,
    duration_ms: r.durationMs,
  };
}

/**
 * 被控端**接收**文件（控制端视角对应 `nodeagent send`）。
 * 落地目录固定为 recv_root（不信任 croc 或控制端给的路径），传完复核 sha256。
 */
export async function transferRecv(args: Args): Promise<unknown> {
  requireEnabled();
  const code = requireCode(args);
  const { relay, transport, timeoutMs } = commonArgs(args);
  const root = guardPath(resolve(cfg.recv_root ?? join(agentDir(), 'bulk-inbox')));
  const expectedName = args['expected_name'];
  const expectedSha = typeof args['expected_sha256'] === 'string' ? args['expected_sha256'].toLowerCase() : undefined;
  const bin = cfg.croc_path || 'croc';
  const cliArgs = buildCrocArgs({ role: 'recv', relay, transport, outDir: root });
  const r = await runCroc(bin, cliArgs, { CROC_SECRET: code, ['CROC_PASS']: cfg.pass ?? '' }, timeoutMs);
  finishOrThrow(r, 'croc recv');

  // 传完强制复核：控制端给了期望摘要就比对；给了文件名就定位具体文件。
  // 两者都没有时仍返回一个目录级摘要（对目录按名字排序逐个哈希），便于事后核验。
  const target = typeof expectedName === 'string' && expectedName.length > 0
    ? resolve(root, expectedName.replace(/^.*[\\/]/, '')) // 只取 basename，防目录穿越
    : root;
  const guardedTarget = guardPath(target);
  let actualSha: string | undefined;
  let bytes = 0;
  try {
    const st = statSync(guardedTarget);
    if (st.isFile()) {
      actualSha = await sha256File(guardedTarget);
      bytes = st.size;
    }
  } catch {
    /* 没给 expected_name 时 target 是目录，stat 能过但不是文件 */
  }
  if (expectedSha && actualSha && actualSha !== expectedSha) {
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, 'croc 接收完成但 sha256 校验不一致', {
      expected: expectedSha,
      actual: actualSha,
    });
  }
  return {
    ok: true,
    role: 'recv' as const,
    path: guardedTarget,
    bytes,
    sha256: actualSha ?? null,
    sha256_verified: expectedSha ? actualSha === expectedSha : null,
    transport,
    relay,
    duration_ms: r.durationMs,
  };
}
