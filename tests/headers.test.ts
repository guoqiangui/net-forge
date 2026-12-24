import { describe, expect, it } from 'vitest';
import { buildFetchHeaders, isForbiddenRequestHeader } from '../lib/headers';

describe('buildFetchHeaders', () => {
  it('过滤禁改请求头（Cookie/Host/Origin/Content-Length/Referer/Sec-* 等）', () => {
    expect(isForbiddenRequestHeader('Cookie')).toBe(true);
    expect(isForbiddenRequestHeader('host')).toBe(true);
    expect(isForbiddenRequestHeader('Origin')).toBe(true);
    expect(isForbiddenRequestHeader('sec-ch-ua')).toBe(true);

    const out = buildFetchHeaders([
      ['Content-Type', 'application/json'],
      ['Cookie', 'sid=123'],
      ['Origin', 'http://evil.com'],
      ['Host', 'example.com'],
      ['Sec-Fetch-Site', 'cross-site'],
      ['Authorization', 'Bearer token'],
      ['X-Custom', '1'],
      ['x-custom', '2'],
    ]);
    const map = Object.fromEntries(out);
    expect(map['content-type']).toBe('application/json');
    expect(map['authorization']).toBe('Bearer token');
    expect(map['x-custom']).toBe('1, 2');
    expect('cookie' in map).toBe(false);
    expect('origin' in map).toBe(false);
    expect('host' in map).toBe(false);
  });

  it('应用规则的 removeHeaders 与 addHeaders', () => {
    const out = buildFetchHeaders(
      [
        ['X-Keep', 'yes'],
        ['X-Remove', 'bye'],
        ['Authorization', 'old'],
      ],
      ['x-remove'],
      { Authorization: 'new-token', 'X-Added': 'added' },
    );
    const map = Object.fromEntries(out);
    expect(map['x-keep']).toBe('yes');
    expect('x-remove' in map).toBe(false);
    expect(map.authorization).toBe('new-token');
    expect(map['x-added']).toBe('added');
  });

  it('禁改头不能通过 addHeaders 绕过', () => {
    const out = buildFetchHeaders([], [], { Cookie: 'evil=1', Origin: 'http://spoof', 'X-Token': 'ok' });
    const map = Object.fromEntries(out);
    expect('cookie' in map).toBe(false);
    expect('origin' in map).toBe(false);
    expect(map['x-token']).toBe('ok');
  });
});
