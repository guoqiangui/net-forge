import { browser } from 'wxt/browser';
import { FULL_INJECT_ORIGINS } from './registered-scripts';
import { isOriginCovered } from './permissions-core';

export async function getGrantedOrigins(): Promise<string[]> {
  const perms = await browser.permissions.getAll();
  return (perms.origins ?? []).filter((o) => o.startsWith('http://') || o.startsWith('https://')).sort();
}

/** 判断某个精确目标 origin 是否已有代发权限 */
export async function isTargetOriginGranted(targetOrigin: string): Promise<boolean> {
  if (!targetOrigin) return false;
  const granted = await getGrantedOrigins();
  return isOriginCovered(targetOrigin, granted);
}

/**
 * 申请指定 origins 的权限。必须在 UI 用户手势（点击回调）中调用。
 * origins 应为形如 http://api.localhost:8787/* 的 match pattern。
 */
export async function requestOrigins(origins: string[]): Promise<boolean> {
  const valid = origins.filter((o) => o.startsWith('http://') || o.startsWith('https://') || o === '<all_urls>');
  if (valid.length === 0) return false;
  return browser.permissions.request({ origins: valid });
}

/** 申请全网网页注入权限（http + https 所有网页） */
export async function requestFullInject(): Promise<boolean> {
  return requestOrigins([...FULL_INJECT_ORIGINS]);
}

export async function removeOrigins(origins: string[]): Promise<boolean> {
  const valid = origins.filter((o) => o.startsWith('http://') || o.startsWith('https://'));
  if (valid.length === 0) return false;
  return browser.permissions.remove({ origins: valid });
}

export function originToExactPattern(targetOrigin: string): string {
  return `${targetOrigin.replace(/\/+$/, '')}/*`;
}
