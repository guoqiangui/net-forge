import { describe, expect, it } from 'vitest';
import {
  DNR_DYNAMIC_ID_BASE,
  DNR_DYNAMIC_ID_END,
  DNR_RULE_ID_BASE,
  DNR_RULE_ID_END,
  buildDnrOriginRules,
  computeDynamicRuleId,
} from '../lib/dnr-origin';
import { createDefaultRule } from '../lib/rules';

describe('dnr-origin session 规则生成', () => {
  it('只为启用的非 page 规则生成 Origin 改写，且 tabIds 严格限定为 [-1]', () => {
    const rules = [
      createDefaultRule({ id: '1', targetOrigin: 'http://api.localhost:8787', urlPattern: '*', originMode: 'target', enabled: true }),
      createDefaultRule({ id: '2', targetOrigin: 'http://api2.local:9000', urlPattern: '*', originMode: 'none', enabled: true }),
      createDefaultRule({ id: '3', targetOrigin: 'http://off.local:9001', urlPattern: '*', originMode: 'target', enabled: false }),
      createDefaultRule({ id: '4', targetOrigin: 'http://page.local:9002', urlPattern: '*', originMode: 'page', enabled: true }),
    ];
    const out = buildDnrOriginRules(rules);
    expect(out).toHaveLength(2);

    expect(out[0]!.condition.tabIds).toEqual([-1]);
    expect(out[0]!.condition.urlFilter).toBe('http://api.localhost:8787/*');
    expect(out[0]!.action.requestHeaders?.[0]).toMatchObject({ header: 'Origin', operation: 'set', value: 'http://api.localhost:8787' });

    expect(out[1]!.action.requestHeaders?.[0]).toMatchObject({ header: 'Origin', operation: 'remove' });

    expect(out[0]!.id).toBeGreaterThanOrEqual(DNR_RULE_ID_BASE);
    expect(out[0]!.id).toBeLessThan(DNR_RULE_ID_END);
  });

  it('规则 ID 落在静态区间内，动态 page 规则 ID 落在动态区间内', () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      createDefaultRule({ id: String(i), targetOrigin: `http://s${i}.test`, originMode: 'target', enabled: true }),
    );
    const out = buildDnrOriginRules(many);
    for (const r of out) {
      expect(r.id).toBeGreaterThanOrEqual(DNR_RULE_ID_BASE);
      expect(r.id).toBeLessThan(DNR_RULE_ID_END);
    }

    const d1 = computeDynamicRuleId('a::b');
    const d2 = computeDynamicRuleId('a::b');
    expect(d1).toBe(d2);
    expect(d1).toBeGreaterThanOrEqual(DNR_DYNAMIC_ID_BASE);
    expect(d1).toBeLessThan(DNR_DYNAMIC_ID_END);
  });
});
