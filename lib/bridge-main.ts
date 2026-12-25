import {
  MSG_NS,
  type ProxyLogEntry,
  type ProxyRequestPayload,
  type ProxyResponsePayload,
  type ResponseRule,
  type WindowEnvelope,
} from './types';
import { base64ToBytes, bytesToBase64, previewBodyText } from './codec';
import { getUrlOrigin } from './rules';
import { buildFetchHeaders, filterResponseHeaders } from './headers';
import {
  applyResponseRewrite,
  findMatchingResponseRules,
  matchResponseRuleBase,
  ruleNeedsBody,
  type ResponseSnapshot,
} from './response-rewriter';

const HOOK_FLAG = '__NET_FORGE_HOOK_INSTALLED__';
const ACK_TIMEOUT_MS = 2000;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

interface PendingCall {
  ackTimer: ReturnType<typeof setTimeout>;
  onAck: () => void;
  onResponse: (payload: ProxyResponsePayload) => void;
}

interface XhrMeta {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  originalBody: unknown;
  usingProxy: boolean;
  ownsProps: boolean;
  done: boolean;
  proxyCallId?: string;
  localController?: AbortController;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  proxyState?: {
    readyState: number;
    status: number;
    statusText: string;
    response: unknown;
    responseText: string;
    headers: Array<[string, string]>;
  };
}

export function installPageProxyHook(): void {
  const win = window as unknown as Record<string, unknown>;
  if (win[HOOK_FLAG]) return;
  win[HOOK_FLAG] = true;

  const nativeFetch = window.fetch.bind(window);
  const NativeXHR = window.XMLHttpRequest;
  const nativeOpen = NativeXHR.prototype.open;
  const nativeSetRequestHeader = NativeXHR.prototype.setRequestHeader;
  const nativeSend = NativeXHR.prototype.send;
  const nativeAbort = NativeXHR.prototype.abort;

  let coarseOrigins = new Set<string>();
  let responseRules: ResponseRule[] = [];
  const pending = new Map<string, PendingCall>();
  const xhrMetaMap = new WeakMap<XMLHttpRequest, XhrMeta>();

  const postToExt = (msg: WindowEnvelope) => {
    window.postMessage(msg, '*');
  };

  const newId = (): string => {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return `nf-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  };

  function isCandidate(url: string): boolean {
    if (coarseOrigins.size === 0) return false;
    const origin = getUrlOrigin(url);
    return !!origin && coarseOrigins.has(origin);
  }

  /** 按 URL / Method / Query 粗筛是否存在改写规则（不读取请求体） */
  function hasRewriteRules(method: string, url: string): boolean {
    if (responseRules.length === 0) return false;
    return responseRules.some((r) => matchResponseRuleBase(r, method, url));
  }

  /**
   * 非消耗地预读请求体文本，用于 Payload 参数条件匹配。
   * 绝不消费原始 body 流：Request 走 clone()；字符串 / URLSearchParams / Blob / Buffer 走临时副本；
   * FormData 遍历键值拼接文本（文件字段只保留文件名，供 exists / contains 判断）；
   * ReadableStream 等不可克隆流返回 undefined 表示无法预读（调用方按原样放行不拦截）。
   */
  async function tryPeekBodyText(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    method: string,
  ): Promise<string | undefined> {
    if (method === 'GET' || method === 'HEAD') return '';
    try {
      if (input instanceof Request && !init?.body) {
        if (input.bodyUsed) return undefined;
        return await input.clone().text();
      }
      const raw: unknown = init?.body;
      if (raw == null) return '';
      if (typeof raw === 'string') return raw;
      if (raw instanceof URLSearchParams) return raw.toString();
      if (raw instanceof Blob) return await raw.text();
      if (raw instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(new Uint8Array(raw));
      if (ArrayBuffer.isView(raw)) {
        return new TextDecoder('utf-8').decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
      }
      if (raw instanceof FormData) {
        const sp = new URLSearchParams();
        raw.forEach((v, k) => {
          sp.append(k, typeof v === 'string' ? v : `[file:${v.name}]`);
        });
        return sp.toString();
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data as WindowEnvelope | null;
    if (!data || data.ns !== MSG_NS || data.dir !== 'ext-to-page') return;

    if (data.type === 'target-origins') {
      coarseOrigins = new Set(data.origins);
      return;
    }
    if (data.type === 'rewrite-rules') {
      const list = Array.isArray(data.rules) ? data.rules : [];
      responseRules = list.filter(
        (r) => r && typeof r === 'object' && typeof r.urlPattern === 'string' && Array.isArray(r.actions),
      );
      return;
    }

    const call = pending.get(data.id);
    if (!call) return;

    if (data.type === 'ack') {
      clearTimeout(call.ackTimer);
      call.onAck();
    } else if (data.type === 'res') {
      clearTimeout(call.ackTimer);
      pending.delete(data.id);
      call.onResponse(data.payload);
    }
  });

  postToExt({ ns: MSG_NS, dir: 'page-to-ext', type: 'hello' });

  function sendProxyRequest(
    payload: ProxyRequestPayload,
    signal?: AbortSignal,
    externalId?: string,
  ): Promise<ProxyResponsePayload> {
    return new Promise<ProxyResponsePayload>((resolve) => {
      const id = externalId ?? newId();
      let settled = false;
      let guardTimer: ReturnType<typeof setTimeout> | undefined;

      const settle = (res: ProxyResponsePayload) => {
        if (settled) return;
        settled = true;
        pending.delete(id);
        clearTimeout(ackTimer);
        if (guardTimer) clearTimeout(guardTimer);
        resolve(res);
      };

      const ackTimer = setTimeout(() => {
        settle({ handled: false, reason: 'bridge 未响应（ack 超时），回退直连' });
      }, ACK_TIMEOUT_MS);

      pending.set(id, {
        ackTimer,
        onAck: () => {
          guardTimer = setTimeout(() => {
            settle({ handled: false, reason: '后台请求超时（5 分钟），回退直连' });
          }, 5 * 60 * 1000);
        },
        onResponse: (res) => settle(res),
      });

      if (signal) {
        if (signal.aborted) {
          postToExt({ ns: MSG_NS, dir: 'page-to-ext', type: 'abort', id });
          settle({ handled: true, ok: false, reason: 'aborted', error: '请求已取消' });
          return;
        }
        signal.addEventListener(
          'abort',
          () => {
            if (!settled) {
              postToExt({ ns: MSG_NS, dir: 'page-to-ext', type: 'abort', id });
              settle({ handled: true, ok: false, reason: 'aborted', error: '请求已取消' });
            }
          },
          { once: true },
        );
      }

      postToExt({ ns: MSG_NS, dir: 'page-to-ext', type: 'req', id, payload });
    });
  }

  async function serializeBody(
    body: unknown,
    method: string,
    headers: Array<[string, string]>,
  ): Promise<{ bytes: Uint8Array | undefined; extraHeaders: Array<[string, string]> }> {
    const extraHeaders: Array<[string, string]> = [];
    if (body == null) return { bytes: undefined, extraHeaders };
    if (method === 'GET' || method === 'HEAD') return { bytes: undefined, extraHeaders };

    if (typeof body === 'string') {
      return { bytes: new TextEncoder().encode(body), extraHeaders };
    }
    if (body instanceof URLSearchParams) {
      return { bytes: new TextEncoder().encode(body.toString()), extraHeaders };
    }
    if (body instanceof Blob) {
      const buf = new Uint8Array(await body.arrayBuffer());
      const hasContentType = headers.some(([k]) => k.toLowerCase() === 'content-type');
      if (!hasContentType && body.type) {
        extraHeaders.push(['content-type', body.type]);
      }
      return { bytes: buf, extraHeaders };
    }
    if (body instanceof FormData || body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof ReadableStream) {
      try {
        const init: RequestInit = { method: 'POST', body: body as BodyInit };
        if (body instanceof ReadableStream) {
          (init as RequestInit & { duplex?: string }).duplex = 'half';
        }
        const tempReq = new Request('http://net-forge.internal/', init);
        const buf = new Uint8Array(await tempReq.arrayBuffer());
        const ct = tempReq.headers.get('content-type');
        const hasContentType = headers.some(([k]) => k.toLowerCase() === 'content-type');
        if (ct && !hasContentType) {
          extraHeaders.push(['content-type', ct]);
        }
        return { bytes: buf, extraHeaders };
      } catch {
        // 降级处理
      }
    }
    return { bytes: undefined, extraHeaders };
  }

  function snapshotToResponse(snap: ResponseSnapshot): Response {
    const status = snap.status >= 200 && snap.status <= 599 ? snap.status : 502;
    const bodyInit: BodyInit | null =
      NULL_BODY_STATUSES.has(status) || !snap.body || snap.body.byteLength === 0
        ? null
        : (snap.body.buffer.slice(snap.body.byteOffset, snap.body.byteOffset + snap.body.byteLength) as ArrayBuffer);
    try {
      return new Response(bodyInit, {
        status,
        statusText: status === snap.status ? snap.statusText : '',
        headers: snap.headers,
      });
    } catch {
      // 个别非法响应头名导致 Headers 构造失败时过滤掉非法头再构造
      const cleanHeaders = snap.headers.filter(([k]) => /^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/.test(k));
      try {
        return new Response(bodyInit, { status, headers: cleanHeaders });
      } catch {
        return new Response(bodyInit, { status });
      }
    }
  }

  function buildResponseFromProxy(res: ProxyResponsePayload): Response {
    const bytes = res.body?.kind === 'bytes' ? base64ToBytes(res.body.base64) : new Uint8Array(0);
    return snapshotToResponse({
      status: res.status ?? 200,
      statusText: res.statusText ?? '',
      headers: res.headers ?? [],
      body: bytes,
    });
  }

  function reportLocalLog(entry: Omit<ProxyLogEntry, 'id' | 'time'>): void {
    try {
      postToExt({
        ns: MSG_NS,
        dir: 'page-to-ext',
        type: 'local-log',
        entry: { ...entry, id: newId(), time: Date.now() },
      });
    } catch {
      // 日志上报失败不影响业务
    }
  }

  /**
   * 本地直连 fetch：页面原生发出请求（保留原始 Cookie/headers/时序），拿到响应后本地纯函数改写
   * 注意：nativeFetch 抛出的网络/CORS 错误直接向上抛给业务，绝不重复重发请求。
   */
  async function fetchDirectMaybeRewrite(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    absoluteUrl: string,
    method: string,
  ): Promise<Response> {
    const baseMatched = responseRules.filter((r) => matchResponseRuleBase(r, method, absoluteUrl));
    if (baseMatched.length === 0) {
      return nativeFetch(input, init);
    }

    // 若有规则要求按请求体 Payload 匹配，先非消耗地预读 body 过滤一次；
    // body 条件全部不满足的请求直接放行原生 fetch（不进改写、不产生多余日志）。
    let peekedBodyText: string | undefined;
    if (baseMatched.some((r) => ruleNeedsBody(r))) {
      peekedBodyText = await tryPeekBodyText(input, init, method);
      const fineMatched = findMatchingResponseRules(responseRules, method, absoluteUrl, {
        bodyText: peekedBodyText ?? '',
      });
      if (fineMatched.length === 0) {
        return nativeFetch(input, init);
      }
    }

    const startedAt = Date.now();
    const rawRes = await nativeFetch(input, init);
    const arrayBuffer = await rawRes.arrayBuffer();
    const origSnap: ResponseSnapshot = {
      status: rawRes.status,
      statusText: rawRes.statusText,
      headers: filterResponseHeaders(rawRes.headers),
      body: new Uint8Array(arrayBuffer),
    };
    const reqCt = input instanceof Request
      ? input.headers.get('content-type') ?? ''
      : (init?.headers && new Headers(init.headers).get('content-type')) || '';

    let rw: ReturnType<typeof applyResponseRewrite>;
    try {
      rw = applyResponseRewrite(origSnap, responseRules, method, absoluteUrl, undefined, {
        headers: reqCt ? [['content-type', reqCt]] : [],
        bodyText: peekedBodyText ?? '',
      });
    } catch (e) {
      console.warn('[net-forge] 本地直连响应改写异常，已保留原始响应返回:', e);
      rw = { response: origSnap, modified: false, appliedRules: [], warnings: [String(e)] };
    }
    const origCt = origSnap.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1];
    const finalCt = rw.response.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1];
    const finalStatus = rw.response.status;

    reportLocalLog({
      method,
      url: absoluteUrl,
      pageUrl: window.location.href,
      handled: true,
      ok: finalStatus >= 200 && finalStatus < 300,
      status: finalStatus,
      statusText: rw.response.statusText,
      elapsedMs: Date.now() - startedAt,
      reqHeaders: reqCt ? [['content-type', reqCt]] : undefined,
      reqBodyPreview: peekedBodyText ? peekedBodyText.slice(0, 65536) : undefined,
      resHeaders: rw.response.headers,
      resBodyPreview: previewBodyText(rw.response.body, finalCt),
      resBytes: rw.response.body.byteLength,
      channel: 'direct',
      modified: rw.modified,
      rewriteRules: rw.appliedRules.length ? rw.appliedRules.map((r) => r.name) : undefined,
      rewriteWarnings: rw.warnings.length ? rw.warnings : undefined,
      originalStatus: rw.modified ? origSnap.status : undefined,
      originalStatusText: rw.modified ? origSnap.statusText : undefined,
      originalResHeaders: rw.modified ? origSnap.headers : undefined,
      originalResBodyPreview: rw.modified ? previewBodyText(origSnap.body, origCt) : undefined,
      reason: rw.modified ? undefined : '本地直连未改动响应',
    });

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) {
      throw new DOMException('The user aborted a request.', 'AbortError');
    }
    return snapshotToResponse(rw.response);
  }

  // =========================================================================
  // 1. Hook fetch
  // =========================================================================
  window.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    let absoluteUrl = '';
    try {
      if (typeof input === 'string') absoluteUrl = input;
      else if (input instanceof URL) absoluteUrl = input.href;
      else absoluteUrl = input.url;
      absoluteUrl = new URL(absoluteUrl, window.location.href).href;
    } catch {
      return nativeFetch(input, init);
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();

    if (!isCandidate(absoluteUrl)) {
      return fetchDirectMaybeRewrite(input, init, absoluteUrl, method);
    }

    const headerMap = new Map<string, string>();
    if (input instanceof Request) {
      input.headers.forEach((v, k) => headerMap.set(k.toLowerCase(), v));
    }
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => headerMap.set(k.toLowerCase(), v));
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;

    let payload: ProxyRequestPayload;
    try {
      let bodySource: unknown = init?.body;
      if (bodySource === undefined && input instanceof Request && method !== 'GET' && method !== 'HEAD') {
        bodySource = await input.clone().arrayBuffer();
      }
      const { bytes, extraHeaders } = await serializeBody(bodySource, method, Array.from(headerMap.entries()));
      for (const [k, v] of extraHeaders) {
        headerMap.set(k.toLowerCase(), v);
      }

      payload = {
        url: absoluteUrl,
        method,
        headers: Array.from(headerMap.entries()),
        body:
          bytes && bytes.byteLength > 0
            ? { kind: 'bytes', base64: bytesToBase64(bytes), byteLength: bytes.byteLength }
            : { kind: 'none' },
        credentials: init?.credentials ?? (input instanceof Request ? input.credentials : 'same-origin') ?? 'include',
        pageOrigin: window.location.origin,
        pageUrl: window.location.href,
      };
    } catch {
      // 请求参数序列化失败时尚未发出任何网络请求，安全回退
      return fetchDirectMaybeRewrite(input, init, absoluteUrl, method);
    }

    const res = await sendProxyRequest(payload, signal);
    if (signal?.aborted || res.reason === 'aborted') {
      throw new DOMException('The user aborted a request.', 'AbortError');
    }
    if (!res.handled) {
      // 代理未接管：若命中改写规则则在本地直连改写，否则原样直连
      return fetchDirectMaybeRewrite(input, init, absoluteUrl, method);
    }
    if (res.status === undefined && res.error) {
      throw new TypeError(res.error || 'Failed to fetch');
    }
    return buildResponseFromProxy(res);
  };

  // =========================================================================
  // 2. Hook XMLHttpRequest（严格对齐 W3C XHR 规范：readyState 1 -> 2 -> 3 -> 4）
  // =========================================================================
  function fireXhrEvent(xhr: XMLHttpRequest, type: string, isProgress = false) {
    let ev: Event;
    try {
      ev = isProgress ? new ProgressEvent(type) : new Event(type);
    } catch {
      ev = new Event(type);
    }
    try {
      xhr.dispatchEvent(ev);
    } catch {
      // 业务回调内部异常不中断后续事件派发
    }
  }

  function fireProgressEvent(xhr: XMLHttpRequest, type: 'progress' | 'load', loaded: number, total: number) {
    try {
      xhr.dispatchEvent(new ProgressEvent(type, { lengthComputable: true, loaded, total }));
    } catch {
      fireXhrEvent(xhr, type, true);
    }
  }

  function clearXhrTimer(meta: XhrMeta) {
    if (meta.timeoutTimer !== undefined) {
      clearTimeout(meta.timeoutTimer);
      meta.timeoutTimer = undefined;
    }
  }

  function transitionState(xhr: XMLHttpRequest, meta: XhrMeta, next: number) {
    if (!meta.proxyState) return;
    meta.proxyState.readyState = next;
    fireXhrEvent(xhr, 'readystatechange');
  }

  function initProxyModeState(xhr: XMLHttpRequest, meta: XhrMeta) {
    meta.usingProxy = true;
    meta.done = false;
    meta.proxyState = {
      readyState: 1,
      status: 0,
      statusText: '',
      response: '',
      responseText: '',
      headers: [],
    };
    defineProxyXhrProps(xhr, meta);
  }

  function deliverXhrSnapshot(xhr: XMLHttpRequest, meta: XhrMeta, snap: ResponseSnapshot) {
    if (meta.done) return;
    clearXhrTimer(meta);
    meta.localController = undefined;

    const bytes = snap.body ?? new Uint8Array(0);
    const headers = snap.headers ?? [];
    const ct = headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1];

    if (meta.proxyState) {
      meta.proxyState.status = snap.status;
      meta.proxyState.statusText = snap.statusText;
      meta.proxyState.headers = headers;
    }
    transitionState(xhr, meta, 2);
    transitionState(xhr, meta, 3);
    fireProgressEvent(xhr, 'progress', bytes.byteLength, bytes.byteLength);

    const decoded = decodeXhrBody(xhr, bytes, ct);
    if (meta.proxyState) {
      meta.proxyState.response = decoded.response;
      meta.proxyState.responseText = decoded.responseText;
    }
    meta.done = true;
    meta.usingProxy = false;

    // 先进入 readyState = 4 并触发一次 readystatechange，兼容老版 axios 依赖 readyState === 4
    transitionState(xhr, meta, 4);
    fireProgressEvent(xhr, 'load', bytes.byteLength, bytes.byteLength);
    fireXhrEvent(xhr, 'loadend');
  }

  function deliverXhrError(xhr: XMLHttpRequest, meta: XhrMeta) {
    if (meta.done) return;
    clearXhrTimer(meta);
    meta.localController = undefined;
    meta.done = true;
    meta.usingProxy = false;
    if (meta.proxyState) meta.proxyState.status = 0;
    transitionState(xhr, meta, 4);
    fireXhrEvent(xhr, 'error');
    fireXhrEvent(xhr, 'loadend');
  }

  function startXhrTimeoutTimer(xhr: XMLHttpRequest, meta: XhrMeta) {
    clearXhrTimer(meta);
    const timeoutMs = Number(xhr.timeout) || 0;
    if (timeoutMs <= 0) return;
    meta.timeoutTimer = setTimeout(() => {
      if (meta.done || !meta.usingProxy) return;
      meta.done = true;
      clearXhrTimer(meta);
      meta.localController?.abort();
      meta.localController = undefined;
      if (meta.proxyCallId) {
        postToExt({ ns: MSG_NS, dir: 'page-to-ext', type: 'abort', id: meta.proxyCallId });
      }
      transitionState(xhr, meta, 4);
      if (meta.proxyState) meta.proxyState.status = 0;
      meta.usingProxy = false;
      fireXhrEvent(xhr, 'timeout');
      fireXhrEvent(xhr, 'loadend', true);
    }, timeoutMs);
  }

  function defineProxyXhrProps(xhr: XMLHttpRequest, meta: XhrMeta) {
    meta.ownsProps = true;
    const safeDefine = (prop: string, getter: () => unknown) => {
      try {
        Object.defineProperty(xhr, prop, { configurable: true, get: getter });
      } catch {
        // ignore
      }
    };
    safeDefine('readyState', () => meta.proxyState?.readyState ?? 0);
    safeDefine('status', () => (meta.proxyState?.readyState && meta.proxyState.readyState >= 2 ? meta.proxyState.status : 0));
    safeDefine('statusText', () => (meta.proxyState && meta.proxyState.readyState >= 2 ? meta.proxyState.statusText : ''));
    safeDefine('response', () => (meta.proxyState?.readyState === 4 ? meta.proxyState.response : ''));
    safeDefine('responseText', () => {
      const rs = meta.proxyState?.readyState ?? 0;
      return rs >= 3 ? meta.proxyState?.responseText ?? '' : '';
    });
    safeDefine('responseURL', () => meta.url);

    const inst = xhr as unknown as Record<string, unknown>;
    inst.getAllResponseHeaders = function () {
      if (!meta.proxyState || meta.proxyState.readyState < 2) return '';
      return meta.proxyState.headers.map(([k, v]) => `${k}: ${v}`).join('\r\n');
    };
    inst.getResponseHeader = function (name: string) {
      if (!meta.proxyState || meta.proxyState.readyState < 2) return null;
      const lower = name.toLowerCase();
      const found = meta.proxyState.headers.find(([k]) => k.toLowerCase() === lower);
      return found ? found[1] : null;
    };
  }

  function clearProxyXhrProps(xhr: XMLHttpRequest, meta?: XhrMeta) {
    if (meta) {
      clearXhrTimer(meta);
      meta.usingProxy = false;
      meta.proxyState = undefined;
      meta.ownsProps = false;
    }
    for (const p of [
      'readyState',
      'status',
      'statusText',
      'response',
      'responseText',
      'responseURL',
      'getAllResponseHeaders',
      'getResponseHeader',
    ]) {
      try {
        delete (xhr as unknown as Record<string, unknown>)[p];
      } catch {
        // ignore
      }
    }
  }

  function decodeXhrBody(
    xhr: XMLHttpRequest,
    bytes: Uint8Array,
    contentType?: string,
  ): { response: unknown; responseText: string } {
    const rt = (xhr.responseType || '').toLowerCase();
    if (rt === '' || rt === 'text') {
      const text = new TextDecoder('utf-8').decode(bytes);
      return { response: text, responseText: text };
    }
    if (rt === 'json') {
      const text = new TextDecoder('utf-8').decode(bytes);
      try {
        return { response: JSON.parse(text), responseText: '' };
      } catch {
        return { response: null, responseText: '' };
      }
    }
    if (rt === 'arraybuffer') {
      return { response: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), responseText: '' };
    }
    if (rt === 'blob') {
      const arrBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      return { response: new Blob([arrBuf], { type: contentType || '' }), responseText: '' };
    }
    const text = new TextDecoder('utf-8').decode(bytes);
    return { response: text, responseText: text };
  }

  function mergeXhrHeaders(raw: Array<[string, string]>, body: unknown): Array<[string, string]> {
    const map = new Map<string, string>();
    for (const [k, v] of raw) {
      const lower = k.toLowerCase();
      if (map.has(lower)) map.set(lower, `${map.get(lower)}, ${v}`);
      else map.set(lower, v);
    }
    if (typeof body === 'string' && !map.has('content-type')) {
      map.set('content-type', 'text/plain;charset=UTF-8');
    }
    return Array.from(map.entries());
  }

  function fallbackToNativeXhr(xhr: XMLHttpRequest, meta: XhrMeta) {
    const savedBody = meta.originalBody;
    const savedHeaders = [...meta.headers];
    clearProxyXhrProps(xhr, meta);
    try {
      nativeOpen.call(xhr, meta.method, meta.url, true);
      for (const [k, v] of savedHeaders) {
        try {
          nativeSetRequestHeader.call(xhr, k, v);
        } catch {
          // 禁改头由原生忽略
        }
      }
      nativeSend.call(xhr, (savedBody ?? null) as XMLHttpRequestBodyInit | null);
    } catch {
      // 原生 XHR 自身会触发错误回调
    }
  }

  /** 从已序列化的请求字节生成匹配用文本：FormData 序列化为 multipart 时额外把普通字段展开成表单键值对 */
  function buildBodyMatchText(rawBody: unknown, reqBody: Uint8Array | undefined): string {
    if (rawBody instanceof FormData && reqBody && reqBody.byteLength > 0) {
      const sp = new URLSearchParams();
      rawBody.forEach((v, k) => {
        sp.append(k, typeof v === 'string' ? v : `[file:${v.name}]`);
      });
      return sp.toString();
    }
    if (!reqBody || reqBody.byteLength === 0) return '';
    return new TextDecoder('utf-8', { fatal: false }).decode(reqBody);
  }

  function runLocalDirectXhr(xhr: XMLHttpRequest, meta: XhrMeta, reqHeaders: Array<[string, string]>, reqBody: Uint8Array | undefined) {
    meta.localController = new AbortController();
    const controller = meta.localController;
    const startedAt = Date.now();

    startXhrTimeoutTimer(xhr, meta);

    (async () => {
      try {
        const bodyInit: BodyInit | undefined =
          reqBody && reqBody.byteLength > 0
            ? (reqBody.buffer.slice(reqBody.byteOffset, reqBody.byteOffset + reqBody.byteLength) as ArrayBuffer)
            : undefined;

        // credentials 严格对齐原生 XHR：withCredentials=true -> include，否则 same-origin
        const rawRes = await nativeFetch(meta.url, {
          method: meta.method,
          headers: reqHeaders,
          body: bodyInit,
          credentials: xhr.withCredentials ? 'include' : 'same-origin',
          redirect: 'follow',
          signal: controller.signal,
        });
        const ab = await rawRes.arrayBuffer();
        const origSnap: ResponseSnapshot = {
          status: rawRes.status,
          statusText: rawRes.statusText,
          headers: filterResponseHeaders(rawRes.headers),
          body: new Uint8Array(ab),
        };

        if (meta.done || !meta.usingProxy) return;

        const bodyText = buildBodyMatchText(meta.originalBody, reqBody);
        const rw = applyResponseRewrite(origSnap, responseRules, meta.method, meta.url, undefined, {
          headers: reqHeaders,
          bodyText,
        });
        const origCt = origSnap.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1];
        const finalCt = rw.response.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1];
        const finalStatus = rw.response.status;

        deliverXhrSnapshot(xhr, meta, rw.response);

        reportLocalLog({
          method: meta.method,
          url: meta.url,
          pageUrl: window.location.href,
          handled: true,
          ok: finalStatus >= 200 && finalStatus < 300,
          status: finalStatus,
          statusText: rw.response.statusText,
          elapsedMs: Date.now() - startedAt,
          reqHeaders,
          reqBodyPreview: bodyText ? previewBodyText(new TextEncoder().encode(bodyText)) : undefined,
          resHeaders: rw.response.headers,
          resBodyPreview: previewBodyText(rw.response.body, finalCt),
          reqBytes: reqBody?.byteLength ?? 0,
          resBytes: rw.response.body.byteLength,
          channel: 'direct',
          modified: rw.modified,
          rewriteRules: rw.appliedRules.length ? rw.appliedRules.map((r) => r.name) : undefined,
          rewriteWarnings: rw.warnings.length ? rw.warnings : undefined,
          originalStatus: rw.modified ? origSnap.status : undefined,
          originalStatusText: rw.modified ? origSnap.statusText : undefined,
          originalResHeaders: rw.modified ? origSnap.headers : undefined,
          originalResBodyPreview: rw.modified ? previewBodyText(origSnap.body, origCt) : undefined,
        });
      } catch (err) {
        if (meta.done) return;
        const aborted = controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError');
        if (aborted) {
          deliverXhrError(xhr, meta);
        } else {
          // 本地直连网络失败 / CORS 拦截：与原生 XHR 行为一致抛 error 事件（status 0）
          deliverXhrError(xhr, meta);
        }
      }
    })();
  }

  NativeXHR.prototype.open = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    let absoluteUrl = '';
    try {
      absoluteUrl = new URL(String(url), window.location.href).href;
    } catch {
      absoluteUrl = String(url);
    }

    clearProxyXhrProps(this, xhrMetaMap.get(this));

    const meta: XhrMeta = {
      method: String(method).toUpperCase(),
      url: absoluteUrl,
      headers: [],
      originalBody: undefined,
      usingProxy: false,
      ownsProps: false,
      done: false,
    };
    xhrMetaMap.set(this, meta);

    try {
      if (async === undefined || async === true) {
        if (username != null) nativeOpen.call(this, method, url, true, username, password ?? undefined);
        else nativeOpen.call(this, method, url, true);
      } else {
        if (username != null) nativeOpen.call(this, method, url, false, username, password ?? undefined);
        else nativeOpen.call(this, method, url, false);
      }
    } catch {
      // 非法参数交由原生抛错
    }
  };

  NativeXHR.prototype.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    const meta = xhrMetaMap.get(this);
    if (meta) {
      meta.headers.push([name, String(value)]);
    }
    try {
      nativeSetRequestHeader.call(this, name, value);
    } catch {
      // ignore
    }
  };

  NativeXHR.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const meta = xhrMetaMap.get(this);
    if (!meta) {
      nativeSend.call(this, body ?? null);
      return;
    }

    const proxyCandidate = isCandidate(meta.url);
    const rewriteCandidate = hasRewriteRules(meta.method, meta.url);

    // 既不命中代发也不命中改写：完全原生（保留原生上传进度等一切特性）
    if (!proxyCandidate && !rewriteCandidate) {
      nativeSend.call(this, body ?? null);
      return;
    }

    meta.originalBody = body ?? null;

    if (!proxyCandidate) {
      // 粗筛命中改写规则：先异步序列化 body 做 Payload 参数精筛；
      // 若参数条件不满足则完全回退原生 XHR（nativeSend），不经过 fetch 包装。
      const xhr = this;
      (async () => {
        let bytes: Uint8Array | undefined;
        let reqHeaders: Array<[string, string]> = [];
        try {
          const merged = mergeXhrHeaders(meta.headers, body ?? undefined);
          const ser = await serializeBody(body, meta.method, merged);
          bytes = ser.bytes;
          const headerMap = new Map<string, string>();
          for (const [k, v] of merged) headerMap.set(k.toLowerCase(), v);
          for (const [k, v] of ser.extraHeaders) headerMap.set(k.toLowerCase(), v);
          reqHeaders = buildFetchHeaders(Array.from(headerMap.entries()));
        } catch {
          // 序列化异常时不拦截，按原生请求处理
          nativeSend.call(xhr, body ?? null);
          return;
        }

        const bodyText = buildBodyMatchText(body ?? null, bytes);
        if (findMatchingResponseRules(responseRules, meta.method, meta.url, { bodyText }).length === 0) {
          nativeSend.call(xhr, body ?? null);
          return;
        }

        initProxyModeState(xhr, meta);
        if (meta.done || !meta.usingProxy) return;
        runLocalDirectXhr(xhr, meta, reqHeaders, bytes);
      })().catch(() => {
        nativeSend.call(xhr, body ?? null);
      });
      return;
    }

    // 后台代发模式（附带改写能力由后台执行；若后台未接管且命中本地改写则转本地直连）
    initProxyModeState(this, meta);
    meta.proxyCallId = newId();

    const xhr = this;
    const callId = meta.proxyCallId;
    startXhrTimeoutTimer(xhr, meta);

    (async () => {
      let payload: ProxyRequestPayload;
      try {
        const mergedHeaders = mergeXhrHeaders(meta.headers, body ?? undefined);
        const { bytes, extraHeaders } = await serializeBody(body, meta.method, mergedHeaders);
        const headerMap = new Map<string, string>();
        for (const [k, v] of mergedHeaders) headerMap.set(k.toLowerCase(), v);
        for (const [k, v] of extraHeaders) headerMap.set(k.toLowerCase(), v);

        payload = {
          url: meta.url,
          method: meta.method,
          headers: Array.from(headerMap.entries()),
          body:
            bytes && bytes.byteLength > 0
              ? { kind: 'bytes', base64: bytesToBase64(bytes), byteLength: bytes.byteLength }
              : { kind: 'none' },
          credentials: xhr.withCredentials ? 'include' : 'omit',
          pageOrigin: window.location.origin,
          pageUrl: window.location.href,
        };
      } catch {
        if (meta.done) return;
        fallbackToNativeXhr(xhr, meta);
        return;
      }

      const res = await sendProxyRequest(payload, undefined, callId);
      if (meta.done || meta.usingProxy === false) return; // 已被 abort 或 timeout 终止

      clearXhrTimer(meta);

      if (!res.handled) {
        if (rewriteCandidate) {
          // 后台未接管（例如无代发权限），转本地直连改写尝试（先按 Payload 参数精筛，不满足则回退原生 XHR）
          (async () => {
            const merged = mergeXhrHeaders(meta.headers, body ?? undefined);
            const { bytes, extraHeaders } = await serializeBody(body, meta.method, merged);
            const hm = new Map<string, string>();
            for (const [k, v] of merged) hm.set(k.toLowerCase(), v);
            for (const [k, v] of extraHeaders) hm.set(k.toLowerCase(), v);
            const bodyText = buildBodyMatchText(body ?? null, bytes);
            if (findMatchingResponseRules(responseRules, meta.method, meta.url, { bodyText }).length === 0) {
              fallbackToNativeXhr(xhr, meta);
              return;
            }
            runLocalDirectXhr(xhr, meta, buildFetchHeaders(Array.from(hm.entries())), bytes);
          })().catch(() => {
            if (!meta.done) fallbackToNativeXhr(xhr, meta);
          });
          return;
        }
        fallbackToNativeXhr(xhr, meta);
        return;
      }

      if (res.reason === 'aborted') {
        meta.usingProxy = false;
        meta.done = true;
        return;
      }

      if (res.status === undefined && res.error) {
        deliverXhrError(xhr, meta);
        return;
      }

      const bytes = res.body?.kind === 'bytes' ? base64ToBytes(res.body.base64) : new Uint8Array(0);
      deliverXhrSnapshot(xhr, meta, {
        status: res.status ?? 200,
        statusText: res.statusText ?? '',
        headers: res.headers ?? [],
        body: bytes,
      });
    })();
  };

  NativeXHR.prototype.abort = function (this: XMLHttpRequest) {
    const meta = xhrMetaMap.get(this);
    if (meta && meta.usingProxy && !meta.done) {
      meta.done = true;
      meta.usingProxy = false;
      clearXhrTimer(meta);
      meta.localController?.abort();
      meta.localController = undefined;
      if (meta.proxyCallId) {
        postToExt({ ns: MSG_NS, dir: 'page-to-ext', type: 'abort', id: meta.proxyCallId });
      }
      if (meta.proxyState) {
        meta.proxyState.readyState = 4;
        meta.proxyState.status = 0;
        meta.proxyState.response = '';
        meta.proxyState.responseText = '';
      }
      fireXhrEvent(this, 'readystatechange');
      fireXhrEvent(this, 'abort');
      fireXhrEvent(this, 'loadend');
      if (meta.proxyState) meta.proxyState.readyState = 0;
      return;
    }
    nativeAbort.call(this);
  };
}
