import { CapabilityNames } from '@nodeagent/protocol';
import { resolveNodeSelector } from '@nodeagent/client';
import { callAndPrint, fail, getClientConfig, printJson, withClient } from '../core.js';
import type { Options } from '../types.js';

// CLI 命令组：后台任务 / 并发下发 / 录屏（自 ops.ts 拆出）
export async function cmdBg(command: string, opts: Options): Promise<void> {
  await withClient((c) =>
    callAndPrint(
      c,
      CapabilityNames.ShellExec,
      { command, async: true, timeout_ms: opts.timeoutMs ? Number(opts.timeoutMs) : undefined },
      opts.json,
      (data) => {
        const d = data as { task_id: string; state: string };
        console.log(`✓ 后台任务已启动: ${d.task_id}（${d.state}）`);
        console.log('  查询: nodeagent task ' + d.task_id);
        console.log('  终止: nodeagent task ' + d.task_id + ' --kill');
      },
    ),
  );
}

export async function cmdTasks(opts: Options): Promise<void> {
  await withClient((c) =>
    callAndPrint(c, CapabilityNames.TaskList, {}, opts.json, (data) => {
      const rows = (data as { tasks: Array<{ task_id: string; state: string; duration_ms: number; exit_code?: number }> }).tasks;
      if (rows.length === 0) {
        console.log('当前没有后台任务');
        return;
      }
      console.log(`${'任务ID'.padEnd(26)} ${'状态'.padEnd(9)} ${'耗时'.padStart(9)}  退出码`);
      for (const t of rows) {
        console.log(
          `${t.task_id.padEnd(26)} ${t.state.padEnd(9)} ${String(t.duration_ms + 'ms').padStart(9)}  ${t.exit_code ?? '-'}`,
        );
      }
    }),
  );
}

export async function cmdTask(taskId: string, opts: Options): Promise<void> {
  if (opts.kill) {
    await withClient((c) =>
      callAndPrint(c, CapabilityNames.TaskKill, { task_id: taskId }, opts.json, (data) => {
        const d = data as { killed: boolean };
        console.log(d.killed ? `✓ 已终止 ${taskId}` : `任务 ${taskId} 已不在运行`);
      }),
    );
    return;
  }
  const offset = opts.offset ? Number(opts.offset) : 0;
  await withClient((c) =>
    callAndPrint(
      c,
      CapabilityNames.TaskGet,
      { task_id: taskId, offset },
      opts.json,
      (data) => {
        const d = data as {
          state: string;
          exit_code: number | null;
          duration_ms: number;
          data: string;
          offset: number;
          total_bytes: number;
        };
        if (d.data) console.log(d.data);
        console.error(
          `[${d.state} · ${d.duration_ms}ms · 已读 ${d.offset}/${d.total_bytes} 字节${d.exit_code !== null && d.state !== 'running' ? ` · 退出码 ${d.exit_code}` : ''}]`,
        );
        if (d.state === 'running' && d.offset < d.total_bytes) {
          console.error('  续读: nodeagent task ' + taskId + ' --offset ' + d.offset);
        }
      },
    ),
  );
}

/**
 * v11 / C5：把一个能力并发下发到多台设备并汇总结果。
 * 每台设备独立连接、互不阻塞（allSettled），任一失败不影响其他。
 */

export async function cmdFanout(capability: string, opts: Options): Promise<void> {
  const cfg = getClientConfig();
  const names = (opts.nodes ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const selector = names.length > 0 ? names : Object.keys(cfg.nodes);
  // v12：支持 @组名（组内可嵌套引用其它组）
  const { nodes: targets, resolvedGroups } = resolveNodeSelector(cfg, selector);
  if (targets.length === 0) fail('没有可用的设备，请先 nodeagent connect 或检查分组定义');
  for (const [g, members] of Object.entries(resolvedGroups)) {
    if (members.length === 0) fail(`分组「${g}」为空或不存在（可用: ${Object.keys(cfg.groups ?? {}).join(', ') || '无'}）`);
  }

  let args: Record<string, unknown> = {};
  if (opts.args) {
    try {
      args = JSON.parse(opts.args) as Record<string, unknown>;
    } catch {
      fail('--args 需为合法 JSON，例如 --args {"limit":5}');
    }
  }

  const started = Date.now();
  const results = await Promise.allSettled(
    targets.map(async (n) => {
      const t0 = Date.now();
      const data = await withClient(async (c) => {
        const r = await c.invoke(capability, args, Number(opts.timeoutMs ?? 60_000));
        if (r.status === 'failed') throw new Error(`${r.error?.name}: ${r.error?.message}`);
        return r.data;
      }, n);
      return { node: n, ms: Date.now() - t0, data };
    }),
  );

  if (opts.json) {
    printJson(
      results.map((r, i) =>
        r.status === 'fulfilled'
          ? { node: r.value.node, ok: true, ms: r.value.ms, data: r.value.data }
          : { node: targets[i], ok: false, error: String(r.reason) },
      ),
    );
    return;
  }

  console.log(`并发下发 ${capability} → ${targets.length} 台设备（总耗时 ${Date.now() - started}ms）\n`);
  results.forEach((r, i) => {
    const name = (targets[i] ?? '?').padEnd(16);
    if (r.status === 'fulfilled') {
      const preview = JSON.stringify(r.value.data);
      console.log(`  ✓ ${name} ${String(r.value.ms + 'ms').padStart(7)}  ${preview.slice(0, 150)}`);
    } else {
      console.log(`  ✗ ${name} ${'—'.padStart(7)}  ${String(r.reason).slice(0, 150)}`);
    }
  });
}

export async function cmdRecord(opts: Options): Promise<void> {
  const args: Record<string, unknown> = {};
  if (opts.duration) args['duration_ms'] = Number(opts.duration);
  if (opts.fps) args['fps'] = Number(opts.fps);
  if (opts.scale) args['scale'] = Number(opts.scale);
  if (opts.region) {
    const n = opts.region.split(',').map(Number);
    if (n.length !== 4 || n.some((v) => !Number.isFinite(v))) fail('region 格式应为 "x,y,width,height"');
    args['region'] = { x: n[0], y: n[1], width: n[2], height: n[3] };
  }
  await withClient((c) =>
    callAndPrint(c, CapabilityNames.ScreenRecord, args, opts.json, (data) => {
      const d = data as { dir: string; frames: number; fps: number; elapsed_ms: number; video_path?: string; frames_only: boolean };
      console.log(`✓ 录制完成：${d.frames} 帧 @ ${d.fps}fps（${d.elapsed_ms}ms）`);
      console.log(`  目录: ${d.dir}`);
      if (d.video_path) console.log(`  视频: ${d.video_path}`);
      else if (d.frames_only) console.log('  提示: 无 ffmpeg，用 `nodeagent pull` 或 `nodeagent ls` 取回帧');
    }),
  );
}
