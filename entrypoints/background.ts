import { browser } from 'wxt/browser';
import type { Browser } from 'wxt/browser';
import type {
  CorsRule,
  PortMessageFromBg,
  PortMessageToBg,
  ResponseRule,
} from '@/lib/types';
import { globalEnabledItem, pauseLoggingItem, responseRulesItem, rulesItem } from '@/lib/store';
import { isOriginCovered } from '@/lib/permissions-core';
import { syncRegisteredContentScripts, injectIntoOpenTabs } from '@/lib/registered-scripts';
import { syncDnrOriginRules } from '@/lib/dnr-origin';
import {
  abortRequest,
  clearLogs,
  executeProxyRequest,
  recordExternalLog,
  setPauseLogging,
} from '@/lib/background-proxy';

const PORT_NAME = 'nf-proxy';

const activePorts = new Set<Browser.runtime.Port>();

/** 内存规则与开关缓存 */
let rulesCache: CorsRule[] = [];
let responseRulesCache: ResponseRule[] = [];
let globalEnabled = true;

async function reloadStateFromStorage(): Promise<void> {
  const [rules, responseRules, enabled, pause] = await Promise.all([
    rulesItem.getValue(),
    responseRulesItem.getValue(),
    globalEnabledItem.getValue(),
    pauseLoggingItem.getValue(),
  ]);
  rulesCache = rules;
  responseRulesCache = responseRules;
  globalEnabled = enabled;
  setPauseLogging(pause);
}

async function getCoarseTargetOrigins(): Promise<string[]> {
  if (!globalEnabled) return [];
  const perm = await browser.permissions.getAll();
  const granted = perm.origins ?? [];
  const origins = new Set<string>();

  for (const rule of rulesCache) {
    if (!rule.enabled || !rule.targetOrigin) continue;
    // 只有该 targetOrigin 当前确实被授予了 host 权限，才下发给 MAIN world 做粗筛拦截
    if (isOriginCovered(rule.targetOrigin, granted)) {
      origins.add(rule.targetOrigin);
    }
  }
  return Array.from(origins);
}

function getEnabledRewriteRules(): ResponseRule[] {
  if (!globalEnabled) return [];
  return responseRulesCache.filter((r) => r.enabled);
}

function safePost(port: Browser.runtime.Port, msg: PortMessageFromBg): void {
  try {
    port.postMessage(msg);
  } catch {
    activePorts.delete(port);
  }
}

function broadcastToAll(msg: PortMessageFromBg): void {
  for (const port of Array.from(activePorts)) {
    safePost(port, msg);
  }
}

async function broadcastTargetOrigins(): Promise<void> {
  const origins = await getCoarseTargetOrigins();
  broadcastToAll({ type: 'target-origins', origins });
}

function broadcastRewriteRules(): void {
  const rules = getEnabledRewriteRules();
  broadcastToAll({ type: 'rewrite-rules', rules });
}

function handlePort(port: Browser.runtime.Port) {
  if (port.name !== PORT_NAME) return;
  activePorts.add(port);

  port.onMessage.addListener((msg: PortMessageToBg) => {
    void handlePortMessage(port, msg);
  });
  port.onDisconnect.addListener(() => {
    activePorts.delete(port);
  });
}

async function handlePortMessage(port: Browser.runtime.Port, msg: PortMessageToBg): Promise<void> {
  switch (msg.type) {
    case 'ping': {
      safePost(port, { type: 'pong' });
      break;
    }
    case 'get-target-origins': {
      const origins = await getCoarseTargetOrigins();
      safePost(port, { type: 'target-origins', origins });
      safePost(port, { type: 'rewrite-rules', rules: getEnabledRewriteRules() });
      break;
    }
    case 'local-log': {
      await recordExternalLog(msg.entry);
      break;
    }
    case 'abort': {
      abortRequest(msg.id);
      break;
    }
    case 'req': {
      try {
        const payload = await executeProxyRequest(msg.id, msg.payload, {
          globalEnabled,
          rules: rulesCache,
          responseRules: getEnabledRewriteRules(),
          tabUrl: port.sender?.tab?.url,
        });
        safePost(port, { type: 'res', id: msg.id, payload });
      } catch (err) {
        safePost(port, {
          type: 'res',
          id: msg.id,
          payload: {
            handled: false,
            error: err instanceof Error ? err.message : String(err),
          },
        });
      }
      break;
    }
  }
}

/** 防抖同步器：规则或权限变化时统一刷新 DNR、动态脚本和粗筛 origins */
let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
let pendingInjectOrigins: string[] = [];

function scheduleReconcile(extraPermissionsOrigins?: string[]) {
  if (extraPermissionsOrigins?.length) {
    pendingInjectOrigins.push(...extraPermissionsOrigins);
  }
  if (reconcileTimer) clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => {
    const toInject = pendingInjectOrigins;
    pendingInjectOrigins = [];
    void (async () => {
      try {
        await reloadStateFromStorage();
        await syncDnrOriginRules(rulesCache);
        await syncRegisteredContentScripts();
        await broadcastTargetOrigins();
        broadcastRewriteRules();
        if (toInject.length > 0) {
          await injectIntoOpenTabs(toInject);
        }
      } catch (err) {
        console.error('[net-forge] reconcile 失败:', err);
      }
    })();
  }, 60);
}

export default defineBackground(() => {
  void (async () => {
    await reloadStateFromStorage();
    try {
      await syncDnrOriginRules(rulesCache);
      await syncRegisteredContentScripts();
      await broadcastTargetOrigins();
      broadcastRewriteRules();
    } catch (err) {
      console.error('[net-forge] 启动同步失败:', err);
    }
  })();

  browser.runtime.onConnect.addListener(handlePort);

  rulesItem.watch(() => scheduleReconcile());
  responseRulesItem.watch(() => scheduleReconcile());
  globalEnabledItem.watch(() => scheduleReconcile());
  pauseLoggingItem.watch(async (val) => {
    setPauseLogging(!!val);
  });

  browser.permissions.onAdded.addListener((perms) => {
    scheduleReconcile(perms.origins ?? []);
  });

  browser.permissions.onRemoved.addListener(() => {
    scheduleReconcile();
  });

  browser.runtime.onInstalled.addListener(() => {
    scheduleReconcile();
  });

  browser.runtime.onStartup.addListener(() => {
    scheduleReconcile();
  });

  browser.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && typeof msg === 'object' && msg.type === 'nf:clear-logs') {
      void clearLogs().then(() => sendResponse({ ok: true }));
      return true;
    }
    return undefined;
  });
});
