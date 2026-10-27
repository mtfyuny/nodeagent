<script setup lang="ts">
import { computed, h, onMounted, ref } from "vue";
import {
  NCard,
  NDataTable,
  NButton,
  NSpace,
  NInputNumber,
  NSelect,
  NText,
  NTag,
  NEmpty,
  NAlert,
  NPopconfirm,
  NDescriptions,
  NDescriptionsItem,
  useMessage,
  type DataTableColumns,
} from "naive-ui";
import { useConnStore } from "../stores/conn";
import type { AuditEntry, AuditListResult, AuditVerifyResult, AuditL2Result } from "../types";
import { formatTime } from "../utils/format";

const conn = useConnStore();
const msg = useMessage();

const entries = ref<AuditEntry[]>([]);
const total = ref(0);
const limit = ref(100);
const typeFilter = ref<string | null>(null);
const loading = ref(false);
const verify = ref<AuditVerifyResult | null>(null);

/**
 * 审计筛选项（取值必须是 `@nodeagent/protocol` 里 `AUDIT_FILTER_TYPES` 的一员）。
 *
 * ⚠️ C-01（v2.0.3 修）：这里原本列了 11 个**细粒度**取值（`auth.success`、`acl.denied`…），
 *    而协议 manifest 的 enum 只有 `['invoke','auth','acl','agent']` → 被控端 schema 校验把
 *    除 `invoke` 外的**全部**取值判成 `E_PARAM_INVALID`：下拉框形同虚设，且**不报类型错**。
 *
 *    改用**粗粒度前缀**：被控端按 `entry.type.startsWith(query)` 过滤，所以
 *    `agent` 一次覆盖 `agent.start/stop/update/error`，`request` 覆盖新增的 `request.rejected`。
 *    覆盖面更全（每个审计类型都能被至少一项筛到），下拉框也不必膨胀成二十几项。
 *    防漂移由 `tests/unit/audit-filter.test.mjs` 钉死（正反双向都比对真源）。
 */
const typeOptions = [
  { label: "全部", value: "" },
  { label: "调用 invoke", value: "invoke" },
  { label: "认证 auth", value: "auth" },
  { label: "ACL 拒绝 acl", value: "acl" },
  { label: "能力被禁 capability", value: "capability" },
  { label: "限速 rate", value: "rate" },
  { label: "网络 net", value: "net" },
  { label: "agent 生命周期 agent", value: "agent" },
  { label: "会话 session", value: "session" },
  { label: "被拒请求 request", value: "request" },
];

const cols: DataTableColumns<AuditEntry> = [
  { title: "时间", key: "ts", width: 180, render: (r) => formatTime(r.ts) },
  {
    title: "类型",
    key: "type",
    width: 150,
    render: (r) => {
      const t = r.type ?? "-";
      const kind = t.includes("denied") || t.includes("failure") || t.includes("deny") ? "error" : "default";
      return h(NTag, { size: "small", type: kind }, { default: () => t });
    },
  },
  { title: "调用方", key: "client_id", width: 110 },
  { title: "来源", key: "remote", width: 120 },
  { title: "能力", key: "capability", ellipsis: { tooltip: true } },
  {
    title: "状态",
    key: "status",
    width: 90,
    render: (r) => {
      if (!r.status) return "-";
      const kind = r.status === "ok" ? "success" : "error";
      return h(NTag, { size: "small", type: kind }, { default: () => r.status });
    },
  },
  { title: "耗时", key: "duration_ms", width: 90, render: (r) => (r.duration_ms != null ? `${r.duration_ms}ms` : "-") },
  {
    title: "参数摘要",
    key: "args_digest",
    width: 170,
    ellipsis: { tooltip: true },
    render: (r) => r.args_digest ?? "-",
  },
  {
    title: "说明",
    key: "reason",
    ellipsis: { tooltip: true },
    render: (r) => r.reason || r.error || "-",
  },
];

async function load() {
  loading.value = true;
  try {
    const args: Record<string, unknown> = { limit: limit.value };
    if (typeFilter.value) args.type = typeFilter.value;
    const r = await conn.ok<AuditListResult>("system.audit.list", args);
    entries.value = r.entries ?? [];
    total.value = r.total ?? entries.value.length;
  } catch (e) {
    msg.error(`加载审计失败：${e}`);
  } finally {
    loading.value = false;
  }
}

async function runVerify() {
  try {
    verify.value = await conn.ok<AuditVerifyResult>("system.audit.verify", {});
  } catch (e) {
    msg.error(`校验失败：${e}`);
  }
}

async function exportJsonl() {
  const text = entries.value.map((e) => JSON.stringify(e)).join("\n");
  try {
    await navigator.clipboard.writeText(text);
    msg.success(`已复制 ${entries.value.length} 条到剪贴板`);
  } catch {
    msg.warning("剪贴板不可用");
  }
}

// ---------- L2 系统级审计（system.audit.l2，仅 Windows）----------

/**
 * L2 补的是 L1 结构上记不到的那块：攻击者绕过 agent 直接操作、或把 agent 停掉时，
 * 上面的审计表全盲。L2 采集操作系统自己的审计事件（Windows Security 日志）归一化落盘。
 *
 * ⚠️ 信任边界：采集器与 agent 同权限，本地 audit-l2.log 只是归一化副本，
 * 防篡改依赖把记录转发出机（界面文案已如实说明，不夸大）。
 */
const l2Loading = ref(false);
const l2Result = ref<AuditL2Result | null>(null);
const l2SinceHours = ref(24);
const l2Limit = ref(1000);

async function runL2(action: "status" | "enable" | "collect" | "verify") {
  l2Loading.value = true;
  try {
    const args: Record<string, unknown> = { action };
    if (action === "collect") {
      args.since = Date.now() - l2SinceHours.value * 3600 * 1000;
      args.limit = l2Limit.value;
    }
    l2Result.value = await conn.ok<AuditL2Result>("system.audit.l2", args);
  } catch (e) {
    // 平台不支持时错误信息里已带「仅支持 Windows」—— 原样透出，不包装
    msg.error(`L2 ${action} 失败：${e}`);
    l2Result.value = null;
  } finally {
    l2Loading.value = false;
  }
}

/** 把 L2 返回（四 action 属性并集，只出现本次相关字段）摊成描述列表。 */
const l2Rows = computed(() => {
  const r = l2Result.value;
  if (!r) return [];
  const rows: { label: string; text: string }[] = [];
  const push = (label: string, v: string | number | boolean | undefined | null) => {
    if (v === undefined || v === null) return;
    rows.push({ label, text: typeof v === "boolean" ? (v ? "是" : "否") : String(v) });
  };
  // status
  push("平台", r.platform);
  push("受支持", r.supported);
  push("禁用旧版策略", r.legacy_policy_disabled);
  push("命令行记录", r.cmdline_logging);
  push("已装 Sysmon", r.sysmon_installed);
  push("副本文件", r.file);
  push("副本存在", r.file_exists);
  // enable
  push("已启用", r.enabled);
  push("已开启子类", r.policies?.join("、"));
  push("提示", r.hint);
  // collect
  push("采集到", r.collected);
  push("已落盘", r.written);
  push("起始时间", r.since != null ? formatTime(r.since) : undefined);
  push("条数上限", r.limit);
  // verify
  push("校验通过", r.ok);
  push("已校验", r.checked);
  if (r.broken_at) {
    push(
      "首个断点",
      r.broken_at.file
        ? `${r.broken_at.file} 第 ${r.broken_at.line ?? "?"} 行${r.broken_at.reason ? `（${r.broken_at.reason}）` : ""}`
        : `第 ${r.broken_at.line ?? "?"} 行${r.broken_at.reason ? `（${r.broken_at.reason}）` : ""}`,
    );
  }
  // 说明类放最后
  push("说明", r.note);
  return rows;
});

onMounted(() => {
  if (conn.connected) load();
});
</script>

<template>
  <div v-if="!conn.connected">
    <n-empty :show-icon="false" description="请先在「设备管理」页连接被控端" style="margin-top: 80px" />
  </div>

  <div v-else class="wrap">
    <n-card size="small">
      <template #header>
        <n-space align="center">
          <span>审计日志</span>
          <n-text depth="3" style="font-size: 12px">共 {{ total }} 条</n-text>
        </n-space>
      </template>
      <template #header-extra>
        <n-space align="center">
          <n-select
            v-model:value="typeFilter"
            :options="typeOptions"
            size="small"
            style="width: 190px"
            @update:value="load"
          />
          <n-input-number v-model:value="limit" :min="10" :max="2000" :step="50" size="small" style="width: 110px" />
          <n-button size="small" :loading="loading" @click="load">刷新</n-button>
          <n-button size="small" @click="runVerify">完整性校验</n-button>
          <n-button size="small" @click="exportJsonl">导出</n-button>
        </n-space>
      </template>

      <n-alert
        v-if="verify"
        :type="verify.ok ? 'success' : 'error'"
        style="margin-bottom: 12px"
      >
        完整性校验：{{ verify.ok ? "通过" : "发现问题" }} · 已校验 {{ verify.checked }} 条
        <template v-if="verify.legacy"> · 跳过 {{ verify.legacy }} 条历史条目</template>
        <template v-if="verify.broken_at">
          · 首个断点：{{ verify.broken_at.file }} 第 {{ verify.broken_at.line }} 行
          <template v-if="verify.broken_at.reason">（{{ verify.broken_at.reason }}）</template>
        </template>
      </n-alert>

      <n-empty :show-icon="false" v-if="!entries.length" description="暂无审计记录" size="small" />
      <n-data-table v-else :columns="cols" :data="entries" :bordered="false" size="small" :max-height="560" />
    </n-card>

    <n-card size="small" style="margin-top: 12px">
      <template #header>
        <n-space align="center">
          <span>L2 系统级审计</span>
          <n-text depth="3" style="font-size: 12px">操作系统自己的审计事件（Windows Security 日志）</n-text>
          <n-tag size="small" :type="conn.isWindows ? 'info' : 'warning'">
            {{ conn.isWindows ? "当前被控端受支持" : "仅 Windows" }}
          </n-tag>
        </n-space>
      </template>
      <template #header-extra>
        <n-space align="center">
          <n-button size="small" :loading="l2Loading" :disabled="!conn.platformReady" @click="runL2('status')">
            查状态
          </n-button>
          <n-button size="small" :loading="l2Loading" :disabled="!conn.platformReady" @click="runL2('collect')">
            拉取采集
          </n-button>
          <n-button size="small" :loading="l2Loading" :disabled="!conn.platformReady" @click="runL2('verify')">
            校验 L2 链
          </n-button>
          <n-popconfirm :show-icon="false" @positive-click="runL2('enable')">
            <template #trigger>
              <n-button size="small" type="warning" :loading="l2Loading" :disabled="!conn.platformReady">
                启用策略
              </n-button>
            </template>
            将开启 Windows 高级审计策略（进程创建 4688 / 登录 4624/4625 / 进程终止 4689）并记录命令行。
            需要<strong>管理员权限</strong>，未提权会被拒。确定？
          </n-popconfirm>
        </n-space>
      </template>

      <n-alert v-if="conn.nodeOs && !conn.isWindows" type="warning" style="margin-bottom: 12px">
        被控端当前为 {{ conn.nodeOs }} —— L2 采集仅落地 Windows（Linux auditd / macOS ESF 未实现，原因见
        docs/AUDIT-L2.md）。按钮已禁用，避免点了才报错。
      </n-alert>
      <n-alert v-else type="default" style="margin-bottom: 12px">
        L1 只记录经过 agent 的调用；攻击者绕过 agent、或把 agent 停掉时 L1 全盲，L2 补的正是这块。
        本地副本防篡改价值有限，真正的独立性依赖把记录<strong>转发出机</strong>。
      </n-alert>

      <!-- 采集参数始终可见：早前它在 `v-if="l2Rows.length"` 里面，
           必须先出一次结果才出现输入框 —— 用户想「先设窗口 72h 再采集」做不到，
           只能先点一次默认参数再改。参数与结果的生命周期无关，故拆开。 -->
      <n-space align="center" style="margin-bottom: 8px">
        <n-text depth="3" style="font-size: 12px">采集窗口（小时）</n-text>
        <n-input-number
          v-model:value="l2SinceHours"
          :min="1"
          :max="720"
          :step="1"
          size="small"
          style="width: 110px"
        />
        <n-text depth="3" style="font-size: 12px">条数上限</n-text>
        <n-input-number
          v-model:value="l2Limit"
          :min="1"
          :max="5000"
          :step="100"
          size="small"
          style="width: 120px"
        />
      </n-space>

      <n-space v-if="l2Rows.length" vertical size="small">
        <n-descriptions :column="2" size="small" label-placement="left" bordered>
          <n-descriptions-item v-for="row in l2Rows" :key="row.label" :label="row.label">
            {{ row.text }}
          </n-descriptions-item>
        </n-descriptions>
      </n-space>
      <n-empty
        v-else-if="!l2Loading"
        :show-icon="false"
        description="点「查状态」查看被控端审计策略是否已启用"
        size="small"
      />
    </n-card>
  </div>
</template>

<style scoped>
.wrap {
  max-width: 1200px;
}
</style>
