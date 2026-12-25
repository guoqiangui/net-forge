<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';import { browser } from 'wxt/browser';
import type { CorsRule } from '@/lib/types';
import { useNetForge } from '@/lib/useNetForge';
import RuleForm from './components/RuleForm.vue';
import LogTable from './components/LogTable.vue';
import PermissionPanel from './components/PermissionPanel.vue';

type TabKey = 'rules' | 'permissions' | 'logs';
const tab = ref<TabKey>('rules');

const {
  rules,
  globalEnabled,
  pauseLogging,
  grantedOrigins,
  logs,
  toast,
  hasFullInject,
  isRuleTargetGranted,
  requestPermissionForOrigin,
  requestMultipleTargetPermissions,
  saveRulesBatch,
  requestFullInjectPermission,
  revokeOrigin,
  saveRule,
  toggleRule,
  removeRule,
  setGlobalEnabled,
  setPauseLogging,
  clearAllLogs,
} = useNetForge();

const showForm = ref(false);
const showBulkForm = ref(false);
const bulkText = ref('');
const editingRule = ref<Partial<CorsRule> | null>(null);

const ungrantedTargetOrigins = computed(() => {
  const set = new Set<string>();
  for (const r of rules.value) {
    if (r.targetOrigin && !isRuleTargetGranted(r)) set.add(r.targetOrigin);
  }
  return Array.from(set);
});

async function handleBulkImport() {
  const lines = bulkText.value
    .split(/[\r\n,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const items = lines.map((line) => {
    const withScheme = line.includes('://') ? line : `https://${line}`;
    try {
      const u = new URL(withScheme);
      const origin = `${u.protocol}//${u.host}`;
      return {
        name: origin,
        targetOrigin: origin,
        urlPattern: `${origin}/*`,
        enabled: true,
      };
    } catch {
      return null;
    }
  });
  const valid = items.filter((x): x is NonNullable<typeof x> => !!x);
  if (valid.length === 0) {
    window.alert('未识别到有效域名，请每行输入一个域名或 Origin，例如 https://api.example.com');
    return;
  }
  const ok = await saveRulesBatch(valid);
  if (ok) {
    showBulkForm.value = false;
    bulkText.value = '';
  }
}

function startCreate(prefill?: Partial<CorsRule>) {
  editingRule.value = prefill ?? null;
  showForm.value = true;
  tab.value = 'rules';
}

function startEdit(rule: CorsRule) {
  editingRule.value = { ...rule };
  showForm.value = true;
}

async function handleSave(input: Partial<CorsRule> & { id?: string }) {
  const ok = await saveRule(input);
  if (ok) {
    showForm.value = false;
    editingRule.value = null;
    // 保存后若目标接口尚未授权，主动发起申请（用户手势链的异步延伸，部分浏览器需再点一次）
  }
}

function confirmRemove(id: string, name: string) {
  if (window.confirm(`确定删除规则「${name}」吗？`)) {
    void removeRule(id);
  }
}

interface OptionsIntent {
  tab?: TabKey;
  prefill?: Partial<CorsRule> | null;
  ts?: number;
}

async function consumeIntent() {
  try {
    const { optionsIntent } = await browser.storage.session.get('optionsIntent');
    const intent = optionsIntent as OptionsIntent | undefined;
    if (intent && intent.ts) {
      if (intent.tab) tab.value = intent.tab;
      if (intent.prefill) {
        editingRule.value = intent.prefill;
        showForm.value = true;
      }
      await browser.storage.session.remove('optionsIntent');
    }
  } catch {
    // ignore
  }
}

onMounted(async () => {
  await consumeIntent();
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'session' && changes.optionsIntent?.newValue) {
      void consumeIntent();
    }
  });
});

async function handleSaveAndAuthorize(input: Partial<CorsRule> & { id?: string }) {
  const ok = await saveRule(input);
  if (ok) {
    showForm.value = false;
    editingRule.value = null;
  }
}
</script>

<template>
  <div class="page">
    <header class="topbar">
      <div class="brand">
        <span class="logo">NF</span>
        <div>
          <h1>net-forge 控制台</h1>
          <p>后台代发跨域 · 按域精确授权 · 规则与请求日志管理</p>
        </div>
      </div>
      <div class="global-toggle">
        <span :class="globalEnabled ? 'on-text' : 'off-text'">{{ globalEnabled ? '代发已开启' : '代发已关闭' }}</span>
        <label class="toggle">
          <input
            type="checkbox"
            :checked="globalEnabled"
            @change="(e) => setGlobalEnabled((e.target as HTMLInputElement).checked)"
          />
          <span class="track" />
        </label>
      </div>
    </header>

    <nav class="tabs">
      <button class="tab-btn" :class="{ active: tab === 'rules' }" @click="tab = 'rules'">
        规则管理（{{ rules.length }}）
      </button>
      <button class="tab-btn" :class="{ active: tab === 'permissions' }" @click="tab = 'permissions'">
        权限管理
        <span v-if="!hasFullInject" class="dot" title="网页注入权限未全量开启" />
      </button>
      <button class="tab-btn" :class="{ active: tab === 'logs' }" @click="tab = 'logs'">
        请求日志（{{ logs.length }}）
      </button>
    </nav>

    <main class="content">
      <!-- 规则 Tab -->
      <div v-if="tab === 'rules'">
        <div class="section-head">
          <div>
            <h2>跨域规则</h2>
            <p class="desc">
              命中规则的 <code>fetch</code> / <code>XMLHttpRequest</code>（含 axios）将由扩展后台代发，绕过预检 OPTIONS、CORS 响应头校验、页面 CSP connect-src 与 Mixed Content 限制。上方规则优先匹配。
            </p>
          </div>
          <div style="display: flex; gap: 10px; flex-wrap: wrap; justify-content: flex-end">
            <button
              v-if="ungrantedTargetOrigins.length > 0"
              class="btn btn-warn"
              @click="requestMultipleTargetPermissions(ungrantedTargetOrigins)"
            >
              一键授权全部未授权接口（{{ ungrantedTargetOrigins.length }} 个，一次弹窗）
            </button>
            <button v-if="!showBulkForm" class="btn btn-default" @click="showBulkForm = true">批量添加域名</button>
            <button v-if="!showForm" class="btn btn-primary" @click="startCreate()">+ 新建规则</button>
          </div>
        </div>

        <div v-if="showBulkForm" class="bulk-card">
          <h4>批量添加目标接口域</h4>
          <p class="muted" style="margin: 0 0 8px">每行一个域名或 Origin（自动补 https:// 前缀，也可写 http://），保存后可点击上方「一键授权」合并为一次授权弹窗。</p>
          <textarea
            v-model="bulkText"
            class="input"
            rows="4"
            placeholder="https://api.example.com&#10;https://auth.example.com"
          ></textarea>
          <div style="margin-top: 10px; display: flex; gap: 10px; justify-content: flex-end">
            <button class="btn btn-default" @click="showBulkForm = false">取消</button>
            <button class="btn btn-primary" @click="handleBulkImport">批量保存规则</button>
          </div>
        </div>

        <div v-if="!hasFullInject" class="notice-warn">
          <span>尚未开启全网网页拦截权限：只有获得权限的网页才会注入拦截脚本。建议开启后按规则精确控制目标接口。</span>
          <button class="btn btn-sm btn-primary" @click="requestFullInjectPermission">一键授权网页注入权限</button>
        </div>

        <RuleForm
          v-if="showForm"
          :initial="editingRule"
          @save="handleSaveAndAuthorize"
          @cancel="showForm = false; editingRule = null"
        />

        <div v-if="rules.length === 0 && !showForm" class="empty-card">
          <p>还没有配置规则。</p>
          <p class="muted">点击「+ 新建规则」添加目标接口域（例如 <code>http://api.localhost:8787</code>），然后按提示授权接口权限即可。</p>
        </div>

        <div v-else class="rules-table-wrap">
          <table class="rules-table">
            <thead>
              <tr>
                <th style="width: 60px">启用</th>
                <th>名称 / URL 匹配</th>
                <th style="width: 220px">目标接口 Origin</th>
                <th style="width: 100px">方法</th>
                <th style="width: 130px">接口代发权限</th>
                <th style="width: 150px">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="rule in rules" :key="rule.id" :class="{ disabled: !rule.enabled }">
                <td>
                  <input
                    type="checkbox"
                    :checked="rule.enabled"
                    @change="(e) => toggleRule(rule.id, (e.target as HTMLInputElement).checked)"
                  />
                </td>
                <td>
                  <div class="r-name">{{ rule.name }}</div>
                  <div class="r-pattern mono" :title="rule.urlPattern">{{ rule.urlPattern }}</div>
                </td>
                <td class="mono small">{{ rule.targetOrigin }}</td>
                <td class="small">{{ rule.methods.length ? rule.methods.join(', ') : '全部' }}</td>
                <td>
                  <span v-if="isRuleTargetGranted(rule)" class="badge badge-green">已授权</span>
                  <button
                    v-else
                    class="btn btn-sm btn-warn"
                    @click="requestPermissionForOrigin(rule.targetOrigin)"
                  >
                    授权接口
                  </button>
                </td>
                <td>
                  <button class="link-btn" @click="startEdit(rule)">编辑</button>
                  <button class="link-btn danger" @click="confirmRemove(rule.id, rule.name)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="tip-card">
          <h4>使用须知与边界（第一期）</h4>
          <ul>
            <li>前端页面须具备<strong>注入权限</strong>（可在「权限管理」开启全网注入或授权具体前端域名），接口域名须具备<strong>代发权限</strong>。刚授权后已自动注入已打开页面，若仍报错请刷新网页一次。</li>
            <li>代发由扩展 Service Worker 发出，页面 DevTools Network 中不会显示真实请求，请在「请求日志」Tab 查看详情。</li>
            <li>SSE / chunked 流式响应本期会等完整响应后一次性返回（AI 打字机类接口暂不适用）；WebSocket 不拦截。</li>
            <li>跨站第三方 Cookie 是否携带受 Chrome SameSite 与第三方 Cookie 策略限制（localhost 不同端口属于 same-site，Lax Cookie 可携带）。</li>
          </ul>
        </div>
      </div>

      <!-- 权限 Tab -->
      <div v-else-if="tab === 'permissions'">
        <div class="section-head">
          <div>
            <h2>站点权限管理</h2>
            <p class="desc">所有 host 权限均来自 optional_host_permissions，运行时动态申请与撤销，安装时不包含任何站点权限。</p>
          </div>
        </div>
        <PermissionPanel
          :granted-origins="grantedOrigins"
          :has-full-inject="hasFullInject"
          @request-inject="requestFullInjectPermission"
          @request-origin="(origin: string) => requestPermissionForOrigin(origin)"
          @revoke="(pattern: string) => revokeOrigin(pattern)"
        />
      </div>

      <!-- 日志 Tab -->
      <div v-else>
        <div class="section-head">
          <div>
            <h2>后台代发请求日志</h2>
            <p class="desc">实时显示由扩展后台发出的跨域请求，点击行展开请求头 / 响应头 / Body 预览。</p>
          </div>
        </div>
        <LogTable
          :logs="logs"
          :pause-logging="pauseLogging"
          @clear="clearAllLogs"
          @toggle-pause="setPauseLogging"
        />
      </div>
    </main>

    <div v-if="toast" class="toast">{{ toast }}</div>
  </div>
</template>

<style scoped>
.page {
  min-height: 100vh;
}
.topbar {
  background: #fff;
  border-bottom: 1px solid #e2e8f0;
  padding: 18px 32px;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px 20px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}
.logo {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: 10px;
  background: linear-gradient(135deg, #4f46e5, #2563eb);
  color: #fff;
  font-weight: 700;
  font-size: 18px;
}
h1 {
  margin: 0;
  font-size: 20px;
}
.brand p {
  margin: 4px 0 0;
  font-size: 13px;
  color: #64748b;
}
.global-toggle {
  display: flex;
  align-items: center;
  gap: 12px;
}
.on-text {
  color: #059669;
  font-weight: 600;
}
.off-text {
  color: #64748b;
  font-weight: 600;
}
.toggle {
  position: relative;
  display: inline-block;
  width: 46px;
  height: 25px;
}
.toggle input {
  opacity: 0;
  width: 0;
  height: 0;
}
.track {
  position: absolute;
  inset: 0;
  background: #cbd5e1;
  border-radius: 999px;
  transition: 0.2s;
}
.track::before {
  content: '';
  position: absolute;
  width: 19px;
  height: 19px;
  left: 3px;
  bottom: 3px;
  background: #fff;
  border-radius: 50%;
  transition: 0.2s;
}
.toggle input:checked + .track {
  background: #4f46e5;
}
.toggle input:checked + .track::before {
  transform: translateX(21px);
}

.tabs {
  background: #fff;
  border-bottom: 1px solid #e2e8f0;
  padding: 0 32px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 24px;
}
.tab-btn {
  background: none;
  border: none;
  padding: 14px 4px;
  font-size: 14px;
  font-weight: 600;
  color: #64748b;
  border-bottom: 2px solid transparent;
  display: flex;
  flex-shrink: 0;
  white-space: nowrap;
  align-items: center;
  gap: 6px;
}
.tab-btn.active {
  color: #4f46e5;
  border-bottom-color: #4f46e5;
}
.dot {
  width: 7px;
  height: 7px;
  background: #f59e0b;
  border-radius: 50%;
}
.content {
  max-width: 1240px;
  margin: 24px auto;
  padding: 0 32px 60px;
}
.section-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  margin-bottom: 18px;
  gap: 14px 20px;
}
h2 {
  margin: 0 0 6px;
  font-size: 19px;
}
.desc {
  margin: 0;
  color: #64748b;
  font-size: 13px;
  line-height: 1.6;
}
code {
  background: #e2e8f0;
  padding: 1px 5px;
  border-radius: 4px;
  font-family: ui-monospace, monospace;
  font-size: 12px;
}
.notice-warn {
  background: #fffbeb;
  border: 1px solid #fcd34d;
  color: #92400e;
  border-radius: 8px;
  padding: 12px 16px;
  margin-bottom: 16px;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px 16px;
  font-size: 13px;
}
.empty-card {
  background: #fff;
  border: 1px dashed #cbd5e1;
  border-radius: 10px;
  padding: 36px;
  text-align: center;
}
.muted {
  color: #64748b;
  font-size: 13px;
}
.rules-table-wrap {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  overflow-x: auto;
}
.rules-table {
  width: 100%;
  min-width: 760px;
  border-collapse: collapse;
}
.rules-table th {
  background: #f8fafc;
  text-align: left;
  padding: 11px 14px;
  font-size: 12.5px;
  color: #475569;
  border-bottom: 1px solid #e2e8f0;
}
.rules-table td {
  padding: 12px 14px;
  border-bottom: 1px solid #f1f5f9;
}
tr.disabled td {
  opacity: 0.55;
}
.r-name {
  font-weight: 600;
  font-size: 13.5px;
  margin-bottom: 3px;
}
.r-pattern {
  font-size: 12px;
  color: #64748b;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.small {
  font-size: 12px;
}
.link-btn.danger {
  color: #dc2626;
}
.bulk-card {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 18px 20px;
  margin-bottom: 20px;
}
.bulk-card h4 {
  margin: 0 0 6px;
  font-size: 14px;
}
.tip-card {
  margin-top: 24px;
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 16px 20px;
}
.tip-card h4 {
  margin: 0 0 10px;
  font-size: 14px;
}
.tip-card ul {
  margin: 0;
  padding-left: 20px;
  color: #475569;
  font-size: 13px;
  line-height: 1.8;
}
.toast {
  position: fixed;
  left: 50%;
  bottom: 28px;
  transform: translateX(-50%);
  background: rgba(15, 23, 42, 0.94);
  color: #fff;
  padding: 10px 20px;
  border-radius: 8px;
  font-size: 13px;
  z-index: 50;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.15);
}
</style>
