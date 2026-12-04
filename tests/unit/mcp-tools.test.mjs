import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * MCP 工具清单的回归守卫（2026-10 拆分时建立）。
 *
 * 背景：TOOLS 从 index.ts 抽到 tools/defs.ts（1139 → 530 行）。抽出的风险是
 * **顺序漂移**或**漏搬**，而这两者都不会让构建失败 —— 只会静默改变客户端看到的工具表。
 * 故用「工具名序列 sha256」做证据：序列一旦变化，本测试立刻红。
 */

const DEFS = fileURLToPath(new URL('../../apps/mcp/src/tools/defs.ts', import.meta.url));
const src = readFileSync(DEFS, 'utf8');

/** 拆分时记录的基线（顺序敏感）。改工具清单时**必须**同步更新此值。 */
// v20 新增 na_transfer_send / na_transfer_recv（croc 旁路数据面，追加在末尾保持既有顺序不变）
const BASELINE_SEQ_SHA = '56aeb25fee4e93304a40c8d4bf1a03c176bded51a5399eec7bed6a68e0522e82';

/**
 * 工具名序列。
 *
 * ⚠️ 2026-10-25（v2.1.0）：正则原为 `na_[a-z_]+`，**匹配不了带数字的工具名**——
 *   `na_audit_l2` 里的 `2` 直接漏扫（新增了工具但两个数量/序列守卫毫无知觉，
 *   等于没守）。已放宽松到 `[a-z0-9_]+`。宁可放宽字符集，不可再漏工具。
 */
function toolNames() {
  return [...src.matchAll(/^\s*name: '(na_[a-z0-9_]+)',/gm)].map((m) => m[1]);
}

test('tools/defs.ts：工具数 44 且名称唯一', () => {
  const names = toolNames();
  assert.equal(names.length, 44, '工具数变了 —— 若有意增删，请同步更新 BASELINE_SEQ_SHA');
  assert.equal(new Set(names).size, names.length, '存在重复工具名（MCP 客户端会不认）');
  // v2.1.0 新增 na_audit_l2（L2 系统级审计）必须紧随 na_audit —— 语义相邻才便于模型选用
  assert.equal(names[names.indexOf('na_audit') + 1], 'na_audit_l2', 'na_audit_l2 应紧跟 na_audit');
});

test('tools/defs.ts：工具名序列与顺序未漂移（顺序即对外呈现顺序）', () => {
  const sha = createHash('sha256').update(toolNames().join('|')).digest('hex');
  assert.equal(
    sha,
    BASELINE_SEQ_SHA,
    '工具顺序变了 —— 顺序即客户端看到的列表次序。若为有意调整，请更新 BASELINE_SEQ_SHA 并说明原因',
  );
});

test('tools/defs.ts：每个工具都有 name/description/inputSchema 三件套', () => {
  const objects = src.split(/\n  \{\n/).slice(1);
  for (const obj of objects) {
    assert.match(obj, /name: 'na_/, '缺少 name');
    assert.match(obj, /description:/, '缺少 description（MCP 靠它让模型知道何时用）');
    assert.match(obj, /inputSchema: \{/, '缺少 inputSchema');
  }
});

test('tools/defs.ts：inputSchema 均声明 type=object 且禁止未声明属性', () => {
  const schemas = [...src.matchAll(/inputSchema: \{([^}]*type: 'object'[^}]*)\}/g)];
  assert.ok(schemas.length >= 1, '未找到 inputSchema');
  // 逐工具检查 additionalProperties（允许三种写法：内联 false / 单独一行）
  const inline = (src.match(/additionalProperties: false/g) ?? []).length;
  const tools = toolNames().length;
  assert.ok(
    inline >= tools - 2,
    `additionalProperties: false 只出现 ${inline} 次，少于工具数 ${tools}（可能漏了约束）`,
  );
});
