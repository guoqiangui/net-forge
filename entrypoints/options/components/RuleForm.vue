<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { CorsRule, CredentialsMode, OriginMode } from '@/lib/types';
import { normalizeTargetOrigin } from '@/lib/rules';

const props = defineProps<{
  initial: Partial<CorsRule> | null;
}>();

const emit = defineEmits<{
  save: [rule: Partial<CorsRule>];
  cancel: [];
}>();

interface KVRow {
  key: string;
  value: string;
}

const id = ref<string | undefined>(undefined);
const name = ref('');
const urlPattern = ref('');
const targetOrigin = ref('');
const methodsText = ref('');
const credentials = ref<CredentialsMode>('include');
const originMode = ref<OriginMode>('target');
const originCustom = ref('');
const enabled = ref(true);
const addRows = ref<KVRow[]>([]);
const removeText = ref('');
const error = ref('');

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

function resetFrom(propsVal: Partial<CorsRule> | null) {
  id.value = propsVal?.id;
  name.value = propsVal?.name ?? '';
  urlPattern.value = propsVal?.urlPattern ?? '';
  targetOrigin.value = propsVal?.targetOrigin ?? '';
  methodsText.value = (propsVal?.methods ?? []).join(', ');
  credentials.value = propsVal?.credentials ?? 'include';
  originMode.value = propsVal?.originMode ?? 'target';
  originCustom.value = propsVal?.originCustom ?? '';
  enabled.value = propsVal?.enabled ?? true;
  addRows.value = Object.entries(propsVal?.addHeaders ?? {}).map(([key, value]) => ({ key, value }));
  removeText.value = (propsVal?.removeHeaders ?? []).join(', ');
  error.value = '';
}

watch(() => props.initial, (val) => resetFrom(val), { immediate: true });

const targetPlaceholder = 'http://api.localhost:8787';

function toggleMethod(m: string) {
  const list = methodsText.value
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const idx = list.indexOf(m);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(m);
  methodsText.value = list.join(', ');
}

function addKvRow() {
  addRows.value.push({ key: '', value: '' });
}

function removeKvRow(idx: number) {
  addRows.value.splice(idx, 1);
}

const normalizedOriginPreview = computed(() => normalizeTargetOrigin(targetOrigin.value) ?? '');

function onSubmit() {
  error.value = '';
  const normOrigin = normalizeTargetOrigin(targetOrigin.value);
  if (!normOrigin) {
    error.value = '目标接口 Origin 不合法，请填写如 http://localhost:8787 或 https://api.example.com';
    return;
  }
  const addHeaders: Record<string, string> = {};
  for (const row of addRows.value) {
    const k = row.key.trim();
    if (k) addHeaders[k] = row.value;
  }
  const methods = methodsText.value
    .split(/[,，\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const removeHeaders = removeText.value
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  emit('save', {
    id: id.value,
    name: name.value.trim() || normOrigin,
    enabled: enabled.value,
    targetOrigin: normOrigin,
    urlPattern: urlPattern.value.trim() || `${normOrigin}/*`,
    methods,
    credentials: credentials.value,
    originMode: originMode.value,
    originCustom: originCustom.value.trim(),
    addHeaders,
    removeHeaders,
  });
}
</script>

<template>
  <form class="rule-form" @submit.prevent="onSubmit">
    <div class="grid-2">
      <div class="field">
        <label>规则名称</label>
        <input v-model="name" class="input" placeholder="例如：本地后端 API" />
      </div>
      <div class="field">
        <label>目标接口 Origin（用于申请精确代发权限）<span class="req">*</span></label>
        <input v-model="targetOrigin" class="input" :placeholder="targetPlaceholder" />
        <div v-if="targetOrigin && normalizedOriginPreview" class="sub-hint">权限将按 {{ normalizedOriginPreview }} 精确申请</div>
      </div>
    </div>

    <div class="grid-2">
      <div class="field">
        <label>URL 匹配模式（留空默认匹配该 Origin 下全部接口）</label>
        <input v-model="urlPattern" class="input" placeholder="如 http://api.localhost:8787/* 或 /api/v2/*" />
        <div class="sub-hint">不含 * 时按子串包含匹配；含 * 时按通配符分段匹配。按页面 JS 发出的原始 URL 匹配。</div>
      </div>
      <div class="field">
        <label>限定请求方法（留空不限）</label>
        <input v-model="methodsText" class="input" placeholder="如 POST, PUT, DELETE（逗号分隔）" />
        <div class="method-chips">
          <button
            v-for="m in HTTP_METHODS"
            :key="m"
            type="button"
            class="chip"
            :class="{ active: methodsText.toUpperCase().split(/[,，\s]+/).includes(m) }"
            @click="toggleMethod(m)"
          >
            {{ m }}
          </button>
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="field">
        <label>Cookie 携带策略（后台 fetch credentials）</label>
        <select v-model="credentials" class="input">
          <option value="include">include — 携带 Cookie（默认）</option>
          <option value="omit">omit — 不携带 Cookie</option>
          <option value="same-origin">same-origin</option>
        </select>
      </div>
      <div class="field">
        <label>Origin 请求头改写（通过 DNR 仅作用于后台代发）</label>
        <select v-model="originMode" class="input">
          <option value="target">target — 改为目标接口 Origin（推荐，防防盗链）</option>
          <option value="page">page — 改为发起请求的前端网页 Origin</option>
          <option value="none">none — 移除 Origin 请求头</option>
          <option value="custom">custom — 指定自定义值</option>
        </select>
        <input
          v-if="originMode === 'custom'"
          v-model="originCustom"
          class="input"
          style="margin-top: 6px"
          placeholder="例如 https://www.example.com"
        />
      </div>
    </div>

    <div class="field">
      <div class="label-row">
        <label>附加 / 覆盖请求头</label>
        <button type="button" class="link-btn" @click="addKvRow">+ 添加一行</button>
      </div>
      <div v-for="(row, idx) in addRows" :key="idx" class="kv-row">
        <input v-model="row.key" class="input" placeholder="Header 名，如 Authorization" />
        <input v-model="row.value" class="input" placeholder="Header 值，如 Bearer xxx" />
        <button type="button" class="btn btn-sm btn-danger" @click="removeKvRow(idx)">删除</button>
      </div>
      <div class="sub-hint">注意：Cookie、Origin、Host、Content-Length 等浏览器禁改头会被自动忽略（Cookie 由浏览器托管）。</div>
    </div>

    <div class="field">
      <label>移除请求头（逗号分隔）</label>
      <input v-model="removeText" class="input" placeholder="如 X-CSRF-Token, Sec-Fetch-Site" />
    </div>

    <div class="field inline-check">
      <label><input v-model="enabled" type="checkbox" /> 启用此规则</label>
    </div>

    <div v-if="error" class="form-error">{{ error }}</div>

    <div class="form-actions">
      <button type="button" class="btn btn-default" @click="emit('cancel')">取消</button>
      <button type="submit" class="btn btn-primary">保存规则</button>
    </div>
  </form>
</template>

<style scoped>
.rule-form {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 20px;
  margin-bottom: 20px;
}
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}
.field {
  margin-bottom: 14px;
}
.field > label,
.label-row label {
  display: block;
  font-weight: 600;
  font-size: 13px;
  margin-bottom: 6px;
  color: #334155;
}
.label-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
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
.kv-row {
  display: grid;
  grid-template-columns: 1fr 1.5fr auto;
  gap: 8px;
  margin-bottom: 8px;
}
.inline-check label {
  font-weight: 500;
  display: flex;
  align-items: center;
  gap: 6px;
}
.form-error {
  color: #b91c1c;
  background: #fef2f2;
  padding: 8px 12px;
  border-radius: 6px;
  margin-bottom: 12px;
  font-size: 13px;
}
.form-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
}
@media (max-width: 600px) {
  .grid-2 {
    grid-template-columns: 1fr;
    gap: 0;
  }
}
</style>
