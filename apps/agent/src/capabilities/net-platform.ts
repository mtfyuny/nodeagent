import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CapabilityError, ErrorCodes } from '@nodeagent/protocol';
import { execCommand } from '../util/exec.js';
import { psLit as psLitShared } from '../util/quote.js';
import { agentDir } from '../config.js';
import type { IfaceSnapshot } from './net-scripts.js';
import { withBom } from './net-scripts.js';

/**
 * 网络能力的**平台原语**（跑命令 / 读快照 / 落脚本）。
 *
 * 从 capabilities/network.ts 拆出：这些函数都要碰进程或文件系统，属「副作用层」；
 * 纯字符串构建在 net-scripts.ts，两阶段提交的编排留在 network.ts。
 *
 * 目录常量（NET_DIR）也放在这里 —— 它是原语层唯一的路径真源，
 * 编排层通过 re-export 拿同一个值，不会出现两份定义漂移。
 */

export const NET_DIR = (): string => join(agentDir(), 'net');
/** 延时执行变更的秒数：留出时间让本次响应先回到调用方（连接随后会被变更切断） */
export const APPLY_TASK_PREFIX = 'nodeagent-netapply-';
export const APPLY_DELAY_MS = 3000;
/** 回滚任务名前缀（任务名编码回滚时间戳，status 据此算剩余秒数） */
export const TASK_PREFIX = 'nodeagent-netrollback-';

const psLit = psLitShared;

export function ensureDir(): string {
  const d = NET_DIR();
  mkdirSync(d, { recursive: true });
  return d;
}

/**
 * 执行一段 PowerShell：**落地临时脚本 + -File**。
 *
 * ⚠️ 为什么不用 `-EncodedCommand`：真机实测同一段注册计划任务的脚本，
 *    `-File` 稳定成功并回显 `Scheduled`；`-EncodedCommand` 下 PowerShell 把进度流
 *    以 CLIXML 写 stderr、且 stdout 拿不到预期输出，导致「明明成功却被判失败」，
 *    个别场景还直接报账号映射错误。计划任务类操作一律走 -File。
 */
export async function runPsFile(
  script: string,
  timeoutMs: number,
  tag = 'ps',
): Promise<{ exit_code: number; stdout: string; stderr: string }> {
  const dir = ensureDir();
  const path = join(dir, `${tag}-${Date.now()}.ps1`);
  writeFileSync(path, withBom(script), 'utf8');
  return execCommand({
    command: `powershell -NoProfile -ExecutionPolicy Bypass -File ${psLit(path)}`,
    timeoutMs,
  });
}

/** 找出承载默认路由的网卡名（未显式指定 interface 时使用）。 */
export async function defaultInterfaceWindows(): Promise<string> {
  const ifaceScript =
    `$c = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway } | Select-Object -First 1; ` +
    `if ($c) { $c.InterfaceAlias } else { '' }`;
  const r = await execCommand({
    command: `powershell -NoProfile -EncodedCommand ${Buffer.from(ifaceScript, 'utf16le').toString('base64')}`,
    timeoutMs: 30_000,
  });
  const name = r.stdout.trim();
  if (!name) {
    throw new CapabilityError(
      ErrorCodes.EXECUTION_FAILED,
      '无法自动识别默认网卡（没有带默认网关的接口），请显式传 interface',
    );
  }
  return name;
}

export async function snapshotIface(iface: string): Promise<IfaceSnapshot> {
  const script = `
$ErrorActionPreference='Continue'
$a = ${psLit(iface)}
$o = [ordered]@{ alias = $a; dhcp = $false; ipv4 = @(); gateway = @(); dns = @() }
$ipif = Get-NetIPInterface -InterfaceAlias $a -AddressFamily IPv4 -ErrorAction SilentlyContinue
if ($ipif) { $o.dhcp = ($ipif.Dhcp -eq 'Enabled') }
$o.ipv4 = @(Get-NetIPAddress -InterfaceAlias $a -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.PrefixOrigin -ne 'WellKnown' } |
  ForEach-Object { [ordered]@{ ip = $_.IPAddress; prefix = [int]$_.PrefixLength } })
$o.gateway = @(Get-NetRoute -InterfaceAlias $a -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
  ForEach-Object { $_.NextHop })
$o.dns = @(Get-DnsClientServerAddress -InterfaceAlias $a -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  ForEach-Object { $_.ServerAddresses })
$o | ConvertTo-Json -Compress -Depth 4
`;
  const r = await execCommand({
    command: `powershell -NoProfile -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`,
    timeoutMs: 30_000,
  });
  const start = r.stdout.indexOf('{');
  const end = r.stdout.lastIndexOf('}');
  const fallback: IfaceSnapshot = { alias: iface, dhcp: false, ipv4: [], gateway: [], dns: [] };
  if (start < 0 || end <= start) return fallback;
  try {
    const j = JSON.parse(r.stdout.slice(start, end + 1)) as Record<string, unknown>;
    return {
      alias: iface,
      dhcp: j['dhcp'] === true,
      ipv4: (j['ipv4'] as Array<{ ip: string; prefix: number }>) ?? [],
      gateway: (j['gateway'] as string[]) ?? [],
      dns: (j['dns'] as string[]) ?? [],
    };
  } catch {
    return fallback;
  }
}

/** 读取网卡当前地址（用于回报与审计）。 */
export async function readIfaceWindows(iface: string): Promise<Record<string, unknown>> {
  const script = `
$ErrorActionPreference='Continue'
$c = Get-NetIPConfiguration -InterfaceAlias ${psLit(iface)} -ErrorAction SilentlyContinue
if (-not $c) { Write-Output '{}'; return }
$o = [ordered]@{ interface = ${psLit(iface)} }
$o.ipv4 = @($c.IPv4Address | ForEach-Object { $_.IPAddress })
$o.prefix = @($c.IPv4Address | ForEach-Object { $_.PrefixLength })
$o.gateway = @($c.IPv4DefaultGateway | ForEach-Object { $_.NextHop })
$o.dns = @($c.DNSServer | Where-Object { $_.AddressFamily -eq 2 } | ForEach-Object { $_.ServerAddresses } | Select-Object -First 4)
$dhcp = Get-NetIPInterface -InterfaceAlias ${psLit(iface)} -AddressFamily IPv4 -ErrorAction SilentlyContinue
$o.dhcp = ($dhcp.Dhcp -eq 'Enabled')
$o | ConvertTo-Json -Compress
`;
  const r = await execCommand({
    command: `powershell -NoProfile -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`,
    timeoutMs: 30_000,
  });
  const start = r.stdout.indexOf('{');
  const end = r.stdout.lastIndexOf('}');
  if (start < 0 || end <= start) return { interface: iface };
  try {
    return JSON.parse(r.stdout.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return { interface: iface };
  }
}
