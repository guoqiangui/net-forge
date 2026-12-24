import { browser } from 'wxt/browser';
import type {
  CorsRule,
  ProxyLogEntry,
  ProxyRequestPayload,
  ProxyResponsePayload,
} from './types';
import { findMatchingRule, getUrlOrigin, urlToOriginPattern } from './rules';
import { buildFetchHeaders, filterResponseHeaders } from './headers';
import { bodyPayloadToBytes, bytesToBodyPayload, decodeText } from './codec';
import { ensurePageOriginRule } from './dnr-origin';

const MAX_LOGS = 200;
const PREVIEW_BYTES = 64 * 1024;

/** 正在执行的后台请求，用于支持取消 */
const inflight = new Map<string, AbortController>();

/** 内存中的日志镜像，减少每次读取 storage 的开销 */
let logCache: ProxyLogEntry[] = [];
let logCacheLoaded = false;
let pauseLogging = false;

export function setPauseLogging(value: boolean) {
  pauseLogging = value;
}

async function loadLogs(): Promise<ProxyLogEntry[]> {
  if (!logCacheLoaded) {
    try {
      const res = await browser.storage.session.get('logs');
      logCache = Array.isArray(res.logs) ? (res.logs as ProxyLogEntry[]) : [];
    } catch {
      logCache = [];
    }
    logCacheLoaded = true;
  }
  return logCache;
}

async function pushLog(entry: ProxyLogEntry): Promise<void> {
  if (pauseLogging) return;
  const logs = await loadLogs();
  logs.unshift(entry);
  if (logs.length > MAX_LOGS) logs.length = MAX_LOGS;
  try {
    await browser.storage.session.set({ logs: [...logs] });
  } catch {
    // storage.session 不可用时保留内存日志
  }
  try {
    await browser.runtime.sendMessage({ type: 'nf:log-added', entry });
  } catch {
    // 没有页面监听时忽略
  }
}

export async function clearLogs(): Promise<void> {
  logCache = [];
  logCacheLoaded = true;
  await browser.storage.session.set({ logs: [] });
}

function previewBodyText(bytes: Uint8Array | undefined, contentType?: string): string {
  if (!bytes || bytes.byteLength === 0) return '';
  const isBinary = contentType && !/json|text|xml|javascript|x-www-form-urlencoded|svg|csv/i.test(contentType);
  if (isBinary && !contentType?.includes('octet-stream')) {
    // 仍尝试解码，若非 UTF-8 乱码严重则由前端按文本长度判断
  }
  const { text, truncated } = decodeText(bytes, PREVIEW_BYTES);
  return truncated ? `${text}\n…(已截断预览，完整大小 ${bytes.byteLength} 字节)` : text;
}

export function abortRequest(id: string): void {
  const ctrl = inflight.get(id);
  if (ctrl) {
    ctrl.abort();
    inflight.delete(id);
  }
}

export interface ProxyContext {
  globalEnabled: boolean;
  rules: CorsRule[];
  /** 当前请求对应的 Port 所在 tab 的 URL（作为来源页信息补充） */
  tabUrl?: string;
}

export async function executeProxyRequest(
  id: string,
  payload: ProxyRequestPayload,
  ctx: ProxyContext,
): Promise<ProxyResponsePayload> {
  const startedAt = Date.now();
  const method = payload.method.toUpperCase();
  const pageOrigin = getUrlOrigin(payload.pageUrl) ?? payload.pageOrigin;
  const pageUrl = payload.pageUrl || ctx.tabUrl || '';
  const targetOrigin = getUrlOrigin(payload.url);

  // 1. 全局开关 & 规则匹配
  if (!ctx.globalEnabled) {
    return { handled: false, reason: '全局开关已关闭' };
  }
  const rule = findMatchingRule(ctx.rules, method, payload.url);
  if (!rule) {
    return { handled: false, reason: '未命中任何已启用规则' };
  }

  // 2. 目标接口权限校验：必须对目标 URL 所在的精确 origin（含端口）有 host 权限
  const targetPattern = targetOrigin ? urlToOriginPattern(`${targetOrigin}/`) : null;
  if (!targetPattern) {
    return { handled: false, reason: '目标 URL 不是合法的 http/https 地址' };
  }
  const hasPermission = await browser.permissions.contains({ origins: [targetPattern] });
  if (!hasPermission) {
    const res: ProxyResponsePayload = {
      handled: true,
      ok: false,
      error: `缺少目标接口 ${targetOrigin} 的站点权限，请在扩展面板点击授权`,
      reason: 'permission-denied',
      elapsedMs: Date.now() - startedAt,
      ruleId: rule.id,
      ruleName: rule.name,
    };
    void pushLog(buildLogEntry(id, payload, pageUrl, method, startedAt, res, true));
    return res;
  }

  // 3. Origin 处理：page 模式需要按发起页 origin 动态下发 session 规则
  if (rule.originMode === 'page') {
    await ensurePageOriginRule(payload.url, pageOrigin ?? '');
  }

  const reqHeaders = buildFetchHeaders(payload.headers, rule.removeHeaders, rule.addHeaders);
  const reqBodyBytes = method === 'GET' || method === 'HEAD' ? undefined : bodyPayloadToBytes(payload.body);

  // 4. 后台发起 fetch（host_permissions 免 CORS、免预检、不受页面 CSP / Mixed Content 限制）
  const controller = new AbortController();
  inflight.set(id, controller);
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const fetchInit: RequestInit = {
      method,
      headers: reqHeaders,
      credentials: rule.credentials ?? payload.credentials ?? 'include',
      signal: controller.signal,
      redirect: 'follow',
    };
    if (reqBodyBytes && reqBodyBytes.byteLength > 0) {
      // Uint8Array 作为 BodyInit 传入（拷一份独立 ArrayBuffer）
      fetchInit.body = reqBodyBytes.slice().buffer as ArrayBuffer;
    }

    const response = await fetch(payload.url, fetchInit);
    const arrayBuffer = await response.arrayBuffer();
    const resBytes = new Uint8Array(arrayBuffer);
    const elapsedMs = Date.now() - startedAt;
    const resHeaders = filterResponseHeaders(response.headers);
    const contentType = response.headers.get('content-type') ?? undefined;

    const res: ProxyResponsePayload = {
      handled: true,
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      headers: resHeaders,
      body: bytesToBodyPayload(resBytes),
      elapsedMs,
      ruleId: rule.id,
      ruleName: rule.name,
    };

    void pushLog(buildLogEntry(id, payload, pageUrl, method, startedAt, res, true, reqHeaders, resBytes, contentType));
    return res;
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    const isAbort = controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError');
    const message = isAbort ? '请求已取消 (aborted)' : err instanceof Error ? err.message : String(err);
    const res: ProxyResponsePayload = {
      handled: true,
      ok: false,
      error: message,
      reason: isAbort ? 'aborted' : 'network-error',
      elapsedMs,
      ruleId: rule.id,
      ruleName: rule.name,
    };
    void pushLog(buildLogEntry(id, payload, pageUrl, method, startedAt, res, true, reqHeaders));
    return res;
  } finally {
    if (timer) clearTimeout(timer);
    inflight.delete(id);
  }
}

function buildLogEntry(
  id: string,
  payload: ProxyRequestPayload,
  pageUrl: string,
  method: string,
  startedAt: number,
  res: ProxyResponsePayload,
  handled: boolean,
  reqHeaders?: Array<[string, string]>,
  resBytes?: Uint8Array,
  contentType?: string,
): ProxyLogEntry {
  const reqBodyBytes = method === 'GET' || method === 'HEAD' ? undefined : bodyPayloadToBytes(payload.body);
  return {
    id,
    time: Date.now(),
    method,
    url: payload.url,
    pageUrl,
    ruleId: res.ruleId,
    ruleName: res.ruleName,
    handled,
    ok: !!res.ok,
    status: res.status,
    statusText: res.statusText,
    elapsedMs: res.elapsedMs ?? Date.now() - startedAt,
    error: res.error,
    reason: res.reason,
    reqHeaders,
    resHeaders: res.headers,
    reqBodyPreview: previewBodyText(reqBodyBytes),
    resBodyPreview: previewBodyText(resBytes, contentType),
    reqBytes: reqBodyBytes?.byteLength ?? 0,
    resBytes: resBytes?.byteLength ?? 0,
  };
}
