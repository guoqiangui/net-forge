import { describe, expect, it } from 'vitest';
import {
  applyResponseRewrite,
  createDefaultResponseRule,
  findMatchingResponseRules,
  getValueByPath,
  matchResponseRule,
  summarizeRuleConditions,
  validateResponseRule,
  type ResponseSnapshot,
} from '../lib/response-rewriter';
import { sanitizeResponseRules } from '../lib/storage-sanitize';
import type { ParamCondition, ResponseRule } from '../lib/types';

const enc = (s: string) => new TextEncoder().encode(s);

function snap(body: unknown = { code: 0, data: { menus: [{ name: 'pc-menu' }] } }): ResponseSnapshot {
  return {
    status: 200,
    statusText: 'OK',
    headers: [['content-type', 'application/json']],
    body: enc(JSON.stringify(body)),
  };
}

function makeRule(partial: Partial<ResponseRule> = {}): ResponseRule {
  return createDefaultResponseRule({
    id: 'm1',
    name: 'mock menus type 3',
    urlPattern: '/permission/v1/currentUser/menus',
    methods: ['POST'],
    actions: [{ type: 'jsonPath', op: 'set', path: 'data.menus', valueType: 'json', value: '[{"name":"admin-menu"}]' }],
    ...partial,
  });
}

describe('响应改写参数匹配（URL Query / 请求体 Payload）', () => {
  it('核心场景：匹配 /permission/v1/currentUser/menus 且 body 中 type 为数组 [3]', () => {
    const r = makeRule({
      bodyConditions: [{ key: 'type', op: 'eq', valueType: 'json', value: '[3]' }],
    });

    // type 为 [3] -> 命中并改写
    const hit = applyResponseRewrite(snap(), [r], 'POST', 'https://truck.gdzskj.tech/permission/v1/currentUser/menus', undefined, {
      bodyText: '{"type":[3]}',
    });
    expect(hit.modified).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(hit.response.body))).toEqual({ code: 0, data: { menus: [{ name: 'admin-menu' }] } });

    // 带多余空格 / 换行的格式化 JSON 同样命中
    expect(
      matchResponseRule(r, 'POST', 'https://truck.gdzskj.tech/permission/v1/currentUser/menus', {
        bodyText: '{\n  "type": [ 3 ]\n}',
      }),
    ).toBe(true);

    // type 为 [3, 1] -> 不命中
    expect(
      matchResponseRule(r, 'POST', 'https://truck.gdzskj.tech/permission/v1/currentUser/menus', {
        bodyText: '{"type":[3,1]}',
      }),
    ).toBe(false);

    // type 为数字 3（不是数组）-> 严格区分不命中
    expect(
      matchResponseRule(r, 'POST', 'https://truck.gdzskj.tech/permission/v1/currentUser/menus', {
        bodyText: '{"type":3}',
      }),
    ).toBe(false);

    // type 为字符串 "3" -> 不命中
    expect(
      matchResponseRule(r, 'POST', 'https://truck.gdzskj.tech/permission/v1/currentUser/menus', {
        bodyText: '{"type":"3"}',
      }),
    ).toBe(false);

    // 缺少 type 字段或请求体为空 -> 不命中
    expect(matchResponseRule(r, 'POST', 'https://truck.gdzskj.tech/permission/v1/currentUser/menus', { bodyText: '{}' })).toBe(false);
    expect(matchResponseRule(r, 'POST', 'https://truck.gdzskj.tech/permission/v1/currentUser/menus')).toBe(false);
  });

  it('值类型 number 匹配数字 3，同时兼容表单串 type=3 的字符串 "3"', () => {
    const rNum = makeRule({
      bodyConditions: [{ key: 'type', op: 'eq', valueType: 'number', value: '3' }],
    });
    expect(matchResponseRule(rNum, 'POST', 'https://a.com/permission/v1/currentUser/menus', { bodyText: '{"type":3}' })).toBe(true);
    expect(matchResponseRule(rNum, 'POST', 'https://a.com/permission/v1/currentUser/menus', { bodyText: 'type=3' })).toBe(true);
    expect(matchResponseRule(rNum, 'POST', 'https://a.com/permission/v1/currentUser/menus', { bodyText: '{"type":30}' })).toBe(false);

    const rStr = makeRule({
      bodyConditions: [{ key: 'type', op: 'eq', valueType: 'string', value: '3' }],
    });
    expect(matchResponseRule(rStr, 'POST', 'https://a.com/permission/v1/currentUser/menus', { bodyText: '{"type":"3"}' })).toBe(true);
    expect(matchResponseRule(rStr, 'POST', 'https://a.com/permission/v1/currentUser/menus', { bodyText: '{"type":3}' })).toBe(false);
  });

  it('支持嵌套路径、$ 根匹配、操作符 contains / gt / lt / neq / regex / exists / notExists', () => {
    const base = 'https://a.com/api/list';
    const m = (conds: ParamCondition[], body: string) =>
      matchResponseRule(makeRule({ urlPattern: '/api/list', methods: [], bodyConditions: conds }), 'POST', base, { bodyText: body });

    expect(m([{ key: 'filter.type', op: 'eq', valueType: 'json', value: '[3]' }], '{"filter":{"type":[3]}}')).toBe(true);
    expect(m([{ key: 'data["a.b"]', op: 'eq', valueType: 'number', value: '1' }], '{"data":{"a.b":1}}')).toBe(true);
    expect(m([{ key: '$', op: 'eq', valueType: 'json', value: '{"a":1}' }], '{"a":1}')).toBe(true);
    expect(m([{ key: 'type', op: 'contains', valueType: 'number', value: '3' }], '{"type":[1,3,5]}')).toBe(true);
    expect(m([{ key: 'name', op: 'contains', valueType: 'string', value: 'admin' }], '{"name":"super-admin"}')).toBe(true);
    expect(m([{ key: 'age', op: 'gt', valueType: 'number', value: '18' }], '{"age":20}')).toBe(true);
    expect(m([{ key: 'age', op: 'lt', valueType: 'number', value: '18' }], '{"age":20}')).toBe(false);
    expect(m([{ key: 'status', op: 'neq', valueType: 'string', value: 'disabled' }], '{"status":"active"}')).toBe(true);
    expect(m([{ key: 'code', op: 'regex', value: '^SYS_\\d+$' }], '{"code":"SYS_403"}')).toBe(true);
    expect(m([{ key: 'token', op: 'exists' }], '{"token":""}')).toBe(true);
    expect(m([{ key: 'token', op: 'exists' }], '{}')).toBe(false);
    expect(m([{ key: 'token', op: 'notExists' }], '{}')).toBe(true);
    expect(m([{ key: 'token', op: 'notExists' }], '{"token":"abc"}')).toBe(false);
  });

  it('URL Query 参数匹配：区分参数值与路径子串，不干扰其他查询串', () => {
    const r = makeRule({
      urlPattern: '/api/items',
      methods: ['GET'],
      queryConditions: [
        { key: 'type', op: 'eq', valueType: 'string', value: '3' },
        { key: 'page', op: 'gt', valueType: 'number', value: '1' },
      ],
    });
    expect(matchResponseRule(r, 'GET', 'https://a.com/api/items?type=3&page=2')).toBe(true);
    // 参数顺序无关
    expect(matchResponseRule(r, 'GET', 'https://a.com/api/items?page=2&type=3')).toBe(true);
    expect(matchResponseRule(r, 'GET', 'https://a.com/api/items?type=3&page=1')).toBe(false);
    expect(matchResponseRule(r, 'GET', 'https://a.com/api/items?type=3')).toBe(false);
    expect(matchResponseRule(r, 'GET', 'https://a.com/api/items?type=30&page=2')).toBe(false);
  });

  it('Query 与 Payload 组合：两条都必须满足才命中', () => {
    const r = makeRule({
      queryConditions: [{ key: 'tenant', op: 'eq', valueType: 'string', value: 't1' }],
      bodyConditions: [{ key: 'type', op: 'eq', valueType: 'json', value: '[3]' }],
    });
    expect(findMatchingResponseRules([r], 'POST', 'https://a.com/permission/v1/currentUser/menus?tenant=t1', { bodyText: '{"type":[3]}' })).toHaveLength(1);
    expect(findMatchingResponseRules([r], 'POST', 'https://a.com/permission/v1/currentUser/menus?tenant=t2', { bodyText: '{"type":[3]}' })).toHaveLength(0);
    expect(findMatchingResponseRules([r], 'POST', 'https://a.com/permission/v1/currentUser/menus?tenant=t1', { bodyText: '{"type":[2]}' })).toHaveLength(0);
  });

  it('请求体原文包含与正则兜底', () => {
    const r1 = makeRule({ urlPattern: '/m', bodyContains: '"type":[3]' });
    expect(matchResponseRule(r1, 'POST', 'https://a.com/m', { bodyText: '{"type":[3],"a":1}' })).toBe(true);
    expect(matchResponseRule(r1, 'POST', 'https://a.com/m', { bodyText: '{ "type": [3] }' })).toBe(false);

    const r2 = makeRule({ urlPattern: '/m', bodyRegex: '"type"\\s*:\\s*\\[\\s*3\\s*\\]' });
    expect(matchResponseRule(r2, 'POST', 'https://a.com/m', { bodyText: '{ "type" : [ 3 ] }' })).toBe(true);
  });

  it('不带参数条件的规则保持原有行为：无需 bodyText 也正常命中（向后兼容）', () => {
    const r = makeRule();
    expect(matchResponseRule(r, 'POST', 'https://a.com/permission/v1/currentUser/menus')).toBe(true);
    const res = applyResponseRewrite(snap(), [r], 'POST', 'https://a.com/permission/v1/currentUser/menus');
    expect(res.modified).toBe(true);
  });

  it('存储清洗保留参数条件并去除非法项，空条件不触发误拦截', () => {
    const raw = [
      {
        ...makeRule(),
        queryConditions: { 0: { key: 'type', op: 'eq', valueType: 'string', value: '3' }, bad: { noKey: 1 } },
        bodyConditions: [{ key: '  type  ', op: 'eq', valueType: 'json', value: '[3]' }, null],
        bodyContains: '"menus"',
      },
    ];
    const clean = sanitizeResponseRules(raw);
    expect(clean[0]!.queryConditions).toEqual([{ key: 'type', op: 'eq', valueType: 'string', value: '3' }]);
    expect(clean[0]!.bodyConditions).toEqual([{ key: 'type', op: 'eq', valueType: 'json', value: '[3]' }]);
    expect(clean[0]!.bodyContains).toBe('"menus"');
  });

  it('表单校验拦截非法 JSON 期望值 / 空 key / 非法正则，summarize 生成可读摘要', () => {
    expect(validateResponseRule(makeRule({ bodyConditions: [{ key: 'type', op: 'eq', valueType: 'json', value: '[3' }] }))).toMatch(/JSON/);
    expect(validateResponseRule(makeRule({ bodyConditions: [{ key: '', op: 'eq', valueType: 'string', value: 'a' }] }))).toMatch(/不能为空/);
    expect(validateResponseRule(makeRule({ bodyRegex: '[' }))).toMatch(/正则/);
    expect(validateResponseRule(makeRule({ bodyConditions: [{ key: 'type', op: 'eq', valueType: 'json', value: '[3]' }] }))).toBeNull();

    const summary = summarizeRuleConditions(
      makeRule({ bodyConditions: [{ key: 'type', op: 'eq', valueType: 'json', value: '[3]' }] }),
    );
    expect(summary).toEqual(['Payload type 等于 [3]']);
  });

  it('getValueByPath 正确读取深层数组和键名带点路径', () => {
    expect(getValueByPath({ a: [{ b: [3] }] }, 'a.0.b.0')).toEqual({ found: true, value: 3 });
    expect(getValueByPath({ a: 1 }, 'b')).toEqual({ found: false });
  });
});
