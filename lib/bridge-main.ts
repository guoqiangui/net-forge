import { MSG_NS, type ProxyRequestPayload, type ProxyResponsePayload, type WindowEnvelope } from './types';
import { base64ToBytes, bytesToBase64 } from './codec';
import { getUrlOrigin } from './rules';

const HOOK_FLAG = '__NET_FORGE_HOOK_INSTALLED__';
const ACK_TIMEOUT_MS = 2000;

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

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data as WindowEnvelope | null;
    if (!data || data.ns !== MSG_NS || data.dir !== 'ext-to-page') return;

    if (data.type === 'target-origins') {
      coarseOrigins = new Set(data.origins);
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

  function buildResponse(res: ProxyResponsePayload): Response {
    const bytes = res.body?.kind === 'bytes' ? base64ToBytes(res.body.base64) : undefined;
    const status = res.status ?? 200;
    const nullBodyStatuses = new Set([101, 204, 205, 304]);
    const bodyInit: BodyInit | null =
      nullBodyStatuses.has(status) || !bytes
        ? null
        : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    return new Response(bodyInit, {
      status,
      statusText: res.statusText ?? '',
      headers: res.headers ?? [],
    });
  }

  // =========================================================================
  // 1. Hook fetch
  // =========================================================================
  window.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    let rawUrl = '';
    try {
      if (typeof input === 'string') rawUrl = input;
      else if (input instanceof URL) rawUrl = input.href;
      else rawUrl = input.url;
      const absoluteUrl = new URL(rawUrl, window.location.href).href;
      if (!isCandidate(absoluteUrl)) {
        return nativeFetch(input, init);
      }
      rawUrl = absoluteUrl;
    } catch {
      return nativeFetch(input, init);
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();

    const headerMap = new Map<string, string>();
    if (input instanceof Request) {
      input.headers.forEach((v, k) => headerMap.set(k.toLowerCase(), v));
    }
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => headerMap.set(k.toLowerCase(), v));
    }

    let bodySource: unknown = init?.body;
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    try {
      if (bodySource === undefined && input instanceof Request && method !== 'GET' && method !== 'HEAD') {
        bodySource = await input.clone().arrayBuffer();
      }
      const { bytes, extraHeaders } = await serializeBody(bodySource, method, Array.from(headerMap.entries()));
      for (const [k, v] of extraHeaders) {
        headerMap.set(k.toLowerCase(), v);
      }

      const payload: ProxyRequestPayload = {
        url: rawUrl,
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

      const res = await sendProxyRequest(payload, signal ?? undefined);
      if (signal?.aborted || res.reason === 'aborted') {
        throw new DOMException('The user aborted a request.', 'AbortError');
      }
      if (!res.handled) {
        return nativeFetch(input, init);
      }
      if (res.status === undefined && res.error) {
        throw new TypeError(res.error || 'Failed to fetch');
      }
      return buildResponse(res);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      if (err instanceof TypeError && err.message === 'Failed to fetch') throw err;
      return nativeFetch(input, init);
    }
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

  function clearXhrTimer(meta: XhrMeta) {
    if (meta.timeoutTimer !== undefined) {
      clearTimeout(meta.timeoutTimer);
      meta.timeoutTimer = undefined;
    }
  }

  function transitionState(xhr: XMLHttpRequest, meta: XhrMeta, next: number) {
    if (!meta.proxyState) return;
    meta.proxyState.readyState = next;
    // 每次状态迁移严格只派发一次 readystatechange（dispatchEvent 同时会调用 xhr.onreadystatechange 属性回调）
    fireXhrEvent(xhr, 'readystatechange');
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

    // 清理上一次请求残留的实例属性覆盖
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
    if (!meta || !isCandidate(meta.url)) {
      nativeSend.call(this, body ?? null);
      return;
    }
    meta.originalBody = body ?? null;
    meta.usingProxy = true;
    meta.done = false;
    meta.proxyCallId = newId();
    meta.proxyState = {
      readyState: 1,
      status: 0,
      statusText: '',
      response: '',
      responseText: '',
      headers: [],
    };
    defineProxyXhrProps(this, meta);

    const xhr = this;
    const callId = meta.proxyCallId;
    const timeoutMs = Number(this.timeout) || 0;

    if (timeoutMs > 0) {
      meta.timeoutTimer = setTimeout(() => {
        if (meta.done || !meta.usingProxy) return;
        meta.done = true;
        clearXhrTimer(meta);
        postToExt({ ns: MSG_NS, dir: 'page-to-ext', type: 'abort', id: callId });
        transitionState(xhr, meta, 4);
        // 超时后按规范将 status 置 0
        if (meta.proxyState) meta.proxyState.status = 0;
        fireXhrEvent(xhr, 'timeout');
        fireXhrEvent(xhr, 'loadend', true);
      }, timeoutMs);
    }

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
        fallbackToNativeXhr(xhr, meta);
        return;
      }

      if (res.reason === 'aborted') {
        meta.usingProxy = false;
        meta.done = true;
        return;
      }

      if (res.status === undefined && res.error) {
        meta.usingProxy = false;
        meta.done = true;
        transitionState(xhr, meta, 4);
        fireXhrEvent(xhr, 'error');
        fireXhrEvent(xhr, 'loadend');
        return;
      }

      const bytes = res.body?.kind === 'bytes' ? base64ToBytes(res.body.base64) : new Uint8Array(0);
      const headers = res.headers ?? [];
      const ct = headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1];
      const status = res.status ?? 200;

      if (meta.proxyState) {
        meta.proxyState.status = status;
        meta.proxyState.statusText = res.statusText ?? '';
        meta.proxyState.headers = headers;
      }
      transitionState(xhr, meta, 2);

      transitionState(xhr, meta, 3);
      try {
        xhr.dispatchEvent(new ProgressEvent('progress', { lengthComputable: true, loaded: bytes.byteLength, total: bytes.byteLength }));
      } catch {
        fireXhrEvent(xhr, 'progress', true);
      }

      const decoded = decodeXhrBody(xhr, bytes, ct);
      if (meta.proxyState) {
        meta.proxyState.response = decoded.response;
        meta.proxyState.responseText = decoded.responseText;
      }
      meta.done = true;
      meta.usingProxy = false;

      // 关键：必须先进入 readyState = 4 并触发一次 readystatechange，老版 axios 依赖 readyState === 4 完成 Promise
      transitionState(xhr, meta, 4);
      try {
        xhr.dispatchEvent(new ProgressEvent('load', { lengthComputable: true, loaded: bytes.byteLength, total: bytes.byteLength }));
      } catch {
        fireXhrEvent(xhr, 'load', true);
      }
      fireXhrEvent(xhr, 'loadend');
    })();
  };

  NativeXHR.prototype.abort = function (this: XMLHttpRequest) {
    const meta = xhrMetaMap.get(this);
    if (meta && meta.usingProxy && !meta.done) {
      meta.done = true;
      meta.usingProxy = false;
      clearXhrTimer(meta);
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
