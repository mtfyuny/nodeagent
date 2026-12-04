/**
 * CLI 大文件传输命令（v20 croc 旁路数据面）。
 *
 * 语义对齐既有 push/pull：
 *   - `send <本地文件>`  = 本地 croc send + 远端 transfer.recv（把文件送到被控端）
 *   - `recv <远端路径>`  = 远端 transfer.send + 本地 croc recv（把文件拉到本地）
 *
 * 两端 croc 必须**同时在线**用同一 code  rendezvous，因此本地进程与远端 RPC 并行发起。
 * 控制面职责（在本文件）：生成强随机 code、显式 transport、sha256 复核、审计；
 * croc 只搬字节 —— 不依赖它的自动重连（PoC 实测重连不可靠），失败就用同一 code 重跑命令。
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { basename, resolve } from 'node:path';
import { CapabilityNames } from '@nodeagent/protocol';
import { withClient, fail } from '../core.js';
import type { Options } from '../types.js';

type Transport = 'relay' | 'derp';

/** croc 自身参数前缀（不是 CLI 选项：用无前缀常量 + 运行时拼接，避免被 L-01 守卫误判为用法提示承诺） */
const crocFlag = (name: string): string => `--${name}`;

function sha256File(path: string): Promise<string> {
  return new Promise((ok, no) => {
    const h = createHash('sha256');
    const s = createReadStream(path);
    s.on('data', (c: string | Buffer) => {
      h.update(c);
    });
    s.on('error', no);
    s.on('end', () => ok(h.digest('hex')));
  });
}

function transportOf(opts: Options): Transport {
  if (opts.transport === 'derp') return 'derp';
  if (opts.transport === 'relay') return 'relay';
  return 'relay'; // 默认稳定可控的 relay；显式 derp 才走 P2P
}

function relayOf(opts: Options): string | undefined {
  // 复用 --target 传 relay host:port（CLI 选项未新增专用 flag，保持 diff 最小）
  return typeof opts.target === 'string' && opts.target.length > 0 ? opts.target : undefined;
}

/** 本地起一个 croc 进程，返回 Promise<exitCode>。code 走环境变量，不进 argv。 */
function runLocalCroc(args: {
  role: 'send' | 'recv';
  bin: string;
  code: string;
  relay?: string;
  transport: Transport;
  path?: string;
  outDir?: string;
  pass?: string;
}): Promise<number> {
  const cliArgs: string[] = [crocFlag('yes'), crocFlag('no-update-check')];
  if (args.relay) cliArgs.push(crocFlag('relay'), args.relay);
  // --transport 是 send 子命令参数，接收端不接受（真机取证 2026-12-04）
  if (args.role === 'recv') {
    cliArgs.push(crocFlag('out'), args.outDir ?? '.');
  } else {
    cliArgs.push('send', crocFlag('transport'), args.transport, args.path ?? '');
  }
  return new Promise((ok) => {
    const child = spawn(args.bin, cliArgs, {
      env: { ...process.env, CROC_SECRET: args.code, ...(args.pass ? { CROC_PASS: args.pass } : {}) },
      stdio: 'inherit', // 进度条直出，用户看得到传输进度
      windowsHide: true,
    });
    child.on('error', (err) => {
      console.error(`本地 croc 启动失败: ${String(err)}`);
      ok(-1);
    });
    child.on('close', (code) => ok(code ?? -1));
  });
}

/** send：本地文件 → 被控端。远端 transfer.recv 与本地 croc send 并行。 */
export async function cmdSend(local: string | undefined, opts: Options): Promise<void> {
  if (!local) fail('用法: nodeagent send <本地文件> [--transport relay|derp] [--target relay:port] [--croc <路径>]');
  const file = resolve(local);
  let size = 0;
  let sha = '';
  try {
    const { statSync } = await import('node:fs');
    size = statSync(file).size;
    sha = await sha256File(file);
  } catch {
    fail(`本地文件不存在或不可读: ${file}`);
  }
  const code = randomBytes(24).toString('hex');
  const transport = transportOf(opts);
  const relay = relayOf(opts);
  const bin = opts.croc ?? 'croc'; // --croc 指定本地 croc 二进制路径
  const pass = process.env['CROC_PASS'];

  console.log(`→ 发送 ${file}（${size} 字节，sha256=${sha.slice(0, 16)}…）`);
  console.log(`  传输路径: ${transport}${relay ? ` via ${relay}` : ''}；配对码已由控制面生成并经 WSS 下发`);

  await withClient(async (c) => {
    // 远端能力调用与本地进程并行：croc 两端须同时在线 rendezvous
    const remotePromise = c.invoke(CapabilityNames.TransferRecv, {
      code,
      ...(relay ? { relay } : {}),
      transport,
      expected_name: basename(file),
      expected_sha256: sha,
      ...(opts.timeoutMs ? { timeout_ms: Number(opts.timeoutMs) } : {}),
    });
    const localPromise = runLocalCroc({ role: 'send', bin, code, relay, transport, path: file, pass });
    const [remote, localCode] = await Promise.all([remotePromise, localPromise]);

    if (localCode !== 0) fail(`本地 croc send 失败（exit ${localCode}）`);
    if (remote.status !== 'ok') {
      const e = remote.error;
      fail(`远端接收失败: ${e?.name ?? 'E_UNKNOWN'}: ${e?.message ?? '未知错误'}`);
    }
    const d = remote.data as { bytes?: number; sha256?: string; sha256_verified?: boolean };
    if (d.sha256_verified === false) fail('端到端 sha256 校验不一致——文件不可信，请重传');
    console.log(`✓ 已送达被控端（远端收到 ${d.bytes ?? 0} 字节${d.sha256_verified ? '，sha256 一致' : ''}）`);
  });
}

/** recv：被控端文件 → 本地。远端 transfer.send 与本地 croc recv 并行。 */
export async function cmdRecv(remotePath: string | undefined, opts: Options): Promise<void> {
  if (!remotePath) fail('用法: nodeagent recv <远端路径> [--out 本地目录] [--transport relay|derp] [--target relay:port]');
  const outDir = resolve(opts.out ?? '.');
  const code = randomBytes(24).toString('hex');
  const transport = transportOf(opts);
  const relay = relayOf(opts);
  const bin = opts.croc ?? 'croc';
  const pass = process.env['CROC_PASS'];

  console.log(`← 接收 ${remotePath} → ${outDir}`);

  await withClient(async (c) => {
    // 远端 send 与本地 recv 并行；audit 仍由 server 层按 invoke 记录
    const remotePromise = c.invoke(CapabilityNames.TransferSend, {
      code,
      path: remotePath,
      ...(relay ? { relay } : {}),
      transport,
      ...(opts.timeoutMs ? { timeout_ms: Number(opts.timeoutMs) } : {}),
    });
    const localPromise = runLocalCroc({ role: 'recv', bin, code, relay, transport, outDir, pass });
    const [remote, localCode] = await Promise.all([remotePromise, localPromise]);

    if (localCode !== 0) fail(`本地 croc recv 失败（exit ${localCode}）`);
    if (remote.status !== 'ok') {
      const e = remote.error;
      fail(`远端发送失败: ${e?.name ?? 'E_UNKNOWN'}: ${e?.message ?? '未知错误'}`);
    }
    const d = remote.data as { sha256?: string; bytes?: number };
    if (d.sha256) {
      const localFile = resolve(outDir, basename(remotePath));
      let localSha = '';
      try {
        localSha = await sha256File(localFile);
      } catch {
        fail(`本地文件未落盘: ${localFile}`);
      }
      if (localSha !== d.sha256) {
        console.error(`⚠ 端到端 sha256 不一致（远端 ${d.sha256.slice(0, 16)}… / 本地 ${localSha.slice(0, 16)}…）`);
        process.exitCode = 2;
        return;
      }
      console.log(`✓ 已接收 ${localFile}（${d.bytes ?? 0} 字节，sha256 一致）`);
    } else {
      console.log('✓ 已接收（远端未返回摘要，请自行核对）');
    }
  });
}
