/**
 * Chrome host 权限 match pattern 覆盖判断（纯函数，可单测）
 * 规则：
 * - Chrome match pattern 未显式指定端口时匹配该主机的所有端口
 * - 显式指定了非默认端口时只匹配该端口
 */

interface ParsedPattern {
  scheme: string; // 'http' | 'https' | '*'
  host: string; // 不含端口
  port: string | null; // 显式端口，null 表示任意端口
  allUrls: boolean;
}

function parsePattern(pattern: string): ParsedPattern | null {
  const p = pattern.trim();
  if (p === '<all_urls>' || p === '*://*/*' || p === '*://*') {
    return { scheme: '*', host: '*', port: null, allUrls: true };
  }
  const m = /^(\*|https?):\/\/([^/]+)(\/.*)?$/.exec(p);
  if (!m) return null;
  const scheme = m[1]!;
  const hostPort = m[2]!;
  // IPv6 [::1]:8080 或 [::1]
  let host = hostPort;
  let port: string | null = null;
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close === -1) return null;
    host = hostPort.slice(1, close);
    const rest = hostPort.slice(close + 1);
    if (rest.startsWith(':')) port = rest.slice(1);
  } else {
    const colon = hostPort.lastIndexOf(':');
    if (colon !== -1) {
      host = hostPort.slice(0, colon);
      port = hostPort.slice(colon + 1);
    }
  }
  return { scheme, host: host.toLowerCase(), port, allUrls: false };
}

function hostMatches(patHost: string, targetHost: string): boolean {
  if (patHost === '*') return true;
  if (patHost.startsWith('*.')) {
    const base = patHost.slice(2);
    return targetHost === base || targetHost.endsWith(`.${base}`);
  }
  return patHost === targetHost;
}

export function effectivePort(protocol: string, explicitPort: string): string {
  if (explicitPort) return explicitPort;
  return protocol === 'https:' ? '443' : '80';
}

export function isOriginCoveredByPattern(targetOrigin: string, pattern: string): boolean {
  let u: URL;
  try {
    u = new URL(targetOrigin);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const pat = parsePattern(pattern);
  if (!pat) return false;
  if (pat.scheme !== '*' && pat.scheme !== u.protocol.slice(0, -1)) return false;
  if (!pat.allUrls && !hostMatches(pat.host, u.hostname.toLowerCase())) return false;

  const targetPort = u.port || effectivePort(u.protocol, '');
  if (pat.port !== null) {
    if (pat.port !== targetPort) return false;
  }
  return true;
}

export function isOriginCovered(targetOrigin: string, patterns: string[]): boolean {
  return patterns.some((p) => isOriginCoveredByPattern(targetOrigin, p));
}

/** 是否已授予「网页注入权限」（http 和 https 网页都能注入拦截脚本） */
export function hasFullInjectGrant(patterns: string[]): boolean {
  const httpOk = isHttpSchemeFullyCovered(patterns, 'http');
  const httpsOk = isHttpSchemeFullyCovered(patterns, 'https');
  return httpOk && httpsOk;
}

function isHttpSchemeFullyCovered(patterns: string[], scheme: 'http' | 'https'): boolean {
  return patterns.some((p) => {
    const pat = parsePattern(p);
    if (!pat) return false;
    return (pat.allUrls || (pat.scheme === '*' || pat.scheme === scheme) && pat.host === '*') && pat.port === null;
  });
}
