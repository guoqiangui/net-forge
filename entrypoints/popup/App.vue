<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import { useNetForge } from '@/lib/useNetForge';
import type { CorsRule } from '@/lib/types';
import { summarizeAction, summarizeRuleConditions } from '@/lib/response-rewriter';

const {
  rules,
  responseRules,
  globalEnabled,
  logs,
  toast,
  hasFullInject,
  isRuleTargetGranted,
  canInjectIntoPage,
  requestPermissionForOrigin,
  requestInjectForPage,
  requestFullInjectPermission,
  setGlobalEnabled,
  toggleRule,
  saveRule,
  toggleResponseRule,
  removeResponseRule,
  openOptions,
} = useNetForge();

const currentPageUrl = ref('');
const quickOrigin = ref('');
const quickBusy = ref(false);

onMounted(async () => {
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    currentPageUrl.value = tabs[0]?.url ?? '';
  } catch {
    currentPageUrl.value = '';
  }
});

const isHttpPage = computed(() => /^https?:\/\//i.test(currentPageUrl.value));
const pageCanInject = computed(() => (currentPageUrl.value ? canInjectIntoPage(currentPageUrl.value) : false));
const recentLogs = computed(() => logs.value.slice(0, 5));

const activeProxyCount = computed(
  () => rules.value.filter((r) => r.enabled && isRuleTargetGranted(r)).length,
);
const enabledRewriteCount = computed(() => responseRules.value.filter((r) => r.enabled).length);

const bannerText = computed(() => {
  if (!globalEnabled.value) return '全局总开关已关闭，扩展不干预任何请求';
  return `功能已开启：代发生效中 ${activeProxyCount.value} 条 · 响应改写启用 ${enabledRewriteCount.value} 条`;
});

function formatTime(ts: number) {
  return new Date(ts).toTimeString().slice(0, 8);
}

function shortUrl(url: string) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname.length > 24 ? u.pathname.slice(0, 24) + '…' : u.pathname}`;
  } catch {
    return url;
  }
}

function ruleSummary(rule: CorsRule): string {
  return rule.urlPattern;
}

function firstActionSummary(rule: { actions?: Parameters<typeof summarizeAction>[0][] }): string {
  const first = rule.actions?.[0];
  if (!first) return '';
  const more = (rule.actions?.length ?? 0) > 1 ? ` 等${rule.actions!.length}项` : '';
  return `${summarizeAction(first)}${more}`;
}

async function grantCurrentPageInject() {
  if (!currentPageUrl.value) return;
  await requestInjectForPage(currentPageUrl.value);
}

async function handleQuickAddProxy() {
  const target = quickOrigin.value.trim() || currentPageUrl.value;
  const targetOrigin = target.includes('://') ? target : `http://${target}`;
  try {
    const u = new URL(targetOrigin);
    const origin = `${u.protocol}//${u.host}`;
    quickBusy.value = true;
    const ok = await saveRule({
      name: origin,
      targetOrigin: origin,
      urlPattern: `${origin}/*`,
      enabled: true,
    });
    quickBusy.value = false;
    if (ok) {
      await requestPermissionForOrigin(origin);
      if (currentPageUrl.value && !canInjectIntoPage(currentPageUrl.value)) {
        openOptions('permissions');
      } else {
        quickOrigin.value = '';
      }
    }
  } catch {
    quickBusy.value = false;
  }
}

async function handleTargetAuthorize(rule: CorsRule) {
  await requestPermissionForOrigin(rule.targetOrigin);
}

async function handleDeleteRewrite(id: string, name: string) {
  if (window.confirm(`确定删除改写规则「${name}」吗？`)) {
    await removeResponseRule(id);
  }
}
</script>

<template>
  <div class="popup">
    <header class="header">
      <div class="brand">
        <span class="logo">NF</span>
        <div>
          <div class="title">net-forge</div>
          <div class="subtitle">允许跨域 · 接口响应改写</div>
        </div>
      </div>
      <label class="switch" :title="globalEnabled ? '全局总开关（同时控制代发与改写），点击全部暂停' : '点击恢复扩展全部功能'">
        <input
          type="checkbox"
          :checked="globalEnabled"
          @change="(e) => setGlobalEnabled((e.target as HTMLInputElement).checked)"
        />
        <span class="slider" />
      </label>
    </header>

    <div class="banner" :class="globalEnabled ? 'ok' : 'off'">
      {{ bannerText }}
    </div>

    <!-- 当前网页注入权限 -->
    <section class="card">
      <div class="card-head">
        <span class="card-title">当前网页注入权限</span>
        <span class="badge" :class="hasFullInject ? 'badge-green' : 'badge-gray'">
          {{ hasFullInject ? '全网已授权' : '按域授权' }}
        </span>
      </div>
      <div v-if="!isHttpPage" class="muted">当前标签页不是普通网页（chrome:// 等），无法注入。</div>
      <template v-else>
        <div class="page-url" :title="currentPageUrl">{{ currentPageUrl }}</div>
        <div v-if="!pageCanInject" class="warn-row">
          <span class="warn-text">未允许在此网页拦截 fetch / XHR</span>
          <button class="btn btn-sm btn-primary" @click="grantCurrentPageInject">允许此页</button>
        </div>
        <div v-else class="ok-row">✓ 已允许在此网页拦截 fetch / XHR</div>
      </template>
      <div class="hint">注入权限让扩展能接管本网页的请求，与下方代发规则的「接口权限」相互独立。</div>
    </section>

    <section v-if="!hasFullInject" class="quick-bar">
      <button class="btn btn-sm btn-outline block" @click="requestFullInjectPermission">
        一键允许在所有网页注入拦截器（http/https）
      </button>
    </section>

    <!-- 独立块 1：响应改写规则 -->
    <section class="card rewrite-card">
      <div class="card-head">
        <span class="card-title">响应改写规则（启用 {{ enabledRewriteCount }}/{{ responseRules.length }}）</span>
        <button class="link-btn" @click="openOptions('rewrite')">管理全部</button>
      </div>
      <div class="card-desc">改接口返回的状态码、字段或 Mock 数据。<strong>只改响应内容在这里配即可，无需配置下方代发规则。</strong></div>

      <div v-if="responseRules.length === 0" class="empty-rewrite">
        <div class="muted">暂无改写规则</div>
      </div>
      <ul v-else class="rule-list">
        <li v-for="rule in responseRules.slice(0, 5)" :key="rule.id" class="rule-item">
          <label class="rule-check" title="启用 / 停用此改写规则">
            <input
              type="checkbox"
              :checked="rule.enabled"
              @change="(e) => toggleResponseRule(rule.id, (e.target as HTMLInputElement).checked)"
            />
          </label>
          <div class="rule-body rw-link" title="点击去 Options 查看 / 编辑" @click="openOptions('rewrite')">
            <div class="rule-name" :title="rule.name">{{ rule.name }}</div>
            <div class="rule-sub" :title="`${rule.urlPattern}｜${firstActionSummary(rule)}`">
              {{ rule.urlPattern }}
              <span v-if="firstActionSummary(rule)" class="rw-summary"> · {{ firstActionSummary(rule) }}</span>
            </div>
            <div v-if="summarizeRuleConditions(rule).length" class="rw-conds" :title="summarizeRuleConditions(rule).join(' 且 ')">
              筛选：{{ summarizeRuleConditions(rule).join(' 且 ') }}
            </div>
          </div>
          <button
            class="del-mini"
            title="删除此改写规则"
            @click="handleDeleteRewrite(rule.id, rule.name)"
          >
            ×
          </button>
        </li>
      </ul>

      <button
        class="btn btn-sm btn-purple block"
        style="margin-top: 8px"
        @click="openOptions('rewrite', undefined, undefined, true)"
      >
        + 新建响应改写规则
      </button>
    </section>

    <!-- 独立块 2：跨域代发规则 -->
    <section class="card">
      <div class="card-head">
        <span class="card-title">跨域代发规则（生效 {{ activeProxyCount }}/{{ rules.length }}）</span>
        <button class="link-btn" @click="openOptions('rules')">管理全部</button>
      </div>
      <div class="card-desc">让扩展后台代替页面去请求接口，用于<strong>服务端未放行 CORS</strong> 或预检被 403 拒绝的场景。</div>

      <div v-if="rules.length === 0" class="empty">
        <div class="muted" style="margin-bottom: 8px">暂无代发规则（未配置代发的请求均由页面原生直连）</div>
      </div>

      <ul v-else class="rule-list">
        <li v-for="rule in rules.slice(0, 6)" :key="rule.id" class="rule-item">
          <label class="rule-check" title="启用 / 停用此代发规则">
            <input
              type="checkbox"
              :checked="rule.enabled"
              @change="(e) => toggleRule(rule.id, (e.target as HTMLInputElement).checked)"
            />
          </label>
          <div class="rule-body">
            <div class="rule-name" :title="rule.urlPattern">{{ rule.name }}</div>
            <div class="rule-sub" :title="rule.urlPattern">{{ ruleSummary(rule) }}</div>
          </div>
          <div class="rule-action">
            <template v-if="!rule.enabled">
              <span class="badge badge-gray">已停用</span>
              <button
                v-if="!isRuleTargetGranted(rule)"
                class="btn btn-xs btn-outline-sm"
                @click="handleTargetAuthorize(rule)"
              >
                授权接口
              </button>
            </template>
            <template v-else-if="isRuleTargetGranted(rule)">
              <span class="badge badge-green">代发生效中</span>
            </template>
            <template v-else>
              <span class="badge badge-amber" title="规则已勾选，但未授予接口权限，后台不会代发">未生效·未授权</span>
              <button
                class="btn btn-xs btn-warn"
                :title="`授权 ${rule.targetOrigin} 后此规则才会开始代发`"
                @click="handleTargetAuthorize(rule)"
              >
                授权
              </button>
            </template>
          </div>
        </li>
      </ul>

      <div class="quick-add" style="margin-top: 8px">
        <input
          v-model="quickOrigin"
          class="input"
          placeholder="目标接口 Origin，如 https://api.xxx.com"
          @keydown.enter="handleQuickAddProxy"
        />
        <button class="btn btn-sm btn-primary" :disabled="quickBusy" @click="handleQuickAddProxy">添加并授权</button>
      </div>
      <button class="link-btn block-link" style="margin-top: 6px" @click="openOptions('rules')">
        高级代发规则（自定义头 / Origin 策略 / 方法过滤）→
      </button>
    </section>

    <!-- 最近日志（含代发与本地直连） -->
    <section class="card">
      <div class="card-head">
        <span class="card-title">最近请求</span>
        <button class="link-btn" @click="openOptions('logs')">完整日志</button>
      </div>
      <div v-if="recentLogs.length === 0" class="muted">暂无请求记录（走代发或被改写的直连请求会出现在这里）</div>
      <ul v-else class="log-list">
        <li v-for="log in recentLogs" :key="log.id" class="log-item" @click="openOptions('logs')">
          <span class="status-pill" :class="log.ok ? 's-ok' : log.handled ? 's-err' : 's-skip'">
            {{ log.status || (log.handled ? 'ERR' : '直连') }}
          </span>
          <span class="log-url" :title="log.url">
            <span v-if="log.modified" class="tag-mod">改</span>{{ shortUrl(log.url) }}
          </span>
          <span class="log-time">{{ formatTime(log.time) }}</span>
        </li>
      </ul>
    </section>

    <div v-if="toast" class="toast">{{ toast }}</div>
  </div>
</template>

<style scoped>
.popup {
  padding: 12px;
  position: relative;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}
.logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  background: linear-gradient(135deg, #4f46e5, #2563eb);
  color: #fff;
  font-weight: 700;
  font-size: 13px;
}
.title {
  font-weight: 700;
  font-size: 15px;
}
.subtitle {
  font-size: 11px;
  color: #6b7280;
}
.switch {
  position: relative;
  display: inline-block;
  width: 40px;
  height: 22px;
}
.switch input {
  opacity: 0;
  width: 0;
  height: 0;
}
.slider {
  position: absolute;
  inset: 0;
  background: #cbd5e1;
  border-radius: 999px;
  transition: 0.2s;
}
.slider::before {
  content: '';
  position: absolute;
  width: 16px;
  height: 16px;
  left: 3px;
  bottom: 3px;
  background: #fff;
  border-radius: 50%;
  transition: 0.2s;
}
.switch input:checked + .slider {
  background: #4f46e5;
}
.switch input:checked + .slider::before {
  transform: translateX(18px);
}
.banner {
  font-size: 12px;
  padding: 6px 10px;
  border-radius: 6px;
  margin-bottom: 10px;
  font-weight: 500;
}
.banner.ok {
  background: #ecfdf5;
  color: #047857;
  border: 1px solid #a7f3d0;
}
.banner.off {
  background: #f1f5f9;
  color: #64748b;
  border: 1px solid #e2e8f0;
}
.card {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 10px;
}
.rewrite-card {
  border-color: #ddd6fe;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}
.card-title {
  font-weight: 600;
  font-size: 12.5px;
}
.card-desc {
  font-size: 11px;
  color: #64748b;
  line-height: 1.45;
  margin-bottom: 6px;
}
.card-desc strong {
  color: #475569;
  font-weight: 600;
}
.quick-bar {
  margin-bottom: 10px;
}
.page-url {
  font-size: 11.5px;
  color: #475569;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-bottom: 6px;
}
.muted {
  color: #94a3b8;
  font-size: 12px;
}
.hint {
  margin-top: 8px;
  font-size: 11px;
  color: #64748b;
  line-height: 1.4;
}
.warn-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.warn-text {
  color: #b45309;
  font-size: 12px;
}
.ok-row {
  color: #059669;
  font-size: 12px;
}
.badge {
  display: inline-block;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  white-space: nowrap;
}
.badge-green {
  background: #d1fae5;
  color: #065f46;
}
.badge-gray {
  background: #f1f5f9;
  color: #64748b;
}
.badge-amber {
  background: #fef3c7;
  color: #92400e;
  border: 1px solid #fde68a;
}
.btn {
  border: none;
  border-radius: 6px;
  font-weight: 500;
  line-height: 1.5;
  cursor: pointer;
}
.btn-sm {
  padding: 4px 10px;
  font-size: 12px;
}
.btn-xs {
  padding: 2px 6px;
  font-size: 11px;
}
.btn-primary {
  background: #4f46e5;
  color: #fff;
}
.btn-primary:hover {
  background: #4338ca;
}
.btn-purple {
  background: #f5f3ff;
  color: #5b21b6;
  border: 1px solid #ddd6fe;
}
.btn-purple:hover {
  background: #ede9fe;
}
.btn-outline {
  background: #fff;
  color: #4338ca;
  border: 1px solid #c7d2fe;
}
.btn-outline-sm {
  background: #fff;
  color: #4338ca;
  border: 1px solid #c7d2fe;
}
.btn-warn {
  background: #fef3c7;
  color: #b45309;
  border: 1px solid #fde68a;
}
.btn-warn:hover {
  background: #fde68a;
}
.block {
  display: block;
  width: 100%;
}
.block-link {
  display: block;
  text-align: center;
  font-size: 11px;
}
.link-btn {
  background: none;
  border: none;
  color: #4f46e5;
  font-size: 12px;
  padding: 0;
  cursor: pointer;
}
.link-btn:hover {
  text-decoration: underline;
}
.quick-add {
  display: flex;
  gap: 6px;
}
.input {
  flex: 1;
  min-width: 0;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  outline: none;
}
.input:focus {
  border-color: #6366f1;
}
.rule-list,
.log-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.rule-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px dashed #f1f5f9;
}
.rule-item:last-child {
  border-bottom: none;
}
.rule-check input {
  margin: 0;
  cursor: pointer;
}
.rule-body {
  flex: 1;
  min-width: 0;
}
.rw-link {
  cursor: pointer;
}
.rule-name {
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rule-sub {
  font-size: 11px;
  color: #94a3b8;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rw-summary {
  color: #7c3aed;
}
.rw-conds {
  font-size: 10.5px;
  color: #3730a3;
  background: #eef2ff;
  border-radius: 3px;
  padding: 1px 4px;
  margin-top: 2px;
  display: inline-block;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rule-action {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  flex-shrink: 0;
}
.del-mini {
  border: none;
  background: transparent;
  color: #cbd5e1;
  font-size: 16px;
  line-height: 1;
  padding: 2px 4px;
  cursor: pointer;
  flex-shrink: 0;
}
.del-mini:hover {
  color: #ef4444;
}
.empty-rewrite {
  padding: 4px 0 2px;
}
.log-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 0;
  cursor: pointer;
  font-size: 11.5px;
}
.log-item:hover {
  background: #f8fafc;
}
.status-pill {
  min-width: 32px;
  text-align: center;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 4px;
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
.log-url {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tag-mod {
  display: inline-block;
  background: #f3e8ff;
  color: #7e22ce;
  font-size: 10px;
  border-radius: 3px;
  padding: 0 3px;
  margin-right: 4px;
  vertical-align: 1px;
}
.log-time {
  color: #94a3b8;
  font-size: 10.5px;
}
.toast {
  position: fixed;
  left: 12px;
  right: 12px;
  bottom: 10px;
  background: rgba(15, 23, 42, 0.92);
  color: #fff;
  font-size: 12px;
  padding: 7px 10px;
  border-radius: 6px;
  text-align: center;
}
</style>
