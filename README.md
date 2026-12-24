# net-forge

基于 **WXT + Vue 3 + TypeScript** 的 Chrome MV3 扩展（第一期：允许跨域）。

通过 **后台代发（Extension Service Worker `fetch`）** 绕过 CORS 预检（OPTIONS）、跨域响应头校验、页面 CSP `connect-src` 与 HTTPS→HTTP Mixed Content 限制。所有站点权限均使用 **`optional_host_permissions`** 动态按需申请，安装时不包含任何 `host_permissions`。

## 快速开始

```bash
pnpm install
pnpm build
```

1. 打开 Chrome `chrome://extensions`，开启右上角「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择 `.output/chrome-mv3` 目录。
3. 打开扩展的 Options（弹窗里「管理全部」或右键扩展图标 →「选项」），配置规则并点击授权。

## 权限模型（两层独立权限）

| 权限类型 | 作用 | 推荐用法 |
|---|---|---|
| **网页注入权限** | 决定能否在「前端网页」中运行脚本以接管 `fetch` / `XMLHttpRequest` | 在「权限管理」点「授权所有网页注入权限」（即 `http://*/*` + `https://*/*`），或按具体前端域精确授权 |
| **接口代发权限** | 决定扩展后台 `fetch` 能对哪个「目标接口域」免 CORS 发送请求 | 在规则列表点击「授权接口」，仅授予该目标 Origin（如 `http://api.localhost:8787/*`） |

> 即使开启了全网网页注入权限，**只有命中已启用规则的 URL** 才会被代发；其他请求一律直接调用原生 `fetch` / 原生 XHR，零额外延迟。后台生成任何 `Origin` 改写 DNR session 规则时也固定带 `tabIds: [-1]`，绝不会影响页面原生直连流量。

## 规则配置说明

- **目标接口 Origin**（必填）：如 `http://localhost:8080`。Chrome match pattern 不带端口匹配所有端口；权限按精确 Origin 申请。
- **URL 匹配模式**：支持 `*` 通配分段匹配；不含 `*` 时按子串包含匹配。留空默认 `${targetOrigin}/*`。
- **请求方法**：空表示全部方法；否则仅对勾选的 HTTP 方法生效。
- **Cookie 策略**：`include`（默认，携带目标域 Cookie）/ `omit` / `same-origin`。
- **Origin 改写策略**（基于 `declarativeNetRequestWithHostAccess` 的 session rules 实现，绕过 `fetch` 禁改头限制）：
  - `target`（默认）：改为目标接口 Origin，满足后端防盗链/CSRF Origin 校验；
  - `page`：改为当前发起请求网页的 Origin（按请求动态下发高优先级 session 规则）；
  - `none`：移除 Origin 请求头；
  - `custom`：改为自定义字符串。
- **附加/移除请求头**：在后台代发时合并到请求中；`Cookie`、`Origin`、`Host`、`Content-Length`、`Sec-*` 等浏览器禁改头会被自动过滤（`Origin` 请使用上面的策略配置）。

## 架构与数据流

```
[MAIN world: content-scripts/main-world.js]
  hook window.fetch / XMLHttpRequest.prototype
  粗筛（目标 Origin 属于已授权且启用规则集）→ window.postMessage(MSG_NS)
        │  (2 秒内未收到 bridge ack 自动回退原生直连)
        ▼
[ISOLATED: content-scripts/bridge.js]
  window.postMessage ↔ chrome.runtime Port('nf-proxy') 双向桥接
        ▼
[Service Worker: background.js]
  ① 精确匹配规则（URL 模式 + 方法）+ chrome.permissions.contains 权限复核
  ② 清洗禁改头 / 合并规则自定义头；下发/维护 DNR Origin session 规则
  ③ fetch(url, { credentials, headers, body })（扩展 origin + host_permissions 免 CORS）
  ④ arrayBuffer → base64 回传 + 写入 storage.session 日志（最多 200 条）
        ▼
[MAIN world] 还原 new Response(...) 或驱动 XHR readyState / onload / onerror / onabort 事件
```

Content script 使用 `chrome.scripting.registerContentScripts` 动态注册（`registration: 'runtime'`）：
- 注入世界分别为 `ISOLATED` 和 `MAIN`（Chrome 原生注入主世界，不受页面 CSP `script-src` 限制）；
- `runAt: 'document_start'`，在页面框架缓存 `window.fetch` 前完成 hook；
- `persistAcrossSessions: false`，`matches` 实时取当前已授予的 host 权限集合；权限被撤销或清空时立即注销对应脚本；
- 新授权后自动向已打开的匹配标签页补注入脚本（无需手动刷新，但若第三方库在注入前已缓存原生 `fetch` 引用，仍需刷新页面一次）。

## 第一期边界（设计取舍）

- **DevTools Network 不可见**：真实请求由 Service Worker 发出，请在扩展的「请求日志」Tab（或 Service Worker DevTools 的 Network）查看详情；网络层失败统一映射为 `TypeError('Failed to fetch')` 或 XHR `onerror`。
- **流式响应（SSE / chunked）**：本期缓冲完整响应后一次性返回，**暂不支持 AI 打字机类流式接口**（后续可改用 Port 分块流推送）。
- **不拦截**：WebSocket、Web Worker 内的 `fetch`、`<script>`/`<img>` 资源加载、页面 Service Worker 内的请求。
- **第三方 Cookie**：跨站（非同站）请求受 Chrome `SameSite` 与第三方 Cookie 政策限制；`localhost` 不同端口属于 same-site，`include` 可正常携带 `Lax` Cookie。

## 本地测试与验证

### 单元测试 & 类型检查

```bash
pnpm compile   # vue-tsc 类型检查
pnpm test      # Vitest 纯函数单测（URL 模式、权限覆盖、禁改头、base64 编解码、DNR 规则）
```

### 端到端验证服务器 + 页面

```bash
pnpm verify:server
```

- 前端页 `http://localhost:3000`：带严格 CSP（`connect-src 'self'`）的测试面板，提供 fetch / XHR 一键测试。
- API `http://api.localhost:8787`：所有 `OPTIONS` 预检**故意返回 403 且无 CORS 响应头**，正常响应不带 CORS 头。
  - Chrome 浏览器会自动将 `*.localhost` 解析到 `127.0.0.1`，无需修改 hosts；若用其他工具访问请使用 `http://127.0.0.1:8787` 并在 Host/Origin 上注意差异。

手动验证步骤：
1. 加载 `.output/chrome-mv3` 后打开 `http://localhost:3000`，不授权直接点测试按钮 → 全部失败（验证零干预）。
2. 点扩展图标 →「允许此页」（或控制台一键授权全网注入）。
3. 规则管理新建规则：`targetOrigin = http://api.localhost:8787`，保存后点「授权接口」。
4. 刷新 `http://localhost:3000`，点「一键跑全部 fetch 测试 / XHR 测试」 → 全部通过；「请求日志」可查看详情。
5. 先打开 `http://api.localhost:8787/seed-cookie` 种 Cookie，再点页面的「Cookie 携带检查」 → 可读到 `nf_seed` Cookie。

### 自动化 E2E（驱动本机真实 Chrome）

> 适用于 Windows + 本机已安装 Chrome 的环境。Chrome 137+ 已移除 `--load-extension` 开关，脚本改用官方 CDP `Extensions.loadUnpacked`（配 `--enable-unsafe-extension-debugging`）加载扩展，并通过 Windows Win32 API 自动点击原生权限气泡中的「允许」按钮。

前置：先在另一个终端运行 `pnpm verify:server`，并先 `pnpm build`。

```bash
pnpm test:e2e
```

自动完成：零权限零干预 → UI 表单建规则 → 原生权限气泡点击允许 → 预检绕过且 OPTIONS=0 → 自定义头/Origin/FormData/二进制/204 → XHR 事件链/abort/fetch AbortError → Cookie 携带 → 日志面板 → 撤销权限后恢复 CORS 拦截（共 24 项断言）。

## 为第二期「修改接口响应」预留的位置

后台响应在 `lib/background-proxy.ts` 的 `executeProxyRequest` 拿到后、回传给页面之前，是天然的响应改写切入点；`CorsRule` 类型也可以直接扩展响应改写配置字段。
