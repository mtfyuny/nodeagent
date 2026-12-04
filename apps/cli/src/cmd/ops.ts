/**
 * CLI 命令组：cmd/ops.ts
 *
 * 原为单文件 754 行、11 个互不依赖的命令平铺。现按职责拆为四个兄弟模块，
 * 本文件只做 re-export —— 对外符号集合与签名完全不变，调用方（index.ts）无需改动。
 *
 *   ops-tasks.ts     后台任务 / 并发下发 / 录屏      cmdBg cmdTasks cmdTask cmdFanout cmdRecord
 *   ops-deploy.ts    被控端部署与版本校验            cmdDeploy
 *   ops-events.ts    事件订阅（长连接）              cmdEvents
 *   ops-macro.ts     GUI 宏 / 剪贴板                cmdMacro cmdClip
 *   ops-sampling.ts  状态采样与日志回看              cmdMonitor cmdLog
 */

export { cmdBg, cmdTasks, cmdTask, cmdFanout, cmdRecord } from './ops-tasks.js';
export { cmdDeploy } from './ops-deploy.js';
export { cmdEvents } from './ops-events.js';
export { cmdMacro, cmdClip } from './ops-macro.js';
export { cmdMonitor, cmdLog } from './ops-sampling.js';
