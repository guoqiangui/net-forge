<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { CorsRule, JsonValueType, ResponseRule, RewriteAction, RewriteActionType } from '@/lib/types';
import { normalizeTargetOrigin } from '@/lib/rules';
import { isOriginCovered } from '@/lib/permissions-core';
import {
  ACTION_TYPE_LABELS,
  TEMPLATE_HINT,
  applyResponseRewrite,
  createDefaultAction,
  validateResponseRule,
  type ResponseSnapshot,
} from '@/lib/response-rewriter';

const props = defineProps<{
  initial: Partial<ResponseRule> | null;
  corsRules?: CorsRule[];
  grantedOrigins?: string[];
}>();

const emit = defineEmits<{
  save: [rule: Partial<ResponseRule>];
  cancel: [];
  enableProxyAndSave: [origin: string, rule: Partial<ResponseRule>];
}>();

interface KVRow {
  key: string;
  value: string;
}

interface ActionDraft {
  _key: string;
  type: RewriteActionType;
  status?: number;
  bodyText?: string;
  contentType?: string;
  path?: string;
  op?: 'set' | 'delete';
  valueType?: JsonValueType;
  value?: string;
  pattern?: string;
  replacement?: string;
  regex?: boolean;
  flags?: string;
  addHeaderRows: KVRow[];
  removeHeadersText: string;
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const ACTION_TYPES: RewriteActionType[] = ['setStatus', 'jsonPath', 'replaceBody', 'textReplace', 'modifyHeaders'];
const QUICK_STATUSES = [200, 201, 204, 400, 401, 403, 404, 500];

const id = ref<string | undefined>(undefined);
const name = ref('');
const urlPattern = ref('');
const methodsText = ref('');
const onlyWhenStatusText = ref('');
const stopOnMatch = ref(false);
const enabled = ref(true);
const actions = ref<ActionDraft[]>([]);
const error = ref('');

const newActionType = ref<RewriteActionType>('setStatus');
const showPreview = ref(false);
const previewStatusText = ref('401');
const previewBodyText = ref('{\n  "code": 40101,\n  "msg": "token expired",\n  "data": { "role": "guest" }\n}');

function draftFromAction(a: RewriteAction): ActionDraft {
  const base = createDefaultAction(a.type);
  const merged: RewriteAction = { ...base, ...a, type: a.type };
  return {
    _key: crypto.randomUUID(),
    type: merged.type,
    status: merged.status ?? 200,
    bodyText: merged.bodyText ?? '',
    contentType: merged.contentType ?? '',
    path: merged.path ?? '',
    op: merged.op ?? 'set',
    valueType: merged.valueType ?? 'string',
    value: merged.value ?? '',
    pattern: merged.pattern ?? '',
    replacement: merged.replacement ?? '',
    regex: merged.regex ?? false,
    flags: merged.flags ?? 'g',
    addHeaderRows: Object.entries(merged.addHeaders ?? {}).map(([key, value]) => ({ key, value })),
    removeHeadersText: (merged.removeHeaders ?? []).join(', '),
  };
}

function createDraft(type: RewriteActionType): ActionDraft {
  return draftFromAction(createDefaultAction(type));
}

function resetFrom(val: Partial<ResponseRule> | null) {
  id.value = val?.id;
  name.value = val?.name ?? '';
  urlPattern.value = val?.urlPattern ?? '';
  methodsText.value = (val?.methods ?? []).join(', ');
  onlyWhenStatusText.value = val?.onlyWhenStatus != null ? String(val.onlyWhenStatus) : '';
  stopOnMatch.value = !!val?.stopOnMatch;
  enabled.value = val?.enabled ?? true;
  actions.value = (val?.actions?.length ? val.actions : [createDefaultAction('setStatus')]).map(draftFromAction);
  error.value = '';
}

watch(() => props.initial, (val) => resetFrom(val), { immediate: true });

function parseMethods(): string[] {
  return Array.from(
    new Set(
      methodsText.value
        .split(/[,，\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean),
    ),
  );
}

function parseOnlyWhenStatus(): number | null {
  const t = onlyWhenStatusText.value.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}

function toggleMethod(m: string) {
  const list = parseMethods();
  const idx = list.indexOf(m);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(m);
  methodsText.value = list.join(', ');
}

function addAction() {
  actions.value.push(createDraft(newActionType.value));
}

function moveAction(idx: number, delta: -1 | 1) {
  const target = idx + delta;
  if (target < 0 || target >= actions.value.length) return;
  const next = [...actions.value];
  const tmp = next[idx]!;
  next[idx] = next[target]!;
  next[target] = tmp;
  actions.value = next;
}

function removeAction(idx: number) {
  actions.value.splice(idx, 1);
}

function addHeaderRow(d: ActionDraft) {
  d.addHeaderRows.push({ key: '', value: '' });
}

function toActions(): RewriteAction[] {
  return actions.value.map((d): RewriteAction => {
    switch (d.type) {
      case 'setStatus':
        return { type: 'setStatus', status: Number(d.status) };
      case 'replaceBody':
        return {
          type: 'replaceBody',
          bodyText: d.bodyText ?? '',
          contentType: (d.contentType ?? '').trim(),
        };
      case 'jsonPath':
        return {
          type: 'jsonPath',
          op: d.op ?? 'set',
          path: (d.path ?? '').trim(),
          valueType: d.valueType ?? 'string',
          value: d.value ?? '',
        };
      case 'textReplace':
        return {
          type: 'textReplace',
          pattern: d.pattern ?? '',
          replacement: d.replacement ?? '',
          regex: !!d.regex,
          flags: (d.flags || 'g').trim(),
        };
      case 'modifyHeaders': {
        const addHeaders: Record<string, string> = {};
        for (const r of d.addHeaderRows) {
          if (r.key.trim()) addHeaders[r.key.trim()] = r.value;
        }
        const removeHeaders = d.removeHeadersText
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        return { type: 'modifyHeaders', addHeaders, removeHeaders };
      }
    }
  });
}

function buildPayload(): Partial<ResponseRule> {
  return {
    id: id.value,
    name: name.value.trim() || urlPattern.value.trim(),
    enabled: enabled.value,
    urlPattern: urlPattern.value.trim(),
    methods: parseMethods(),
    onlyWhenStatus: parseOnlyWhenStatus(),
    stopOnMatch: stopOnMatch.value,
    actions: toActions(),
  };
}

function onSubmit() {
  const payload = buildPayload();
  const err = validateResponseRule(payload);
  if (err) {
    error.value = err;
    return;
  }
  error.value = '';
  emit('save', payload);
}

function validateAndEmitProxySave(origin: string) {
  const payload = buildPayload();
  const err = validateResponseRule(payload);
  if (err) {
    error.value = err;
    return;
  }
  error.value = '';
  emit('enableProxyAndSave', origin, payload);
}

// 实时预览：在当前表单里的规则直接作用于一段测试响应
const previewResult = computed(() => {
  if (!showPreview.value) return null;
  const status = Number(previewStatusText.value) || 200;
  const bytes = new TextEncoder().encode(previewBodyText.value);
  let contentType = 'application/json';
  try {
    JSON.parse(previewBodyText.value);
  } catch {
    contentType = 'text/plain';
  }
  const snap: ResponseSnapshot = {
    status,
    statusText: '',
    headers: [['content-type', contentType]],
    body: bytes,
  };
  const testRule = {
    ...buildPayload(),
    id: 'preview',
    enabled: true,
  } as ResponseRule;
  const res = applyResponseRewrite(snap, [testRule], parseMethods()[0] || 'GET', 'https://preview.local/api/rewrite-test');
  let pretty = new TextDecoder('utf-8').decode(res.response.body);
  try {
    pretty = JSON.stringify(JSON.parse(pretty), null, 2);
  } catch {
    // 非 JSON 原样展示
  }
  return {
    status: res.response.status,
    statusText: res.response.statusText,
    headers: res.response.headers,
    body: pretty,
    warnings: res.warnings,
    modified: res.modified,
  };
});

function useMockAsPreview() {
  const mock = actions.value.find((a) => a.type === 'replaceBody' && a.bodyText);
  if (mock?.bodyText) {
    previewBodyText.value = mock.bodyText;
  }
}

// 检测当前 URL 匹配模式里的目标 Origin，提醒跨域改写需要同时开启后台代发
const urlTargetOrigin = computed(() => {
  const t = urlPattern.value.trim();
  if (!/^https?:\/\//i.test(t)) return null;
  try {
    return new URL(t.replace(/\*/g, 'wildcard')).origin;
  } catch {
    return null;
  }
});

const proxyReady = computed(() => {
  const origin = urlTargetOrigin.value;
  if (!origin) return true;
  const granted = (props.grantedOrigins ?? []).some((p) => isOriginCovered(origin, [p]));
  const hasEnabledProxyRule = (props.corsRules ?? []).some(
    (r) => r.enabled && normalizeTargetOrigin(r.targetOrigin) === origin,
  );
  return granted && hasEnabledProxyRule;
});
</script>

<template>
  <form class="rule-form" @submit.prevent="onSubmit">
    <div class="grid-2">
      <div class="field">
        <label>改写规则名称</label>
        <input v-model="name" data-testid="rw-name" class="input" placeholder="例如：登录接口模拟管理员角色" />
      </div>
      <div class="field">
        <label>启用状态</label>
        <label class="inline-label">
          <input v-model="enabled" type="checkbox" /> 启用此改写规则
        </label>
      </div>
    </div>

    <div class="grid-2">
      <div class="field">
        <label>URL 匹配模式 <span class="req">*</span></label>
        <input v-model="urlPattern" data-testid="rw-url-pattern" class="input" placeholder="如 /api/user 或 https://api.example.com/*" />
        <div class="sub-hint">不含 * 按子串匹配（最常用：直接填接口路径如 /api/login）；含 * 按通配分段匹配。</div>
      </div>
    </div>

    <!-- 跨域目标说明：本地直连（已通 CORS）与后台代发（未通 CORS）均可改写 -->
    <div
      v-if="urlTargetOrigin && !proxyReady"
      class="proxy-info"
      data-testid="rw-proxy-needed"
    >
      <div>
        <strong>跨域接口提示（{{ urlTargetOrigin }}）：已支持 CORS 则直接保存即可生效</strong>
        <p>
          ✅ <strong>接口已放行 CORS（服务端支持跨域）</strong>：直接点下方「保存规则」即可，<strong>不需要开启代发</strong>。只要前端网页本身已允许拦截 fetch/XHR，页面会照常直连发请求，拿到响应后在本地自动改写。<br/>
          🛡 <strong>接口未放行 CORS（直连报跨域错误）</strong>：浏览器直连拿不到响应字节，需要走后台代发兜底。可点击下方按钮一次性完成「弹窗授权 + 自动建跨域代发规则 + 保存当前改写规则」。
        </p>
      </div>
      <button
        type="button"
        class="btn btn-default btn-sm"
        data-testid="btn-enable-proxy-inline"
        @click="validateAndEmitProxySave(urlTargetOrigin!)"
      >
        接口未通 CORS？一键开启代发并保存
      </button>
    </div>
    <div v-else-if="urlTargetOrigin && proxyReady" class="proxy-ok">
      ✅ 目标接口域 <code>{{ urlTargetOrigin }}</code> 已启用跨域代发且权限已授权，请求将优先走后台代发通道，后台拿到响应后执行本改写规则。
    </div>

    <div class="grid-2">
      <div class="field">
        <label>限定请求方法（留空不限）</label>
        <input v-model="methodsText" class="input" placeholder="如 GET, POST（留空为全部方法）" />
        <div class="method-chips">
          <button
            v-for="m in HTTP_METHODS"
            :key="m"
            type="button"
            class="chip"
            :class="{ active: parseMethods().includes(m) }"
            @click="toggleMethod(m)"
          >
            {{ m }}
          </button>
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="field">
        <label>仅当当前状态码等于（可选）</label>
        <input v-model="onlyWhenStatusText" class="input" placeholder="例如 401：只在接口返回 401 时才改写，留空不限" />
      </div>
      <div class="field">
        <label>链式执行控制</label>
        <label class="inline-label">
          <input v-model="stopOnMatch" type="checkbox" data-testid="rw-stop-on-match" /> 命中本规则后不再执行后续命中的改写规则（适合精确 Mock）
        </label>
      </div>
    </div>

    <div class="actions-header">
      <strong>改写动作（自上而下依次执行）</strong>
      <div class="add-action-bar">
        <select v-model="newActionType" class="input select-sm">
          <option v-for="t in ACTION_TYPES" :key="t" :value="t">{{ ACTION_TYPE_LABELS[t] }}</option>
        </select>
        <button type="button" data-testid="add-rewrite-action" class="btn btn-sm btn-primary" @click="addAction">+ 添加动作</button>
      </div>
    </div>

    <div v-if="actions.length === 0" class="empty-hint">还没有动作，点击上方「+ 添加动作」。</div>

    <div v-for="(a, idx) in actions" :key="a._key" class="action-card" :data-action-index="idx">
      <div class="action-top">
        <div class="action-type-select">
          <span class="action-num">#{{ idx + 1 }}</span>
          <select v-model="a.type" :data-testid="`action-type-${idx}`" class="input type-select">
            <option v-for="t in ACTION_TYPES" :key="t" :value="t">{{ ACTION_TYPE_LABELS[t] }}</option>
          </select>
        </div>
        <div class="action-ops">
          <button type="button" class="link-btn" :disabled="idx === 0" @click="moveAction(idx, -1)">上移</button>
          <button type="button" class="link-btn" :disabled="idx === actions.length - 1" @click="moveAction(idx, 1)">下移</button>
          <button type="button" class="link-btn danger" @click="removeAction(idx)">删除</button>
        </div>
      </div>

      <!-- setStatus -->
      <div v-if="a.type === 'setStatus'" class="field mb-0">
        <label>目标状态码（100~599）</label>
        <div class="inline-controls">
          <input v-model.number="a.status" :data-testid="`action-status-${idx}`" type="number" min="100" max="599" class="input num-input" />
          <button
            v-for="s in QUICK_STATUSES"
            :key="s"
            type="button"
            class="chip"
            :class="{ active: a.status === s }"
            @click="a.status = s"
          >
            {{ s }}
          </button>
        </div>
        <div class="sub-hint">若改为 204 / 205 / 304，响应体会按规范强制清空。</div>
      </div>

      <!-- replaceBody -->
      <div v-else-if="a.type === 'replaceBody'" class="field mb-0">
        <label>返回内容（Body）</label>
        <textarea v-model="a.bodyText" :data-testid="`action-body-${idx}`" class="input mono-area rw-body-input" rows="5" placeholder='{"code":0,"data":{}}'></textarea>
        <label class="mt-label">Content-Type（留空自动判断：JSON 用 application/json，否则 text/plain）</label>
        <input v-model="a.contentType" :data-testid="`action-ct-${idx}`" class="input" placeholder="application/json;charset=UTF-8" />
      </div>

      <!-- jsonPath -->
      <div v-else-if="a.type === 'jsonPath'" class="field mb-0">
        <div class="grid-json">
          <div>
            <label>操作</label>
            <select v-model="a.op" :data-testid="`action-op-${idx}`" class="input">
              <option value="set">设置 / 新增（set）</option>
              <option value="delete">删除（delete）</option>
            </select>
          </div>
          <div>
            <label>JSON 路径</label>
            <input v-model="a.path" :data-testid="`action-path-${idx}`" class="input" placeholder="如 data.role 或 data.list.0.name" />
          </div>
          <template v-if="a.op !== 'delete'">
            <div>
              <label>值类型</label>
              <select v-model="a.valueType" :data-testid="`action-valuetype-${idx}`" class="input">
                <option value="string">字符串</option>
                <option value="number">数字</option>
                <option value="boolean">布尔（true/false）</option>
                <option value="json">JSON（对象/数组/null 原文）</option>
              </select>
            </div>
            <div>
              <label>新值</label>
              <input v-model="a.value" :data-testid="`action-value-${idx}`" class="input" placeholder="输入值，支持模板变量" />
            </div>
          </template>
        </div>
        <div class="sub-hint">
          路径语法：<code>a.b.0.c</code>、<code>a["key.with.dot"]</code>；填 <code>$</code> 表示替换整个 JSON 根节点。若响应非合法 JSON 会自动跳过并在日志里记录警告。
        </div>
      </div>

      <!-- textReplace -->
      <div v-else-if="a.type === 'textReplace'" class="field mb-0">
        <div class="grid-2">
          <div>
            <label>{{ a.regex ? '正则表达式' : '查找字符串' }}</label>
            <input v-model="a.pattern" :data-testid="`action-pattern-${idx}`" class="input" :placeholder="a.regex ? '(\\d{4})-(\\d{2})' : 'http://test-old.com'" />
          </div>
          <div>
            <label>替换为</label>
            <input v-model="a.replacement" :data-testid="`action-replacement-${idx}`" class="input" :placeholder="a.regex ? '$2-$1' : 'https://prod.com'" />
          </div>
        </div>
        <div class="inline-controls mt-label">
          <label class="inline-label">
            <input v-model="a.regex" type="checkbox" /> 使用正则（支持 $1 捕获组）
          </label>
          <template v-if="a.regex">
            <span class="sub-inline">flags:</span>
            <input v-model="a.flags" class="input flags-input" placeholder="g" />
          </template>
          <span v-else class="sub-inline">普通字符串模式默认替换所有出现的位置</span>
        </div>
      </div>

      <!-- modifyHeaders -->
      <div v-else-if="a.type === 'modifyHeaders'" class="field mb-0">
        <label>新增 / 覆盖响应头</label>
        <div v-for="(row, rIdx) in a.addHeaderRows" :key="rIdx" class="kv-row">
          <input v-model="row.key" :data-testid="`action-hkey-${idx}-${rIdx}`" class="input" placeholder="Header 名，如 Cache-Control" />
          <input v-model="row.value" :data-testid="`action-hval-${idx}-${rIdx}`" class="input" placeholder="Header 值，支持模板变量" />
          <button type="button" class="btn btn-sm btn-danger" @click="a.addHeaderRows.splice(rIdx, 1)">删除</button>
        </div>
        <button type="button" class="btn btn-sm btn-default" @click="addHeaderRow(a)">+ 添加响应头</button>
        <label class="mt-label">移除的响应头（逗号分隔）</label>
        <input v-model="a.removeHeadersText" :data-testid="`action-hremove-${idx}`" class="input" placeholder="如 X-Frame-Options, Content-Security-Policy" />
        <div class="sub-hint">注意：content-length、content-encoding、set-cookie 等底层传输头由浏览器自动管理，不允许手动改写。</div>
      </div>
    </div>

    <div class="template-hint">{{ TEMPLATE_HINT }}</div>

    <div class="preview-box">
      <div class="preview-head" @click="showPreview = !showPreview">
        <strong>{{ showPreview ? '▾' : '▸' }} 改写预览测试（实时验证你的动作配置）</strong>
        <span class="muted">用左侧模拟的原始响应测试当前动作</span>
      </div>
      <div v-if="showPreview" class="preview-body">
        <div class="grid-preview">
          <div>
            <label>模拟原始状态码</label>
            <input v-model="previewStatusText" class="input" />
            <label class="mt-label">模拟原始响应 Body</label>
            <textarea v-model="previewBodyText" class="input mono-area" rows="8"></textarea>
            <button type="button" class="link-btn" style="padding-left:0" @click="useMockAsPreview">↑ 使用表单中填写的 Mock 内容</button>
          </div>
          <div v-if="previewResult">
            <label>
              改写后输出：
              <span class="badge" :class="previewResult.modified ? 'badge-purple' : 'badge-gray'">
                {{ previewResult.modified ? '已触发改写' : '未命中改写' }}
              </span>
              <strong>HTTP {{ previewResult.status }} {{ previewResult.statusText }}</strong>
            </label>
            <pre class="code-block preview-out">{{ previewResult.body || '（空响应体）' }}</pre>
            <label>响应头</label>
            <pre class="code-block">{{ previewResult.headers.map(([k, v]) => `${k}: ${v}`).join('\n') || '（无）' }}</pre>
            <div v-if="previewResult.warnings.length" class="warn-box">
              <div v-for="(w, i) in previewResult.warnings" :key="i">⚠ {{ w }}</div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div v-if="error" class="form-error" data-testid="rw-error">{{ error }}</div>

    <div class="form-actions">
      <button type="button" class="btn btn-default" @click="emit('cancel')">取消</button>
      <button type="submit" data-testid="save-response-rule" class="btn btn-primary">保存改写规则</button>
    </div>
  </form>
</template>

<style scoped>
.rule-form {
  background: #fff;
  border: 1px solid #818cf8;
  border-radius: 10px;
  padding: 20px;
  margin-bottom: 20px;
}
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}
.grid-json {
  display: grid;
  grid-template-columns: 150px 1.2fr 130px 1fr;
  gap: 10px;
}
.field {
  margin-bottom: 14px;
}
.field.mb-0 {
  margin-bottom: 0;
}
label {
  display: block;
  font-weight: 600;
  font-size: 13px;
  margin-bottom: 6px;
  color: #334155;
}
.inline-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 500;
  margin-bottom: 0;
}
.req {
  color: #ef4444;
}
.sub-hint {
  font-size: 12px;
  color: #64748b;
  margin-top: 4px;
  line-height: 1.4;
}
.sub-inline {
  font-size: 12px;
  color: #64748b;
}
.method-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.chip {
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  border-radius: 5px;
  padding: 2px 8px;
  font-size: 11px;
  color: #475569;
}
.chip.active {
  background: #eef2ff;
  border-color: #818cf8;
  color: #4338ca;
}
.actions-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin: 10px 0;
}
.add-action-bar {
  display: flex;
  gap: 8px;
  align-items: center;
}
.select-sm {
  width: auto;
  padding: 4px 10px;
}
.proxy-alert {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  background: #fff7ed;
  border: 1px solid #fdba74;
  color: #9a3412;
  border-radius: 8px;
  padding: 12px 14px;
  margin-bottom: 14px;
}
.proxy-info {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  color: #1e40af;
  border-radius: 8px;
  padding: 12px 14px;
  margin-bottom: 14px;
}
.proxy-info p {
  margin: 4px 0 0;
  font-size: 12.5px;
  line-height: 1.65;
}
.proxy-info code {
  background: rgba(0, 0, 0, 0.06);
  padding: 1px 4px;
  border-radius: 4px;
}
.proxy-alert p {
  margin: 4px 0 0;
  font-size: 12.5px;
  line-height: 1.55;
}
.proxy-ok {
  background: #f0fdf4;
  border: 1px solid #86efac;
  color: #166534;
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 12.5px;
  margin-bottom: 14px;
}
.proxy-alert code,
.proxy-ok code {
  background: rgba(0, 0, 0, 0.06);
  padding: 1px 4px;
  border-radius: 4px;
}
.empty-hint {
  color: #94a3b8;
  font-size: 13px;
  padding: 12px;
  border: 1px dashed #cbd5e1;
  border-radius: 8px;
  margin-bottom: 12px;
}
.action-card {
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 14px;
  margin-bottom: 10px;
}
.action-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}
.action-type-select {
  display: flex;
  align-items: center;
  gap: 8px;
}
.action-num {
  font-family: ui-monospace, monospace;
  font-weight: 700;
  color: #6366f1;
  font-size: 13px;
}
.type-select {
  width: auto;
  min-width: 170px;
}
.action-ops {
  display: flex;
  gap: 4px;
}
.inline-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.num-input {
  width: 120px;
}
.flags-input {
  width: 64px;
}
.mono-area {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
}
.mt-label {
  margin-top: 10px;
}
.kv-row {
  display: grid;
  grid-template-columns: 1fr 1.5fr auto;
  gap: 8px;
  margin-bottom: 8px;
}
.template-hint {
  font-size: 12px;
  color: #6366f1;
  background: #eef2ff;
  padding: 8px 12px;
  border-radius: 6px;
  margin: 10px 0;
  line-height: 1.5;
}
.preview-box {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  margin-bottom: 14px;
  background: #fcfcfd;
}
.preview-head {
  padding: 10px 14px;
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  cursor: pointer;
  font-size: 13px;
  color: #334155;
}
.preview-body {
  padding: 0 14px 14px;
}
.grid-preview {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}
.code-block {
  background: #0f172a;
  color: #e2e8f0;
  padding: 10px;
  border-radius: 6px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 240px;
  overflow-y: auto;
}
.warn-box {
  background: #fffbeb;
  color: #92400e;
  border: 1px solid #fcd34d;
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 12px;
}
.form-error {
  color: #b91c1c;
  background: #fef2f2;
  padding: 8px 12px;
  border-radius: 6px;
  margin-bottom: 12px;
  font-size: 13px;
}
.muted {
  color: #64748b;
  font-size: 12px;
  font-weight: 400;
}
.form-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
}
.link-btn.danger {
  color: #dc2626;
}
.link-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.badge-purple {
  background: #ede9fe;
  color: #5b21b6;
}
code {
  background: #f1f5f9;
  padding: 1px 4px;
  border-radius: 4px;
  font-family: ui-monospace, monospace;
}
@media (max-width: 900px) {
  .grid-2,
  .grid-json,
  .grid-preview {
    grid-template-columns: 1fr;
    gap: 10px;
  }
}
</style>
