import type { BodyPayload } from './types';

/**
 * 纯 Uint8Array -> base64（纯 Web API，可在浏览器扩展与 Node/Vitest 中通用，不依赖 Buffer）
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bodyPayloadToBytes(body: BodyPayload | undefined): Uint8Array | undefined {
  if (!body || body.kind === 'none') return undefined;
  return base64ToBytes(body.base64);
}

export function bytesToBodyPayload(bytes: Uint8Array | undefined): BodyPayload {
  if (!bytes || bytes.byteLength === 0) return { kind: 'none' };
  return { kind: 'bytes', base64: bytesToBase64(bytes), byteLength: bytes.byteLength };
}

export function decodeText(bytes: Uint8Array | undefined, maxBytes = 50 * 1024): { text: string; truncated: boolean } {
  if (!bytes || bytes.byteLength === 0) return { text: '', truncated: false };
  const truncated = bytes.byteLength > maxBytes;
  const slice = truncated ? bytes.subarray(0, maxBytes) : bytes;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(slice);
  return { text, truncated };
}

export const LOG_PREVIEW_MAX_BYTES = 64 * 1024;

/**
 * 生成用于日志展示的响应/请求 Body 文本预览（后台代发与页面本地直连共用）
 */
export function previewBodyText(bytes: Uint8Array | undefined, _contentType?: string): string {
  if (!bytes || bytes.byteLength === 0) return '';
  const { text, truncated } = decodeText(bytes, LOG_PREVIEW_MAX_BYTES);
  return truncated ? `${text}\n…(已截断预览，完整大小 ${bytes.byteLength} 字节)` : text;
}
