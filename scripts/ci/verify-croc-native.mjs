#!/usr/bin/env node
/**
 * CI 交付物级验证：目标架构的 croc.exe 必须真能下载、校验、执行。
 *
 * 为什么需要「真机执行」而不只 PE 头（2026-12-04 复盘）：
 *   windows-e2e 的 x64 runner 只能执行 x64 二进制；arm64 包里的 croc.exe
 *   若串成 x64（曾发生在 node.exe 上），PE 校验能抓到，但「arm64 二进制
 *   在这台 ARM Windows 上真跑不起来」这类问题只有原生 runner 能验证。
 *   故本脚本在 windows-11-arm runner 上真跑 arm64 croc.exe --version。
 *
 * 校验三件事（任一不满足即退出 1，绝不静默跳过）：
 *   ① 下载 + 官方 sha256 校验（ensureCrocBinary 内部已强制）
 *   ② PE Machine == 目标架构（0xaa64 / 0x8664）
 *   ③ 真执行 `croc.exe --version`，输出含钉死版本 v11.6.8
 *
 * 用法: node scripts/ci/verify-croc-native.mjs --arch <x64|arm64> [--platform win32]
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureCrocBinary, CROC_VERSION, repoRoot } from '../lib/croc-binary.mjs';
import { peMachine } from '../lib/zip-pe-arch.mjs';

const args = process.argv.slice(2);
const getArg = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const arch = getArg('--arch', null);
const platform = getArg('--platform', 'win32');
const urlOverride = getArg('--url-override', undefined); // 仅供本地自测走镜像；CI 不传
if (!['x64', 'arm64'].includes(arch)) {
  console.error('用法: node scripts/ci/verify-croc-native.mjs --arch <x64|arm64> [--platform win32]');
  process.exit(2);
}
// 断言 runner 架构与目标一致：防止「在 x64 runner 上跑 arm64 校验」的假绿
const runnerArch = process.arch;
if (runnerArch !== arch) {
  console.error(`✗ runner 架构不符：目标 ${arch}，实际 ${runnerArch} —— 必须在原生 ${arch} runner 上运行`);
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), 'na-croc-native-'));
try {
  const r = await ensureCrocBinary({
    platform, arch, urlOverride,
    cacheDir: join(repoRoot, 'release', '.cache'),
    destDir: tmp,
    log: console.log,
  });

  // ② PE 架构（仅 Windows 产物有 PE 头；其它平台跳过此项）
  if (platform === 'win32') {
    const machine = peMachine(readFileSync(r.path));
    const want = arch === 'arm64' ? 0xaa64 : 0x8664;
    if (machine !== want) {
      console.error(`✗ croc.exe PE Machine=0x${machine.toString(16)}，期望 0x${want.toString(16)}`);
      process.exit(1);
    }
    console.log(`✓ croc.exe PE Machine=0x${machine.toString(16)}（${arch}）`);
  }

  // ③ 真执行版本命令（native runner 才能跑对应架构）
  const v = spawnSync(r.path, ['--version'], { encoding: 'utf8', timeout: 20_000 });
  const out = `${v.stdout ?? ''}${v.stderr ?? ''}`;
  if (v.status !== 0 || !out.includes(CROC_VERSION.replace('v', ''))) {
    console.error(`✗ croc.exe --version 失败（退出码 ${v.status}）：${out}`);
    process.exit(1);
  }
  console.log(`✓ croc.exe 真机可执行：${out.trim()}`);
  console.log(`✓ 官方 sha256 校验通过：${r.sha256}`);
  console.log(`✓ croc 原生架构验证全部通过（${arch} / ${CROC_VERSION}）`);
} finally {
  rmSync(tmp, { force: true, recursive: true });
}
