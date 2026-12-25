import { storage } from 'wxt/utils/storage';
import type { CorsRule, ResponseRule } from './types';
import { STORAGE_KEYS } from './types';
import { sanitizeCorsRules, sanitizeResponseRules, toPlainJson } from './storage-sanitize';

// 底层 item 仅用于声明 fallback 与 watch（watch 回调中我们不直接信任其 newValue，统一重读 getValue）
const rawRulesItem = storage.defineItem<CorsRule[]>(STORAGE_KEYS.rules, { fallback: [] });
const rawResponseRulesItem = storage.defineItem<ResponseRule[]>(STORAGE_KEYS.responseRules, { fallback: [] });

export const rulesItem = {
  key: STORAGE_KEYS.rules,
  getValue: async (): Promise<CorsRule[]> => {
    const raw = await rawRulesItem.getValue();
    return sanitizeCorsRules(raw);
  },
  setValue: async (value: CorsRule[]): Promise<void> => {
    await rawRulesItem.setValue(sanitizeCorsRules(toPlainJson(value)));
  },
  watch: (cb: (newValue: CorsRule[]) => void) => rawRulesItem.watch(() => cb([])),
};

export const responseRulesItem = {
  key: STORAGE_KEYS.responseRules,
  getValue: async (): Promise<ResponseRule[]> => {
    const raw = await rawResponseRulesItem.getValue();
    return sanitizeResponseRules(raw);
  },
  setValue: async (value: ResponseRule[]): Promise<void> => {
    await rawResponseRulesItem.setValue(sanitizeResponseRules(toPlainJson(value)));
  },
  watch: (cb: (newValue: ResponseRule[]) => void) => rawResponseRulesItem.watch(() => cb([])),
};

export const globalEnabledItem = storage.defineItem<boolean>(STORAGE_KEYS.globalEnabled, {
  fallback: true,
});

export const pauseLoggingItem = storage.defineItem<boolean>(STORAGE_KEYS.pauseLogging, {
  fallback: false,
});
