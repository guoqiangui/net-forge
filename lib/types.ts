export type CredentialsMode = 'include' | 'omit' | 'same-origin';
export type OriginMode = 'target' | 'page' | 'none' | 'custom';

export interface CorsRule {
  id: string;
  name: string;
  enabled: boolean;
  /** URL 匹配模式：包含 * 时按通配匹配，否则按子串匹配 */
  urlPattern: string;
  /** 目标接口 origin（用于申请精确 host 权限与 Origin 改写），如 http://api.example.com:8080 */
  targetOrigin: string;
  /** 空数组表示全部方法 */
  methods: string[];
  credentials: CredentialsMode;
  originMode: OriginMode;
  originCustom?: string;
  addHeaders: Record<string, string>;
  removeHeaders: string[];
}

export type RewriteActionType =
  | 'setStatus'
  | 'replaceBody'
  | 'jsonPath'
  | 'textReplace'
  | 'modifyHeaders';

export type JsonValueType = 'string' | 'number' | 'boolean' | 'json';

/** 参数匹配操作符 */
export type ParamMatchOp =
  | 'eq' // 等于（按值类型严格比较，数组/对象深比较）
  | 'neq' // 不等于
  | 'contains' // 字符串包含（或数组元素包含）
  | 'gt' // 数值大于
  | 'lt' // 数值小于
  | 'regex' // 正则匹配（转为字符串后匹配）
  | 'exists' // 字段存在
  | 'notExists'; // 字段不存在

/** 条件匹配项：key 对 Query 是参数名，对 Payload 是 JSON 路径（如 type、data.type） */
export interface ParamCondition {
  key: string;
  op: ParamMatchOp;
  valueType?: JsonValueType;
  value?: string;
}

export interface RewriteAction {
  type: RewriteActionType;
  /** setStatus: 100~599 */
  status?: number;
  /** replaceBody */
  bodyText?: string;
  contentType?: string;
  /** jsonPath */
  path?: string;
  op?: 'set' | 'delete';
  valueType?: JsonValueType;
  value?: string;
  /** textReplace */
  pattern?: string;
  replacement?: string;
  regex?: boolean;
  flags?: string;
  /** modifyHeaders */
  addHeaders?: Record<string, string>;
  removeHeaders?: string[];
}

export interface ResponseRule {
  id: string;
  name: string;
  enabled: boolean;
  /** URL 匹配模式：包含 * 时按通配匹配，否则按子串匹配 */
  urlPattern: string;
  /** 空数组表示全部方法 */
  methods: string[];
  /** 仅当进入该规则时当前 status 等于此值才执行 */
  onlyWhenStatus?: number | null;
  /** true 时命中并执行本规则动作后，不再继续执行后面命中的改写规则（适合精确 Mock 置顶短路） */
  stopOnMatch?: boolean;
  /** 可选：URL Query 参数匹配条件（全部满足才算命中） */
  queryConditions?: ParamCondition[];
  /** 可选：请求体 Payload 匹配条件（JSON 路径匹配或表单字段匹配，全部满足才算命中） */
  bodyConditions?: ParamCondition[];
  /** 可选：请求体原文匹配字符串（非正则） */
  bodyContains?: string;
  /** 可选：请求体原文正则 */
  bodyRegex?: string;
  actions: RewriteAction[];
}

export interface AppSettings {
  /** 全局总开关 */
  enabled: boolean;
  /** 是否暂停记录请求日志 */
  pauseLogging: boolean;
}

export type BodyPayload =
  | { kind: 'none' }
  | { kind: 'bytes'; base64: string; byteLength: number };

export interface ProxyRequestPayload {
  url: string;
  method: string;
  headers: Array<[string, string]>;
  body: BodyPayload;
  credentials: RequestCredentials;
  pageOrigin: string;
  pageUrl: string;
}

export interface ProxyResponsePayload {
  /** false 表示规则不命中或权限缺失，页面回退原生请求 */
  handled: boolean;
  ok?: boolean;
  status?: number;
  statusText?: string;
  headers?: Array<[string, string]>;
  body?: BodyPayload;
  error?: string;
  reason?: string;
  elapsedMs?: number;
  ruleId?: string;
  ruleName?: string;
  modified?: boolean;
  rewriteRules?: string[];
  rewriteWarnings?: string[];
}

export interface ProxyLogEntry {
  id: string;
  time: number;
  method: string;
  url: string;
  pageUrl: string;
  ruleId?: string;
  ruleName?: string;
  handled: boolean;
  ok: boolean;
  status?: number;
  statusText?: string;
  elapsedMs?: number;
  error?: string;
  reason?: string;
  reqHeaders?: Array<[string, string]>;
  resHeaders?: Array<[string, string]>;
  reqBodyPreview?: string;
  resBodyPreview?: string;
  reqBytes?: number;
  resBytes?: number;
  /** 请求来源通道：后台代发（默认）或页面本地直连 */
  channel?: 'proxy' | 'direct';
  /** 是否经过了响应改写 */
  modified?: boolean;
  /** 命中的响应改写规则名 */
  rewriteRules?: string[];
  /** 响应改写过程中的非致命警告（如非 JSON 跳过路径修改） */
  rewriteWarnings?: string[];
  /** 改写前的原始响应信息（仅 modified 时填写） */
  originalStatus?: number;
  originalStatusText?: string;
  originalResHeaders?: Array<[string, string]>;
  originalResBodyPreview?: string;
}

export type PortMessageToBg =
  | { type: 'req'; id: string; payload: ProxyRequestPayload }
  | { type: 'abort'; id: string }
  | { type: 'get-target-origins' }
  | { type: 'local-log'; entry: ProxyLogEntry }
  | { type: 'ping' };

export type PortMessageFromBg =
  | { type: 'res'; id: string; payload: ProxyResponsePayload }
  | { type: 'target-origins'; origins: string[] }
  | { type: 'rewrite-rules'; rules: ResponseRule[] }
  | { type: 'pong' };

// window.postMessage 信封（MAIN world <-> ISOLATED bridge）
export const MSG_NS = 'net-forge-v1' as const;

export type WindowEnvelope =
  | { ns: typeof MSG_NS; dir: 'page-to-ext'; type: 'req'; id: string; payload: ProxyRequestPayload }
  | { ns: typeof MSG_NS; dir: 'page-to-ext'; type: 'abort'; id: string }
  | { ns: typeof MSG_NS; dir: 'page-to-ext'; type: 'hello' }
  | { ns: typeof MSG_NS; dir: 'page-to-ext'; type: 'local-log'; entry: ProxyLogEntry }
  | { ns: typeof MSG_NS; dir: 'ext-to-page'; type: 'ack'; id: string }
  | {
      ns: typeof MSG_NS;
      dir: 'ext-to-page';
      type: 'res';
      id: string;
      payload: ProxyResponsePayload;
    }
  | { ns: typeof MSG_NS; dir: 'ext-to-page'; type: 'target-origins'; origins: string[] }
  | { ns: typeof MSG_NS; dir: 'ext-to-page'; type: 'rewrite-rules'; rules: ResponseRule[] };

export const INJECT_ORIGINS = ['http://*/*', 'https://*/*'] as const;

export const STORAGE_KEYS = {
  rules: 'local:rules',
  responseRules: 'local:responseRules',
  globalEnabled: 'local:globalEnabled',
  pauseLogging: 'local:pauseLogging',
  logs: 'session:logs',
} as const;
