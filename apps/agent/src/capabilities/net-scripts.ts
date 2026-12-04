import { ErrorCodes, CapabilityError } from '@nodeagent/protocol';
import { psLit } from '../util/quote.js';

type Args = Record<string, unknown>;

/**
 * 网络变更的**纯字符串脚本构建**（无 I/O、无进程、无平台判断）。
 *
 * 从 capabilities/network.ts 拆出：这部分是「给定参数 → 生成 PowerShell/sh 文本」的
 * 纯函数集合，与「跑命令、写文件、注册计划任务」的编排逻辑天然是两层。
 * 拆开后纯函数可独立单测（tests/unit/net-scripts.test.mjs 已验证），
 * 编排层只负责调用与错误处理。
 *
 * ⚠️ 本文件不做任何 I/O —— 一旦引入 execCommand / writeFileSync，就说明放错了层。
 */

/**
 * 把字符串包成 PowerShell **单引号字面量**。
 *
 * ⚠️ 单引号内一切都是字面量：**反斜杠不需要任何转义**。
 *    曾经用 JSON.stringify（双引号）或手动把 \ 翻倍当转义，结果生成 `C:\\Users\\...`
 *    这种非法路径 → Out-File 失败 → 计划任务退出码 1 且不留日志（真机踩过）。
 *    需要字面量时一律走本函数；需要插值时用双引号但避免反斜杠。
 *
 * 注：实现已收敛到 `util/quote.ts`（单一真源），此处保留同名导出以兼容既有引用与测试。
 */
export { psLit };

/**
 * 生成的 .ps1 **必须带 UTF-8 BOM**。
 *
 * ⚠️ 真机踩过：PowerShell 5.1 读**无 BOM** 的 .ps1 会按系统 ANSI(GBK) 解析，
 *    脚本里的非 ASCII 字符（如中文网卡名）会吃掉后面的闭合引号 →
 *    报「The string is missing the terminator」→ 计划任务退出码 1 且不留日志。
 *    所有落盘的 PowerShell 脚本一律经此函数。
 */
export function withBom(content: string): string {
  return `\uFEFF${content}`;
}

/** 掩码 → 前缀长度（255.255.255.0 → 24）。 */
export function maskToPrefix(mask: string): number {
  const parts = mask.split('.');
  if (parts.length !== 4) return 24;
  let bits = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return 24;
    bits += n.toString(2).split('').filter((c) => c === '1').length;
  }
  return bits;
}

/** 结构化快照（回滚脚本据此用**原生 cmdlet** 重建配置）。 */
export interface IfaceSnapshot {
  alias: string;
  dhcp: boolean;
  ipv4: Array<{ ip: string; prefix: number }>;
  gateway: string[];
  dns: string[];
}

/**
 * 生成「注册一次性计划任务」的 PowerShell 脚本（唯一实现，两处复用）。
 *
 * ⚠️ 两个真机教训都固化在这里：
 *   1) **账号名必须用 WindowsIdentity 取**，不要用 "$env:USERDOMAIN\$env:USERNAME" 拼 ——
 *      在 TS 模板串里 `\$` 会被当转义吃掉反斜杠，拼出「机器名+纯数字」这种不可解析的账号，
 *      Register-ScheduledTask 报 HRESULT 0x80070534「No mapping between account names...」。
 *   2) 复用同一实现：此前回滚/延时两处各写一份，改了一处漏了另一处（真机踩过）。
 */
export function buildTaskRegistration(taskName: string, scriptPath: string, atIso: string): string {
  return [
    `$ErrorActionPreference='Stop'`,
    `$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"'`,
    `$t = New-ScheduledTaskTrigger -Once -At ([datetime]::Parse('${atIso}'))`,
    `$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)`,
    // 用权威身份，绝不拼环境变量（见函数注释）
    `$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name`,
    `$p = New-ScheduledTaskPrincipal -UserId $me -RunLevel Highest -LogonType S4U`,
    `Register-ScheduledTask -TaskName '${taskName}' -Action $a -Trigger $t -Settings $s -Principal $p -Force | Out-Null`,
    `Write-Output 'Scheduled'`,
  ].join('\n');
}

/** 由结构化快照生成**原生 cmdlet** 回滚脚本（不用 netsh set —— 它在 Win11 上会挂起）。 */
export function buildRollbackScript(snap: IfaceSnapshot, backupTxt: string, logPath: string): string {
  const a = psLit(snap.alias);
  const L = psLit(logPath);
  const lines = [
    `# nodeagent 自动回滚（生成于 ${new Date().toISOString()}）`,
    `$ErrorActionPreference = 'Continue'`,
    `$log = ${L}`,
    `function W($m) { ("[" + (Get-Date -Format o) + "] " + $m) | Out-File -Append -Encoding utf8 $log }`,
    `W 'rollback begin'`,
    `try {`,
  ];
  if (snap.dhcp) {
    lines.push(`  Set-NetIPInterface -InterfaceAlias ${a} -Dhcp Enabled -ErrorAction SilentlyContinue`);
    lines.push(`  Set-DnsClientServerAddress -InterfaceAlias ${a} -ResetServerAddresses -ErrorAction SilentlyContinue`);
    lines.push(`  W 'restored: dhcp'`);
  } else {
    lines.push(`  Set-NetIPInterface -InterfaceAlias ${a} -Dhcp Disabled -ErrorAction SilentlyContinue`);
    // 同样「先加后清 + 先清默认路由」——否则回滚本身也会踩 already exists（真机事故根因）
    for (const addr of snap.ipv4) {
      lines.push(
        `  New-NetIPAddress -InterfaceAlias ${a} -IPAddress ${psLit(addr.ip)} -PrefixLength ${addr.prefix} -ErrorAction SilentlyContinue | Out-Null`,
      );
    }
    lines.push(`  Get-NetRoute -InterfaceAlias ${a} -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue`);
    const keep = snap.ipv4.map((x) => psLit(x.ip)).join(',');
    lines.push(`  $keep = @(${keep})`);
    lines.push(`  Get-NetIPAddress -InterfaceAlias ${a} -AddressFamily IPv4 -ErrorAction SilentlyContinue |`);
    lines.push(`    Where-Object { $keep -notcontains $_.IPAddress -and $_.PrefixOrigin -ne 'WellKnown' } |`);
    lines.push(`    ForEach-Object { Remove-NetIPAddress -IPAddress $_.IPAddress -InterfaceAlias ${a} -Confirm:$false -ErrorAction SilentlyContinue }`);
    if (snap.gateway[0]) {
      lines.push(
        `  New-NetRoute -InterfaceAlias ${a} -DestinationPrefix '0.0.0.0/0' -NextHop ${psLit(snap.gateway[0])} -ErrorAction SilentlyContinue | Out-Null`,
      );
    }
    if (snap.dns.length > 0) {
      lines.push(
        `  Set-DnsClientServerAddress -InterfaceAlias ${a} -ServerAddresses ${snap.dns.map((d) => psLit(d)).join(',')} -ErrorAction SilentlyContinue`,
      );
    }
    lines.push(`  W 'restored: static'`);
  }
  lines.push(`} catch { W ("rollback failed: " + $_) }`);
  lines.push(`W ('netsh dump for manual recovery: ' + ${psLit(backupTxt)})`);
  lines.push(`W 'rollback done'`);
  return lines.join('\n');
}

/**
 * 生成应用脚本（PowerShell，**原生 NetTCPIP cmdlet**）。
 *
 * ⚠️ 不用 `netsh interface ipv4 set address`：真机实测它在 Windows 11 上会挂起（>60s 无返回），
 * 而 `Set-NetIPAddress` / `Set-NetIPInterface` / `Set-DnsClientServerAddress` 同场景 <1s。
 * netsh 仅保留用于「读取」与人工恢复用的 dump 备份（对操作者友好）。
 */
export function buildApplyCommand(mode: string, iface: string, args: Args, snap: IfaceSnapshot): string {
  const a = psLit(iface);
  if (mode === 'command') {
    const cmd = args['command'] as string | undefined;
    if (!cmd) throw new CapabilityError(ErrorCodes.PARAM_INVALID, 'mode=command 需要 command 参数');
    return cmd;
  }
  if (mode === 'dhcp') {
    return [
      `$ErrorActionPreference='Stop'`,
      `Set-NetIPInterface -InterfaceAlias ${a} -Dhcp Enabled -ErrorAction Stop`,
      `Set-DnsClientServerAddress -InterfaceAlias ${a} -ResetServerAddresses -ErrorAction SilentlyContinue`,
      `Write-Output 'dhcp applied'`,
    ].join('\n');
  }
  // static
  const ip = args['ip'] as string | undefined;
  const mask = args['mask'] as string | undefined;
  const gateway = args['gateway'] as string | undefined;
  if (!ip || !mask) {
    throw new CapabilityError(ErrorCodes.PARAM_INVALID, 'mode=static 需要 ip 与 mask');
  }
  const prefix = maskToPrefix(mask);
  const dns = (args['dns'] as string[] | undefined) ?? [];
  const ipLit = psLit(ip);
  const lines = [
    `$ErrorActionPreference='Continue'`,
    // 关掉 DHCP（否则设静态地址会与 DHCP 租约打架）
    `Set-NetIPInterface -InterfaceAlias ${a} -Dhcp Disabled -ErrorAction SilentlyContinue`,
    // ⚠️ 顺序很关键：**先加新地址**（此时旧地址还在，链路不断）→ 再清旧地址与默认路由 → 最后补路由。
    //    曾经写成「先删后加」，结果 Windows 残留的默认路由让 New-NetIPAddress 报 already exists
    //    → 新地址没加上 → 机器回落到 APIPA 彻底失联（真机事故，务必保留本顺序注释）。
    `New-NetIPAddress -InterfaceAlias ${a} -IPAddress ${ipLit} -PrefixLength ${prefix} -ErrorAction SilentlyContinue | Out-Null`,
    // 清掉旧的默认路由（不先清，后面 New-NetRoute 会因「实例已存在」失败）
    `Get-NetRoute -InterfaceAlias ${a} -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue`,
    // 清掉非目标地址（保留 APIPA/回环）
    `Get-NetIPAddress -InterfaceAlias ${a} -AddressFamily IPv4 -ErrorAction SilentlyContinue |`,
    `  Where-Object { $_.IPAddress -ne ${ipLit} -and $_.PrefixOrigin -ne 'WellKnown' } |`,
    `  ForEach-Object { Remove-NetIPAddress -IPAddress $_.IPAddress -InterfaceAlias ${a} -Confirm:$false -ErrorAction SilentlyContinue }`,
  ];
  if (gateway) {
    lines.push(
      `New-NetRoute -InterfaceAlias ${a} -DestinationPrefix '0.0.0.0/0' -NextHop ${psLit(gateway)} -ErrorAction SilentlyContinue | Out-Null`,
    );
  }
  if (dns.length > 0) {
    lines.push(
      `Set-DnsClientServerAddress -InterfaceAlias ${a} -ServerAddresses ${dns.map((d) => psLit(d)).join(',')} -ErrorAction SilentlyContinue`,
    );
  }
  lines.push(`Write-Output 'static applied'`);
  return lines.join('\n');
}

/**
 * 变更后的自检 + 失败自愈片段。
 * ⚠️ 这段是**事故换来的**：没有自检时，变更失败会静默把机器留在「无地址」状态，
 * 而调用方还以为变更成功了（真机事故：机器掉到 APIPA 彻底失联）。
 */
export function buildSelfCheck(iface: string, expectIp: string | null, rollbackScriptPath: string): string {
  const a = psLit(iface);
  const rb = psLit(rollbackScriptPath);
  const cond = expectIp
    ? `$ok = @(Get-NetIPAddress -InterfaceAlias ${a} -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq ${psLit(expectIp)} }).Count -gt 0`
    : `$ok = @(Get-NetIPAddress -InterfaceAlias ${a} -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.PrefixOrigin -ne 'WellKnown' }).Count -gt 0`;
  return [
    ``,
    `# ---- 自检：变更是否真的生效，失败立即回滚（自愈）----`,
    `Start-Sleep -Seconds 3`,
    cond,
    `if ($ok) {`,
    `  Write-Output 'selfcheck ok'`,
    `} else {`,
    `  Write-Output 'selfcheck FAILED -> auto rollback'`,
    `  & ${rb}`,
    `}`,
  ].join('\n');
}
