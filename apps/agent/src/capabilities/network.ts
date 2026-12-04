import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CapabilityError, ErrorCodes } from '@nodeagent/protocol';
import { IS_WINDOWS, execCommand } from '../util/exec.js';
import { shLit } from '../util/quote.js';
import { audit } from '../audit.js';
import { extractPsError } from '../util/ps-helper.js';
import {
  psLit,
  withBom,
  maskToPrefix,
  buildApplyCommand,
  buildRollbackScript,
  buildSelfCheck,
  buildTaskRegistration,
  type IfaceSnapshot,
} from './net-scripts.js';
import {
  NET_DIR,
  TASK_PREFIX,
  APPLY_TASK_PREFIX,
  APPLY_DELAY_MS,
  ensureDir,
  runPsFile,
  defaultInterfaceWindows,
  snapshotIface,
  readIfaceWindows,
} from './net-platform.js';

type Args = Record<string, unknown>;

/**
 * 网络变更两阶段提交（v16 / commit-confirm）。
 *
 * ## 解决的痛点（审查报告 §5.4「自断生路」悖论）
 * 远程改 IP / 切 DHCP 是**最容易把自己关在门外**的操作：改完若新地址连不上，
 * 控制端就再也进不来了，而现场又没人能救 —— 只能物理接触。
 *
 * ## 方案：仿网络设备的 commit-confirm（同 Cisco `reload in 5` 的思路）
 *   ① 备份当前网络配置（netsh dump / ip addr 快照）
 *   ② 应用变更
 *   ③ **注册一个 OS 级的一次性计划任务**，到点自动执行回滚
 *      —— 关键：任务由 OS 触发，**不依赖 agent 进程存活**（agent 被网络变更
 *         影响/重启甚至崩溃都照样回滚）
 *   ④ 控制端（可能已在新地址上）调用 system.net.confirm 取消该任务 = 提交
 *   未确认 → 到点自动回滚 → 链路恢复原样，不会失联。
 *
 * ## 为什么用 S4U 计划任务
 * 网络变更最常发生在「无人值守」场景（无人登录）。S4U 无需保存密码且注销后仍可运行，
 * 正是这里需要的语义。
 *
 * ## 文件组织（原 748 行单文件已按层拆开，本文件只留编排）
 *   net-scripts.ts   纯字符串构建（无 I/O）：withBom / maskToPrefix / 三个 build*
 *   net-platform.ts  平台原语（跑 PS / 读快照 / 落脚本）
 *   network.ts       本文件：两阶段提交的编排 + 对外 re-export（符号集合不变）
 */

export interface PendingRollback {
  task_name: string;
  created_at: number;
  rollback_at: number;
  seconds_left: number;
  interface: string;
  mode: string;
  backup_path: string;
  requested_by?: string;
}

// 对外符号集合与拆分前完全一致（保持既有引用与测试零改动）
export { psLit, withBom, maskToPrefix, buildTaskRegistration, buildRollbackScript, buildApplyCommand, buildSelfCheck };
export type { IfaceSnapshot };

// ---------------- system.net.apply ----------------

export async function netApply(args: Args): Promise<unknown> {
  const mode = (args['mode'] as string | undefined) ?? 'static';
  const confirmWithinMs = Math.max(
    15_000,
    Math.min(600_000, (args['confirm_within_ms'] as number | undefined) ?? 60_000),
  );
  const explicitIface = args['interface'] as string | undefined;
  const customCommand = args['command'] as string | undefined;

  const dir = ensureDir();
  const ts = Date.now();

  if (!IS_WINDOWS) {
    // POSIX：只支持「自定义命令 + 分离式回滚」——静态/DHCP 自动化涉及 nmcli/netplan
    // 差异过大，未做（避免给出不可靠的自动化承诺）。
    if (!customCommand) {
      throw new CapabilityError(
        ErrorCodes.UNSUPPORTED_PLATFORM,
        'macOS/Linux 被控端仅支持 mode=command（自定义命令）；静态/DHCP 自动化当前仅 Windows',
        { platform: process.platform },
      );
    }
    return posixCommandApply(customCommand, confirmWithinMs, dir, ts);
  }

  const iface = explicitIface ?? (await defaultInterfaceWindows());
  const before = await readIfaceWindows(iface);

  // ① 备份：netsh 导出的脚本可用 `netsh -f` 原样恢复
  const backupPath = join(dir, `backup-${ts}.txt`);
  // ⚠️ 关键：netsh 输出的是 **OEM 代码页（中文系统=GBK）字节**。经 PowerShell 重定向会被
  //    转码破坏，导致回滚时 `netsh -f` 解析失败（报「找不到下列命令」）—— 也就是说
  //    回滚看似执行、实际什么都没恢复（真机踩过）。必须走 cmd 的原始重定向保字节。
  const dump = await execCommand({
    command: `cmd.exe /c netsh -c interface dump > "${backupPath}"`,
    timeoutMs: 30_000,
  });
  if (dump.exit_code !== 0 || !existsSync(backupPath)) {
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, '网络配置备份失败，已中止（不做无备份的变更）', {
      detail: (dump.stderr || dump.stdout).slice(0, 300),
    });
  }

  // ② 快照 + 生成回滚脚本（与 agent 进程解耦，由计划任务触发）
  //    ⚠️ 不用「netsh -f 备份」回滚：备份里是 `set address`，而该命令在 Win11 上会**挂起**
  //    （真机实测 >60s 无响应）—— 那样回滚等于没有。改为按结构化快照用原生 cmdlet 重建。
  const snapshot = await snapshotIface(iface);
  const rollbackLog = join(dir, `rollback-${ts}.log`);
  const rollbackPath = join(dir, `rollback-${ts}.ps1`);
  writeFileSync(rollbackPath, withBom(buildRollbackScript(snapshot, backupPath, rollbackLog)), 'utf8');

  // ③ 先注册一次性回滚任务（OS 级，S4U —— 不依赖登录会话与 agent 进程）
  //    **先武装后开火**：即使 apply 慢或挂起，保护也已经就位。
  //    任务名编码的是**回滚时间戳**（不是创建时间），status 可直接算出剩余秒数。
  // 回滚时间 = 现在 + 延时执行 + 确认窗口（窗口从变更真正生效时算起）
  const at = new Date(Date.now() + APPLY_DELAY_MS + confirmWithinMs);
  const taskName = `${TASK_PREFIX}${at.getTime()}`;
  const register = buildTaskRegistration(taskName, rollbackPath, at.toISOString());
  const reg = await runPsFile(register, 60_000, 'reg-rollback');
  if (!reg.stdout.includes('Scheduled')) {
    throw new CapabilityError(
      ErrorCodes.EXECUTION_FAILED,
      '**回滚任务注册失败，已中止变更**（宁可不变更也不做无保护的网络改动）',
      {
        detail: `exit=${reg.exit_code} ` + (extractPsError(reg.stderr) || reg.stdout.slice(0, 400) || '(无输出)'),
        backup_path: backupPath,
      },
    );
  }

  // ④ 应用变更 —— **异步执行**，先应答再动手。
  //
  // 为什么必须异步：改地址/切 DHCP 必然导致本控制端与被控端的连接中断（旧地址被移除），
  // 同步执行的话调用方永远收不到返回值（真机实测：客户端 200s 超时，而变更其实已生效）。
  // 与网络设备的 commit-confirm 一致：先排程，交出凭据，由调用方在新地址上确认。
  const applyCmd = buildApplyCommand(mode, iface, args, snapshot);
  const applyScriptPath = join(dir, `apply-${ts}.ps1`);
  writeFileSync(
    applyScriptPath,
    withBom([
      `$ErrorActionPreference='Stop'`,
      `$log = ${psLit(join(dir, `apply-${ts}.log`))}`,
      `try {`,
      ...applyCmd.split('\n').map((l) => `  ${l}`),
      `  "apply ok" | Out-File -Append -Encoding utf8 $log`,
      `} catch { ("apply failed: " + $_) | Out-File -Append -Encoding utf8 $log }`,
      // 自检 + 失败自愈（没有它就会静默把机器留在无地址状态 —— 真机事故根因之一）
      buildSelfCheck(iface, mode === 'static' ? (args['ip'] as string) : null, rollbackPath),
    ].join('\n')),
    'utf8',
  );
  const applyAt = new Date(Date.now() + APPLY_DELAY_MS);
  const applyTask = `${APPLY_TASK_PREFIX}${applyAt.getTime()}`;
  const regApply = buildTaskRegistration(applyTask, applyScriptPath, applyAt.toISOString());
  const regA = await runPsFile(regApply, 60_000, 'reg-apply');
  if (!regA.stdout.includes('Scheduled')) {
    // 排程失败：撤销已注册的回滚任务，保证状态干净
    await runPsFile(
      `Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false -ErrorAction SilentlyContinue`,
      30_000,
      'unreg',
    );
    throw new CapabilityError(ErrorCodes.EXECUTION_FAILED, '变更排程失败，已撤销回滚任务（配置未改动）', {
      detail:
        `exit=${regA.exit_code} ` +
        (extractPsError(regA.stderr) || '(无 stderr) ') +
        ` | out=${regA.stdout.replace(/\s+/g, ' ').slice(0, 200)}`,
    });
  }

  audit({
    type: 'net.change',
    capability: 'system.net.apply',
    status: 'ok',
    reason:
      `mode=${mode} interface=${iface} apply_at=${applyAt.getTime()} rollback_at=${at.getTime()} ` +
      `backup=${backupPath} snapshot_dhcp=${snapshot.dhcp} snapshot_ip=${JSON.stringify(snapshot.ipv4)}`,
  });

  return {
    apply_scheduled: true,
    apply_at: applyAt.getTime(),
    apply_task: applyTask,
    mode,
    interface: iface,
    backup_path: backupPath,
    rollback_script: rollbackPath,
    rollback_scheduled: true,
    task_name: taskName,
    rollback_at: at.getTime(),
    confirm_within_ms: confirmWithinMs,
    before: { ...snapshot, raw: before },
    hint:
      `变更将于约 ${APPLY_DELAY_MS / 1000}s 后执行（先放行本次响应）；连接会随地址变更中断。` +
      `请在 ${new Date(at.getTime()).toLocaleTimeString('zh-CN')} 之前（若改了地址，用 nodeagent connect <新地址> --port ${'<端口>'} 重连后）` +
      `调用 system.net.confirm 确认提交；逾期自动回滚到变更前配置（${JSON.stringify(snapshot.ipv4)}）。`,
    snapshot,
  };
}

/** POSIX：自定义命令 + 分离式回滚（sleep N 后执行回滚命令）。 */
async function posixCommandApply(
  applyCommand: string,
  confirmWithinMs: number,
  dir: string,
  ts: number,
): Promise<unknown> {
  const backupPath = join(dir, `backup-${ts}.txt`);
  const snap = await execCommand({ command: 'ip -o addr 2>/dev/null; echo ---; ip route 2>/dev/null', timeoutMs: 15_000 });
  writeFileSync(backupPath, snap.stdout, 'utf8');

  // POSIX 恢复：用快照重放地址与路由（尽力而为 —— 各发行版差异大，故提示谨慎使用）
  // 注意：不要用 sed 反向引用（\1 在 TS 模板串里是八进制转义，编译期报错）—— 统一用 awk
  const rollbackCmd = [
    `# 尽力恢复：从快照重放 IPv4 地址与默认路由`,
    `awk '/inet /{dev=""; for(i=1;i<=NF;i++) if($i=="dev") dev=$(i+1); if(dev && $2!="127.0.0.1/8") print $2, dev}' '${backupPath}' | while read -r addr dev; do`,
    `  ip addr add "$addr" dev "$dev" 2>/dev/null`,
    `done`,
    `awk '/^default/{via=""; dev=""; for(i=1;i<=NF;i++){ if($i=="via") via=$(i+1); if($i=="dev") dev=$(i+1) } if(via && dev) print via, dev}' '${backupPath}' | while read -r via dev; do`,
    `  ip route add default via "$via" dev "$dev" 2>/dev/null`,
    `done`,
  ].join('\n');
  const rollbackPath = join(dir, `rollback-${ts}.sh`);
  writeFileSync(
    rollbackPath,
    withBom([
      '#!/bin/sh',
      `# nodeagent 自动回滚（${new Date(ts).toISOString()}）`,
      `sleep ${Math.round(confirmWithinMs / 1000)}`,
      `# 若确认文件存在则跳过回滚`,
      `[ -f '${join(dir, `confirmed-${ts}`)}' ] && exit 0`,
      rollbackCmd,
    ].join('\n')),
    'utf8',
  );
  const launched = await execCommand({
    command: `chmod +x ${shLit(rollbackPath)} && setsid nohup sh ${shLit(rollbackPath)} > ${shLit(join(dir, `rollback-${ts}.log`))} 2>&1 & echo started`,
    timeoutMs: 15_000,
  });

  const applied = await execCommand({ command: applyCommand, timeoutMs: 60_000 });
  audit({
    type: 'net.change',
    capability: 'system.net.apply',
    status: applied.exit_code === 0 ? 'ok' : 'failed',
    reason: `mode=command confirm_within=${confirmWithinMs}ms backup=${backupPath}`,
  });
  return {
    applied: applied.exit_code === 0,
    mode: 'command',
    backup_path: backupPath,
    rollback_script: rollbackPath,
    rollback_scheduled: launched.stdout.includes('started'),
    task_name: `posix-${ts}`,
    rollback_at: Date.now() + confirmWithinMs,
    confirm_within_ms: confirmWithinMs,
    hint:
      `请在 ${Math.round(confirmWithinMs / 1000)} 秒内调用 system.net.confirm(task_name="posix-${ts}") 确认；` +
      `逾期由分离进程执行回滚（依赖备份脚本可恢复，网络类变更的 POSIX 恢复能力弱于 Windows，请谨慎）`,
    apply_output: (applied.stdout || applied.stderr).trim().slice(0, 300),
  };
}

// ---------------- system.net.confirm ----------------

export async function netConfirm(args: Args): Promise<unknown> {
  const taskName = args['task_name'] as string | undefined;
  const dir = NET_DIR();

  if (!IS_WINDOWS) {
    // POSIX：写确认标记文件，回滚脚本会自行跳过
    if (!taskName) return { confirmed: 0, note: 'POSIX 需指定 task_name' };
    const ts = taskName.replace('posix-', '');
    writeFileSync(join(dir, `confirmed-${ts}`), String(Date.now()), 'utf8');
    audit({ type: 'net.change', capability: 'system.net.confirm', status: 'ok', reason: `confirmed ${taskName}` });
    return { confirmed: 1, cancelled: [taskName] };
  }

  const listScript = `Get-ScheduledTask -TaskName '${TASK_PREFIX}*' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty TaskName`;
  let targets: string[] = [];
  if (taskName) {
    targets = [taskName];
  } else {
    const r = await execCommand({
      command: `powershell -NoProfile -EncodedCommand ${Buffer.from(listScript, 'utf16le').toString('base64')}`,
      timeoutMs: 30_000,
    });
    targets = r.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith(TASK_PREFIX));
  }
  if (targets.length === 0) {
    return { confirmed: 0, cancelled: [], note: '没有待确认的网络变更（可能已确认或已回滚）' };
  }

  const unreg = [
    ...targets.map((t) => `Unregister-ScheduledTask -TaskName '${t}' -Confirm:$false -ErrorAction SilentlyContinue`),
    // 顺带清理已执行过的 netapply 任务（一次性、已完成，留着只会让任务计划程序变乱）
    `Get-ScheduledTask -TaskName '${APPLY_TASK_PREFIX}*' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue`,
  ].join('\n');
  const r = await runPsFile(unreg, 60_000, 'unreg-all');
  const stillThere = await execCommand({
    command: `powershell -NoProfile -EncodedCommand ${Buffer.from(listScript, 'utf16le').toString('base64')}`,
    timeoutMs: 30_000,
  });
  const remaining = stillThere.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith(TASK_PREFIX));

  audit({
    type: 'net.change',
    capability: 'system.net.confirm',
    status: remaining.length === 0 ? 'ok' : 'failed',
    reason: `confirmed=[${targets.join(',')}]`,
  });
  return {
    confirmed: targets.length - remaining.length,
    cancelled: targets.filter((t) => !remaining.includes(t)),
    remaining,
    detail: (r.stderr || '').slice(0, 200),
  };
}

// ---------------- system.net.status ----------------

export async function netStatus(_args: Args): Promise<unknown> {
  const dir = NET_DIR();
  let backups: Array<{ file: string; bytes: number; mtime: number }> = [];
  try {
    backups = readdirSync(dir)
      .filter((f) => f.startsWith('backup-'))
      .map((f) => {
        const p = join(dir, f);
        const st = readFileSync(p);
        return { file: p, bytes: st.length, mtime: 0 };
      });
  } catch {
    backups = [];
  }

  if (!IS_WINDOWS) {
    const r = await execCommand({ command: 'ip -o addr 2>/dev/null | head -20', timeoutMs: 15_000 });
    return { platform: process.platform, addresses: r.stdout.trim().split('\n'), backups, pending: [] };
  }

  const listScript = `Get-ScheduledTask -TaskName '${TASK_PREFIX}*' -ErrorAction SilentlyContinue | ForEach-Object { $_.TaskName + '|' + $_.State }`;
  const r = await execCommand({
    command: `powershell -NoProfile -EncodedCommand ${Buffer.from(listScript, 'utf16le').toString('base64')}`,
    timeoutMs: 30_000,
  });
  const rows = r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith(TASK_PREFIX));
  const now = Date.now();
  const pending: PendingRollback[] = rows.map((row) => {
    const [task_name, state] = row.split('|') as [string, string];
    const rollbackAt = Number(task_name.slice(TASK_PREFIX.length));
    return {
      task_name,
      created_at: rollbackAt,
      rollback_at: rollbackAt,
      seconds_left: Math.max(0, Math.round((rollbackAt - now) / 1000)),
      interface: '(见 task)',
      mode: '(见 task)',
      backup_path: '',
      requested_by: state,
    };
  });

  // ⚠️ 必须用 -EncodedCommand：用 -Command "..." 时内层的 $_ 会被**外层 PowerShell** 展开，
  //    命令静默失效并返回空（真机踩过）。
  const addrScript =
    `Get-NetIPConfiguration | Where-Object { $_.NetAdapter.Status -eq 'Up' } | ` +
    `Select-Object InterfaceAlias, @{n='ip';e={$_.IPv4Address.IPAddress}}, @{n='gw';e={$_.IPv4DefaultGateway.NextHop}} | ` +
    `ConvertTo-Json -Compress`;
  const addr = await execCommand({
    command: `powershell -NoProfile -EncodedCommand ${Buffer.from(addrScript, 'utf16le').toString('base64')}`,
    timeoutMs: 30_000,
  });
  // ⚠️ 只有一块网卡时 ConvertTo-Json 输出的是**对象**而不是数组 —— 只按 [...] 解析会
  //    在单网卡机器上永远返回空（真机踩过）。这里统一用首 { 到末 } 截取后按需包成数组。
  const s = addr.stdout.indexOf('{');
  const e = addr.stdout.lastIndexOf('}');
  let interfaces: unknown[] = [];
  if (s >= 0 && e > s) {
    try {
      const parsed = JSON.parse(addr.stdout.slice(s, e + 1)) as unknown;
      interfaces = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      interfaces = [];
    }
  }

  return {
    platform: process.platform,
    interfaces,
    pending,
    pending_count: pending.length,
    backups,
    note: pending.length > 0
      ? '存在待确认的网络变更：请在逾期前调用 system.net.confirm；逾期会自动回滚'
      : '没有待确认的网络变更',
  };
}

/** 清理旧的备份/回滚脚本（保留最近 N 份）。 */
export function pruneNetArtifacts(keep = 10): number {
  const dir = NET_DIR();
  let removed = 0;
  try {
    const files = readdirSync(dir)
      .filter((f) => f.startsWith('backup-') || f.startsWith('rollback-'))
      .sort()
      .reverse();
    for (const f of files.slice(keep * 2)) {
      try {
        unlinkSync(join(dir, f));
        removed += 1;
      } catch {
        /* 忽略 */
      }
    }
  } catch {
    /* 目录不存在 */
  }
  return removed;
}
