import { computed, onMounted, onUnmounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import type { CorsRule, ProxyLogEntry, ResponseRule } from './types';
import { globalEnabledItem, pauseLoggingItem, responseRulesItem, rulesItem } from './store';
import { createDefaultRule, normalizeTargetOrigin, urlToOriginPattern } from './rules';
import { createDefaultResponseRule, validateResponseRule } from './response-rewriter';
import { getGrantedOrigins, originToExactPattern, removeOrigins, requestOrigins } from './permissions';
import { hasFullInjectGrant, isOriginCovered } from './permissions-core';
import { sanitizeCorsRules, sanitizeResponseRules } from './storage-sanitize';

export function useNetForge() {
  const rules = ref<CorsRule[]>([]);
  const responseRules = ref<ResponseRule[]>([]);
  const globalEnabled = ref(true);
  const pauseLogging = ref(false);
  const grantedOrigins = ref<string[]>([]);
  const logs = ref<ProxyLogEntry[]>([]);
  const toast = ref('');

  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  function showToast(msg: string) {
    toast.value = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.value = '';
    }, 3000);
  }

  async function refreshPermissions() {
    grantedOrigins.value = await getGrantedOrigins();
  }

  async function loadAll() {
    const [r, rr, g, p, l] = await Promise.all([
      rulesItem.getValue(),
      responseRulesItem.getValue(),
      globalEnabledItem.getValue(),
      pauseLoggingItem.getValue(),
      browser.storage.session.get('logs'),
    ]);
    rules.value = sanitizeCorsRules(r);
    responseRules.value = sanitizeResponseRules(rr);
    globalEnabled.value = g;
    pauseLogging.value = p;
    logs.value = Array.isArray(l.logs) ? (l.logs as ProxyLogEntry[]) : [];
    await refreshPermissions();
  }

  /** 是否已开启「全网网页拦截授权」（所有 http/https 页面都能注入拦截器） */
  const hasFullInject = computed(() => hasFullInjectGrant(grantedOrigins.value));

  /** 是否能在指定网页 URL 中注入拦截器 */
  function canInjectIntoPage(pageUrl: string): boolean {
    const pattern = urlToOriginPattern(pageUrl);
    if (!pattern) return false;
    return (
      grantedOrigins.value.includes(pattern) ||
      grantedOrigins.value.includes('*://*/*') ||
      hasFullInject.value
    );
  }

  function isRuleTargetGranted(rule: CorsRule): boolean {
    if (!rule.targetOrigin) return false;
    return isOriginCovered(rule.targetOrigin, grantedOrigins.value);
  }

  function isOriginGranted(origin: string): boolean {
    return isOriginCovered(origin, grantedOrigins.value);
  }

  /** 必须在点击回调中同步进入 request（不能在内部 await 之后才 request） */
  function requestPermissionForOrigin(targetOrigin: string): Promise<boolean> {
    return requestMultipleTargetPermissions([targetOrigin]);
  }

  /**
   * 一次性申请多个接口 Origin 权限：Chrome 合并成一个权限气泡，用户只点一次「允许」
   */
  function requestMultipleTargetPermissions(targetOrigins: string[]): Promise<boolean> {
    const patterns = Array.from(
      new Set(targetOrigins.filter(Boolean).map((o) => originToExactPattern(o))),
    );
    if (patterns.length === 0) {
      showToast('没有需要授权的目标接口域');
      return Promise.resolve(true);
    }
    return requestOrigins(patterns).then(async (ok) => {
      await refreshPermissions();
      if (ok) showToast('已授权接口权限，请刷新前端页面使注入生效');
      else showToast('权限申请被取消');
      return ok;
    });
  }

  async function requestInjectForPage(pageUrl: string): Promise<boolean> {
    const pattern = urlToOriginPattern(pageUrl);
    if (!pattern) return false;
    const ok = await requestOrigins([pattern]);
    await refreshPermissions();
    if (ok) showToast(`已允许在 ${pattern} 网页中注入拦截器`);
    else showToast('权限申请被取消');
    return ok;
  }

  async function requestFullInjectPermission(): Promise<boolean> {
    const ok = await requestOrigins(['http://*/*', 'https://*/*']);
    await refreshPermissions();
    if (ok) showToast('已开启网页拦截权限（可在所有网页注入拦截器）');
    else showToast('权限申请被取消');
    return ok;
  }

  async function revokeOrigin(originOrPattern: string) {
    let pattern = originOrPattern.trim();
    if (!pattern.includes('://')) {
      pattern = originToExactPattern(pattern);
    } else if (!pattern.endsWith('/*') && !pattern.includes('/*')) {
      pattern = pattern.replace(/\/+$/, '') + '/*';
    }
    await removeOrigins([pattern]);
    await refreshPermissions();
    showToast(`已撤销权限：${pattern}`);
  }

  async function saveRulesBatch(inputs: Array<Partial<CorsRule> & { id?: string }>): Promise<boolean> {
    const list = [...rules.value];
    for (const input of inputs) {
      const targetOrigin = normalizeTargetOrigin(input.targetOrigin ?? '');
      if (!targetOrigin) {
        showToast(`目标接口 Origin 不合法: ${input.targetOrigin}`);
        return false;
      }
      const urlPattern = (input.urlPattern || '').trim() || `${targetOrigin}/*`;
      const normalized: CorsRule = createDefaultRule({
        ...input,
        id: input.id || crypto.randomUUID(),
        name: (input.name || '').trim() || targetOrigin,
        urlPattern,
        targetOrigin,
        originCustom: input.originMode === 'custom' ? (input.originCustom || '').trim() : undefined,
      });
      const idx = list.findIndex((r) => r.id === normalized.id);
      if (idx >= 0) list[idx] = normalized;
      else list.unshift(normalized);
    }
    rules.value = list;
    await rulesItem.setValue(list);
    showToast(`已保存 ${inputs.length} 条规则`);
    return true;
  }

  async function saveRule(input: Partial<CorsRule> & { id?: string }): Promise<boolean> {
    return saveRulesBatch([input]);
  }

  async function toggleRule(id: string, enabled: boolean) {
    const next = rules.value.map((r) => (r.id === id ? { ...r, enabled } : r));
    rules.value = next;
    await rulesItem.setValue(next);
  }

  async function removeRule(id: string) {
    const next = rules.value.filter((r) => r.id !== id);
    rules.value = next;
    await rulesItem.setValue(next);
    showToast('已删除规则');
  }

  // =========================================================================
  // 响应改写规则 CRUD
  // =========================================================================
  async function saveResponseRulesBatch(inputs: Array<Partial<ResponseRule> & { id?: string }>): Promise<boolean> {
    const list = [...responseRules.value];
    for (const input of inputs) {
      const err = validateResponseRule(input);
      if (err) {
        showToast(err);
        return false;
      }
      const normalized: ResponseRule = createDefaultResponseRule({
        ...input,
        id: input.id || crypto.randomUUID(),
        name: (input.name || '').trim() || input.urlPattern!.trim(),
        urlPattern: input.urlPattern!.trim(),
        methods: input.methods ? input.methods.map((m) => m.toUpperCase()) : [],
        onlyWhenStatus: input.onlyWhenStatus ?? null,
        stopOnMatch: !!input.stopOnMatch,
        queryConditions: (input.queryConditions ?? []).map((c) => ({ ...c })),
        bodyConditions: (input.bodyConditions ?? []).map((c) => ({ ...c })),
        bodyContains: input.bodyContains ?? '',
        bodyRegex: input.bodyRegex ?? '',
        actions: (input.actions ?? []).map((a) => ({ ...a })),
      });
      const idx = list.findIndex((r) => r.id === normalized.id);
      if (idx >= 0) list[idx] = normalized;
      else list.unshift(normalized);
    }
    responseRules.value = list;
    await responseRulesItem.setValue(list);
    showToast(`已保存 ${inputs.length} 条响应改写规则`);
    return true;
  }

  async function saveResponseRule(input: Partial<ResponseRule> & { id?: string }): Promise<boolean> {
    return saveResponseRulesBatch([input]);
  }

  async function toggleResponseRule(id: string, enabled: boolean) {
    const next = responseRules.value.map((r) => (r.id === id ? { ...r, enabled } : r));
    responseRules.value = next;
    await responseRulesItem.setValue(next);
  }

  async function removeResponseRule(id: string) {
    const next = responseRules.value.filter((r) => r.id !== id);
    responseRules.value = next;
    await responseRulesItem.setValue(next);
    showToast('已删除改写规则');
  }

  async function moveResponseRule(id: string, delta: -1 | 1) {
    const next = [...responseRules.value];
    const idx = next.findIndex((r) => r.id === id);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= next.length) return;
    const tmp = next[idx]!;
    next[idx] = next[target]!;
    next[target] = tmp;
    responseRules.value = next;
    await responseRulesItem.setValue(next);
  }

  async function setGlobalEnabled(value: boolean) {
    globalEnabled.value = value;
    await globalEnabledItem.setValue(value);
  }

  async function setPauseLogging(value: boolean) {
    pauseLogging.value = value;
    await pauseLoggingItem.setValue(value);
  }

  async function clearAllLogs() {
    await browser.runtime.sendMessage({ type: 'nf:clear-logs' });
    logs.value = [];
  }

  function handleStorageChange(changes: Record<string, { newValue?: unknown }>, areaName: string) {
    if (areaName === 'session' && changes.logs) {
      const next = changes.logs.newValue;
      if (Array.isArray(next)) {
        const seen = new Set<string>();
        const dedup: ProxyLogEntry[] = [];
        for (const item of next as ProxyLogEntry[]) {
          if (item && !seen.has(item.id)) {
            seen.add(item.id);
            dedup.push(item);
          }
        }
        logs.value = dedup;
      } else if (next === undefined) {
        logs.value = [];
      }
    }
    if (areaName === 'local' && changes.responseRules) {
      responseRules.value = sanitizeResponseRules(changes.responseRules.newValue);
    }
    if (areaName === 'local' && changes.rules) {
      rules.value = sanitizeCorsRules(changes.rules.newValue);
    }
  }

  onMounted(async () => {
    await loadAll();
    browser.storage.onChanged.addListener(handleStorageChange);
    browser.permissions.onAdded.addListener(refreshPermissions);
    browser.permissions.onRemoved.addListener(refreshPermissions);
  });

  onUnmounted(() => {
    browser.storage.onChanged.removeListener(handleStorageChange);
    browser.permissions.onAdded.removeListener(refreshPermissions);
    browser.permissions.onRemoved.removeListener(refreshPermissions);
    if (toastTimer) clearTimeout(toastTimer);
  });

  function openOptions(
    tab = 'rules',
    prefill?: { targetOrigin?: string; urlPattern?: string; name?: string },
    rewritePrefill?: Partial<ResponseRule>,
    openNewRewriteForm?: boolean,
  ) {
    void browser.storage.session
      .set({
        optionsIntent: {
          tab,
          prefill: prefill ?? null,
          rewritePrefill: rewritePrefill ?? null,
          openNewRewriteForm: !!openNewRewriteForm,
          ts: Date.now(),
        },
      })
      .then(() => {
        void browser.runtime.openOptionsPage();
      });
  }

  return {
    rules,
    responseRules,
    globalEnabled,
    pauseLogging,
    grantedOrigins,
    logs,
    toast,
    showToast,
    refreshPermissions,
    hasFullInject,
    canInjectIntoPage,
    isRuleTargetGranted,
    isOriginGranted,
    requestPermissionForOrigin,
    requestMultipleTargetPermissions,
    requestInjectForPage,
    requestFullInjectPermission,
    revokeOrigin,
    saveRule,
    saveRulesBatch,
    toggleRule,
    removeRule,
    saveResponseRule,
    saveResponseRulesBatch,
    toggleResponseRule,
    removeResponseRule,
    moveResponseRule,
    setGlobalEnabled,
    setPauseLogging,
    clearAllLogs,
    openOptions,
  };
}
