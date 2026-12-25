import { browser } from 'wxt/browser';
import type { Browser } from 'wxt/browser';
import {
  MSG_NS,
  type PortMessageFromBg,
  type PortMessageToBg,
  type ResponseRule,
  type WindowEnvelope,
} from '@/lib/types';

const BRIDGE_FLAG = '__NF_BRIDGE_LOADED__';

export default defineContentScript({
  registration: 'runtime',
  allFrames: true,
  runAt: 'document_start',
  main() {
    const globalScope = window as unknown as Record<string, unknown>;
    if (globalScope[BRIDGE_FLAG]) return;
    globalScope[BRIDGE_FLAG] = true;

    let port: Browser.runtime.Port | null = null;
    let connecting = false;
    let disposed = false;
    let cachedOrigins: string[] = [];
    let cachedRewriteRules: ResponseRule[] = [];

    const postToPage = (msg: WindowEnvelope) => {
      // 同源同 window 内投递消息，使用 '*' 避免 about:blank / 沙箱 iframe 下 location.origin === 'null' 抛错
      // 协议内部有 ns + dir 校验，不对外泄露（不会跨 window 传播）
      window.postMessage(msg, '*');
    };

    const syncCachedRulesToPage = () => {
      postToPage({ ns: MSG_NS, dir: 'ext-to-page', type: 'target-origins', origins: cachedOrigins });
      postToPage({ ns: MSG_NS, dir: 'ext-to-page', type: 'rewrite-rules', rules: cachedRewriteRules });
    };

    const ensurePort = (): Browser.runtime.Port | null => {
      if (disposed) return null;
      // 扩展被重载/更新后 runtime.id 会失效
      try {
        if (!browser.runtime?.id) {
          handleContextInvalidated();
          return null;
        }
      } catch {
        handleContextInvalidated();
        return null;
      }

      if (port) return port;
      if (connecting) return null;

      connecting = true;
      try {
        const p = browser.runtime.connect({ name: 'nf-proxy' });
        port = p;
        p.onMessage.addListener((raw: PortMessageFromBg) => {
          if (!raw || typeof raw !== 'object') return;
          if (raw.type === 'res') {
            postToPage({ ns: MSG_NS, dir: 'ext-to-page', type: 'res', id: raw.id, payload: raw.payload });
          } else if (raw.type === 'target-origins') {
            cachedOrigins = raw.origins;
            postToPage({ ns: MSG_NS, dir: 'ext-to-page', type: 'target-origins', origins: raw.origins });
          } else if (raw.type === 'rewrite-rules') {
            cachedRewriteRules = raw.rules;
            postToPage({ ns: MSG_NS, dir: 'ext-to-page', type: 'rewrite-rules', rules: raw.rules });
          }
        });
        p.onDisconnect.addListener(() => {
          port = null;
          connecting = false;
          // service worker 重启导致的断连，延迟重连并通知页面刷新 origins
          if (!disposed) {
            setTimeout(() => {
              if (!disposed) {
                const p2 = ensurePort();
                p2?.postMessage({ type: 'get-target-origins' } satisfies PortMessageToBg);
              }
            }, 300);
          }
        });
        connecting = false;
        return p;
      } catch {
        connecting = false;
        port = null;
        handleContextInvalidated();
        return null;
      }
    };

    const handleContextInvalidated = () => {
      disposed = true;
      cachedOrigins = [];
      cachedRewriteRules = [];
      // 通知 MAIN world 释放所有挂起请求并回退原生网络请求，同时关闭本地改写
      postToPage({
        ns: MSG_NS,
        dir: 'ext-to-page',
        type: 'target-origins',
        origins: [],
      });
      postToPage({
        ns: MSG_NS,
        dir: 'ext-to-page',
        type: 'rewrite-rules',
        rules: [],
      });
    };

    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data as WindowEnvelope | null;
      if (!data || data.ns !== MSG_NS || data.dir !== 'page-to-ext') return;

      if (data.type === 'local-log') {
        // 本地直连改写的日志上报：尽力而为，不阻塞页面业务响应
        if (!disposed) {
          const p = ensurePort();
          p?.postMessage({ type: 'local-log', entry: data.entry } satisfies PortMessageToBg);
        }
        return;
      }

      if (data.type === 'hello') {
        const p = ensurePort();
        syncCachedRulesToPage();
        p?.postMessage({ type: 'get-target-origins' } satisfies PortMessageToBg);
        return;
      }

      const p = ensurePort();
      if (!p) {
        // 桥接不可用：立刻回复 handled: false 让 MAIN world 回退原生 fetch/XHR
        if (data.type === 'req') {
          postToPage({
            ns: MSG_NS,
            dir: 'ext-to-page',
            type: 'res',
            id: data.id,
            payload: { handled: false, reason: '扩展桥接不可用，回退直连' },
          });
        }
        return;
      }

      if (data.type === 'req') {
        postToPage({ ns: MSG_NS, dir: 'ext-to-page', type: 'ack', id: data.id });
        p.postMessage({ type: 'req', id: data.id, payload: data.payload } satisfies PortMessageToBg);
      } else if (data.type === 'abort') {
        p.postMessage({ type: 'abort', id: data.id } satisfies PortMessageToBg);
      }
    });

    // 主动与已就绪的 MAIN world 建立连接
    ensurePort()?.postMessage({ type: 'get-target-origins' } satisfies PortMessageToBg);
  },
});
