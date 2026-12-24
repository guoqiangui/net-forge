import { describe, expect, it } from 'vitest';
import {
  createDefaultRule,
  computeOriginHeader,
  findMatchingRule,
  matchRule,
  matchUrlPattern,
  normalizeTargetOrigin,
  urlToOriginPattern,
} from '../lib/rules';
import { isOriginCoveredByPattern, hasFullInjectGrant } from '../lib/permissions-core';

describe('urlToOriginPattern', () => {
  it('普通域名去掉端口或保留显式端口并加 /*', () => {
    expect(urlToOriginPattern('https://api.example.com/users?id=1')).toBe('https://api.example.com/*');
    expect(urlToOriginPattern('http://api.localhost:8787/v1')).toBe('http://api.localhost:8787/*');
    expect(urlToOriginPattern('http://localhost:3000')).toBe('http://localhost:3000/*');
    expect(urlToOriginPattern('http://localhost')).toBe('http://localhost/*');
  });

  it('非法 URL 或非 http(s) 返回 null', () => {
    expect(urlToOriginPattern('not a url')).toBeNull();
    expect(urlToOriginPattern('chrome://extensions')).toBeNull();
    expect(urlToOriginPattern('ws://localhost:8080')).toBeNull();
  });
});

describe('normalizeTargetOrigin', () => {
  it('自动补协议并提取 host', () => {
    expect(normalizeTargetOrigin('api.localhost:8787/api/')).toBe('http://api.localhost:8787');
    expect(normalizeTargetOrigin('https://api.example.com/v1/users')).toBe('https://api.example.com');
  });
  it('非法输入返回 null', () => {
    expect(normalizeTargetOrigin('')).toBeNull();
  });
});

describe('matchUrlPattern', () => {
  it('不含 * 时按子串匹配且不区分大小写', () => {
    expect(matchUrlPattern('api.example.com/users', 'https://api.example.com/users/1')).toBe(true);
    expect(matchUrlPattern('API/JSON', 'http://localhost/api/json')).toBe(true);
    expect(matchUrlPattern('/user/1', 'http://x.test/user/2')).toBe(false);
  });
  it('含 * 时按通配分段匹配', () => {
    expect(matchUrlPattern('http://api.localhost:8787/*', 'http://api.localhost:8787/a/b')).toBe(true);
    expect(matchUrlPattern('https://*.example.com/api/*', 'https://a.b.example.com/api/123')).toBe(true);
    expect(matchUrlPattern('https://*.example.com/api/*', 'https://other.com/api/123')).toBe(false);
    expect(matchUrlPattern('*.json', 'https://cdn.test/data.json?x=1')).toBe(false); // 尾部非 *
    expect(matchUrlPattern('*/api/*.json*', 'https://cdn.test/api/data.json?x=1')).toBe(true);
  });
});

describe('规则匹配优先级与方法过滤', () => {
  const r1 = createDefaultRule({ id: 'r1', urlPattern: 'example.com/special', methods: ['POST'] });
  const r2 = createDefaultRule({ id: 'r2', urlPattern: 'example.com', methods: [] });
  const r3 = createDefaultRule({ id: 'r3', urlPattern: 'disabled.com', enabled: false });

  it('按数组顺序优先匹配第一条命中的规则', () => {
    expect(findMatchingRule([r1, r2], 'POST', 'https://example.com/special/1')?.id).toBe('r1');
    expect(findMatchingRule([r1, r2], 'GET', 'https://example.com/special/1')?.id).toBe('r2');
  });

  it('方法过滤大小写不敏感，禁用规则不匹配', () => {
    expect(matchRule(r1, 'post', 'https://example.com/special')).toBe(true);
    expect(matchRule(r1, 'GET', 'https://example.com/special')).toBe(false);
    expect(matchRule(r3, 'GET', 'https://disabled.com/')).toBe(false);
  });
});

describe('computeOriginHeader', () => {
  it('不同策略返回对应 Origin', () => {
    expect(computeOriginHeader('target', undefined, 'http://api.local:8787/x', 'http://web.local:3000')).toBe('http://api.local:8787');
    expect(computeOriginHeader('page', undefined, 'http://api.local:8787/x', 'http://web.local:3000')).toBe('http://web.local:3000');
    expect(computeOriginHeader('none', undefined, 'http://api.local:8787/x', 'http://web.local:3000')).toBeNull();
    expect(computeOriginHeader('custom', ' https://foo.com ', 'http://api.local:8787/x', 'http://web.local:3000')).toBe('https://foo.com');
  });
});

describe('Chrome match pattern 权限覆盖', () => {
  it('无端口 pattern 匹配任意端口，显式端口只匹配对应端口', () => {
    expect(isOriginCoveredByPattern('http://localhost:8787', 'http://localhost/*')).toBe(true);
    expect(isOriginCoveredByPattern('http://localhost:3000', 'http://localhost/*')).toBe(true);
    expect(isOriginCoveredByPattern('http://localhost:8787', 'http://localhost:8787/*')).toBe(true);
    expect(isOriginCoveredByPattern('http://localhost:3000', 'http://localhost:8787/*')).toBe(false);
    expect(isOriginCoveredByPattern('https://api.example.com', 'https://api.example.com/*')).toBe(true);
    expect(isOriginCoveredByPattern('http://api.example.com', 'https://api.example.com/*')).toBe(false);
    expect(isOriginCoveredByPattern('https://sub.example.com', 'https://*.example.com/*')).toBe(true);
    expect(isOriginCoveredByPattern('https://example.com', 'https://*.example.com/*')).toBe(true);
  });

  it('hasFullInjectGrant 只在 http/https 全网通配均授权时为 true', () => {
    expect(hasFullInjectGrant(['http://*/*', 'https://*/*'])).toBe(true);
    expect(hasFullInjectGrant(['http://*/*'])).toBe(false);
    expect(hasFullInjectGrant(['<all_urls>'])).toBe(true);
    expect(hasFullInjectGrant(['http://localhost/*'])).toBe(false);
  });
});
