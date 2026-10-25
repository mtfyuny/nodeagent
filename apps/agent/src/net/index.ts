/**
 * 被控端出网模块（桶文件）—— 导出面收敛。
 *
 * 目前只有代理出网（`proxy.ts`）。将来若新增其它出网能力（如镜像探测），
 * 也从这里统一导出，调用方只依赖本文件，不直接深入子模块。
 *
 * 依赖纪律：本目录下的模块**只依赖 node 内置模块**，不 import 项目内任何模块 ——
 * 保证可被单测独立加载、依赖方向严格单向（capabilities/* → net/）。
 */

export {
  normalizeProxyUrl,
  isBypassed,
  isLoopbackTarget,
  pickEnvProxy,
  parseScutilProxy,
  parseRegQueryProxy,
  detectSystemProxy,
  systemProxy,
  __resetSystemProxyCache,
  resolveProxy,
  tunnelConnection,
  httpGet,
  type SystemProxyInfo,
  type ProxyResolution,
  type HttpResponse,
  type CommandRunner,
} from './proxy.js';
