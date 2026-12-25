import { browser } from 'wxt/browser';
import type { Browser } from 'wxt/browser';

/** 与 entrypoints 文件名严格对应（entrypoints/bridge.content.ts -> bridge） */
export const BRIDGE_SCRIPT_ID = 'nf-bridge';
export const MAIN_SCRIPT_ID = 'nf-main';
export const BRIDGE_FILES = ['content-scripts/bridge.js'];
export const MAIN_FILES = ['content-scripts/main-world.js'];
export const ALL_SCRIPT_IDS = [BRIDGE_SCRIPT_ID, MAIN_SCRIPT_ID];

/** 一键授权全网网页注入所用的 origins */
export const FULL_INJECT_ORIGINS = ['http://*/*', 'https://*/*'];

/**
 * 计算当前可用于注入的 match patterns：
 * 所有已授予的 http/https host 权限的并集。
 * 用户可以一键授权全部 http/https 网页，也可以只精确授权某一个前端域名。
 */
export async function getGrantedInjectionMatches(): Promise<string[]> {
  const perms = await browser.permissions.getAll();
  const patterns = new Set<string>();
  for (const origin of perms.origins ?? []) {
    if (origin.startsWith('http://') || origin.startsWith('https://')) {
      patterns.add(origin);
    }
  }
  return Array.from(patterns).sort();
}

let syncChain: Promise<void> = Promise.resolve();

function enqueueSync(task: () => Promise<void>): Promise<void> {
  const next = syncChain.then(task, task);
  syncChain = next.catch(() => {});
  return next;
}

export function syncRegisteredContentScripts(): Promise<void> {
  return enqueueSync(async () => {
    const matches = await getGrantedInjectionMatches();
    const existing = await browser.scripting.getRegisteredContentScripts();
    const ownedIds = existing.map((s) => s.id).filter((id) => ALL_SCRIPT_IDS.includes(id));

    if (matches.length === 0) {
      if (ownedIds.length > 0) {
        await browser.scripting.unregisterContentScripts({ ids: ownedIds });
      }
      return;
    }

    const existingIds = new Set(ownedIds);
    const toUpdate: Browser.scripting.RegisteredContentScript[] = [];
    const toRegister: Browser.scripting.RegisteredContentScript[] = [];

    const specs: Browser.scripting.RegisteredContentScript[] = [
      {
        id: BRIDGE_SCRIPT_ID,
        js: BRIDGE_FILES,
        matches,
        runAt: 'document_start',
        allFrames: true,
        persistAcrossSessions: false,
        world: 'ISOLATED',
      },
      {
        id: MAIN_SCRIPT_ID,
        js: MAIN_FILES,
        matches,
        runAt: 'document_start',
        allFrames: true,
        persistAcrossSessions: false,
        world: 'MAIN',
      },
    ];

    for (const spec of specs) {
      if (existingIds.has(spec.id)) toUpdate.push(spec);
      else toRegister.push(spec);
    }

    if (toUpdate.length > 0) {
      await browser.scripting.updateContentScripts(toUpdate);
    }
    if (toRegister.length > 0) {
      await browser.scripting.registerContentScripts(toRegister);
    }
  });
}

/**
 * 新权限授予后，向已经打开的页面补注入脚本（无需用户手动刷新）。
 * 已注入过的脚本会因内部幂等标记而跳过。
 */
export async function injectIntoOpenTabs(origins: string[]): Promise<void> {
  if (!origins || origins.length === 0) return;
  const httpOrigins = origins.filter((o) => o.startsWith('http://') || o.startsWith('https://'));
  if (httpOrigins.length === 0) return;

  let tabs: Browser.tabs.Tab[];
  try {
    tabs = await browser.tabs.query({});
  } catch {
    return;
  }

  for (const tab of tabs) {
    if (!tab.id || !tab.url) continue;
    if (!/^https?:\/\//i.test(tab.url)) continue;
    // 只向 match pattern 覆盖的 origin 注入，避免无谓报错
    const coversTab = httpOrigins.some((pattern) => originPatternCoversUrl(pattern, tab.url!));
    if (!coversTab) continue;

    try {
      await browser.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        world: 'ISOLATED',
        // 动态注册的脚本不在静态 manifest 列表中，需绕过 WXT ScriptPublicPath 字面量约束
        files: BRIDGE_FILES as never,
      });
      await browser.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        // 关键：必须显式指定 MAIN world！executeScript 默认运行在 ISOLATED 隔离世界，
        // 否则 hook 装到了扩展沙箱的 window.fetch 上，业务页面的 fetch/XHR 完全不会被拦截。
        world: 'MAIN',
        files: MAIN_FILES as never,
      });
    } catch {
      // chrome:// 页面、无权限 frame 等注入失败属正常情况，忽略
    }
  }
}

function originPatternCoversUrl(pattern: string, pageUrl: string): boolean {
  try {
    const url = new URL(pageUrl);
    const pat = new URL(pattern.replace(/\/\*$/, '/'));
    if (pat.protocol !== url.protocol) {
      // Chrome match pattern 中 http:// 不匹配 https://（显式协议时）
      if (!pattern.startsWith('*://')) return false;
    }
    const patHost = pat.hostname.replace(/^\*\./, '');
    if (pattern.includes('*.') && !url.hostname.endsWith(`.${patHost}`) && url.hostname !== patHost) {
      return false;
    }
    if (!pattern.includes('*.') && patHost !== '*' && patHost !== url.hostname) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}
