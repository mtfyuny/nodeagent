import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadMacroFile, runMacro } from '@nodeagent/client';
import { CapabilityNames } from '@nodeagent/protocol';
import { callAndPrint, fail, printJson, withClient } from '../core.js';
import type { Options } from '../types.js';

/**
 * v12 / E4：GUI 宏 —— 把一次成功操作固化为可重放的步骤序列。
 * 子命令：run（回放）/ validate（仅校验文件）/ init（生成示例）
 */

export async function cmdMacro(sub: string | undefined, file: string | undefined, opts: Options): Promise<void> {
  if (sub === 'init') {
    const target = file ?? 'macro.json';
    if (existsSync(target)) fail(`文件已存在: ${target}`);
    const sample = {
      name: '示例：在记事本里打字并复制',
      description: '演示 focus / find / type / key / clip / assert 组合；坐标与文本请按实际调整',
      default_delay_ms: 300,
      steps: [
        { action: 'focus', title: 'Notepad', retry: 3, interval_ms: 800 },
        { action: 'key', keys: ['ctrl', 'a'] },
        { action: 'key', keys: ['delete'] },
        { action: 'type', text: '宏回放演示 ${STAMP:-demo}' },
        { action: 'sleep', ms: 300 },
        { action: 'key', keys: ['ctrl', 'a'] },
        { action: 'key', keys: ['ctrl', 'c'] },
        { action: 'clip', expect: '宏回放演示' },
        { action: 'assert', kind: 'window', text: 'Notepad' },
      ],
    };
    writeFileSync(target, JSON.stringify(sample, null, 2) + '\n');
    console.log(`✓ 已生成示例宏: ${target}`);
    console.log('  试用: nodeagent --node=<设备> macro run ' + target + ' --var STAMP=hello');
    return;
  }

  if (!file) fail('用法: nodeagent macro run <文件.json> [--var k=v] / macro validate <文件.json> / macro init [文件.json]');
  if (!existsSync(file)) fail(`宏文件不存在: ${file}`);

  const macro = loadMacroFile(file);

  if (sub === 'validate') {
    const actions = macro.steps.map((s) => String(s['action'] ?? '?'));
    console.log(`✓ 语法有效：${macro.steps.length} 个步骤`);
    console.log(`  名称: ${macro.name ?? '(未命名)'}`);
    console.log(`  步骤: ${actions.join(' → ')}`);
    return;
  }

  // 解析 --var k=v
  const vars: Record<string, string> = {};
  for (const kv of opts.vars ?? []) {
    const i = kv.indexOf('=');
    if (i <= 0) fail(`--var 需为 k=v 形式: ${kv}`);
    vars[kv.slice(0, i)] = kv.slice(i + 1);
  }

  await withClient(async (c) => {
    const outDir = opts.out ?? '.';
    const t0 = Date.now();
    const res = await runMacro(
      {
        client: c,
        saveCapture: opts.out
          ? (name, b64) => {
              const p = join(outDir, name);
              writeFileSync(p, Buffer.from(b64, 'base64'));
              return p;
            }
          : undefined,
        log: (m) => console.error(m),
      },
      macro,
      vars,
    );

    if (opts.json) {
      printJson(res);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    console.log(`宏「${res.name}」共 ${macro.steps.length} 步，耗时 ${Date.now() - t0}ms\n`);
    for (const s of res.steps) {
      const mark = s.ok ? '✓' : '✗';
      console.log(`  ${mark} [${String(s.index).padStart(2)}] ${s.action.padEnd(8)} ${String(s.ms + 'ms').padStart(7)}  ${s.detail ?? ''}`);
    }
    if (res.ok) {
      console.log('\n✓ 全部步骤通过');
    } else {
      console.error(`\n✗ 在第 ${res.failed_at} 步失败，宏已中止`);
      process.exitCode = 1;
    }
  });
}

/** v13：成功指标（对齐 PRD 2.2 四项验收指标）。 */

export async function cmdClip(opts: Options): Promise<void> {
  // 图片上传：从本地文件读入（避免超长命令行参数）
  if (opts.imageFile) {
    const p = opts.imageFile;
    if (!existsSync(p)) fail(`文件不存在: ${p}`);
    const b64 = readFileSync(p).toString('base64');
    await withClient((c) =>
      callAndPrint(c, CapabilityNames.ClipSet, { image_base64: b64 }, opts.json, (data) => {
        const d = data as { written_bytes: number };
        console.log(`✓ 图片已写入剪贴板（${d.written_bytes} 字节）`);
      }),
    );
    return;
  }
  if (opts.set !== undefined) {
    await withClient((c) =>
      callAndPrint(c, CapabilityNames.ClipSet, { text: opts.set }, opts.json, (data) => {
        const d = data as { written: number };
        console.log(`✓ 已写入剪贴板 ${d.written} 字符`);
      }),
    );
    return;
  }
  // 图片下载：--out 指定保存路径
  if (opts.out) {
    await withClient((c) =>
      callAndPrint(c, CapabilityNames.ClipGet, { format: 'image' }, opts.json, (data) => {
        const d = data as { image_base64: string; bytes: number; format: string };
        writeFileSync(opts.out!, Buffer.from(d.image_base64, 'base64'));
        console.log(`✓ 剪贴板图片已保存 ${opts.out}（${d.bytes} 字节，${d.format}）`);
      }),
    );
    return;
  }
  await withClient((c) =>
    callAndPrint(c, CapabilityNames.ClipGet, { format: opts.format ?? 'auto' }, opts.json, (data) => {
      const d = data as {
        type?: string;
        text?: string;
        bytes?: number;
        image_base64?: string;
      };
      if (d.type === 'image') {
        console.log(`(剪贴板为图片，${d.bytes} 字节；用 --out <路径> 保存)`);
        return;
      }
      if (d.text) console.log(d.text);
      else console.log('(剪贴板为空或非文本)');
    }),
  );
}
