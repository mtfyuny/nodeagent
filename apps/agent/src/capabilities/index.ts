import { CapabilityNames } from '@nodeagent/protocol';
import type { AgentConfig } from '../config.js';
import { systemInfo, systemStatus, processList, serviceList, shellExec, auditList, auditVerify, auditHead, auditAnchor, metricsReport, agentRestart } from './system.js';
import { auditL2 } from './audit-l2.js';
import { appList, appInstall } from './app.js';
import { screenInfo, screenCapture } from './screen.js';
import { windowList, windowFocus, screenFind } from './window.js';
import { screenRecord } from './record.js';
import { taskList, taskGet, taskKill } from './task.js';
import { clipGet, clipSet } from './clipboard.js';
import { eventWatch, eventUnwatch, eventList, eventPoll } from '../events.js';
import { netApply, netConfirm, netStatus } from './network.js';
import { audioGet, audioSet } from './audio.js';
import { agentUpdate } from './selfupdate.js';
import { mouseMove, mouseClick, mouseScroll, mouseDrag, keyType, keyPress, setInputPolicy } from './input.js';
import { fsList, fsStat, fsRead, fsWrite, setFsRoots } from './fs.js';
import { transferSend, transferRecv, setTransferConfig } from './transfer.js';
import { guiAwait } from './await.js';
import { logQuery, monitorStart, monitorReport, monitorStop, monitorList, monitorDelete } from './monitor.js';

export interface HandlerContext {
  /** 连接标识（事件订阅归属 / 断开清理） */
  owner: string;
  /**
   * 调用方身份（`client_id`）。用于**跨控制端隔离**：
   * 事件订阅的 list / unwatch / poll 只暴露给「创建它的那个 client_id」。
   *
   * 为什么按 client_id 而不是连接：同一次工作的多个连接（如 MCP 每次调用新建连接、
   * CLI 的 watch 与 poll 分属两个进程）必须能互相看到自己的订阅，否则语义就断了。
   * psk 模式下 client_id 由客户端自报（配置级约束）；ed25519 + 每客户端独立 PSK 下身份才被真正绑定。
   */
  clientId?: string;
  /** 向该连接推送事件 */
  emit: (evt: unknown) => void;
}

export type CapabilityHandler = (
  args: Record<string, unknown>,
  ctx?: HandlerContext,
) => Promise<unknown>;

/**
 * 装配能力注册表。
 * 输入控制类能力由配置开关（allow_input）统一管控，默认关闭。
 */
export function createCapabilityRegistry(cfg: AgentConfig): Record<string, CapabilityHandler> {
  setInputPolicy({ allowInput: cfg.allow_input === true });
  setFsRoots(cfg.fs_roots);
  setTransferConfig(cfg.transfer);
  return {
    // v1 命令级
    [CapabilityNames.SystemInfo]: systemInfo,
    [CapabilityNames.SystemStatus]: systemStatus,
    [CapabilityNames.ProcessList]: processList,
    [CapabilityNames.ServiceList]: serviceList,
    [CapabilityNames.ShellExec]: shellExec,
    [CapabilityNames.AppList]: appList,
    [CapabilityNames.AppInstall]: appInstall,
    // v2 屏幕感知
    [CapabilityNames.ScreenInfo]: screenInfo,
    [CapabilityNames.ScreenCapture]: screenCapture,
    // v2 输入控制（默认禁用）
    [CapabilityNames.MouseMove]: mouseMove,
    [CapabilityNames.MouseClick]: mouseClick,
    [CapabilityNames.MouseScroll]: mouseScroll,
    [CapabilityNames.MouseDrag]: mouseDrag,
    [CapabilityNames.KeyType]: keyType,
    [CapabilityNames.KeyPress]: keyPress,
    // v1.6.0 等待条件（把盲试变为可断言）
    [CapabilityNames.GuiAwait]: guiAwait,
    // v2.0.0 状态采样（方向二）
    [CapabilityNames.LogQuery]: logQuery,
    [CapabilityNames.MonitorStart]: monitorStart,
    [CapabilityNames.MonitorReport]: monitorReport,
    [CapabilityNames.MonitorStop]: monitorStop,
    [CapabilityNames.MonitorList]: monitorList,
    [CapabilityNames.MonitorDelete]: monitorDelete,
    // v3+ 审计
    [CapabilityNames.AuditList]: auditList,
    // v11 审计防篡改
    [CapabilityNames.AuditVerify]: auditVerify,
    // v2.0.0 审计链外部锚定（防整链重写）
    [CapabilityNames.AuditHead]: auditHead,
    [CapabilityNames.AuditAnchor]: auditAnchor,
    // L2 系统级审计兜底（见 docs/AUDIT-L2.md）
    [CapabilityNames.AuditL2]: auditL2,
    // v13 成功指标
    [CapabilityNames.Metrics]: metricsReport,
    // v5 文件传输
    [CapabilityNames.FsList]: fsList,
    [CapabilityNames.FsStat]: fsStat,
    [CapabilityNames.FsRead]: fsRead,
    [CapabilityNames.FsWrite]: fsWrite,
    // v7 自持能力
    [CapabilityNames.AgentRestart]: agentRestart,
    // v8 GUI 语义（窗口与元素定位）
    [CapabilityNames.WindowList]: windowList,
    [CapabilityNames.WindowFocus]: windowFocus,
    [CapabilityNames.ScreenFind]: screenFind,
    [CapabilityNames.ScreenRecord]: screenRecord,
    // v10 异步任务与剪贴板
    [CapabilityNames.TaskList]: taskList,
    [CapabilityNames.TaskGet]: taskGet,
    [CapabilityNames.TaskKill]: taskKill,
    [CapabilityNames.ClipGet]: clipGet,
    [CapabilityNames.ClipSet]: clipSet,
    // v19 拉取式自更新
    [CapabilityNames.AgentUpdate]: agentUpdate,
    // v17 音频控制
    [CapabilityNames.AudioGet]: audioGet,
    [CapabilityNames.AudioSet]: audioSet,
    // v16 网络变更两阶段提交
    [CapabilityNames.NetApply]: netApply,
    [CapabilityNames.NetConfirm]: netConfirm,
    [CapabilityNames.NetStatus]: netStatus,
    // v12 事件订阅
    [CapabilityNames.EventWatch]: (args, ctx) =>
      eventWatch(args, ctx ?? { owner: 'unknown', emit: () => undefined }),
    [CapabilityNames.EventUnwatch]: eventUnwatch,
    [CapabilityNames.EventList]: eventList,
    [CapabilityNames.EventPoll]: eventPoll,
    // v20 croc 旁路数据面（默认关闭，须 transfer.enabled=true）
    [CapabilityNames.TransferSend]: transferSend,
    [CapabilityNames.TransferRecv]: transferRecv,
  };
}
