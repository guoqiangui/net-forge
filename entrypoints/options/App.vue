<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import type { CorsRule, ProxyLogEntry, ResponseRule, RewriteAction } from '@/lib/types';
import { useNetForge } from '@/lib/useNetForge';
import { createDefaultAction, summarizeAction, summarizeRuleConditions } from '@/lib/response-rewriter';
import { normalizeTargetOrigin } from '@/lib/rules';
import RuleForm from './components/RuleForm.vue';
import ResponseRuleForm from './components/ResponseRuleForm.vue';
import LogTable from './components/LogTable.vue';
import PermissionPanel from './components/PermissionPanel.vue';

type TabKey = 'rules' | 'rewrite' | 'permissions' | 'logs';
const tab = ref<TabKey>('rules');

const {
  rules,
  responseRules,
  globalEnabled,
  pauseLogging,
  grantedOrigins,
  logs,
  toast,
  hasFullInject,
  isRuleTargetGranted,
  isOriginGranted,
  requestPermissionForOrigin,
  requestMultipleTargetPermissions,
  saveRulesBatch,
  requestFullInjectPermission,
  revokeOrigin,
  saveRule,
  toggleRule,
  removeRule,
  saveResponseRule,
  toggleResponseRule,
  removeResponseRule,
  moveResponseRule,
  setGlobalEnabled,
  setPauseLogging,
  clearAllLogs,
  openOptions,
} = useNetForge();

const showForm = ref(false);
const showBulkForm = ref(false);
const bulkText = ref('');
const editingRule = ref<Partial<CorsRule> | null>(null);

const showRewriteForm = ref(false);
const editingRewriteRule = ref<Partial<ResponseRule> | null>(null);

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
  }
}

function confirmRemove(id: string, name: string) {
  if (window.confirm(`确定删除规则「${name}」吗？`)) {
    void removeRule(id);
  }
}

// =========================================================================
// 响应改写规则
// =========================================================================
function startCreateRewrite() {
  editingRewriteRule.value = null;
  showRewriteForm.value = true;
  tab.value = 'rewrite';
}

function startEditRewrite(rule: ResponseRule) {
  editingRewriteRule.value = { ...rule, actions: rule.actions.map((a) => ({ ...a })) };
  showRewriteForm.value = true;
}

async function handleSaveRewrite(input: Partial<ResponseRule> & { id?: string }) {
  const ok = await saveResponseRule(input);
  if (ok) {
    showRewriteForm.value = false;
    editingRewriteRule.value = null;
  }
}

function confirmRemoveRewrite(id: string, name: string) {
  if (window.confirm(`确定删除改写规则「${name}」吗？`)) {
    void removeResponseRule(id);
  }
}

/** 若改写规则的 urlPattern 以 http(s)://host 开头，提取出目标 Origin，用于检测跨域代发是否就绪 */
function extractOriginFromPattern(urlPattern: string): string | null {
  const trimmed = urlPattern.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    // 把 * 替换掉以便 URL 解析出 host（如 https://*.example.com/*）
    const probe = trimmed.replace(/\*/g, 'wildcard');
    return new URL(probe).origin;
  } catch {
    return null;
  }
}

function findMatchingCorsRule(origin: string): CorsRule | undefined {
  return rules.value.find((r) => r.enabled && normalizeTargetOrigin(r.targetOrigin) === origin);
}

function isOriginProxyReady(origin: string): boolean {
  const cr = findMatchingCorsRule(origin);
  return !!cr && isOriginGranted(origin);
}

/**
 * 在按钮点击手势的同步栈内同时发起权限申请（确保弹出权限气泡）与跨域规则创建
 */
async function enableProxyForRewriteOrigin(origin: string): Promise<void> {
  const permPromise = requestMultipleTargetPermissions([origin]);
  const existing = rules.value.find((r) => normalizeTargetOrigin(r.targetOrigin) === origin);
  const rulePromise = existing
    ? toggleRule(existing.id, true).then(() => true)
    : saveRule({
        name: `自动代发 - ${origin}`,
        targetOrigin: origin,
        urlPattern: `${origin}/*`,
        enabled: true,
        credentials: 'include',
        originMode: 'target',
      });
  await Promise.all([permPromise, rulePromise]);
}

async function handleEnableProxyAndSave(origin: string, rule: Partial<ResponseRule>) {
  // 必须在点击手势的同步栈内立即触发 chrome.permissions.request（不能先 await 保存再 request，否则用户手势失效弹不出气泡）。
  // 同时保存改写规则本身；即便用户在气泡里点了「拒绝」，改写规则也已保留，可稍后补授权限。
  const permPromise = enableProxyForRewriteOrigin(origin);
  await handleSaveRewrite(rule);
  await permPromise;
}

function handleMockFromLog(log: ProxyLogEntry) {
  let pathname = log.url;
  let contentType = '';
  try {
    const u = new URL(log.url);
    pathname = u.pathname || log.url;
  } catch {
    // 保持原字符串
  }
  const origHeaders = log.originalResHeaders ?? log.resHeaders ?? [];
  contentType = origHeaders.find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';

  let bodyText = log.originalResBodyPreview ?? log.resBodyPreview ?? '';
  if (bodyText.includes('…(已截断预览')) {
    bodyText = bodyText.split('\n…(已截断预览')[0] ?? bodyText;
    window.alert('提示：该响应的日志预览超过 64KB 已被截断，生成的 Mock 只包含预览部分，建议保存后手动补全。');
  }
  try {
    bodyText = JSON.stringify(JSON.parse(bodyText), null, 2);
  } catch {
    // 非 JSON 保持原文
  }

  const statusToMock = log.originalStatus ?? log.status ?? 200;
  const actions: RewriteAction[] = [];
  if (statusToMock !== 200) {
    actions.push({ type: 'setStatus', status: statusToMock });
  }
  const replaceAction: RewriteAction = {
    ...createDefaultAction('replaceBody'),
    bodyText,
    contentType,
  };
  actions.push(replaceAction);

  openOptions('rewrite', undefined, {
    name: `Mock ${pathname}`,
    urlPattern: pathname,
    methods: [log.method],
    enabled: true,
    stopOnMatch: true,
    actions,
  });
}

interface OptionsIntent {
  tab?: TabKey;
  prefill?: Partial<CorsRule> | null;
  rewritePrefill?: Partial<ResponseRule> | null;
  openNewRewriteForm?: boolean;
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
      if (intent.openNewRewriteForm) {
        startCreateRewrite();
      }
      if (intent.rewritePrefill) {
        editingRewriteRule.value = intent.rewritePrefill;
        showRewriteForm.value = true;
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
</script>

<template>
  <div class="page">
    <header class="topbar">
      <div class="brand">
        <span class="logo">NF</span>
        <div>
          <h1>net-forge 控制台</h1>
          <p>后台代发跨域 · 接口响应改写 · 按域精确授权 · 请求日志</p>
        </div>
      </div>
      <div class="global-toggle" :title="globalEnabled ? '点击全局暂停扩展所有功能（代发与响应改写同时停用）' : '点击恢复扩展全部功能'">
        <span :class="globalEnabled ? 'on-text' : 'off-text'">{{ globalEnabled ? '总开关已开启' : '总开关已关闭' }}</span>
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
        跨域代发（{{ rules.length }}）
      </button>
      <button class="tab-btn" :class="{ active: tab === 'rewrite' }" data-testid="tab-rewrite" @click="tab = 'rewrite'">
        响应改写（{{ responseRules.length }}）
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
            <h2>跨域代发规则</h2>
            <p class="desc">
              命中规则的 <code>fetch</code> / <code>XMLHttpRequest</code>（含 axios）将由扩展后台代发，绕过预检 OPTIONS、CORS 响应头校验、页面 CSP connect-src 与 Mixed Content 限制。上方规则优先匹配。需要改接口返回内容请去「响应改写」Tab。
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
          @save="handleSave"
          @cancel="showForm = false; editingRule = null"
        />

        <div v-if="rules.length === 0 && !showForm" class="empty-card">
          <p>还没有配置跨域规则。</p>
          <p class="muted">点击「+ 新建规则」或「批量添加域名」添加目标接口域（例如 <code>https://api.example.com</code>），然后授权接口权限。</p>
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
                  <template v-else>
                    <div v-if="rule.enabled" class="inactive-hint">未生效（未授权）</div>
                    <button
                      class="btn btn-sm btn-warn"
                      @click="requestPermissionForOrigin(rule.targetOrigin)"
                    >
                      授权接口
                    </button>
                  </template>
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
          <h4>使用须知与边界</h4>
          <ul>
            <li>前端页面须具备<strong>注入权限</strong>（可在「权限管理」开启全网注入或授权具体前端域名），接口域名须具备<strong>代发权限</strong>。刚授权后已自动注入已打开页面，若仍报错请刷新网页一次。</li>
            <li>代发由扩展 Service Worker 发出，页面 DevTools Network 中不会显示真实请求，请在「请求日志」Tab 查看详情。</li>
            <li>SSE / chunked 流式响应会等完整响应后一次性返回（AI 打字机类接口暂不适用）；WebSocket 不拦截。</li>
            <li>跨站第三方 Cookie 是否携带受 Chrome SameSite 与第三方 Cookie 策略限制（localhost 不同端口属于 same-site，Lax Cookie 可携带）。</li>
          </ul>
        </div>
      </div>

      <!-- 响应改写 Tab -->
      <div v-else-if="tab === 'rewrite'">
        <div class="section-head">
          <div>
            <h2>接口响应改写</h2>
            <p class="desc">
              在不改后端代码的前提下修改接口返回的状态码、JSON 字段、Body 或响应头，常用于模拟权限/角色、Mock 未开发好的接口、测试前端异常分支。
            </p>
          </div>
          <button v-if="!showRewriteForm" class="btn btn-primary" data-testid="new-rewrite-rule" @click="startCreateRewrite">+ 新建改写规则</button>
        </div>

        <div class="rw-guide">
          <strong>两条生效通道（自动路由，无需手动选择）：</strong>
          <ul>
            <li><strong>① 后台代发通道</strong>：请求同时命中「跨域代发规则」时，由扩展后台发请求并在后台改写——跨域、预检 403、CORS 未放行都能改。</li>
            <li><strong>② 页面本地直连通道</strong>：未走代发但命中改写规则的请求（如<strong>同源接口</strong>，或<strong>服务端已放行 CORS 的跨域接口</strong>），由页面照常直连发请求再本地改写——<strong>无需开启代发</strong>，只需前端页面有注入权限。若跨域接口被 CORS 拦截（直连报跨域错误），再点规则旁的「开启代发」走通道 ①。</li>
            <li><strong>多规则顺序</strong>：所有命中的启用规则会按列表<strong>从上到下依次执行</strong>（可用 ↑ / ↓ 调整顺序）。全局总开关关闭时改写同步失效。</li>
          </ul>
        </div>

        <ResponseRuleForm
          v-if="showRewriteForm"
          :initial="editingRewriteRule"
          :cors-rules="rules"
          :granted-origins="grantedOrigins"
          @save="handleSaveRewrite"
          @cancel="showRewriteForm = false; editingRewriteRule = null"
          @enable-proxy-and-save="handleEnableProxyAndSave"
        />

        <div v-if="responseRules.length === 0 && !showRewriteForm" class="empty-card">
          <p>还没有配置响应改写规则。</p>
          <p class="muted">点击「+ 新建改写规则」创建，或者去「请求日志」里找一条真实请求，点「存为 Mock 规则」一键生成。</p>
        </div>

        <div v-else class="rules-table-wrap">
          <table class="rw-table">
            <thead>
              <tr>
                <th style="width: 56px">启用</th>
                <th style="width: 230px">名称 / URL 匹配</th>
                <th>改写动作（顺序执行）</th>
                <th style="width: 90px">顺序</th>
                <th style="width: 110px">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(r, idx) in responseRules" :key="r.id" :class="{ disabled: !r.enabled }" :data-rw-id="r.id">
                <td>
                  <input
                    type="checkbox"
                    :checked="r.enabled"
                    :data-testid="`rw-toggle-${r.id}`"
                    class="rw-toggle"
                    @change="(e) => toggleResponseRule(r.id, (e.target as HTMLInputElement).checked)"
                  />
                </td>
                <td>
                  <div class="r-name">{{ r.name }}</div>
                  <div class="r-pattern mono" :title="r.urlPattern">{{ r.urlPattern }}</div>
                  <template v-if="extractOriginFromPattern(r.urlPattern)">
                    <div v-if="isOriginProxyReady(extractOriginFromPattern(r.urlPattern)!)" class="proxy-mini proxy-mini-ok">
                      ✅ 已开启跨域代发通道（后台代发并改写）
                    </div>
                    <div v-else class="proxy-mini proxy-mini-neutral" :data-testid="`rw-proxy-warn-${r.id}`">
                      跨域请求：若接口已支持 CORS 将自动走本地直连改写（无需代发）
                      <button
                        class="btn btn-xs btn-default proxy-btn"
                        title="仅当接口直连报 CORS 跨域错误时才需要开启代发"
                        :data-testid="`rw-enable-proxy-${r.id}`"
                        @click="enableProxyForRewriteOrigin(extractOriginFromPattern(r.urlPattern)!)"
                      >
                        未通 CORS？一键开启代发
                      </button>
                    </div>
                  </template>
                  <div v-if="summarizeRuleConditions(r).length" class="cond-chips">
                    <span v-for="(c, i) in summarizeRuleConditions(r)" :key="i" class="cond-chip" :title="c">{{ c }}</span>
                  </div>
                  <div class="muted small">
                    {{ r.methods.length ? r.methods.join(', ') : '全部方法' }}
                    <template v-if="r.onlyWhenStatus != null"> · 仅当状态={{ r.onlyWhenStatus }}</template>
                    <template v-if="r.stopOnMatch"> · 命中即停止</template>
                  </div>
                </td>
                <td>
                  <div class="action-chips">
                    <span v-for="(a, ai) in r.actions" :key="ai" class="action-chip" :title="`动作类型：${a.type}`">{{ summarizeAction(a) }}</span>
                  </div>
                </td>
                <td>
                  <button class="link-btn" :disabled="idx === 0" :data-testid="`rw-up-${r.id}`" @click="moveResponseRule(r.id, -1)">↑</button>
                  <button class="link-btn" :disabled="idx === responseRules.length - 1" :data-testid="`rw-down-${r.id}`" @click="moveResponseRule(r.id, 1)">↓</button>
                </td>
                <td>
                  <button class="link-btn" :data-testid="`rw-edit-${r.id}`" @click="startEditRewrite(r)">编辑</button>
                  <button class="link-btn danger" :data-testid="`rw-del-${r.id}`" @click="confirmRemoveRewrite(r.id, r.name)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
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
            <h2>请求日志（代发 + 直连改写）</h2>
            <p class="desc">实时显示由扩展后台代发的请求以及被改写的本地直连请求。点「存为 Mock 规则」可把真实响应一键转成改写规则。</p>
          </div>
        </div>
        <LogTable
          :logs="logs"
          :pause-logging="pauseLogging"
          @clear="clearAllLogs"
          @toggle-pause="setPauseLogging"
          @mock-rule="handleMockFromLog"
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
.inactive-hint {
  font-size: 11.5px;
  color: #b45309;
  margin-bottom: 4px;
  line-height: 1.3;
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
.rw-guide {
  background: #f5f3ff;
  border: 1px solid #ddd6fe;
  color: #4c1d95;
  border-radius: 10px;
  padding: 12px 18px;
  margin-bottom: 18px;
  font-size: 13px;
  line-height: 1.65;
}
.rw-guide ul {
  margin: 6px 0 0;
  padding-left: 18px;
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
.small {
  font-size: 12px;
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
.rw-table {
  width: 100%;
  border-collapse: collapse;
}
.rules-table th,
.rw-table th {
  background: #f8fafc;
  text-align: left;
  padding: 11px 14px;
  font-size: 12.5px;
  color: #475569;
  border-bottom: 1px solid #e2e8f0;
}
.rules-table td,
.rw-table td {
  padding: 12px 14px;
  border-bottom: 1px solid #f1f5f9;
  vertical-align: top;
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
  word-break: break-all;
}
.action-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.proxy-mini {
  margin-top: 6px;
  font-size: 12px;
  padding: 5px 8px;
  border-radius: 6px;
}
.proxy-mini-ok {
  color: #166534;
  background: #f0fdf4;
}
.proxy-mini-warn {
  color: #9a3412;
  background: #fff7ed;
  border: 1px solid #fdba74;
}
.proxy-mini-neutral {
  color: #334155;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
}
.proxy-btn {
  margin-left: 6px;
  padding: 2px 8px;
  font-size: 12px;
}
.cond-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}
.cond-chip {
  background: #eef2ff;
  color: #3730a3;
  border: 1px solid #c7d2fe;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  word-break: break-all;
}
.action-chip {
  background: #f1f5f9;
  border: 1px solid #e2e8f0;
  color: #334155;
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.link-btn.danger {
  color: #dc2626;
}
.link-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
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
