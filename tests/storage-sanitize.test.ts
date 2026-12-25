import { describe, expect, it } from 'vitest';
import { sanitizeCorsRules, sanitizeResponseRules, toPlainJson } from '../lib/storage-sanitize';
import { applyResponseRewrite, matchResponseRule } from '../lib/response-rewriter';
import type { ResponseRule } from '../lib/types';

describe('storage 脏数据清洗（修复 Proxy 数组被存成 {0:...} 的 bug）', () => {
  it('检测出原生数组与 Proxy 数组的序列化差异', () => {
    // 直接模拟 Proxy 对象（原生 JSON.stringify 能正确识别数组，而 chrome.storage 的 C++ 序列化不能）
    const proxyArr = new Proxy([{ type: 'setStatus', status: 200 }], {});
    expect(JSON.stringify(proxyArr)).toBe('[{"type":"setStatus","status":200}]');
  });

  it('把已被误存为 {"0":...} 的 actions / methods 恢复为正常数组，恢复规则可用', () => {
    const polluted = [
      {
        id: 'r1',
        name: '被污染的旧规则',
        enabled: true,
        urlPattern: '/api/auth-profile',
        methods: { 0: 'GET' },
        onlyWhenStatus: null,
        actions: {
          0: { type: 'setStatus', status: 200 },
          1: { type: 'jsonPath', op: 'set', path: 'data.role', valueType: 'string', value: 'admin' },
        },
      },
      {
        id: 'r2',
        enabled: true,
        urlPattern: '/api/empty',
        methods: {}, // 空数组被存成空对象
        actions: [],
      },
    ];
    const clean = sanitizeResponseRules(polluted);
    expect(Array.isArray(clean[0]!.actions)).toBe(true);
    expect(clean[0]!.methods).toEqual(['GET']);
    expect(clean[1]!.methods).toEqual([]);
    expect(clean[1]!.actions).toEqual([]);

    // 恢复后的规则能正常执行，不会抛 e.actions is not iterable
    const res = applyResponseRewrite(
      { status: 401, statusText: 'Unauthorized', headers: [], body: new TextEncoder().encode('{"data":{"role":"guest"}}') },
      clean,
      'GET',
      'https://truck.example.com/api/auth-profile',
    );
    expect(res.response.status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(res.response.body))).toEqual({ data: { role: 'admin' } });
  });

  it('即便传入 Proxy 包裹的嵌套对象，toPlainJson 也输出原生纯对象', () => {
    const rule: ResponseRule = {
      id: '1',
      name: 'proxy',
      enabled: true,
      urlPattern: '/a',
      methods: [],
      actions: [{ type: 'setStatus', status: 201 }],
    };
    const proxied = new Proxy(rule, {
      get(t, prop) {
        const v = Reflect.get(t, prop) as unknown;
          if (prop === 'actions' && Array.isArray(v)) {
          return new Proxy(v, {
            get(arr, idx) {
              const item = (arr as unknown as Record<string, unknown>)[idx as string];
              return idx !== 'length' && typeof item === 'object' && item !== null ? new Proxy(item, {}) : item;
            },
          });
        }
        return v;
      },
    });
    const plain = toPlainJson(proxied);
    expect(Array.isArray(plain.actions)).toBe(true);
    expect(Object.getPrototypeOf(plain.actions)).toBe(Array.prototype);
  });

  it('对混入的非规则对象、缺 urlPattern/actions 的对象直接忽略或补齐，不抛异常', () => {
    const clean = sanitizeResponseRules([
      null,
      undefined,
      123,
      'string',
      { id: 'no-actions', enabled: true, urlPattern: '/x' },
    ] as unknown[]);
    // 非对象被过滤，缺 actions 的对象补齐为空数组
    expect(clean).toHaveLength(1);
    expect(clean[0]!.actions).toEqual([]);
    expect(matchResponseRule(clean[0]!, 'GET', 'https://a.com/x')).toBe(false);

    const cors = sanitizeCorsRules([{ id: 'c', enabled: true, methods: {}, removeHeaders: { 0: 'X-Remove' } }]);
    expect(cors[0]!.methods).toEqual([]);
    expect(cors[0]!.removeHeaders).toEqual(['X-Remove']);
  });
});
