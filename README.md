# net-forge

基于 **WXT + Vue 3 + TypeScript** 的 Chrome MV3 扩展：支持**后台代发允许跨域**与**接口响应改写 / Mock**。

- **允许跨域（后台代发）**：绕过 CORS 预检（OPTIONS）、跨域响应头校验、页面 CSP `connect-src` 与 HTTPS→HTTP Mixed Content 限制。
- **响应改写**：支持改状态码、整体 Mock、JSON 字段路径增删改、文本/正则替换、改响应头与动态模板变量，支持从真实请求日志「一键存为 Mock」。
- **最小权限**：所有站点权限均使用 **`optional_host_permissions`** 运行时按需申请/撤销，安装时不包含任何静态 `host_permissions`。

## 快速开始

```bash
pnpm install
pnpm build
```

1. 打开 Chrome `chrome://extensions`，开启右上角「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择 `.output/chrome-mv3` 目录。
3. 点击工具栏 `NF` 图标进入 Popup，或点「选项」打开 **Options 完整标签页**（`open_in_tab: true`），配置规则并授权。

> **两类规则在界面上独立分开展示**：Popup 中「响应改写规则」（紫色主题卡片）与「跨域代发规则」分开为两个独立区块，Options 中对应「响应改写」与「跨域代发」两个并列 Tab。
> - **响应改写规则**：改接口返回内容用这里即可，服务端已支持 CORS 时无需任何代发规则或接口授权。勾选框 = 是否启用此改写规则。
> - **跨域代发规则**：只负责让后台代替页面发请求。代发真正生效需要「规则勾选启用」**且**「接口权限已授权」两个条件同时满足；若勾选了但没授接口权限，列表会直接标注「未生效·未授权」，不会误导为正在代发。

## 权限模型（两层独立权限）

| 权限类型 | 作用 | 推荐用法 |
|---|---|---|
| **网页注入权限** | 决定能否在「前端网页」中运行脚本以接管 `fetch` / `XMLHttpRequest`（代发和本地直连改写都需要） | 在「权限管理」点「授权所有网页注入权限」（即 `http://*/*` + `https://*/*`），或按具体前端域精确授权 |
| **接口代发权限** | 决定扩展后台 `fetch` 能对哪个「目标接口域」免 CORS 发送请求 | 在规则列表点击「授权接口」或「一键授权全部未授权接口」，仅授予该目标 Origin |

> 即使开启了全网网页注入权限，**只有命中已启用跨域代发规则或响应改写规则的 URL** 才会被接管；其他请求一律直接调用原生 `fetch` / 原生 XHR，零额外读取。后台生成任何 `Origin` 改写 DNR session 规则时也固定带 `tabIds: [-1]`，绝不会影响页面原生直连流量。

## 跨域代发规则配置说明

- **目标接口 Origin**（必填）：如 `https://api.example.com`。Chrome match pattern 不带端口匹配所有端口；权限按精确 Origin 申请。
- **URL 匹配模式**：支持 `*` 通配分段匹配；不含 `*` 时按子串包含匹配。
- **请求方法**：空表示全部方法；否则仅对勾选的 HTTP 方法生效。
- **Cookie 策略**：`include`（默认，携带目标域 Cookie）/ `omit` / `same-origin`。
- **Origin 改写策略**（基于 `declarativeNetRequestWithHostAccess` 的 session rules 实现）：
  - `target`（默认）：改为目标接口 Origin；`page`：改为当前发起页 Origin；`none`：移除；`custom`：自定义。
- **附加/移除请求头**：`Cookie`、`Origin`、`Host`、`Content-Length`、`Sec-*` 等禁改头会被自动过滤（`Origin` 请使用上面的策略配置）。
- **批量工具**：支持「批量添加域名」多行导入与「一键授权全部未授权接口」（多个 Origin 合并为一次原生权限气泡）。

## 响应改写（双通道）

### 双通道如何路由（自动判断，无需手动选）
- **① 后台代发通道**：请求命中了已启用的跨域代发规则时，后台 Service Worker 拿到真实响应字节后运行改写引擎再回传给页面。适用于跨域未放行 CORS、预检 403 的接口。
- **② 页面本地直连通道**：未走代发但命中响应改写规则的请求（如**同源接口**，或**服务端已放行 CORS 的跨域接口**），在 MAIN world 直接调用原生 `fetch` 拿到响应后，在页面本地运行同一个纯函数改写引擎。
  - 不需要目标接口的代发权限、不需要开启跨域代发规则；
  - 需要前端网页具备**注入权限**（在已打开的页面授权后会立即补注入到 MAIN world，**无需刷新页面**）；
  - **跨域且服务端未放行 CORS 的接口**，浏览器会在网络层拦截 `nativeFetch` 导致拿不到响应字节——只有这类接口才需要**同时配好跨域代发规则**，自动走通道 ①。

#### 跨域接口「一键开启代发」快捷配置（仅 CORS 未放行时需要）
只要改写规则的 URL 匹配填的是完整的 `http(s)://域名/...` 地址，「响应改写」会自动显示跨域通道说明与检测结果：
- **服务端已支持 CORS（接口直连本身就不报跨域错误）**：**直接保存改写规则即可生效**，走页面本地直连通道，不需要开启代发。
- **接口未通 CORS 且尚未开启代发**：规则旁和表单内提供 **「未通 CORS？一键开启代发并保存」** 兜底按钮，点一下自动弹出权限申请气泡、创建该 Origin 的跨域代发规则并保存改写规则。
- **已开启代发**：显示绿色提示「已开启跨域代发通道」，跨域接口在后台 Service Worker 拿到真实响应后改写。

### 五种结构化改写动作
一条规则内可组合多个动作，按卡片顺序依次执行；多个改写规则同时命中时，**按列表从上到下的顺序串行执行**（支持 ↑ / ↓ 调整）。

| 动作 | 作用与说明 |
|---|---|
| **修改状态码** | 改为 100~599 任意合法状态码（自动补常见默认 `statusText`）；若改为 `204 / 205 / 304`，响应体会按规范自动清空 |
| **修改 JSON 字段** | `set`（新增/覆盖）或 `delete`。路径写法：`data.role`、`a.list.0.name`（数字索引自动建数组/补位）、`data["a.b"]`（带点的 key）、`$`（替换整个 JSON 根）。值类型支持 `string / number / boolean / json` |
| **整体 Mock 响应体** | 直接返回固定 JSON 或文本；Content-Type 留空时若内容是合法 JSON 自动设为 `application/json;charset=UTF-8`，否则 `text/plain;charset=UTF-8` |
| **文本 / 正则替换** | 普通模式全局替换字符串（不解释 `$`）；正则模式支持自定义 `flags` 和 `$1` 捕获组替换 |
| **修改响应头** | 增/改/删响应头（大小写不敏感）。`Content-Length`、`Content-Encoding`、`Set-Cookie` 等底层传输头自动忽略 |

**容错策略**：若接口返回的不是合法 JSON 但配了 `jsonPath` 动作、或正则语法错误等，不会抛异常打断前端请求，而是**跳过该动作并在请求日志中显示警告（⚠）**。

### 参数匹配（URL Query / 请求体 Payload）
除了 `urlPattern` 与 `methods` 外，每条改写规则还支持**组合参数条件**（所有条件必须同时满足才命中）：
- **请求体（Payload）字段匹配**：按 JSON 路径匹配请求体字段，如 `type`、嵌套路径 `filter.type`、数组下标 `list.0.id`、`$`（匹配整个请求体根节点）。
  - **值类型严格对应**：值类型选 `JSON` 时填 `[3]` 匹配数组 `[3]`（`[3,1]` 或数字 `3` 不会命中）；若字段本身是数字 `3`，选 `number` 填 `3`（选 `number` 时也兼容 `application/x-www-form-urlencoded` 表单串 `type=3`）。
  - 支持 `等于 / 不等于 / 包含（字符串子串或数组包含元素）/ 大于 / 小于 / 正则匹配 / 存在 / 不存在` 操作符。
  - 支持一键 **「粘贴示例 JSON 自动提取条件」**：粘贴 `{"type":[3]}` 即可自动生成 `type 等于 JSON [3]` 的条件行。
- **URL 查询参数（Query String）匹配**：匹配 `?type=3&scope=special` 中的键值，不区分参数先后顺序。
- **请求体原文匹配（兜底）**：支持「原文包含字符串」和「原文正则」，用于非 JSON 自定义格式。
- **未命中即完全原生放行**：配置了参数筛选后，URL 虽匹配但参数条件不满足的请求**不会进入改写流程、不产生多余日志**，直接执行页面原生 `fetch` / 原生 `XMLHttpRequest`（即使走后台代发通道，也会把请求体传给后台精确判断后再改写）。
  - 前端页面内预读 body 时：字符串、`URLSearchParams`、`Blob`、ArrayBuffer、`FormData`、`Request`（`clone()`）均无损处理，**不会消耗或改变业务原请求体**。

### 常用筛选与链式控制
- **仅当当前状态码等于（`onlyWhenStatus`）**：例如填 `401`，只在接口返回 `401` 时执行这条规则（注意若排在后面的规则改了状态码，后续规则的 `onlyWhenStatus` 按改后状态判断）。
- **命中本规则后不再执行后续规则（`stopOnMatch`）**：适合精确 Mock 规则置顶后短路下方通用规则。

### 动态模板变量
可在 Mock 内容、JSON 新值、替换文本、自定义响应头值中使用：
- `{{now}}`：ISO 时间字符串（如 `2026-12-25T06:00:00.000Z`）
- `{{timestamp}}`：毫秒时间戳
- `{{timestampSec}}`：秒级时间戳
- `{{uuid}}`：UUID v4
- `{{randomInt:min,max}}`：指定闭区间随机整数（如 `{{randomInt:1,100}}`）
- `{{randomString:len}}`：指定长度的随机字母数字串

### 日志联动：改写对比 + 一键存为 Mock
- 「请求日志」同时记录**后台代发**与**被改写的本地直连**请求（标注「已改写」「直连」徽标）。
- 状态码变化显示为 `原始→最终`（如 `401→200`）；展开详情可并列查看**改写后响应**与**原始响应**。
- 点击任意日志详情中的 **「存为 Mock 规则」**：自动跳到「响应改写」Tab 打开预填表单（URL 路径、方法、原始状态码、格式化后的原始 JSON Body、Content-Type 均已填好），并默认开启 `stopOnMatch`。若原始接口是非 200（如 401），预填动作会保留 `setStatus=401`，需要改为成功响应时可在表单里手动调整后再保存。
- 表单内置 **「改写预览测试」** 折叠面板，保存前可粘贴任意模拟响应实时验证改写结果与警告。

## 架构与数据流

```
[MAIN world: content-scripts/main-world.js]
  hook window.fetch / XMLHttpRequest.prototype（严格 readyState 1->2->3->4、timeout、abort）
  ├─ 命中跨域代发（目标 Origin 已授权且规则启用） ──► window.postMessage → bridge → Port
  └─ 未走代发但命中响应改写规则 ─────────────────► nativeFetch / 原生参数直连 → 本地纯函数改写 → 上报日志

[ISOLATED: content-scripts/bridge.js]
  window.postMessage ↔ chrome.runtime Port('nf-proxy') 双向桥接
  同步广播代发粗筛 origins 与启用的响应改写规则到 MAIN world；转发本地直连改写日志

[Service Worker: background.js]
  ① 精确匹配代发规则（URL 模式 + 方法）+ chrome.permissions.contains 权限复核
  ② 清洗禁改头 / 合并自定义头；下发/维护 DNR Origin session 规则
  ③ fetch(url, ...)（扩展 origin + host_permissions 免 CORS、免预检）
  ④ 运行 lib/response-rewriter.ts（后台改写）
  ⑤ 结果 base64 回传 + 写入 storage.session 日志（最多 200 条，含改写前后对比）
```

核心设计：**`lib/response-rewriter.ts` 是无 `eval` / `new Function`、无 DOM 依赖的纯函数**，因此既能安全跑在 MV3 Service Worker 中（扩展 CSP 禁 `eval`），也能跑在任意严格 CSP 的页面 MAIN world 中（不受目标网站 `script-src` 禁 `unsafe-eval` 限制）。

Content script 使用 `chrome.scripting.registerContentScripts` 动态注册（`registration: 'runtime'`）：
- `world: 'MAIN'` 与 `ISOLATED` 分别由 Chrome 原生注入，不受页面 CSP `script-src` 限制；
- `runAt: 'document_start'`，在页面框架缓存 `window.fetch` 前完成 hook；
- `persistAcrossSessions: false`，`matches` 实时取当前已授予的 host 权限集合；权限被撤销或清空时立即注销对应脚本；
- 新授权后自动向已打开的匹配标签页补注入脚本（若第三方库在注入前已缓存原生 `fetch` 引用，请刷新页面一次）。

## 已知边界（设计取舍）

- **DevTools Network 可见性**：后台代发产生的真实请求不在页面 DevTools Network 显示，请在扩展的「请求日志」Tab（或 Service Worker DevTools）查看；本地直连改写会显示在页面 Network 中，但响应面板展示的是网络原始响应（改写发生在 JS 层）。
- **流式响应（SSE / chunked）**：缓冲完整响应后一次性改写并返回，**暂不支持 AI 打字机类流式接口**。
- **不拦截**：WebSocket、Web Worker 内的 `fetch`、`<script>`/`<img>` 资源加载、页面 Service Worker 内的请求。
- **第三方 Cookie**：跨站（非同站）请求受 Chrome `SameSite` 与第三方 Cookie 政策限制；`localhost` 不同端口属于 same-site，`include` 可正常携带 `Lax` Cookie。
- **XHR 本地上传进度**：走本地直连改写通道的 XHR 会上传完成后模拟 `progress`/`load`，不支持实时 `upload.onprogress`。

## 本地测试与验证

### 单元测试 & 类型检查

```bash
pnpm compile   # vue-tsc 类型检查
pnpm test      # Vitest 纯函数单测（规则、权限、禁改头、base64、DNR、响应改写引擎与容错）
```

### 端到端验证服务器 + 页面

```bash
pnpm verify:server
```

- 前端页 `http://localhost:3000`：带严格 CSP（`connect-src 'self'`）的测试面板，提供 fetch / XHR 一键测试；同源接口 `GET http://localhost:3000/local/api/user` 供本地直连改写测试。
- API `http://api.localhost:8787`：所有 `OPTIONS` 预检**故意返回 403 且无 CORS 响应头**，正常响应不带 CORS 头。
  - `GET /api/auth-profile` 固定返回 **401** JSON（`token expired`），供鉴权改写测试。
  - Chrome 会自动将 `*.localhost` 解析到 `127.0.0.1`，无需修改 hosts；Node 脚本内直连请用 `http://127.0.0.1:8787`。

### 自动化 E2E（驱动本机真实 Chrome）

> 适用于 Windows + 本机已安装 Chrome 的环境。Chrome 137+ 已移除 `--load-extension` 开关，脚本改用官方 CDP `Extensions.loadUnpacked`（配 `--enable-unsafe-extension-debugging`）加载扩展，并通过 Windows UI Automation（`InvokePattern.Invoke`）精准点击**本次测试实例**（按临时 `user-data-dir` 校验进程 PID）权限气泡中的「允许」按钮——不移动全局鼠标光标，也不会误触用户正在使用的其他浏览器窗口。

前置：先在另一个终端运行 `pnpm verify:server`，并先 `pnpm build`。

```bash
pnpm test:e2e
```

自动覆盖（共 **60 项断言**）：
零权限零干预 → UI 建跨域规则 → 原生权限气泡点击允许 → 预检绕过且服务端 `OPTIONS=0` → 自定义头/Origin/FormData/二进制/204 → XHR 事件链/`onreadystatechange === 4`/`timeout`/`abort`/`AbortError` → Cookie 携带 → 日志详情 → **响应改写（代发通道改 401 为 200 并改 JSON 字段与响应头、同源本地直连 XHR 状态机严格 [1,2,3,4] 改写、日志改写对比与「存为 Mock」闭环、`stopOnMatch` 短路、停用恢复原始响应、跨域规则「一键开启代发并授权保存」、已放行 CORS 的跨域接口在不开代发情况下走本地直连改写 `fetch`/XHR 及已打开页面授权后免刷新即时注入）→ **参数匹配（粘贴示例 JSON 自动提取 `type:[3]` 条件，Payload 匹配的 fetch/XHR/Request clone 安全预读与未命中原生直连隔离、URL Query 参数匹配）** → 撤销权限后恢复 CORS 拦截 → Popup 改写规则独立分块与未授权代发规则「未生效」标识。
