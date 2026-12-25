import { describe, expect, it } from 'vitest';
import {
  applyResponseRewrite,
  createDefaultResponseRule,
  parseJsonPath,
  renderTemplate,
  summarizeAction,
  validateResponseRule,
  type ResponseSnapshot,
} from '../lib/response-rewriter';
import type { ResponseRule, RewriteAction } from '../lib/types';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function snap(overrides: Partial<ResponseSnapshot> = {}): ResponseSnapshot {
  return {
    status: 401,
    statusText: 'Unauthorized',
    headers: [
      ['content-type', 'application/json'],
      ['content-length', '44'],
      ['x-origin-header', 'keep-me'],
    ],
    body: enc('{"code":40101,"msg":"expired","data":{"role":"guest"}}'),
    ...overrides,
  };
}

function rule(actions: RewriteAction[], partial: Partial<ResponseRule> = {}): ResponseRule {
  return createDefaultResponseRule({
    id: partial.id ?? 'r1',
    name: partial.name ?? 'test-rule',
    urlPattern: '/api/',
    enabled: true,
    actions,
    ...partial,
  });
}

describe('response-rewriter 规则匹配与优先级', () => {
  it('未命中规则时 modified=false 且不改动原快照', () => {
    const s = snap();
    const res = applyResponseRewrite(s, [rule([], { urlPattern: '/other' })], 'GET', 'https://a.com/api/x');
    expect(res.modified).toBe(false);
    expect(res.response).toBe(s);
  });

  it('enabled=false 与 methods 过滤生效，通配与子串匹配支持', () => {
    const r = rule([{ type: 'setStatus', status: 200 }], { methods: ['POST'], urlPattern: 'https://api.example.com/*/user' });
    expect(applyResponseRewrite(snap(), [r], 'GET', 'https://api.example.com/v1/user').modified).toBe(false);
    expect(applyResponseRewrite(snap(), [r], 'POST', 'https://api.example.com/v1/user').modified).toBe(true);
  });

  it('多规则按顺序串行执行，且 onlyWhenStatus 基于当前状态判断', () => {
    const r1 = rule([{ type: 'setStatus', status: 200 }], { id: '1', name: 'first' });
    const r2 = rule(
      [{ type: 'jsonPath', op: 'set', path: 'data.role', valueType: 'string', value: 'admin' }],
      { id: '2', name: 'second', onlyWhenStatus: 200 },
    );
    const r3 = rule([{ type: 'setStatus', status: 500 }], { id: '3', name: 'third', onlyWhenStatus: 401 });

    const res = applyResponseRewrite(snap(), [r1, r2, r3], 'GET', 'https://a.com/api/user');
    expect(res.response.status).toBe(200);
    expect(JSON.parse(dec(res.response.body)).data.role).toBe('admin');
    expect(res.appliedRules.map((r) => r.name)).toEqual(['first', 'second']);
  });

  it('stopOnMatch=true 的规则命中后短路后续改写规则', () => {
    const r1 = rule(
      [{ type: 'replaceBody', bodyText: '{"mocked":true}' }],
      { id: 'mock', name: 'mock-short', stopOnMatch: true },
    );
    const r2 = rule(
      [{ type: 'jsonPath', path: 'mocked', valueType: 'boolean', value: 'false' }],
      { id: 'after', name: 'after' },
    );
    const res = applyResponseRewrite(snap(), [r1, r2], 'GET', 'https://a.com/api/x');
    expect(JSON.parse(dec(res.response.body))).toEqual({ mocked: true });
    expect(res.appliedRules.map((r) => r.name)).toEqual(['mock-short']);
  });
});

describe('setStatus 与状态码边界', () => {
  it('设置状态码并附带默认 statusText，清理失效 content-length', () => {
    const res = applyResponseRewrite(snap(), [rule([{ type: 'setStatus', status: 200 }])], 'GET', 'https://a.com/api/');
    expect(res.response.status).toBe(200);
    expect(res.response.statusText).toBe('OK');
    expect(res.response.headers.some(([k]) => k.toLowerCase() === 'content-length')).toBe(false);
    expect(res.response.headers.find(([k]) => k === 'x-origin-header')?.[1]).toBe('keep-me');
  });

  it('改为 204/304 等空 body 状态码时强制清空 body 与 content-type', () => {
    const res = applyResponseRewrite(snap(), [rule([{ type: 'setStatus', status: 204 }])], 'GET', 'https://a.com/api/');
    expect(res.response.status).toBe(204);
    expect(res.response.body.byteLength).toBe(0);
    expect(res.response.headers.some(([k]) => k.toLowerCase() === 'content-type')).toBe(false);
  });

  it('非法状态码跳过并写 warning', () => {
    const res = applyResponseRewrite(snap(), [rule([{ type: 'setStatus', status: 999 }])], 'GET', 'https://a.com/api/');
    expect(res.response.status).toBe(401);
    expect(res.warnings.length).toBeGreaterThan(0);
  });
});

describe('replaceBody 与模板变量', () => {
  it('合法 JSON 自动设 application/json，纯文本默认 text/plain，显式 contentType 优先', () => {
    const j = applyResponseRewrite(snap(), [rule([{ type: 'replaceBody', bodyText: '{"ok":true}' }])], 'GET', 'https://a.com/api/');
    expect(j.response.headers.find(([k]) => k === 'content-type')?.[1]).toContain('application/json');
    expect(dec(j.response.body)).toBe('{"ok":true}');

    const t = applyResponseRewrite(snap(), [rule([{ type: 'replaceBody', bodyText: 'plain text' }])], 'GET', 'https://a.com/api/');
    expect(t.response.headers.find(([k]) => k === 'content-type')?.[1]).toContain('text/plain');

    const c = applyResponseRewrite(
      snap(),
      [rule([{ type: 'replaceBody', bodyText: '<x/>', contentType: 'application/xml' }])],
      'GET',
      'https://a.com/api/',
    );
    expect(c.response.headers.find(([k]) => k === 'content-type')?.[1]).toBe('application/xml');
  });

  it('模板变量渲染确定性（注入 now/random）', () => {
    const ctx = { now: () => 1700000000123, random: () => 0.25 };
    expect(renderTemplate('{{now}}|{{timestamp}}|{{timestampSec}}', ctx)).toBe(
      '2023-11-14T22:13:20.123Z|1700000000123|1700000000',
    );
    expect(renderTemplate('{{randomInt:1,10}}', ctx)).toBe('3');
    expect(renderTemplate('{{randomString:4}}', ctx)).toHaveLength(4);
    expect(renderTemplate('{{uuid}}', ctx)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('jsonPath 增删改与容错', () => {
  it('深层路径 set，自动创建中间对象和数组并补齐索引', () => {
    const res = applyResponseRewrite(
      snap({ body: enc('{"code":0}') }),
      [
        rule([
          { type: 'jsonPath', op: 'set', path: 'data.items[2].name', valueType: 'string', value: 'bob' },
          { type: 'jsonPath', op: 'set', path: 'data.count', valueType: 'number', value: '42' },
          { type: 'jsonPath', op: 'set', path: 'data.active', valueType: 'boolean', value: 'true' },
          { type: 'jsonPath', op: 'set', path: 'extra', valueType: 'json', value: '{"k":[1,2]}' },
        ]),
      ],
      'GET',
      'https://a.com/api/',
    );
    expect(JSON.parse(dec(res.response.body))).toEqual({
      code: 0,
      data: { items: [null, null, { name: 'bob' }], count: 42, active: true },
      extra: { k: [1, 2] },
    });
  });

  it('支持引号括号内含点号的 key、$ 根路径与根替换', () => {
    expect(parseJsonPath('$["a.b"].0.c')).toEqual(['a.b', '0', 'c']);
    expect(parseJsonPath('data["a.b"]')).toEqual(['data', 'a.b']);

    const res = applyResponseRewrite(
      snap({ body: enc('{"a.b":{"ok":false}}') }),
      [
        rule([
          { type: 'jsonPath', op: 'set', path: '["a.b"].ok', valueType: 'boolean', value: 'true' },
          { type: 'jsonPath', op: 'set', path: '$', valueType: 'json', value: '{"replaced":1}' },
        ]),
      ],
      'GET',
      'https://a.com/api/',
    );
    expect(JSON.parse(dec(res.response.body))).toEqual({ replaced: 1 });
  });

  it('delete 删除对象键与数组元素', () => {
    const res = applyResponseRewrite(
      snap({ body: enc('{"msg":"x","arr":["a","b","c"]}') }),
      [
        rule([
          { type: 'jsonPath', op: 'delete', path: 'msg' },
          { type: 'jsonPath', op: 'delete', path: 'arr[1]' },
        ]),
      ],
      'GET',
      'https://a.com/api/',
    );
    expect(JSON.parse(dec(res.response.body))).toEqual({ arr: ['a', 'c'] });
  });

  it('非 JSON 响应或非法 value JSON 不抛错，记录 warning 并保留 body', () => {
    const html = '<html>Bad Gateway</html>';
    const res = applyResponseRewrite(
      snap({ body: enc(html), headers: [['content-type', 'text/html']] }),
      [
        rule([
          { type: 'jsonPath', path: 'data.role', valueType: 'string', value: 'admin' },
          { type: 'textReplace', pattern: 'Bad', replacement: 'Good' },
          { type: 'jsonPath', path: 'x', valueType: 'json', value: '{bad json' },
        ]),
      ],
      'GET',
      'https://a.com/api/',
    );
    expect(dec(res.response.body)).toBe('<html>Good Gateway</html>');
    expect(res.warnings.length).toBe(2);
  });
});

describe('textReplace 与 modifyHeaders', () => {
  it('字符串替换默认全局替换且不解释 $，正则替换支持捕获组', () => {
    const r = rule([
      { type: 'textReplace', pattern: 'http://test.internal', replacement: 'https://prod.com/$1' },
      { type: 'textReplace', regex: true, pattern: '"id":(\\d+)', replacement: '"id":999', flags: 'g' },
    ]);
    const s = snap({
      body: enc('{"a":"http://test.internal/1","b":"http://test.internal/2","id":123}'),
    });
    const res = applyResponseRewrite(s, [r], 'GET', 'https://a.com/api/');
    const text = dec(res.response.body);
    expect(text).toContain('https://prod.com/$1/1');
    expect(text).toContain('https://prod.com/$1/2');
    expect(text).toContain('"id":999');
  });

  it('非法正则跳过并写 warning', () => {
    const res = applyResponseRewrite(
      snap(),
      [rule([{ type: 'textReplace', pattern: '(', replacement: 'x', regex: true }])],
      'GET',
      'https://a.com/api/',
    );
    expect(res.warnings.length).toBe(1);
  });

  it('modifyHeaders 增改删大小写不敏感，拒绝禁改头', () => {
    const res = applyResponseRewrite(
      snap({ headers: [['Content-Type', 'text/plain'], ['x-remove', '1']] }),
      [
        rule([
          {
            type: 'modifyHeaders',
            removeHeaders: ['X-Remove'],
            addHeaders: {
              'content-type': 'application/json',
              'X-New': '{{timestamp}}',
              'Content-Length': '999',
              'Set-Cookie': 'a=b',
            },
          },
        ]),
      ],
      'GET',
      'https://a.com/api/',
      { now: () => 123456 },
    );
    const map = new Map(res.response.headers.map(([k, v]) => [k.toLowerCase(), v]));
    expect(map.get('content-type')).toBe('application/json');
    expect(map.get('x-new')).toBe('123456');
    expect(map.has('x-remove')).toBe(false);
    expect(map.has('content-length')).toBe(false);
    expect(map.has('set-cookie')).toBe(false);
    expect(res.warnings).toHaveLength(2);
  });
});

describe('validateResponseRule 与摘要', () => {
  it('拦截空 URL、空动作、非法状态码和非法正则', () => {
    expect(validateResponseRule({ urlPattern: '', actions: [{ type: 'setStatus', status: 200 }] })).toBeTruthy();
    expect(validateResponseRule({ urlPattern: '/a', actions: [] })).toBeTruthy();
    expect(validateResponseRule({ urlPattern: '/a', actions: [{ type: 'setStatus', status: 99 }] })).toBeTruthy();
    expect(
      validateResponseRule({ urlPattern: '/a', actions: [{ type: 'textReplace', pattern: '[', regex: true }] }),
    ).toBeTruthy();
    expect(validateResponseRule({ urlPattern: '/a', actions: [{ type: 'setStatus', status: 200 }] })).toBeNull();
  });

  it('动作摘要可读', () => {
    expect(summarizeAction({ type: 'setStatus', status: 201 })).toBe('状态 → 201');
    expect(summarizeAction({ type: 'jsonPath', op: 'set', path: 'a.b', value: '1' })).toBe('a.b = 1');
  });
});
