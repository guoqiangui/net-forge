import { browser } from 'wxt/browser';
import type {
  CorsRule,
  ProxyLogEntry,
  ProxyRequestPayload,
  ProxyResponsePayload,
  ResponseRule,
} from './types';
import { findMatchingRule, getUrlOrigin, urlToOriginPattern } from './rules';
import { buildFetchHeaders, filterResponseHeaders } from './headers';
import { bodyPayloadToBytes, bytesToBodyPayload, previewBodyText } from './codec';
import { ensurePageOriginRule } from './dnr-origin';
import { applyResponseRewrite, type ResponseSnapshot, type RewriteResult } from './response-rewriter';

const MAX_LOGS = 200;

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
  if (logs.some((l) => l.id === entry.id)) return;
  logs.unshift(entry);
  if (logs.length > MAX_LOGS) logs.length = MAX_LOGS;
  try {
    await browser.storage.session.set({ logs: [...logs] });
  } catch {
    // storage.session 不可用时保留内存日志
  }
}

/** 记录由页面本地直连产生的改写日志（通过 bridge 上报） */
export async function recordExternalLog(entry: ProxyLogEntry): Promise<void> {
  if (!entry || !entry.id || !entry.url) return;
  await pushLog(entry);
}

export async function clearLogs(): Promise<void> {
  logCache = [];
  logCacheLoaded = true;
  await browser.storage.session.set({ logs: [] });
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
  responseRules: ResponseRule[];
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

  try {
    const fetchInit: RequestInit = {
      method,
      headers: reqHeaders,
      credentials: rule.credentials ?? payload.credentials ?? 'include',
      signal: controller.signal,
      redirect: 'follow',
    };
    if (reqBodyBytes && reqBodyBytes.byteLength > 0) {
      fetchInit.body = reqBodyBytes.slice().buffer as ArrayBuffer;
    }

    const response = await fetch(payload.url, fetchInit);
    const arrayBuffer = await response.arrayBuffer();
    const origSnap: ResponseSnapshot = {
      status: response.status,
      statusText: response.statusText,
      headers: filterResponseHeaders(response.headers),
      body: new Uint8Array(arrayBuffer),
    };

    // 响应改写（纯函数，命中启用的改写规则才改动；支持请求体 Query/Payload 条件匹配）
    const rw: RewriteResult = ctx.responseRules?.length
      ? applyResponseRewrite(origSnap, ctx.responseRules, method, payload.url, undefined, {
          headers: reqHeaders,
          bodyText: reqBodyBytes && reqBodyBytes.byteLength > 0 ? new TextDecoder('utf-8').decode(reqBodyBytes) : '',
        })
      : { response: origSnap, modified: false, appliedRules: [], warnings: [] };

    const finalSnap = rw.response;
    const elapsedMs = Date.now() - startedAt;
    const isOk = finalSnap.status >= 200 && finalSnap.status < 300;

    const res: ProxyResponsePayload = {
      handled: true,
      ok: isOk,
      status: finalSnap.status,
      statusText: finalSnap.statusText,
      headers: finalSnap.headers,
      body: bytesToBodyPayload(finalSnap.body),
      elapsedMs,
      ruleId: rule.id,
      ruleName: rule.name,
      modified: rw.modified,
      rewriteRules: rw.appliedRules.length ? rw.appliedRules.map((r) => r.name) : undefined,
      rewriteWarnings: rw.warnings.length ? rw.warnings : undefined,
    };

    void pushLog(
      buildLogEntry(
        id,
        payload,
        pageUrl,
        method,
        startedAt,
        res,
        true,
        reqHeaders,
        origSnap.body,
        origSnap.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1],
        rw,
        origSnap,
      ),
    );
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
  origResBytes?: Uint8Array,
  origContentType?: string,
  rw?: RewriteResult,
  origSnap?: ResponseSnapshot,
): ProxyLogEntry {
  const reqBodyBytes = method === 'GET' || method === 'HEAD' ? undefined : bodyPayloadToBytes(payload.body);
  const finalBytes = res.body?.kind === 'bytes' ? bodyPayloadToBytes(res.body) : new Uint8Array(0);
  const finalCt = res.headers?.find(([k]) => k.toLowerCase() === 'content-type')?.[1];

  const entry: ProxyLogEntry = {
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
    resBodyPreview: previewBodyText(finalBytes, finalCt),
    reqBytes: reqBodyBytes?.byteLength ?? 0,
    resBytes: finalBytes?.byteLength ?? 0,
    channel: 'proxy',
    modified: !!rw?.modified,
    rewriteRules: rw?.appliedRules.length ? rw.appliedRules.map((r) => r.name) : undefined,
    rewriteWarnings: rw?.warnings.length ? rw.warnings : undefined,
  };

  if (rw?.modified && origSnap) {
    entry.originalStatus = origSnap.status;
    entry.originalStatusText = origSnap.statusText;
    entry.originalResHeaders = origSnap.headers;
    entry.originalResBodyPreview = previewBodyText(origResBytes, origContentType);
  }
  return entry;
}
