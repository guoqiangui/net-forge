import type { CorsRule, OriginMode } from './types';

/**
 * 把 URL 转成 Chrome match pattern：scheme://host[:port]/*
 * 非法 URL 或非 http/https 返回 null
 */
export function urlToOriginPattern(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}/*`;
  } catch {
    return null;
  }
}

/**
 * 从 match pattern 或 URL 中提取 origin（去掉尾部 /* 和路径）
 */
export function patternToOrigin(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (trimmed === '<all_urls>') return trimmed;
  try {
    const cleaned = trimmed.replace(/\/\*$/, '').replace(/\/$/, '');
    const u = new URL(cleaned.includes('://') ? cleaned : `http://${cleaned}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/**
 * 把用户输入的域（如 api.example.com、http://api.localhost:8787/path）标准化为 origin 字符串。
 * 若输入本身没有协议则默认补 http://（若看起来像 https 或用户指定端口 443 可自行在表单调整）。
 */
export function normalizeTargetOrigin(input: string): string | null {
  const s = input.trim().replace(/\/+$/, '');
  if (!s) return null;
  const withScheme = s.includes('://') ? s : `http://${s}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

export function isHttpUrl(input: string): boolean {
  try {
    const u = new URL(input);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function getUrlOrigin(input: string): string | null {
  try {
    const u = new URL(input);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/**
 * urlPattern 匹配：支持 * 通配（多个 * 分段匹配），无 * 时按子串包含匹配（不区分大小写）
 */
export function matchUrlPattern(urlPattern: string, url: string): boolean {
  const p = urlPattern.trim();
  if (!p) return false;
  if (!p.includes('*')) {
    return url.toLowerCase().includes(p.toLowerCase());
  }
  const parts = p.split('*');
  const lowerUrl = url.toLowerCase();
  // 若模式不以 * 开头，则 URL 必须以此开头（但若用户写的是完整 glob 才这样；为符合直觉：
  // 只要模式包含 *，按分段按顺序包含匹配，首尾做锚定判断）
  const anchoredStart = !p.startsWith('*');
  const anchoredEnd = !p.endsWith('*');
  let cursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.toLowerCase();
    if (!part) continue;
    const idx = lowerUrl.indexOf(part, cursor);
    if (idx === -1) return false;
    if (i === 0 && anchoredStart && idx !== 0) return false;
    cursor = idx + part.length;
  }
  if (anchoredEnd && parts[parts.length - 1]) {
    const last = parts[parts.length - 1]!.toLowerCase();
    return lowerUrl.endsWith(last);
  }
  return true;
}

export function matchRule(rule: CorsRule, method: string, url: string): boolean {
  if (!rule.enabled) return false;
  if (rule.methods.length > 0) {
    const m = method.toUpperCase();
    if (!rule.methods.some((rm) => rm.toUpperCase() === m)) return false;
  }
  return matchUrlPattern(rule.urlPattern, url);
}

/**
 * 选择第一条匹配的规则（数组顺序即优先级，UI 中越靠前越优先）
 */
export function findMatchingRule(rules: CorsRule[], method: string, url: string): CorsRule | undefined {
  return rules.find((r) => matchRule(r, method, url));
}

export function computeOriginHeader(
  mode: OriginMode,
  custom: string | undefined,
  targetUrl: string,
  pageOrigin: string,
): string | null {
  switch (mode) {
    case 'target':
      return getUrlOrigin(targetUrl);
    case 'page':
      return pageOrigin || null;
    case 'none':
      return null;
    case 'custom':
      return custom?.trim() || null;
  }
}

export function createDefaultRule(partial: Partial<CorsRule> = {}): CorsRule {
  return {
    id: partial.id ?? crypto.randomUUID(),
    name: partial.name ?? '',
    enabled: partial.enabled ?? true,
    urlPattern: partial.urlPattern ?? '',
    targetOrigin: partial.targetOrigin ?? '',
    methods: partial.methods ?? [],
    credentials: partial.credentials ?? 'include',
    originMode: partial.originMode ?? 'target',
    originCustom: partial.originCustom,
    addHeaders: partial.addHeaders ?? {},
    removeHeaders: partial.removeHeaders ?? [],
  };
}
