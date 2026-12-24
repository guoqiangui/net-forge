import { browser } from 'wxt/browser';
import type { Browser } from 'wxt/browser';
import type { CorsRule } from './types';

/** 本扩展管理的静态 DNR session 规则 ID 段 */
export const DNR_RULE_ID_BASE = 10000;
export const DNR_RULE_ID_END = 20000;
/** 动态按来源页生成的 session 规则 ID 段 */
export const DNR_DYNAMIC_ID_BASE = 30000;
export const DNR_DYNAMIC_ID_END = 40000;

type DnrRule = Browser.declarativeNetRequest.Rule;
type HeaderOp = NonNullable<DnrRule['action']['requestHeaders']>[number]['operation'];

function buildModifyHeaderRule(
  id: number,
  priority: number,
  urlFilter: string,
  originValue: string | null,
): DnrRule {
  const operation: HeaderOp = originValue === null ? 'remove' : 'set';
  return {
    id,
    priority,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {
          header: 'Origin',
          operation,
          ...(originValue !== null ? { value: originValue } : {}),
        },
      ],
    },
    condition: {
      // 只匹配扩展后台（非 tab）发出的请求，绝不影响页面直连流量
      tabIds: [-1],
      urlFilter,
      resourceTypes: ['xmlhttprequest', 'other'],
    },
  };
}

/**
 * 纯函数：为规则生成「后台代发请求」的静态 Origin 改写规则（target / custom / none）。
 * page 模式在请求发生时由 ensureDynamicPageOriginRule 动态补齐（priority 更高）。
 */
export function buildDnrOriginRules(rules: CorsRule[]): DnrRule[] {
  const result: DnrRule[] = [];

  for (const rule of rules) {
    if (!rule.enabled || rule.originMode === 'page') continue;
    let originValue: string | null;
    switch (rule.originMode) {
      case 'target':
        originValue = rule.targetOrigin;
        break;
      case 'custom':
        originValue = rule.originCustom?.trim() || null;
        if (!originValue) continue;
        break;
      case 'none':
        originValue = null;
        break;
    }
    result.push(buildModifyHeaderRule(DNR_RULE_ID_BASE + result.length, 10, `${rule.targetOrigin}/*`, originValue));
  }
  return result;
}

export function computeDynamicRuleId(key: string): number {
  // 简单稳定字符串 hash 映射到 [30000, 40000) 区间
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return DNR_DYNAMIC_ID_BASE + (Math.abs(h) % (DNR_DYNAMIC_ID_END - DNR_DYNAMIC_ID_BASE));
}

/**
 * 为 originMode === 'page' 的请求，确保目标源存在一条「Origin = 发起页 origin」的 session 规则。
 * priority 高于静态规则（50 > 10），确保覆盖静态同名规则。
 */
export async function ensurePageOriginRule(targetUrl: string, pageOrigin: string): Promise<void> {
  if (!pageOrigin) return;
  const key = `${targetUrl}::${pageOrigin}`;
  const url = new URL(targetUrl);
  const urlFilter = `${url.protocol}//${url.host}/*`;
  const ruleId = computeDynamicRuleId(key);
  const rule = buildModifyHeaderRule(ruleId, 50, urlFilter, pageOrigin);
  try {
    await browser.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [rule],
    });
  } catch (err) {
    console.warn('[net-forge] 更新动态 Origin 规则失败:', err);
  }
}

/**
 * 全量对齐静态 Origin 规则（只管理 [DNR_RULE_ID_BASE, DNR_RULE_ID_END) 区间）
 */
export async function syncDnrOriginRules(rules: CorsRule[]): Promise<void> {
  const desired = buildDnrOriginRules(rules);
  const existing = await browser.declarativeNetRequest.getSessionRules();
  const removeRuleIds = existing
    .filter((r) => r.id >= DNR_RULE_ID_BASE && r.id < DNR_RULE_ID_END)
    .map((r) => r.id);

  await browser.declarativeNetRequest.updateSessionRules({
    removeRuleIds,
    addRules: desired,
  });
}
