import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TASK_WHITELIST, isSelfRestartTask, planTaskCleanup } from '../../scripts/lib/scheduled-tasks.mjs';

/**
 * na-gui 陈旧计划任务清理（ARCH B-P1-6 / T05）。
 *
 * 安全契约（本文件钉死）：
 *   1. **白名单外一律不删** —— 误删用户自己的任务是比漏删严重得多的生产事故；
 *   2. 白名单内且**实际存在**才删（查询结果注入，不碰真实系统）；
 *   3. 幂等：重复名/脏输入不得产生重复删除项；
 *   4. 跨端一致：ps1 卸载/清理脚本里的白名单必须与 TASK_WHITELIST 同口径
 *      （两边漂移 = 单测绿的、真机漏删或真机删了单测没覆盖的名字）。
 */

test('白名单命中才删：存在的白名单任务进入删除名单', () => {
  const plan = planTaskCleanup(['nodeagent', 'na-gui']);
  assert.deepEqual(plan, ['nodeagent', 'na-gui']);
});

test('白名单外零动作：相似名与他人任务一律不进删除名单', () => {
  const plan = planTaskCleanup([
    'nodeagent', // 白名单内：删
    'nodeagent-backup', // 相似名：不删（前缀相似不是通配理由）
    'NodeAgent', // 大小写变体：精确匹配哲学下不删（宁可漏删）
    'na-gui-helper', // 白名单名前缀+后缀：不删
    'SomeBusinessTask', // 他人任务：绝不碰
    'GoogleUpdateTaskMachineCore',
  ]);
  assert.deepEqual(plan, ['nodeagent'], `只应删白名单内的 nodeagent，实际: ${JSON.stringify(plan)}`);
});

test('空列表：无任务可删', () => {
  assert.deepEqual(planTaskCleanup([]), []);
});

test('重复名：删除名单去重（幂等，重复执行卸载不报错不双删）', () => {
  const plan = planTaskCleanup(['na-gui', 'nodeagent', 'na-gui', 'nodeagent', 'na-gui']);
  assert.deepEqual(plan, ['nodeagent', 'na-gui']);
  // 每个名字最多出现一次
  assert.equal(new Set(plan).size, plan.length);
});

test('脏输入防御：非数组/空串/非字符串按「不存在」处理，不抛', () => {
  assert.deepEqual(planTaskCleanup(null), []);
  assert.deepEqual(planTaskCleanup(undefined), []);
  assert.deepEqual(planTaskCleanup('nodeagent'), [], '字符串不是数组：整体按无可删处理');
  assert.deepEqual(planTaskCleanup(['', null, 42, {}]), [], '脏成员一律过滤');
});

test('白名单内容钉死：只增不改，当前为三个历史任务名', () => {
  assert.deepEqual([...TASK_WHITELIST], ['nodeagent', 'na-gui', 'nodeagent-console']);
});

// ---------------------------------------------------------------------------
// 源码守卫：ps1 侧必须真的按白名单清理，且白名单不许与 mjs 漂移
// ---------------------------------------------------------------------------

const root = join(import.meta.dirname, '../..');
const uninstallSrc = readFileSync(join(root, 'scripts/uninstall.ps1'), 'utf8');
const controlSrc = readFileSync(join(root, 'scripts/control.ps1'), 'utf8');

test('源码守卫：uninstall.ps1 含白名单清理（枚举 + 白名单逐名 + 注销 + 日志）', () => {
  assert.match(uninstallSrc, /\$taskWhitelist\s*=\s*@\(/, 'uninstall.ps1 必须定义白名单数组');
  for (const name of TASK_WHITELIST) {
    assert.ok(uninstallSrc.includes(`"${name}"`), `uninstall.ps1 白名单缺少 ${name}`);
  }
  assert.match(uninstallSrc, /Get-ScheduledTask/, 'uninstall.ps1 必须先枚举现有任务');
  assert.match(uninstallSrc, /-ccontains/, 'uninstall.ps1 必须用大小写敏感包含（与 mjs 精确匹配同口径）');
  assert.match(uninstallSrc, /Unregister-ScheduledTask/, 'uninstall.ps1 必须注销任务');
  assert.match(uninstallSrc, /Write-Host\s+"?\s*removed task/, 'uninstall.ps1 删除动作必须进日志');
});

test('源码守卫：control.ps1 的 cleanup 子命令复用同一白名单', () => {
  assert.match(controlSrc, /'cleanup'/, 'control.ps1 必须有 cleanup 子命令（ValidateSet + dispatch）');
  assert.ok(controlSrc.includes('ValidateSet'), 'control.ps1 子命令必须在 ValidateSet 中声明');
  assert.match(controlSrc, /\$taskWhitelist\s*=\s*@\(/, 'control.ps1 必须定义同一白名单');
  for (const name of TASK_WHITELIST) {
    assert.ok(controlSrc.includes(`"${name}"`), `control.ps1 白名单缺少 ${name}`);
  }
  assert.match(controlSrc, /-ccontains/, 'control.ps1 清理必须用大小写敏感包含');
  assert.match(controlSrc, /function Clear-StaleTasks/, 'control.ps1 应有 Clear-StaleTasks 清理函数');
});

test('跨端一致：两个 ps1 的白名单数组与 mjs TASK_WHITELIST 逐字一致', () => {
  // 从 ps1 源码里抠出 @("a", "b", ...) 的字面量，与 mjs 导出比对 ——
  // 防止「改了 mjs 忘了 ps1」造成单测全绿、真机漏删。
  for (const [file, src] of [['uninstall.ps1', uninstallSrc], ['control.ps1', controlSrc]]) {
    const m = /\$taskWhitelist\s*=\s*@\(([^)]*)\)/.exec(src);
    assert.ok(m, `${file} 未找到 $taskWhitelist 定义`);
    const names = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    assert.deepEqual(names, [...TASK_WHITELIST], `${file} 白名单与 scheduled-tasks.mjs 漂移`);
  }
});

test('control.cmd 菜单暴露 cleanup 入口（纯 ASCII + CRLF 由 ps1-encoding 守卫）', () => {
  const cmd = readFileSync(join(root, 'scripts/control.cmd'), 'utf8');
  assert.match(cmd, /call :RUN cleanup/, 'control.cmd 菜单必须有 cleanup 项转发');
  assert.match(cmd, /8\)\s*Cleanup stale tasks/, 'control.cmd 菜单应展示 cleanup 项');
});

// ===========================================================================
// 自重启任务（2026-10-27 真机发现：卸载漏删 → 僵尸任务反复拉起已删文件）
// ===========================================================================

test('isSelfRestartTask：只认严格命名空间 nodeagent-selfrestart-<数字>', () => {
  assert.equal(isSelfRestartTask('nodeagent-selfrestart-1793077118968'), true);
  assert.equal(isSelfRestartTask('nodeagent-selfrestart-123456'), true, '6 位时间戳级仍算');
  // 以下都不是我们注册的名字，绝不能被当成自重启任务
  assert.equal(isSelfRestartTask('nodeagent-selfrestart-'), false, '没有数字');
  assert.equal(isSelfRestartTask('nodeagent-selfrestart-abc123'), false, '非纯数字');
  assert.equal(isSelfRestartTask('nodeagent-selfrestart-123'), false, '位数过短（非时间戳形态）');
  assert.equal(isSelfRestartTask('mynodeagent-selfrestart-123456'), false, '前缀必须从头匹配');
  assert.equal(isSelfRestartTask('nodeagent-selfrestart-123456-extra'), false, '不得带额外后缀');
  assert.equal(isSelfRestartTask(''), false);
  assert.equal(isSelfRestartTask(null), false);
});

test('planTaskCleanup：白名单外的自重启任务纳入清理，且仍然只增不误删', () => {
  const plan = planTaskCleanup([
    'nodeagent',
    'nodeagent-selfrestart-1793077118968',
    'nodeagent-selfrestart-1793077118999',
    'Adobe Acrobat Update Task', // 用户/第三方任务，绝不能碰
    'OneDrive Standalone Update',
    'nodeagent-selfrestart-notatask',
  ]);
  assert.deepEqual(plan, [
    'nodeagent',
    'nodeagent-selfrestart-1793077118968',
    'nodeagent-selfrestart-1793077118999',
  ], '白名单先出、自重启按名字排序，第三方任务一律不出现');
});
