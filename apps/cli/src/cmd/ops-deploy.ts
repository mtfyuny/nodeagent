import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { CapabilityNames } from '@nodeagent/protocol';
import { fail, probeOnce, withClient } from '../core.js';
import type { Options } from '../types.js';

/**
 * v11 / D2：一键部署 / 升级被控端 agent。
 * 流程：被控端自报入口路径（system.info）→ 上传新 agent.mjs → 受控重启 → 复验能力数。
 * 全程无需手工拷文件或起计划任务。
 */

/**
 * 部署/更新被控端 agent（v18 起带指纹校验）。
 *
 * 流程：本地算 sha256 → 问远端构建指纹 → 相同则跳过（--force 可强制）→
 *       备份 → 分块上传 → 受控重启 → **轮询直到远端指纹等于本地**（替代盲等）。
 *
 * 为什么必须比指纹：只看「PID 变了 / 能力数对了」证明不了换成了新代码
 * （旧版可能恰好有同样多的能力）。内容哈希是唯一可靠判据。
 */
export async function cmdDeploy(localFile: string, opts: Options): Promise<void> {
  if (!existsSync(localFile)) fail(`本地文件不存在: ${localFile}`);
  const buf = readFileSync(localFile);
  if (buf.length < 10_000) fail(`文件过小，疑似不是 agent 包: ${localFile}`);
  const localHash = createHash('sha256').update(buf).digest('hex').slice(0, 12);

  // 单条 RPC 的安全分块（与上传保持一致）
  const BACKUP_CHUNK = 512 * 1024;

  type Info = {
    agent_script?: string;
    pid?: number;
    node_path?: string;
    build?: { hash?: string; node?: string; started_at?: number };
  };

  const remote = await withClient((c) => c.invoke<Info>(CapabilityNames.SystemInfo, {}));
  if (remote.status === 'failed') fail('无法读取被控端信息');
  const info: Info = remote.data ?? {};
  const remoteHash = info.build?.hash ?? 'unknown';
  const target = opts.path ?? info.agent_script;
  if (!target) fail('被控端未上报入口路径，请用 --path <远端路径> 指定');

  console.log(`本地 : ${localHash}  (${(buf.length / 1024).toFixed(0)} KB)`);
  console.log(`远端 : ${remoteHash}  ${info.build?.node ? `(node ${info.build.node})` : ''}`);
  console.log(`目标 : ${target}（当前 PID ${info.pid ?? '?'}）`);

  const unknownRemote = remoteHash === 'unknown';
  if (unknownRemote) {
    console.log('ℹ️ 远端未上报构建指纹（多为 v18 之前的旧版）—— 无法比对，建议直接部署');
  }

  if (opts.check === true) {
    if (remoteHash === localHash) {
      console.log('✓ 已是最新，无需更新');
    } else if (unknownRemote) {
      console.log('⚠️ 无法比对（远端过旧），建议执行 `nodeagent deploy <文件>` 更新');
      process.exitCode = 2;
    } else {
      console.log('⚠️ 版本不一致 —— 执行 `nodeagent deploy <文件>` 更新（加 --force 可强制覆盖）');
      process.exitCode = 2;
    }
    return;
  }

  if (!unknownRemote && remoteHash === localHash && opts.force !== true) {
    console.log('✓ 远端指纹与本地一致，已是最新（如需强制覆盖请加 --force）');
    return;
  }

  // 备份 + 上传 + 重启
  const uploadInfo = await withClient(async (c) => {
    // 备份走协议自带的 fs 能力（而非 shell 的 Copy-Item）——
    // Copy-Item 是 Windows 专用，在 macOS 被控端上会静默失败（真机踩过：以为备份了，其实没有）。
    // 备份用**固定名**（覆盖式）：此前用 `.bak-<时间戳>`，每部署一次就多一个文件 ——
    // 真机 2026-10-09 发现 D:\Nodeagent 下堆了 15+ 个 bak（单文件 1MB，纯浪费）。
    // 部署回滚只需要「上一个可用版本」，一份就够，故改为覆盖写。
    const backup = `${target}.bak`;
    let backupPath = '';
    try {
      const st = await c.invoke<{ size?: number; exists?: boolean }>(CapabilityNames.FsStat, { path: target });
      const size = st.status === 'ok' ? (st.data?.size ?? 0) : 0;
      if (size > 0) {
        let off = 0;
        let first = true;
        while (off < size) {
          // 自行计算本次长度并据此前进（对齐 cmdPush 的成熟写法）：
          // fs.read 返回的 offset 是**本次读取的起始位置**，拿它当前进量会原地打转
          // → 死循环 + 文件暴涨（真机踩过：备份 33B→268KB 且部署卡死 200s）。
          const len = Math.min(BACKUP_CHUNK, size - off);
          const r = await c.invoke<{ data?: string }>(CapabilityNames.FsRead, {
            path: target,
            offset: off,
            max_bytes: len,
            // ⚠️ 必须显式 base64：默认 utf8 会把二进制按文本读（损坏），
            //    再当 base64 写回就得到几十字节的垃圾备份（真机踩过：备份 33 字节）
            encoding: 'base64',
          });
          if (r.status !== 'ok') break;
          const chunk = r.data?.data ?? '';
          if (!chunk) break;
          const w = await c.invoke(CapabilityNames.FsWrite, {
            path: backup,
            data: chunk,
            encoding: 'base64',
            append: !first,
          });
          if (w.status !== 'ok') break;
          first = false;
          off += len;
        }
        if (!first) backupPath = backup;
      }
    } catch {
      /* 备份失败不阻断部署，但下面会提示 */
    }
    if (backupPath) console.log(`已备份: ${backupPath}`);
    else console.log('⚠️ 备份未成功（部署继续，但无自动回滚点）');

    const CHUNK = 512 * 1024;
    let offset = 0;
    while (offset < buf.length) {
      const part = buf.subarray(offset, Math.min(offset + CHUNK, buf.length));
      const w = await c.invoke(CapabilityNames.FsWrite, {
        path: target,
        data: part.toString('base64'),
        encoding: 'base64',
        append: offset > 0,
      });
      if (w.status === 'failed') fail(`上传失败于 offset ${offset}: ${w.error?.message}`);
      offset += part.length;
    }
    console.log(`✓ 已上传 ${(buf.length / 1024).toFixed(0)} KB`);

    // best-effort 清理历史的时间戳备份（老格式 `.bak-<ts>`）。
    // 平台分流：Windows 用 PS，类 Unix 用 rm。清不掉不影响部署，只提示。
    try {
      const isWin = String((info as { os?: string }).os ?? '').toLowerCase().startsWith('win');
      const cleanup = isWin
        ? `Get-ChildItem '${target}.bak-*' -EA SilentlyContinue | Remove-Item -Force -EA SilentlyContinue; (Get-ChildItem '${target}.bak-*' -EA SilentlyContinue | Measure-Object).Count`
        : `rm -f '${target}.bak-'* 2>/dev/null; ls '${target}.bak-'* 2>/dev/null | wc -l`;
      const r = await c.invoke<{ stdout?: string }>(CapabilityNames.ShellExec, { command: cleanup, timeout_ms: 15_000 });
      const left = Number((r.data?.stdout ?? '').trim());
      if (r.status === 'ok' && Number.isFinite(left)) {
        if (left === 0) console.log('✓ 已清理历史时间戳备份（老格式）');
        else console.log(`⚠️ 仍有 ${left} 个历史备份未清理（可手动删除）`);
      }
    } catch {
      /* 清理是附加项，失败不影响部署结果 */
    }
    return { backupPath };
  });

  // 触发重启：**用独立连接且吞掉连接中断**。
  // 重启会把本连接切断，这属于预期行为；若当成失败抛出，整个部署会被误判为失败
  // （真机踩过：文件其实已换好、新进程也起来了，CLI 却报 E_NODE_OFFLINE）。
  try {
    const r = await withClient((c) =>
      c.invoke(CapabilityNames.AgentRestart, { delay_ms: 1500, reason: 'deploy' }),
    );
    if (r.status === 'failed') fail(`重启失败: ${r.error?.message}`);
  } catch (err) {
    console.log(`（重启切断了连接，属预期：${err instanceof Error ? err.message : String(err)}）`);
  }
  console.log('✓ 已触发重启，校验新版本上线…');

  // 轮询校验：直到远端指纹 == 本地指纹。
  // 用 probeOnce（永不退出），**不能用 withClient** —— 后者连不上会 fail() 退出，
  // 使得「等待重连」根本无法实现（真机踩过：部署成功却报 E_NODE_OFFLINE）。
  // 按墙钟限时而非固定次数：每次连接耗时不定，按次数算总时长不可预期。
  let verified = false;
  let lastSeen = '';
  let pidSeen: number | undefined;
  let capsSeen = 0;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await new Promise((t) => setTimeout(t, 1500));
    const p = await probeOnce();
    if (!p.ok) continue;
    lastSeen = p.buildHash ?? 'unknown';
    pidSeen = p.pid;
    capsSeen = p.caps;
    if (lastSeen === localHash) {
      verified = true;
      console.log(`✓ 新版本已上线并校验通过：指纹 ${lastSeen}，PID ${pidSeen ?? '?'}，能力 ${capsSeen} 项`);
      break;
    }
  }

  if (!verified) {
    const waited = Math.round((Date.now() - (deadline - 90_000)) / 1000);
    console.error(`✗ ${waited}s 内未校验到新版本（当前远端指纹 ${lastSeen || '连不上'}）`);
    if (uploadInfo.backupPath) {
      console.error(`  回滚方式：把备份复制回目标即可 ——`);
      console.error(`  nodeagent exec "Copy-Item '${uploadInfo.backupPath}' '${target}' -Force"`);
    }
    console.error('  排查：被控端杀软可能处置了被覆盖的 agent 文件');
    process.exitCode = 1;
  }
}
