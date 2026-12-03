import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 工作流 pnpm 版本一致性守卫。
 *
 * ## 为什么需要（2026-12-03 实测踩中）
 *
 * 本仓的依赖覆盖（含 CVE 修复的 `overrides`）写在 `pnpm-workspace.yaml`。
 * 但 **pnpm 9 不读该文件的 `overrides` 段** —— 实测用 pnpm 9 生成 lockfile，
 * `overrides:` 段完全为空；用 pnpm 12 生成则完整保留 9 条。
 *
 * 后果不是「装不上」这种显式失败，而是：
 *   `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH: The current "overrides" configuration
 *    doesn't match the value found in the lockfile`
 * 即 `--frozen-lockfile` 直接拒绝安装 —— rust.yml 正是因为写死 `version: 9`
 * 而在本次改动后红了一次，此前一直是绿的（旧 overrides 恰好与 pnpm 9 的
 * 空 overrides 语义不冲突，属于「靠巧合绿着」）。
 *
 * 所以这个守卫守的是**版本一致性**这一可脱离 CI 验证的事实：
 * 所有声明 pnpm 版本的 workflow 必须同版本，且该版本必须 ≥ 10（能读
 * pnpm-workspace.yaml 的 overrides）。
 */

const WF_DIR = join(process.cwd(), '.github', 'workflows');
const MIN_PNPM_MAJOR = 10; // pnpm 10 起 pnpm-workspace.yaml 才承载 overrides

/** 收集所有 workflow 里 `pnpm/action-setup` 后紧跟的 `version:` 声明。 */
function declaredPnpmVersions() {
  const out = [];
  for (const name of readdirSync(WF_DIR).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))) {
    const text = readFileSync(join(WF_DIR, name), 'utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i]?.includes('pnpm/action-setup')) continue;
      // version 应在后续少数几行内（with: 块），取第一个非注释的 version:
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j += 1) {
        const m = /^\s*version:\s*['"]?([^'"#\s]+)['"]?/.exec(lines[j] ?? '');
        if (m) {
          out.push({ file: name, version: m[1] });
          break;
        }
      }
    }
  }
  return out;
}

test('所有 workflow 声明的 pnpm 版本一致（漂移会让 frozen-lockfile 静默失效）', () => {
  const decls = declaredPnpmVersions();
  assert.ok(decls.length >= 3, `应至少找到 3 处 pnpm 版本声明，实际 ${decls.length} 处`);
  const versions = [...new Set(decls.map((d) => d.version))];
  assert.equal(
    versions.length,
    1,
    `workflow 间 pnpm 版本不一致：${decls.map((d) => `${d.file}=${d.version}`).join(', ')}`,
  );
});

test(`workflow 的 pnpm 主版本必须 ≥ ${MIN_PNPM_MAJOR}（否则读不到 pnpm-workspace.yaml 的 overrides）`, () => {
  for (const d of declaredPnpmVersions()) {
    const major = Number(String(d.version).split('.')[0]);
    assert.ok(Number.isFinite(major), `${d.file}: pnpm 版本无法解析 major（${d.version}）`);
    assert.ok(
      major >= MIN_PNPM_MAJOR,
      `${d.file}: pnpm ${d.version} 低于 ${MIN_PNPM_MAJOR} —— 该版本不读 pnpm-workspace.yaml 的 overrides，` +
        `会让 \`pnpm install --frozen-lockfile\` 报 LOCKFILE_CONFIG_MISMATCH`,
    );
  }
});

test('pnpm-workspace.yaml 的 overrides 与 pnpm-lock.yaml 记录的一致（否则 frozen 安装必失败）', () => {
  const ws = readFileSync(join(process.cwd(), 'pnpm-workspace.yaml'), 'utf8');
  const lock = readFileSync(join(process.cwd(), 'pnpm-lock.yaml'), 'utf8');

  /** 从 YAML 文本里取顶层 `overrides:` 块的键值对（只处理本仓这种扁平结构）。 */
  const parseOverrides = (text) => {
    const res = {};
    const lines = text.split('\n');
    let inBlock = false;
    for (const raw of lines) {
      if (/^overrides:\s*$/.test(raw)) {
        inBlock = true;
        continue;
      }
      if (!inBlock) continue;
      if (/^\S/.test(raw)) break; // 遇到下一个顶层键，块结束
      const m = /^\s+['"]?([^'":#]+)['"]?:\s*['"]?([^'"#\s]+)['"]?\s*(?:#.*)?$/.exec(raw);
      if (m) res[m[1].trim()] = m[2].trim();
    }
    return res;
  };

  const fromWs = parseOverrides(ws);
  const fromLock = parseOverrides(lock);

  assert.ok(Object.keys(fromWs).length > 0, 'pnpm-workspace.yaml 应声明 overrides');
  assert.deepEqual(
    fromLock,
    fromWs,
    'pnpm-lock.yaml 的 overrides 与 pnpm-workspace.yaml 不一致 —— ' +
      'CI 的 `--frozen-lockfile` 会拒绝安装。修法：pnpm install --no-frozen-lockfile 重新生成 lockfile',
  );
});
