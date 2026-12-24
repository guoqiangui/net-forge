import { storage } from 'wxt/utils/storage';
import type { CorsRule } from './types';
import { STORAGE_KEYS } from './types';

export const rulesItem = storage.defineItem<CorsRule[]>(STORAGE_KEYS.rules, {
  fallback: [],
});

export const globalEnabledItem = storage.defineItem<boolean>(STORAGE_KEYS.globalEnabled, {
  fallback: true,
});

export const pauseLoggingItem = storage.defineItem<boolean>(STORAGE_KEYS.pauseLogging, {
  fallback: false,
});
