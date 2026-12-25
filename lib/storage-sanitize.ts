import type { CorsRule, ParamCondition, ParamMatchOp, ResponseRule, RewriteAction } from './types';

/**
 * 纯函数：消除 Vue 响应式 Proxy 与类数组脏数据，确保存进 chrome.storage 的都是原生数组/对象。
 *
 * 背景：Chrome storage API 底层序列化不会触发 JS Proxy 的数组语义，直接把 Vue ref 里的对象
 * 传进 chrome.storage.local.set 会把 Proxy 数组写成 {"0": ...} 普通对象。
 * 因此所有写入 storage 前必须过 toPlainJson，所有读取时也必须过 normalize* 做防御与存量修复。
 */
export function toPlainJson<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 把数组或被误存为 {"0":..., "1":...} 的对象统一恢复为纯 JS 数组 */
export function ensureArray<T>(val: unknown): T[] {
  if (Array.isArray(val)) return toPlainJson(val) as T[];
  if (val && typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>)
      .filter(([k]) => /^\d+$/.test(k))
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([, v]) => v);
    return toPlainJson(entries) as T[];
  }
  return [];
}

export function sanitizeCorsRule(r: Partial<CorsRule> & Record<string, unknown>): CorsRule {
  const plain = (r && typeof r === 'object' ? toPlainJson(r) : {}) as CorsRule;
  return {
    ...plain,
    id: typeof plain.id === 'string' ? plain.id : '',
    name: typeof plain.name === 'string' ? plain.name : '',
    enabled: plain.enabled !== false,
    urlPattern: typeof plain.urlPattern === 'string' ? plain.urlPattern : '',
    targetOrigin: typeof plain.targetOrigin === 'string' ? plain.targetOrigin : '',
    methods: ensureArray<unknown>(plain.methods).map(String),
    credentials: plain.credentials ?? 'include',
    originMode: plain.originMode ?? 'target',
    addHeaders:
      plain.addHeaders && typeof plain.addHeaders === 'object' && !Array.isArray(plain.addHeaders)
        ? toPlainJson(plain.addHeaders)
        : {},
    removeHeaders: ensureArray<unknown>(plain.removeHeaders).map(String),
  };
}

export function sanitizeResponseRule(r: Partial<ResponseRule> & Record<string, unknown>): ResponseRule {
  const plain = (r && typeof r === 'object' ? toPlainJson(r) : {}) as ResponseRule;
  const rawActions = ensureArray<unknown>(plain.actions);
  const actions: RewriteAction[] = rawActions
    .filter((a) => a && typeof a === 'object' && typeof (a as RewriteAction).type === 'string')
    .map((a) => toPlainJson(a as RewriteAction));

  const validOps = new Set<ParamMatchOp>(['eq', 'neq', 'contains', 'gt', 'lt', 'regex', 'exists', 'notExists']);
  const sanitizeConds = (raw: unknown): ParamCondition[] =>
    ensureArray<unknown>(raw)
      .filter((c) => c && typeof c === 'object' && typeof (c as ParamCondition).key === 'string')
      .map((c) => {
        const cond = toPlainJson(c as ParamCondition);
        return {
          key: String(cond.key).trim(),
          op: validOps.has(cond.op) ? cond.op : 'eq',
          valueType: cond.valueType ?? 'string',
          value: cond.value != null ? String(cond.value) : '',
        };
      })
      .filter((c) => c.key.length > 0);

  return {
    ...plain,
    id: typeof plain.id === 'string' ? plain.id : '',
    name: typeof plain.name === 'string' ? plain.name : '',
    enabled: plain.enabled !== false,
    urlPattern: typeof plain.urlPattern === 'string' ? plain.urlPattern : '',
    methods: ensureArray<unknown>(plain.methods).map((m) => String(m).toUpperCase()),
    onlyWhenStatus: typeof plain.onlyWhenStatus === 'number' ? plain.onlyWhenStatus : null,
    stopOnMatch: !!plain.stopOnMatch,
    queryConditions: sanitizeConds(plain.queryConditions),
    bodyConditions: sanitizeConds(plain.bodyConditions),
    bodyContains: typeof plain.bodyContains === 'string' ? plain.bodyContains : '',
    bodyRegex: typeof plain.bodyRegex === 'string' ? plain.bodyRegex : '',
    actions,
  };
}

export function sanitizeCorsRules(raw: unknown): CorsRule[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r) => r && typeof r === 'object')
    .map((r) => sanitizeCorsRule(r as CorsRule & Record<string, unknown>));
}

export function sanitizeResponseRules(raw: unknown): ResponseRule[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r) => r && typeof r === 'object')
    .map((r) => sanitizeResponseRule(r as ResponseRule & Record<string, unknown>));
}
