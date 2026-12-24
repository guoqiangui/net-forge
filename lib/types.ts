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
}

export type PortMessageToBg =
  | { type: 'req'; id: string; payload: ProxyRequestPayload }
  | { type: 'abort'; id: string }
  | { type: 'get-target-origins' }
  | { type: 'ping' };

export type PortMessageFromBg =
  | { type: 'res'; id: string; payload: ProxyResponsePayload }
  | { type: 'target-origins'; origins: string[] }
  | { type: 'pong' };

// window.postMessage 信封（MAIN world <-> ISOLATED bridge）
export const MSG_NS = 'net-forge-v1' as const;

export type WindowEnvelope =
  | { ns: typeof MSG_NS; dir: 'page-to-ext'; type: 'req'; id: string; payload: ProxyRequestPayload }
  | { ns: typeof MSG_NS; dir: 'page-to-ext'; type: 'abort'; id: string }
  | { ns: typeof MSG_NS; dir: 'page-to-ext'; type: 'hello' }
  | { ns: typeof MSG_NS; dir: 'ext-to-page'; type: 'ack'; id: string }
  | {
      ns: typeof MSG_NS;
      dir: 'ext-to-page';
      type: 'res';
      id: string;
      payload: ProxyResponsePayload;
    }
  | { ns: typeof MSG_NS; dir: 'ext-to-page'; type: 'target-origins'; origins: string[] };

export const INJECT_ORIGINS = ['http://*/*', 'https://*/*'] as const;

export const STORAGE_KEYS = {
  rules: 'local:rules',
  globalEnabled: 'local:globalEnabled',
  pauseLogging: 'local:pauseLogging',
  logs: 'session:logs',
} as const;
