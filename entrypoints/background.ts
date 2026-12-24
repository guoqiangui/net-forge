import { browser } from 'wxt/browser';
import type { Browser } from 'wxt/browser';
import type {
  CorsRule,
  PortMessageFromBg,
  PortMessageToBg,
} from '@/lib/types';
import { globalEnabledItem, pauseLoggingItem, rulesItem } from '@/lib/store';
import { isOriginCovered } from '@/lib/permissions-core';
import { syncRegisteredContentScripts, injectIntoOpenTabs } from '@/lib/registered-scripts';
import { syncDnrOriginRules } from '@/lib/dnr-origin';
import {
  abortRequest,
  clearLogs,
  executeProxyRequest,
  setPauseLogging,
} from '@/lib/background-proxy';

const PORT_NAME = 'nf-proxy';

const activePorts = new Set<Browser.runtime.Port>();

/** 内存规则与开关缓存 */
let rulesCache: CorsRule[] = [];
let globalEnabled = true;

async function reloadStateFromStorage(): Promise<void> {
  const [rules, enabled, pause] = await Promise.all([
    rulesItem.getValue(),
    globalEnabledItem.getValue(),
    pauseLoggingItem.getValue(),
  ]);
  rulesCache = rules;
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

async function broadcastTargetOrigins(): Promise<void> {
  const origins = await getCoarseTargetOrigins();
  const msg: PortMessageFromBg = { type: 'target-origins', origins };
  for (const port of Array.from(activePorts)) {
    try {
      port.postMessage(msg);
    } catch {
      activePorts.delete(port);
    }
  }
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

function safePost(port: Browser.runtime.Port, msg: PortMessageFromBg): void {
  try {
    port.postMessage(msg);
  } catch {
    activePorts.delete(port);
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
    } catch (err) {
      console.error('[net-forge] 启动同步失败:', err);
    }
  })();

  browser.runtime.onConnect.addListener(handlePort);

  rulesItem.watch(() => scheduleReconcile());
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
