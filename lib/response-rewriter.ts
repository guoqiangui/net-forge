import type {
  JsonValueType,
  ParamCondition,
  ParamMatchOp,
  ResponseRule,
  RewriteAction,
  RewriteActionType,
} from './types';
import { matchUrlPattern } from './rules';

/**
 * 响应快照：字节级输入与输出，保证改写引擎既不依赖后台 fetch 也不依赖页面 DOM。
 */
export interface ResponseSnapshot {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: Uint8Array;
}

export interface RewriteResult {
  response: ResponseSnapshot;
  /** 命中并执行了至少一条规则即为 true */
  modified: boolean;
  appliedRules: Array<{ id: string; name: string }>;
  warnings: string[];
}

export interface TemplateContext {
  now?: () => number;
  random?: () => number;
}

/** 发起请求的上下文，用于 Query / Payload 参数匹配 */
export interface RequestMatchContext {
  headers?: Array<[string, string]>;
  bodyText?: string;
}

export const PARAM_OP_LABELS: Record<ParamMatchOp, string> = {
  eq: '等于',
  neq: '不等于',
  contains: '包含',
  gt: '大于',
  lt: '小于',
  regex: '正则匹配',
  exists: '存在',
  notExists: '不存在',
};

export const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export const DEFAULT_STATUS_TEXTS: Record<number, string> = {
  100: 'Continue',
  101: 'Switching Protocols',
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  203: 'Non-Authoritative Information',
  204: 'No Content',
  205: 'Reset Content',
  206: 'Partial Content',
  300: 'Multiple Choices',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

const FORBIDDEN_RESPONSE_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'content-encoding',
  'set-cookie',
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

export const ACTION_TYPE_LABELS: Record<RewriteActionType, string> = {
  setStatus: '修改状态码',
  replaceBody: '整体 Mock 响应体',
  jsonPath: '修改 JSON 字段',
  textReplace: '文本 / 正则替换',
  modifyHeaders: '修改响应头',
};

export const TEMPLATE_HINT =
  '支持模板变量：{{now}}（ISO 时间）、{{timestamp}}（毫秒）、{{timestampSec}}（秒）、{{uuid}}、{{randomInt:1,999}}、{{randomString:8}}';

export function createDefaultAction(type: RewriteActionType): RewriteAction {
  switch (type) {
    case 'setStatus':
      return { type, status: 200 };
    case 'replaceBody':
      return { type, bodyText: '{\n  "code": 0,\n  "data": {}\n}', contentType: '' };
    case 'jsonPath':
      return { type, op: 'set', path: 'data.field', valueType: 'string', value: '' };
    case 'textReplace':
      return { type, pattern: '', replacement: '', regex: false, flags: 'g' };
    case 'modifyHeaders':
      return { type, addHeaders: {}, removeHeaders: [] };
  }
}

export function createDefaultResponseRule(partial: Partial<ResponseRule> = {}): ResponseRule {
  return {
    id: partial.id ?? crypto.randomUUID(),
    name: partial.name ?? '',
    enabled: partial.enabled ?? true,
    urlPattern: partial.urlPattern ?? '',
    methods: partial.methods ? [...partial.methods] : [],
    onlyWhenStatus: partial.onlyWhenStatus ?? null,
    stopOnMatch: partial.stopOnMatch ?? false,
    queryConditions: Array.isArray(partial.queryConditions)
      ? partial.queryConditions.map((c) => ({ ...c }))
      : [],
    bodyConditions: Array.isArray(partial.bodyConditions)
      ? partial.bodyConditions.map((c) => ({ ...c }))
      : [],
    bodyContains: partial.bodyContains ?? '',
    bodyRegex: partial.bodyRegex ?? '',
    actions: partial.actions ? partial.actions.map((a) => ({ ...a })) : [],
  };
}

function validateParamConditions(conds: ParamCondition[] | undefined, label: string): string | null {
  if (!conds) return null;
  if (!Array.isArray(conds)) return `${label}格式不正确`;
  for (let i = 0; i < conds.length; i++) {
    const c = conds[i]!;
    if (!c || !c.key || !c.key.trim()) return `${label}第 ${i + 1} 条的名称 / JSON 路径不能为空`;
    if (c.op === 'exists' || c.op === 'notExists') continue;
    if (c.op === 'regex') {
      try {
        new RegExp(c.value ?? '');
      } catch (e) {
        return `${label}第 ${i + 1} 条的正则无效：${e instanceof Error ? e.message : String(e)}`;
      }
      continue;
    }
    if (c.valueType === 'number') {
      if (!Number.isFinite(Number(c.value))) return `${label}第 ${i + 1} 条：比较值必须是合法数字`;
    } else if (c.valueType === 'json') {
      try {
        JSON.parse(c.value ?? '');
      } catch (e) {
        return `${label}第 ${i + 1} 条：JSON 期望值格式错误（${e instanceof Error ? e.message : String(e)}），匹配数组请写 [3]`;
      }
    }
  }
  return null;
}

/**
 * 纯函数校验，供 useNetForge 与 ResponseRuleForm 共用。返回错误文案，null 表示通过。
 */
export function validateResponseRule(input: Partial<ResponseRule>): string | null {
  if (!input.urlPattern || !input.urlPattern.trim()) {
    return 'URL 匹配模式不能为空（例如 /api/user 或 https://api.example.com/*）';
  }
  if (input.onlyWhenStatus != null) {
    const s = Number(input.onlyWhenStatus);
    if (!Number.isInteger(s) || s < 100 || s > 599) {
      return '「仅当状态码等于」必须是 100~599 的整数';
    }
  }
  const queryErr = validateParamConditions(input.queryConditions, 'URL 参数匹配');
  if (queryErr) return queryErr;
  const bodyErr = validateParamConditions(input.bodyConditions, '请求体（Payload）参数匹配');
  if (bodyErr) return bodyErr;
  if (input.bodyRegex && input.bodyRegex.trim()) {
    try {
      new RegExp(input.bodyRegex, 'g');
    } catch (e) {
      return `请求体原文正则无效：${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (!Array.isArray(input.actions) || input.actions.length === 0) {
    return '请至少添加一个改写动作';
  }
  for (let i = 0; i < input.actions.length; i++) {
    const a = input.actions[i]!;
    const label = `第 ${i + 1} 个动作`;
    switch (a.type) {
      case 'setStatus': {
        const s = Number(a.status);
        if (!Number.isInteger(s) || s < 100 || s > 599) return `${label}：状态码必须是 100~599 的整数`;
        break;
      }
      case 'jsonPath': {
        if (a.op !== 'delete' && (a.valueType === 'number') && Number.isNaN(Number(a.value ?? ''))) {
          return `${label}：数值类型的值必须是合法数字`;
        }
        break;
      }
      case 'textReplace': {
        if (!a.pattern) return `${label}：查找内容（匹配串 / 正则）不能为空`;
        if (a.regex) {
          try {
            new RegExp(a.pattern, a.flags || 'g');
          } catch (e) {
            return `${label}：正则表达式无效：${e instanceof Error ? e.message : String(e)}`;
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return null;
}

// =========================================================================
// 参数匹配（URL Query / 请求体 Payload）
// =========================================================================

/** 规则是否带有请求体匹配条件（用于热路径决定是否值得预读 body） */
export function ruleNeedsBody(rule: ResponseRule): boolean {
  if (!rule || typeof rule !== 'object') return false;
  return (
    (Array.isArray(rule.bodyConditions) && rule.bodyConditions.length > 0) ||
    !!(rule.bodyContains && rule.bodyContains.trim()) ||
    !!(rule.bodyRegex && rule.bodyRegex.trim())
  );
}

/** 读取 JSON 值在路径下的值（复用与改写一致的 a.b.0 / ["a.b"] 路径语法） */
export function getValueByPath(root: unknown, rawPath: string): { found: boolean; value?: unknown } {
  const segments = parseJsonPath(rawPath);
  if (segments === null) return { found: false };
  if (segments.length === 0) return { found: true, value: root };
  let cur: unknown = root;
  for (const seg of segments) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return { found: false };
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9]\d*)$/.test(seg)) return { found: false };
      const idx = Number(seg);
      if (idx >= cur.length) return { found: false };
      cur = cur[idx];
    } else {
      const obj = cur as Record<string, unknown>;
      if (!(seg in obj)) return { found: false };
      cur = obj[seg];
    }
  }
  return { found: true, value: cur };
}

/** 深度相等（对象 key 顺序无关，数组顺序敏感） */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!(k in (b as Record<string, unknown>))) return false;
      if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
    }
    return true;
  }
  return false;
}

function parseExpectedValue(cond: ParamCondition): { ok: boolean; value: unknown } {
  const raw = cond.value ?? '';
  const vt = cond.valueType ?? 'string';
  switch (vt) {
    case 'number': {
      const n = Number(raw);
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, value: raw };
    }
    case 'boolean': {
      const t = raw.trim().toLowerCase();
      return { ok: true, value: t === 'true' || t === '1' };
    }
    case 'json': {
      try {
        return { ok: true, value: JSON.parse(raw) };
      } catch {
        return { ok: false, value: raw };
      }
    }
    case 'string':
    default:
      return { ok: true, value: raw };
  }
}

function matchSingleValue(found: boolean, actual: unknown, cond: ParamCondition): boolean {
  switch (cond.op) {
    case 'exists':
      return found && actual !== undefined;
    case 'notExists':
      return !found || actual === undefined;
  }
  if (!found) return false;

  const exp = parseExpectedValue(cond);
  if (!exp.ok) return false;

  switch (cond.op) {
    case 'eq':
      // JSON 类型（数组/对象）或两边都是标量：按类型严格深比较。
      // 对表单参数 type=3（解析为字符串 "3"）但期望 number 3 的场景，在 parseExpectedValue('number') 分支做宽容转换：
      if (typeof actual === 'string' && typeof exp.value === 'number' && actual.trim() !== '') {
        return Number(actual) === exp.value;
      }
      if (typeof actual === 'string' && typeof exp.value === 'boolean') {
        return (actual === 'true' || actual === '1') === exp.value && (actual === 'false' || actual === '0' || actual === 'true' || actual === '1');
      }
      return deepEqual(actual, exp.value);
    case 'neq':
      if (typeof actual === 'string' && typeof exp.value === 'number' && actual.trim() !== '') {
        return Number(actual) !== exp.value;
      }
      return !deepEqual(actual, exp.value);
    case 'contains': {
      // 数组包含元素；字符串包含子串；对象不支持 contains（不匹配）
      if (Array.isArray(actual)) {
        if (Array.isArray(exp.value)) {
          return exp.value.every((ev) => actual.some((item) => deepEqual(item, ev)));
        }
        return actual.some((item) => deepEqual(item, exp.value));
      }
      if (typeof actual === 'string') {
        const sub = typeof exp.value === 'string' ? exp.value : JSON.stringify(exp.value);
        return sub !== '' && actual.includes(sub);
      }
      return false;
    }
    case 'gt': {
      const n = typeof actual === 'number' ? actual : Number(actual);
      return typeof exp.value === 'number' && Number.isFinite(n) && n > exp.value;
    }
    case 'lt': {
      const n = typeof actual === 'number' ? actual : Number(actual);
      return typeof exp.value === 'number' && Number.isFinite(n) && n < exp.value;
    }
    case 'regex': {
      try {
        const str = typeof actual === 'string' ? actual : JSON.stringify(actual);
        return new RegExp(cond.value ?? '', 'g').test(str);
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}

function matchParamConditions(
  conditions: ParamCondition[] | undefined,
  getter: (key: string) => Array<{ found: boolean; value?: unknown }>,
): boolean {
  if (!Array.isArray(conditions) || conditions.length === 0) return true;
  for (const cond of conditions) {
    if (!cond || typeof cond.key !== 'string' || !cond.key.trim()) return false;
    // 同名参数可能出现多次（如 ?type=1&type=3）：任一值满足即可（notExists 则要求所有都不存在，由 getter 返回 [] 保证）
    const candidates = getter(cond.key.trim());
    if (cond.op === 'notExists') {
      if (candidates.some((c) => c.found && c.value !== undefined)) return false;
      continue;
    }
    if (!candidates.some((c) => matchSingleValue(c.found, c.value, cond))) return false;
  }
  return true;
}

function getQueryParamValues(url: string, key: string): Array<{ found: boolean; value?: unknown }> {
  try {
    const u = new URL(url, 'http://net-forge.local/');
    const all = u.searchParams.getAll(key);
    if (all.length === 0) return [];
    return all.map((v) => ({ found: true, value: v }));
  } catch {
    return [];
  }
}

/** 把请求体解析成可按键查询的结构：优先 JSON，其次 application/x-www-form-urlencoded 表单串 */
function parseBodyObject(text: string): { isObj: boolean; root: unknown } {
  const t = text.trim();
  if (!t) return { isObj: false, root: undefined };
  try {
    return { isObj: true, root: JSON.parse(t) };
  } catch {
    // 尝试表单格式 a=1&b=2（不含换行，存在 = 与可选 &）
    if (!t.includes('\n') && t.includes('=') && !/^\s*[[{]/.test(t)) {
      try {
        const sp = new URLSearchParams(t);
        const obj: Record<string, unknown> = {};
        let count = 0;
        for (const [k, v] of sp.entries()) {
          count++;
          if (k in obj) {
            const prev = obj[k];
            obj[k] = Array.isArray(prev) ? [...prev, v] : [prev, v];
          } else {
            obj[k] = v;
          }
        }
        if (count > 0) return { isObj: true, root: obj };
      } catch {
        // ignore
      }
    }
    return { isObj: false, root: undefined };
  }
}

/** URL + Method + Query 粗筛（不读取请求体） */
export function matchResponseRuleBase(rule: ResponseRule, method: string, url: string): boolean {
  if (!rule || typeof rule !== 'object' || !rule.enabled) return false;
  if (typeof rule.urlPattern !== 'string' || !rule.urlPattern.trim()) return false;
  if (!Array.isArray(rule.actions) || rule.actions.length === 0) return false;
  if (Array.isArray(rule.methods) && rule.methods.length > 0) {
    const m = method.toUpperCase();
    if (!rule.methods.some((rm) => typeof rm === 'string' && rm.toUpperCase() === m)) return false;
  }
  if (!matchUrlPattern(rule.urlPattern, url)) return false;
  if (Array.isArray(rule.queryConditions) && rule.queryConditions.length > 0) {
    return matchParamConditions(rule.queryConditions, (key) => getQueryParamValues(url, key));
  }
  return true;
}

export function matchResponseRule(
  rule: ResponseRule,
  method: string,
  url: string,
  reqCtx?: RequestMatchContext,
): boolean {
  if (!matchResponseRuleBase(rule, method, url)) return false;
  if (!ruleNeedsBody(rule)) return true;

  const bodyText = reqCtx?.bodyText ?? '';
  if (bodyText === '' || bodyText == null) {
    // 请求体为空时：所有 bodyConditions 只有在 op 为 notExists / exists 时按规则判断，其余一律不命中
    if (Array.isArray(rule.bodyConditions) && rule.bodyConditions.length > 0) {
      const parsed = parseBodyObject('');
      if (
        !matchParamConditions(rule.bodyConditions, (key) =>
          parsed.isObj ? [getValueByPath(parsed.root, key)] : [],
        )
      ) {
        return false;
      }
    }
  } else {
    if (rule.bodyContains && rule.bodyContains.trim() && !bodyText.includes(rule.bodyContains)) {
      return false;
    }
    if (rule.bodyRegex && rule.bodyRegex.trim()) {
      try {
        if (!new RegExp(rule.bodyRegex, 'g').test(bodyText)) return false;
      } catch {
        return false;
      }
    }
    if (Array.isArray(rule.bodyConditions) && rule.bodyConditions.length > 0) {
      const parsed = parseBodyObject(bodyText);
      if (
        !matchParamConditions(rule.bodyConditions, (key) =>
          parsed.isObj ? [getValueByPath(parsed.root, key)] : [],
        )
      ) {
        return false;
      }
    }
  }
  return true;
}

export function findMatchingResponseRules(
  rules: ResponseRule[],
  method: string,
  url: string,
  reqCtx?: RequestMatchContext,
): ResponseRule[] {
  return rules.filter((r) => matchResponseRule(r, method, url, reqCtx));
}

/** 生成规则筛选条件的简短摘要，用于规则列表与 Popup 展示 */
export function summarizeRuleConditions(rule: Partial<ResponseRule>): string[] {
  const out: string[] = [];
  const pushConds = (prefix: string, conds?: ParamCondition[]) => {
    if (!Array.isArray(conds)) return;
    for (const c of conds) {
      if (!c || !c.key) continue;
      const opLabel = PARAM_OP_LABELS[c.op] ?? c.op;
      const noVal = c.op === 'exists' || c.op === 'notExists';
      out.push(noVal ? `${prefix} ${c.key} ${opLabel}` : `${prefix} ${c.key} ${opLabel} ${c.value ?? ''}`);
    }
  };
  pushConds('Query', rule.queryConditions);
  pushConds('Payload', rule.bodyConditions);
  if (rule.bodyContains && rule.bodyContains.trim()) out.push(`Body 含 "${rule.bodyContains}"`);
  if (rule.bodyRegex && rule.bodyRegex.trim()) out.push(`Body ~ /${rule.bodyRegex}/`);
  return out;
}

// =========================================================================
// 模板变量
// =========================================================================
function defaultUuid(random: () => number): string {
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      out += '-';
    } else if (i === 14) {
      out += '4';
    } else if (i === 19) {
      const n = Math.floor(random() * 4);
      out += [8, 9, 'a', 'b'][n];
    } else {
      out += hex[Math.floor(random() * 16)];
    }
  }
  return out;
}

export function renderTemplate(input: string, ctx?: TemplateContext): string {
  const now = ctx?.now ?? (() => Date.now());
  const random = ctx?.random ?? (() => Math.random());
  return input.replace(/\{\{\s*([a-zA-Z]+)(?:\:([^}]*))?\s*\}\}/g, (_full, name: string, rawArgs?: string) => {
    const args = (rawArgs ?? '').split(',').map((s) => s.trim());
    switch (name) {
      case 'now':
        return new Date(now()).toISOString();
      case 'timestamp':
        return String(now());
      case 'timestampSec':
        return String(Math.floor(now() / 1000));
      case 'uuid':
        if (!ctx?.random && typeof crypto !== 'undefined' && crypto.randomUUID) {
          return crypto.randomUUID();
        }
        return defaultUuid(random);
      case 'randomInt': {
        let min = Number(args[0]);
        let max = Number(args[1]);
        if (!Number.isFinite(min) || !Number.isFinite(max)) {
          min = 0;
          max = 9999;
        }
        min = Math.ceil(min);
        max = Math.floor(max);
        if (max < min) [min, max] = [max, min];
        return String(min + Math.floor(random() * (max - min + 1)));
      }
      case 'randomString': {
        const len = Math.max(1, Math.min(1024, Number.parseInt(args[0] ?? '8', 10) || 8));
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let s = '';
        for (let i = 0; i < len; i++) {
          s += alphabet[Math.floor(random() * alphabet.length)];
        }
        return s;
      }
      default:
        return _full;
    }
  });
}

// =========================================================================
// JSON 路径解析与操作
// =========================================================================

/**
 * 解析 a.b.0.c、data["a.b"].0、$.data.role；'$' 或空字符串返回 [] 表示根节点
 */
export function parseJsonPath(rawPath: string): string[] | null {
  let p = rawPath.trim();
  if (!p || p === '$') return [];
  if (p.startsWith('$.')) p = p.slice(2);
  else if (p.startsWith('$[')) p = p.slice(1);
  if (!p) return [];

  const segments: string[] = [];
  const re = /\["([^"]*)"\]|\['([^']*)'\]|\[(\d+)\]|([^.\[\]]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(p)) !== null) {
    if (m[1] !== undefined) segments.push(m[1]);
    else if (m[2] !== undefined) segments.push(m[2]);
    else if (m[3] !== undefined) segments.push(m[3]);
    else if (m[4] !== undefined) {
      const trimmed = m[4].trim();
      if (trimmed) segments.push(trimmed);
    }
  }
  return segments.length > 0 ? segments : null;
}

function isArrayIndexKey(key: string): boolean {
  return /^(0|[1-9]\d*)$/.test(key);
}

function isPlainContainer(v: unknown): v is Record<string, unknown> | unknown[] {
  return typeof v === 'object' && v !== null;
}

function newContainerFor(nextKey: string): Record<string, unknown> | unknown[] {
  return isArrayIndexKey(nextKey) ? [] : {};
}

function applyJsonPath(
  root: unknown,
  segments: string[],
  op: 'set' | 'delete',
  value: unknown,
  warnings: string[],
  ruleName: string,
): unknown {
  if (segments.length === 0) {
    if (op === 'set') return value;
    warnings.push(`[${ruleName}] 不支持删除 JSON 根节点（如需置空请改用 set + json 类型 null）`);
    return root;
  }

  let cur: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i]!;
    const nextContainer = newContainerFor(segments[i + 1]!);
    if (Array.isArray(cur)) {
      if (!isArrayIndexKey(key)) {
        warnings.push(`[${ruleName}] JSON 路径在数组段遇到非数字下标 "${key}"，已跳过`);
        return root;
      }
      const idx = Number(key);
      while (cur.length <= idx) cur.push(null);
      if (!isPlainContainer(cur[idx])) cur[idx] = nextContainer;
      cur = cur[idx];
    } else if (typeof cur === 'object' && cur !== null) {
      const obj = cur as Record<string, unknown>;
      if (!isPlainContainer(obj[key])) obj[key] = nextContainer;
      cur = obj[key];
    } else {
      warnings.push(`[${ruleName}] JSON 路径的中间值不是对象/数组（位置 "${key}"），已跳过`);
      return root;
    }
  }

  const last = segments[segments.length - 1]!;
  if (Array.isArray(cur)) {
    if (!isArrayIndexKey(last)) {
      warnings.push(`[${ruleName}] JSON 路径目标为数组，下标必须是数字，收到 "${last}"，已跳过`);
      return root;
    }
    const idx = Number(last);
    if (op === 'delete') {
      if (idx < cur.length) cur.splice(idx, 1);
    } else {
      while (cur.length < idx) cur.push(null);
      cur[idx] = value;
    }
  } else if (typeof cur === 'object' && cur !== null) {
    const obj = cur as Record<string, unknown>;
    if (op === 'delete') delete obj[last];
    else obj[last] = value;
  } else {
    warnings.push(`[${ruleName}] JSON 路径父级是标量值，无法写入 "${last}"，已跳过`);
  }
  return root;
}

function parseValueByType(raw: string, valueType: JsonValueType): { ok: boolean; value?: unknown; error?: string } {
  switch (valueType) {
    case 'number': {
      const n = Number(raw);
      if (!Number.isFinite(n)) return { ok: false, error: `"${raw}" 不是合法数字` };
      return { ok: true, value: n };
    }
    case 'boolean': {
      const t = raw.trim().toLowerCase();
      return { ok: true, value: t === 'true' || t === '1' };
    }
    case 'json': {
      try {
        return { ok: true, value: JSON.parse(raw) };
      } catch (e) {
        return { ok: false, error: `JSON 值解析失败：${e instanceof Error ? e.message : String(e)}` };
      }
    }
    case 'string':
    default:
      return { ok: true, value: raw };
  }
}

// =========================================================================
// Header 工具（大小写不敏感，保持数组形态）
// =========================================================================
function removeHeader(headers: Array<[string, string]>, name: string): void {
  const lower = name.toLowerCase();
  for (let i = headers.length - 1; i >= 0; i--) {
    if (headers[i]![0].toLowerCase() === lower) headers.splice(i, 1);
  }
}

function setHeader(headers: Array<[string, string]>, name: string, value: string): void {
  const lower = name.toLowerCase().trim();
  removeHeader(headers, lower);
  headers.push([lower, value]);
}

function getHeader(headers: Array<[string, string]>, name: string): string | undefined {
  const lower = name.toLowerCase();
  return headers.find(([k]) => k.toLowerCase() === lower)?.[1];
}

function looksLikeJson(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

// =========================================================================
// 主入口
// =========================================================================
export function applyResponseRewrite(
  input: ResponseSnapshot,
  rules: ResponseRule[],
  method: string,
  url: string,
  ctx?: TemplateContext,
  reqCtx?: RequestMatchContext,
): RewriteResult {
  const warnings: string[] = [];
  const appliedRules: Array<{ id: string; name: string }> = [];

  const matched = findMatchingResponseRules(rules, method, url, reqCtx);
  if (matched.length === 0) {
    return { response: input, modified: false, appliedRules, warnings };
  }

  const work: ResponseSnapshot = {
    status: input.status,
    statusText: input.statusText,
    headers: input.headers.map(([k, v]) => [k, v] as [string, string]),
    body: input.body,
  };

  for (const rule of matched) {
    if (!rule || !Array.isArray(rule.actions)) continue;
    if (rule.onlyWhenStatus != null && work.status !== rule.onlyWhenStatus) continue;

    const ruleLabel = rule.name || rule.urlPattern;
    for (const action of rule.actions) {
      if (!action || typeof action !== 'object' || !action.type) {
        warnings.push(`[${ruleLabel}] 存在无效的改写动作项，已跳过`);
        continue;
      }
      switch (action.type) {
        case 'setStatus': {
          const s = Number(action.status);
          if (!Number.isInteger(s) || s < 100 || s > 599) {
            warnings.push(`[${ruleLabel}] 状态码 ${action.status} 不合法，已跳过`);
            break;
          }
          work.status = s;
          work.statusText = DEFAULT_STATUS_TEXTS[s] ?? '';
          break;
        }
        case 'replaceBody': {
          const text = renderTemplate(action.bodyText ?? '', ctx);
          work.body = encoder.encode(text);
          const customCt = action.contentType?.trim();
          const ct = customCt || (looksLikeJson(text) ? 'application/json;charset=UTF-8' : 'text/plain;charset=UTF-8');
          setHeader(work.headers, 'content-type', ct);
          break;
        }
        case 'jsonPath': {
          const rawText = decoder.decode(work.body).trim();
          let root: unknown;
          if (!rawText && action.op !== 'delete') {
            root = {};
          } else {
            try {
              root = JSON.parse(rawText);
            } catch {
              warnings.push(`[${ruleLabel}] 响应体不是合法 JSON，已跳过 JSON 字段修改`);
              continue;
            }
          }
          const segments = parseJsonPath(action.path ?? '');
          if (!segments) {
            warnings.push(`[${ruleLabel}] JSON 路径 "${action.path ?? ''}" 无法解析，已跳过`);
            continue;
          }
          const op = action.op === 'delete' ? 'delete' : 'set';
          let value: unknown;
          if (op === 'set') {
            const rendered = renderTemplate(action.value ?? '', ctx);
            const pv = parseValueByType(rendered, action.valueType ?? 'string');
            if (!pv.ok) {
              warnings.push(`[${ruleLabel}] 字段 "${action.path}" 的值无效：${pv.error}，已跳过`);
              continue;
            }
            value = pv.value;
          }
          const nextRoot = applyJsonPath(root, segments, op, value, warnings, ruleLabel);
          work.body = encoder.encode(JSON.stringify(nextRoot));
          const curCt = getHeader(work.headers, 'content-type');
          if (!curCt || !curCt.includes('json')) {
            setHeader(work.headers, 'content-type', 'application/json;charset=UTF-8');
          }
          break;
        }
        case 'textReplace': {
          if (!action.pattern) {
            warnings.push(`[${ruleLabel}] 查找内容为空，已跳过文本替换`);
            break;
          }
          const text = decoder.decode(work.body);
          const replacement = renderTemplate(action.replacement ?? '', ctx);
          let nextText: string;
          if (action.regex) {
            const flags = (action.flags ?? 'g').trim() || 'g';
            try {
              const re = new RegExp(action.pattern, flags);
              nextText = text.replace(re, replacement);
            } catch (e) {
              warnings.push(`[${ruleLabel}] 正则无效（${e instanceof Error ? e.message : String(e)}），已跳过`);
              continue;
            }
          } else {
            nextText = text.split(action.pattern).join(replacement);
          }
          work.body = encoder.encode(nextText);
          break;
        }
        case 'modifyHeaders': {
          for (const h of action.removeHeaders ?? []) {
            if (h.trim()) removeHeader(work.headers, h.trim());
          }
          for (const [k, v] of Object.entries(action.addHeaders ?? {})) {
            const kl = k.toLowerCase().trim();
            if (!kl) continue;
            if (FORBIDDEN_RESPONSE_HEADERS.has(kl)) {
              warnings.push(`[${ruleLabel}] 响应头 ${kl} 不允许修改，已忽略`);
              continue;
            }
            setHeader(work.headers, kl, renderTemplate(v, ctx));
          }
          break;
        }
        default:
          break;
      }
    }

    appliedRules.push({ id: rule.id, name: ruleLabel });
    if (rule.stopOnMatch) break;
  }

  // 兜底清理：解码后的字节长度/编码与原 Content-Encoding / Content-Length 无关
  removeHeader(work.headers, 'content-length');
  removeHeader(work.headers, 'transfer-encoding');
  removeHeader(work.headers, 'content-encoding');

  if (NULL_BODY_STATUSES.has(work.status)) {
    work.body = new Uint8Array(0);
    removeHeader(work.headers, 'content-type');
  }

  return {
    response: work,
    modified: appliedRules.length > 0,
    appliedRules,
    warnings,
  };
}

/**
 * 生成可读的单条动作摘要（供规则列表展示）
 */
export function summarizeAction(a: RewriteAction): string {
  switch (a.type) {
    case 'setStatus':
      return `状态 → ${a.status}`;
    case 'replaceBody':
      return '整体 Mock 响应体';
    case 'jsonPath': {
      const p = a.path?.trim() || '$';
      if (a.op === 'delete') return `删 ${p}`;
      return `${p} = ${a.value ?? ''}`.slice(0, 32);
    }
    case 'textReplace':
      return `${a.regex ? '/' + (a.pattern ?? '') + '/' : a.pattern ?? ''} → ${a.replacement ?? ''}`.slice(0, 32);
    case 'modifyHeaders': {
      const add = Object.keys(a.addHeaders ?? {}).length;
      const del = (a.removeHeaders ?? []).length;
      return `改响应头${add ? ` +${add}` : ''}${del ? ` -${del}` : ''}`;
    }
    default:
      return '改写';
  }
}
