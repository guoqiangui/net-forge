<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import { useNetForge } from '@/lib/useNetForge';
import type { CorsRule } from '@/lib/types';
import { urlToOriginPattern } from '@/lib/rules';

const {
  rules,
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

async function grantCurrentPageInject() {
  if (!currentPageUrl.value) return;
  await requestInjectForPage(currentPageUrl.value);
}

/** 一键为本网页添加跨域规则：把当前域名或用户输入的 API origin 配好 */
async function handleQuickAdd() {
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
      // 申请接口代发权限（直接在点击流程中）
      await requestPermissionForOrigin(origin);
      // 如果当前页还没有注入权限，一并申请（两个手势请求串行在部分浏览器第二次可能丢手势，单独提示）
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
</script>

<template>
  <div class="popup">
    <header class="header">
      <div class="brand">
        <span class="logo">NF</span>
        <div>
          <div class="title">net-forge</div>
          <div class="subtitle">后台代发 · 绕过预检与 CORS</div>
        </div>
      </div>
      <label class="switch" :title="globalEnabled ? '点击全局关闭' : '点击全局开启'">
        <input
          type="checkbox"
          :checked="globalEnabled"
          @change="(e) => setGlobalEnabled((e.target as HTMLInputElement).checked)"
        />
        <span class="slider" />
      </label>
    </header>

    <div class="banner" :class="globalEnabled ? 'ok' : 'off'">
      {{ globalEnabled ? '跨域代发已开启' : '全局开关已关闭，所有请求直连' }}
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
          <span class="warn-text">未允许在此网页注入拦截器</span>
          <button class="btn btn-sm btn-primary" @click="grantCurrentPageInject">允许此页</button>
        </div>
        <div v-else class="ok-row">✓ 已允许在此网页拦截 fetch / XHR</div>
      </template>
      <div class="hint">提示：前端页面需要注入权限，目标接口需要代发权限，两者独立。</div>
    </section>

    <!-- 网页拦截总开关（快捷） -->
    <section v-if="!hasFullInject" class="quick-bar">
      <button class="btn btn-sm btn-outline block" @click="requestFullInjectPermission">
        一键允许在所有网页注入拦截器（http/https）
      </button>
    </section>

    <!-- 规则列表 -->
    <section class="card">
      <div class="card-head">
        <span class="card-title">跨域规则（{{ rules.filter((r) => r.enabled).length }}/{{ rules.length }}）</span>
        <button class="link-btn" @click="openOptions('rules')">管理全部</button>
      </div>

      <div v-if="rules.length === 0" class="empty">
        <div class="muted" style="margin-bottom: 8px">暂无规则，可快速添加当前页或指定接口域：</div>
        <div class="quick-add">
          <input
            v-model="quickOrigin"
            class="input"
            placeholder="目标接口域，如 http://localhost:8787"
            @keydown.enter="handleQuickAdd"
          />
          <button class="btn btn-sm btn-primary" :disabled="quickBusy" @click="handleQuickAdd">添加并授权</button>
        </div>
      </div>

      <ul v-else class="rule-list">
        <li v-for="rule in rules.slice(0, 6)" :key="rule.id" class="rule-item">
          <label class="rule-check">
            <input
              type="checkbox"
              :checked="rule.enabled"
              @change="(e) => toggleRule(rule.id, (e.target as HTMLInputElement).checked)"
            />
          </label>
          <div class="rule-body">
            <div class="rule-name" :title="rule.urlPattern">{{ rule.name }}</div>
            <div class="rule-sub" :title="rule.urlPattern">{{ rule.urlPattern }}</div>
          </div>
          <div class="rule-action">
            <span v-if="isRuleTargetGranted(rule)" class="badge badge-green">已授权</span>
            <button
              v-else
              class="btn btn-xs btn-warn"
              :title="`点击授权 ${rule.targetOrigin}（若当前网页未注入拦截器，需同时允许当前页）`"
              @click="handleTargetAuthorize(rule)"
            >
              授权接口
            </button>
          </div>
        </li>
      </ul>

      <button class="btn btn-sm btn-primary block" style="margin-top: 10px" @click="openOptions('rules')">
        + 新建规则（URL 匹配 / 自定义头 / Origin 策略）
      </button>
    </section>

    <!-- 最近日志 -->
    <section class="card">
      <div class="card-head">
        <span class="card-title">最近请求（代发面板）</span>
        <button class="link-btn" @click="openOptions('logs')">完整日志</button>
      </div>
      <div v-if="recentLogs.length === 0" class="muted">暂无代发记录</div>
      <ul v-else class="log-list">
        <li v-for="log in recentLogs" :key="log.id" class="log-item" @click="openOptions('logs')">
          <span class="status-pill" :class="log.ok ? 's-ok' : log.handled ? 's-err' : 's-skip'">
            {{ log.status || (log.handled ? 'ERR' : '直连') }}
          </span>
          <span class="log-url" :title="log.url">{{ shortUrl(log.url) }}</span>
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
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.card-title {
  font-weight: 600;
  font-size: 12.5px;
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
  font-size: 11px;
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
.btn {
  border: none;
  border-radius: 6px;
  font-weight: 500;
  line-height: 1.5;
}
.btn-sm {
  padding: 4px 10px;
  font-size: 12px;
}
.btn-xs {
  padding: 2px 8px;
  font-size: 11px;
}
.btn-primary {
  background: #4f46e5;
  color: #fff;
}
.btn-primary:hover {
  background: #4338ca;
}
.btn-outline {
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
.link-btn {
  background: none;
  border: none;
  color: #4f46e5;
  font-size: 12px;
  padding: 0;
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
.rule-body {
  flex: 1;
  min-width: 0;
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
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 12px;
  text-align: center;
  z-index: 20;
}
</style>
