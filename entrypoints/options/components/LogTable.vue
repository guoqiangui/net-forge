<script setup lang="ts">
import { ref } from 'vue';
import type { ProxyLogEntry } from '@/lib/types';

const props = defineProps<{
  logs: ProxyLogEntry[];
  pauseLogging: boolean;
}>();

const emit = defineEmits<{
  clear: [];
  togglePause: [value: boolean];
  mockRule: [log: ProxyLogEntry];
}>();

const expandedId = ref<string | null>(null);
const copiedId = ref<string | null>(null);

function toggleExpand(id: string) {
  expandedId.value = expandedId.value === id ? null : id;
}

function formatTime(ts: number) {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

function statusClass(log: ProxyLogEntry) {
  if (!log.handled) return 's-skip';
  const finalOk = log.status !== undefined ? log.status >= 200 && log.status < 300 : log.ok;
  return finalOk ? 's-ok' : 's-err';
}

function statusText(log: ProxyLogEntry) {
  if (!log.handled) return '未代发';
  if (log.modified && log.originalStatus !== undefined && log.originalStatus !== log.status) {
    return `${log.originalStatus}→${log.status ?? '?'}`;
  }
  if (log.status) return `${log.status}`;
  return '网络错';
}

function statusTitle(log: ProxyLogEntry): string {
  if (log.modified) return `原始状态 ${log.originalStatus} → 改写后状态 ${log.status}`;
  return '';
}

function toCurl(log: ProxyLogEntry): string {
  const parts = [`curl -i -X ${log.method}`];
  for (const [k, v] of log.reqHeaders ?? []) {
    parts.push(`-H "${k.replace(/"/g, '\\"')}: ${v.replace(/"/g, '\\"')}"`);
  }
  if (log.reqBodyPreview) {
    parts.push(`--data-raw '${log.reqBodyPreview.replace(/'/g, "'\\''")}'`);
  }
  parts.push(`"${log.url}"`);
  return parts.join(' \\\n  ');
}

async function copyCurl(log: ProxyLogEntry) {
  try {
    await navigator.clipboard.writeText(toCurl(log));
    copiedId.value = log.id;
    setTimeout(() => {
      if (copiedId.value === log.id) copiedId.value = null;
    }, 1500);
  } catch {
    // ignore
  }
}
</script>

<template>
  <div class="log-panel">
    <div class="toolbar">
      <div class="left">
        <label class="chk">
          <input
            type="checkbox"
            :checked="pauseLogging"
            @change="(e) => emit('togglePause', (e.target as HTMLInputElement).checked)"
          />
          暂停记录日志
        </label>
        <span class="muted">共 {{ logs.length }} 条（最多保留最近 200 条，仅存于当前浏览器会话）</span>
      </div>
      <div class="right">
        <button class="btn btn-sm btn-default" @click="emit('clear')">清空日志</button>
      </div>
    </div>

    <div v-if="logs.length === 0" class="empty-box">
      暂无记录。代发请求与被改写的直连请求都会显示在这里。
    </div>

    <div v-else class="log-table-wrap">
      <table class="log-table">
      <thead>
        <tr>
          <th style="width: 90px">时间</th>
          <th style="width: 70px">方法</th>
          <th style="width: 100px">状态</th>
          <th>URL</th>
          <th style="width: 170px">来源 / 命中规则</th>
          <th style="width: 80px">耗时</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="log in logs" :key="log.id">
          <tr class="row-main" @click="toggleExpand(log.id)">
            <td class="mono">{{ formatTime(log.time) }}</td>
            <td><span class="method-tag">{{ log.method }}</span></td>
            <td>
              <span class="status-pill" :class="statusClass(log)" :title="statusTitle(log)">{{ statusText(log) }}</span>
            </td>
            <td class="url-cell" :title="log.url">{{ log.url }}</td>
            <td class="rule-cell">
              <span v-if="log.modified" class="tag-pill tag-mod" :title="(log.rewriteRules || []).join(', ')">已改写</span>
              <span v-if="log.channel === 'direct'" class="tag-pill tag-direct">直连</span>
              <span class="rule-name ellipsis" :title="log.ruleName || log.reason || ''">
                {{ log.modified ? (log.rewriteRules?.[0] || '改写规则') : (log.ruleName || (log.channel === 'direct' ? '本地直连' : log.reason) || '—') }}
              </span>
            </td>
            <td class="mono">{{ log.elapsedMs !== undefined ? log.elapsedMs + ' ms' : '—' }}</td>
          </tr>
          <tr v-if="expandedId === log.id" class="row-detail">
            <td colspan="6">
              <div class="detail-grid">
                <div>
                  <h4>基本信息</h4>
                  <p><strong>请求通道：</strong>{{ log.channel === 'direct' ? '页面本地直连（未走代发）' : '后台代发（跨域代理）' }}</p>
                  <p><strong>发起页面：</strong>{{ log.pageUrl || '—' }}</p>
                  <p><strong>完整 URL：</strong>{{ log.url }}</p>
                  <p v-if="log.error" class="err-text"><strong>错误信息：</strong>{{ log.error }}</p>
                  <p v-if="log.reason"><strong>结果说明：</strong>{{ log.reason }}</p>
                  <p>
                    <strong>数据大小：</strong>请求 {{ log.reqBytes ?? 0 }} B / 响应 {{ log.resBytes ?? 0 }} B
                  </p>
                  <p v-if="log.modified"><strong>命中改写规则：</strong>{{ (log.rewriteRules || []).join('、') }}</p>
                  <div v-if="log.rewriteWarnings?.length" class="warn-box" data-testid="log-warnings">
                    <div v-for="(w, i) in log.rewriteWarnings" :key="i">⚠ {{ w }}</div>
                  </div>
                  <div class="btn-group">
                    <button class="btn btn-sm btn-default" @click.stop="copyCurl(log)">
                      {{ copiedId === log.id ? '已复制 ✓' : '复制 cURL' }}
                    </button>
                    <button
                      v-if="log.status !== undefined || log.originalStatus !== undefined"
                      class="btn btn-sm btn-primary"
                      data-testid="btn-mock-rule"
                      title="以此请求的真实 URL 和响应 Body 创建一条响应改写规则"
                      @click.stop="emit('mockRule', log)"
                    >
                      存为 Mock 规则
                    </button>
                  </div>
                </div>
                <div>
                  <h4>请求头</h4>
                  <pre class="code-block">{{ (log.reqHeaders || []).map(([k, v]) => `${k}: ${v}`).join('\n') || '（空）' }}</pre>
                  <h4>请求 Body 预览</h4>
                  <pre class="code-block">{{ log.reqBodyPreview || '（空）' }}</pre>
                </div>
                <div>
                  <template v-if="log.modified">
                    <h4 class="after-title">改写后响应（实际返回给页面）</h4>
                    <pre class="code-block">{{ (log.resHeaders || []).map(([k, v]) => `${k}: ${v}`).join('\n') || '（空）' }}</pre>
                    <pre class="code-block body-preview">{{ log.resBodyPreview || '（空）' }}</pre>
                    <h4 class="before-title">原始响应（改写前）</h4>
                    <pre class="code-block">{{ (log.originalResHeaders || []).map(([k, v]) => `${k}: ${v}`).join('\n') || '（空）' }}</pre>
                    <pre class="code-block body-preview" data-testid="log-orig-body">{{ log.originalResBodyPreview || '（空）' }}</pre>
                  </template>
                  <template v-else>
                    <h4>响应头</h4>
                    <pre class="code-block">{{ (log.resHeaders || []).map(([k, v]) => `${k}: ${v}`).join('\n') || '（空）' }}</pre>
                    <h4>响应 Body 预览</h4>
                    <pre class="code-block body-preview">{{ log.resBodyPreview || '（空）' }}</pre>
                  </template>
                </div>
              </div>
            </td>
          </tr>
        </template>
      </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.log-table-wrap {
  overflow-x: auto;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}
.left {
  display: flex;
  align-items: center;
  gap: 16px;
}
.chk {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  cursor: pointer;
}
.muted {
  color: #64748b;
  font-size: 12px;
}
.empty-box {
  background: #fff;
  border: 1px dashed #cbd5e1;
  border-radius: 8px;
  padding: 40px;
  text-align: center;
  color: #64748b;
}
.log-table {
  width: 100%;
  border-collapse: collapse;
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  overflow: hidden;
}
th {
  background: #f8fafc;
  text-align: left;
  padding: 10px 12px;
  font-size: 12px;
  color: #475569;
  border-bottom: 1px solid #e2e8f0;
}
td {
  padding: 9px 12px;
  font-size: 12.5px;
  border-bottom: 1px solid #f1f5f9;
}
.row-main {
  cursor: pointer;
}
.row-main:hover {
  background: #f8fafc;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.method-tag {
  font-family: ui-monospace, monospace;
  font-weight: 600;
  font-size: 12px;
  color: #334155;
}
.status-pill {
  display: inline-block;
  min-width: 44px;
  text-align: center;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 12px;
  font-weight: 600;
}
.s-ok {
  background: #dcfce7;
  color: #15803d;
}
.s-err {
  background: #fee2e2;
  color: #b91c1c;
}
.s-skip {
  background: #e2e8f0;
  color: #475569;
}
.url-cell {
  max-width: 380px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: ui-monospace, monospace;
}
.rule-cell {
  font-size: 12px;
}
.rule-name {
  display: block;
  margin-top: 3px;
  color: #475569;
}
.ellipsis {
  max-width: 200px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tag-pill {
  display: inline-block;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  margin-right: 4px;
  font-weight: 600;
}
.tag-mod {
  background: #ede9fe;
  color: #5b21b6;
}
.tag-direct {
  background: #cffafe;
  color: #155e75;
}
.row-detail td {
  background: #f8fafc;
  padding: 16px;
}
.detail-grid {
  display: grid;
  grid-template-columns: 1fr 1fr 1.3fr;
  gap: 18px;
}
@media (max-width: 980px) {
  .detail-grid {
    grid-template-columns: 1fr;
  }
}
h4 {
  margin: 0 0 8px;
  font-size: 13px;
  color: #334155;
}
h4:not(:first-child) {
  margin-top: 14px;
}
.after-title {
  color: #5b21b6;
}
.before-title {
  color: #64748b;
}
p {
  margin: 4px 0;
  font-size: 12px;
  word-break: break-all;
  color: #475569;
}
.err-text {
  color: #b91c1c;
}
.btn-group {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.warn-box {
  margin-top: 8px;
  background: #fffbeb;
  border: 1px solid #fcd34d;
  color: #92400e;
  padding: 6px 10px;
  border-radius: 6px;
  font-size: 12px;
}
.code-block {
  background: #0f172a;
  color: #e2e8f0;
  border-radius: 6px;
  padding: 10px;
  font-size: 11.5px;
  max-height: 180px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
  margin: 0 0 6px;
}
.body-preview {
  max-height: 260px;
}
</style>
