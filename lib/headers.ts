/**
 * fetch 规范中的禁改请求头（forbidden request headers）以及会导致后台 fetch 报错/异常的内部头。
 * 注意：Cookie 与 Origin 在后台 fetch 中由浏览器/DNR 接管，不应由 JS 手动设置。
 */
export const FORBIDDEN_REQUEST_HEADERS = new Set([
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'connection',
  'content-length',
  'cookie',
  'cookie2',
  'date',
  'dnt',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'via',
]);

export function isForbiddenRequestHeader(name: string): boolean {
  const n = name.toLowerCase().trim();
  if (FORBIDDEN_REQUEST_HEADERS.has(n)) return true;
  // Proxy-* 与 Sec-* 也是禁改头
  if (n.startsWith('proxy-') || n.startsWith('sec-')) return true;
  return false;
}

/**
 * 清洗页面传来的请求头，应用规则的 removeHeaders / addHeaders，返回适合后台 fetch 的 HeadersInit
 */
export function buildFetchHeaders(
  inputHeaders: Array<[string, string]>,
  removeHeaders: string[] = [],
  addHeaders: Record<string, string> = {},
): Array<[string, string]> {
  const removeSet = new Set(removeHeaders.map((h) => h.toLowerCase().trim()).filter(Boolean));
  const result = new Map<string, string>();

  for (const [name, value] of inputHeaders) {
    const lower = name.toLowerCase().trim();
    if (!lower || removeSet.has(lower) || isForbiddenRequestHeader(lower)) continue;
    // 同源 headers 中同名合并按逗号拼接（与 Headers 行为一致）
    if (result.has(lower)) {
      result.set(lower, `${result.get(lower)}, ${value}`);
    } else {
      result.set(lower, value);
    }
  }

  for (const [name, value] of Object.entries(addHeaders)) {
    const lower = name.toLowerCase().trim();
    if (!lower || removeSet.has(lower) || isForbiddenRequestHeader(lower)) continue;
    if (value === '') continue;
    result.set(lower, value);
  }

  return Array.from(result.entries());
}

/**
 * 过滤响应头：去掉浏览器内部 hop-by-hop 头，保留业务可读头
 */
export function filterResponseHeaders(raw: Headers): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  raw.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie' || lower === 'content-encoding' || lower === 'content-length' || lower === 'transfer-encoding') {
      // set-cookie 在扩展 fetch 不可读；content-encoding/content-length 解码后原值已不准确
      return;
    }
    out.push([key, value]);
  });
  return out;
}
