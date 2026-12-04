import type { CapabilityDescriptor } from '../../messages.js';
import { CapabilityNames } from '../names.js';

/**
 * transfer 组能力清单（v20 croc 旁路数据面）。
 *
 * 风险定为 high：可搬动 GB 级数据、默认关闭（transfer.enabled），
 * 且接收路径固定在 recv_root —— 仍需被控端显式开启 + ACL 授权。
 */
export const TRANSFER_CAPABILITIES: CapabilityDescriptor[] = [
  {
    name: CapabilityNames.TransferSend,
    version: '1.0',
    description:
      '从被控端发送大文件/目录（croc 旁路数据面，P2P 优先）。控制面须先下发强随机 code；被控端还需配置 transfer.relays。',
    risk: 'high',
    params_schema: {
      type: 'object',
      properties: {
        code: { type: 'string', minLength: 16, description: '控制面生成的强随机配对码（>=16 字符）' },
        path: { type: 'string', minLength: 1, description: '被控端本地文件或目录（受 fs_roots 约束）' },
        relay: { type: 'string', description: '可选：显式指定 relay host:port；否则取配置列表第一个（固定选路）' },
        transport: {
          type: 'string',
          enum: ['relay', 'derp'],
          description: 'relay=自建中转（默认，稳定可控）；derp=Tailcat P2P 直连（需可访问 tailcat.dev）',
        },
        timeout_ms: { type: 'integer', minimum: 1, description: '超时毫秒，默认 30 分钟' },
      },
      required: ['code', 'path'],
      additionalProperties: false,
    },
    returns_schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        role: { type: 'string', enum: ['send'] },
        path: { type: 'string' },
        bytes: { type: 'integer', description: '文件字节数' },
        sha256: { type: 'string', description: '发送前源文件摘要，供对端复核' },
        transport: { type: 'string', enum: ['relay', 'derp'] },
        relay: { type: 'string' },
        duration_ms: { type: 'integer' },
      },
    },
  },
  {
    name: CapabilityNames.TransferRecv,
    version: '1.0',
    description:
      '被控端接收大文件（croc 旁路数据面）。落地目录固定为 transfer.recv_root，不信任 croc 给的路径；传完按 expected_sha256 复核。',
    risk: 'high',
    params_schema: {
      type: 'object',
      properties: {
        code: { type: 'string', minLength: 16, description: '控制面生成的强随机配对码（>=16 字符）' },
        relay: { type: 'string', description: '可选：显式指定 relay host:port' },
        transport: { type: 'string', enum: ['relay', 'derp'] },
        expected_name: { type: 'string', description: '期望文件名（只取 basename，防目录穿越）' },
        expected_sha256: { type: 'string', description: '期望 sha256，传完比对；不一致即 failed' },
        timeout_ms: { type: 'integer', minimum: 1 },
      },
      required: ['code'],
      additionalProperties: false,
    },
    returns_schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        role: { type: 'string', enum: ['recv'] },
        path: { type: 'string' },
        bytes: { type: 'integer' },
        sha256: { type: 'string' },
        sha256_verified: { type: 'boolean', description: '给了 expected_sha256 时才有值' },
        transport: { type: 'string', enum: ['relay', 'derp'] },
        relay: { type: 'string' },
        duration_ms: { type: 'integer' },
      },
    },
  },
];
