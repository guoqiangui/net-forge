import { describe, expect, it } from 'vitest';
import { base64ToBytes, bytesToBase64, bytesToBodyPayload, bodyPayloadToBytes, decodeText } from '../lib/codec';

describe('codec', () => {
  it('中文与二进制字节 base64 往返一致', () => {
    const text = '你好，世界！Hello 跨域 🚀';
    const bytes = new TextEncoder().encode(text);
    const b64 = bytesToBase64(bytes);
    const back = base64ToBytes(b64);
    expect(new TextDecoder().decode(back)).toBe(text);
    expect(decodeText(back).text).toBe(text);
  });

  it('大体积（超过 0x8000 单块分块限制）不会栈溢出', () => {
    const big = new Uint8Array(200_000);
    for (let i = 0; i < big.length; i++) big[i] = i % 256;
    const b64 = bytesToBase64(big);
    const back = base64ToBytes(b64);
    expect(back.byteLength).toBe(big.byteLength);
    expect(back[199_999]).toBe(big[199_999]);
  });

  it('空数据与 BodyPayload 转换', () => {
    expect(bytesToBodyPayload(new Uint8Array(0))).toEqual({ kind: 'none' });
    const payload = bytesToBodyPayload(new Uint8Array([1, 2, 3]));
    expect(payload).toEqual({ kind: 'bytes', base64: 'AQID', byteLength: 3 });
    expect(Array.from(bodyPayloadToBytes(payload)!)).toEqual([1, 2, 3]);
  });
});
