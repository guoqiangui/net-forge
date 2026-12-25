import http from 'node:http';

const PAGE_PORT = Number(process.env.PAGE_PORT || 3000);
const CORS_PAGE_PORT = Number(process.env.CORS_PAGE_PORT || 3001);
const API_PORT = Number(process.env.API_PORT || 8787);
const API_HOST = `http://api.localhost:${API_PORT}`;

/** 服务端记录：帮助测试页面判断「预检是否真的没发出去」 */
const stats = {
  optionsCount: 0,
  optionsPaths: [],
  lastReqHeaders: {},
  lastReqOrigin: null,
  lastReqCookie: null,
  localUserHits: 0,
  authProfileHits: 0,
  corsMeHits: 0,
  menusHits: 0,
  lastMenusBody: '',
};

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>net-forge 跨域验证页（严格 CSP）</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; max-width: 1060px; margin: 24px auto; padding: 0 16px; color: #1e293b; }
    h1 { font-size: 20px; margin-bottom: 4px; }
    .sub { color: #64748b; font-size: 13px; margin-bottom: 16px; }
    .note { background: #fffbeb; border: 1px solid #fcd34d; color: #92400e; padding: 10px 14px; border-radius: 8px; font-size: 13px; line-height: 1.6; margin-bottom: 16px; }
    .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
    button { text-align: left; background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px 12px; cursor: pointer; font-size: 13px; }
    button:hover { background: #f8fafc; border-color: #6366f1; }
    button strong { display: block; font-size: 13.5px; margin-bottom: 3px; }
    button span { color: #64748b; font-size: 12px; }
    pre { background: #0f172a; color: #e2e8f0; padding: 14px; border-radius: 8px; font-size: 12px; max-height: 480px; overflow: auto; white-space: pre-wrap; word-break: break-all; }
    .row { display: flex; gap: 10px; align-items: center; margin: 12px 0; }
    .row button { text-align: center; }
  </style>
</head>
<body>
  <h1>net-forge 跨域验证页</h1>
  <div class="sub">当前页面 Origin：<code id="origin"></code> ｜ API 地址：<code id="api"></code></div>
  <div class="note">
    本页面设置了严格 CSP：<code>connect-src 'self'</code>。未启用扩展代发时，下面所有跨源请求都会被浏览器 CORS 和 CSP 双重拦截（显示 ❌ 失败属正常预期）。<br/>
    启用扩展后：还需要在本机 hosts 中能将 <code>api.localhost</code> 解析到 <code>127.0.0.1</code>（现代 Chrome 会自动把 *.localhost 解析到 127.0.0.1，无需手改 hosts）。
  </div>
  <div class="row">
    <button onclick="runSuite('fetch')"><strong>▶ 一键跑全部 fetch 测试</strong><span>顺序执行下面所有 fetch 用例并汇总</span></button>
    <button onclick="runSuite('xhr')"><strong>▶ 一键跑全部 XHR 测试</strong><span>使用 XMLHttpRequest 验证 axios 默认路径</span></button>
    <button onclick="seedCookieDirect()"><strong>🍪 种下 Cookie</strong><span>通过顶级窗口打开 seed-cookie 页设置 SameSite=Lax Cookie（跨标签自动开启）</span></button>
    <button onclick="window.open('${API_HOST}/seed-cookie', '_blank')"><strong>↗ 新标签打开种 Cookie</strong><span>手动打开一次后回来点 Cookie 测试</span></button>
  </div>
  <div class="grid">
    <button onclick="test('preflight')"><strong>1. POST 预检返回 403 + JSON 请求体</strong><span>原生必然失败；代发成功且不发送 OPTIONS</span></button>
    <button onclick="test('json-auth')"><strong>2. POST JSON + 自定义头 X-Token</strong><span>要求 Content-Type: application/json 且 X-Token: secret</span></button>
    <button onclick="test('origin')"><strong>3. Origin 改写检查</strong><span>返回服务端实际收到的 Origin 头</span></button>
    <button onclick="test('cookie')"><strong>4. Cookie 携带检查</strong><span>返回服务端收到的 Cookie（需先点上方种 Cookie）</span></button>
    <button onclick="test('formdata')"><strong>5. FormData 上传</strong><span>multipart/form-data boundary 透传</span></button>
    <button onclick="test('echo-binary')"><strong>6. 二进制字节透传</strong><span>发送非 ASCII 字节，校验返回长度与内容</span></button>
  </div>
  <h3>输出日志</h3>
  <pre id="out">等待测试…</pre>
  <script>
    const API = '${API_HOST}';
    document.getElementById('origin').textContent = location.origin;
    document.getElementById('api').textContent = API;
    const outEl = document.getElementById('out');

    function print(title, ok, detail) {
      const line = (ok ? '✅ ' : '❌ ') + title + '\\n   ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) + '\\n';
      outEl.textContent = (outEl.textContent === '等待测试…' ? '' : outEl.textContent) + line + '\\n';
      console.log(title, ok, detail);
    }

    function xhrSend({ method, url, headers = {}, body = null, responseType = '', timeout = 15000 }) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, url, true);
        if (responseType) xhr.responseType = responseType;
        xhr.timeout = timeout;
        for (const [k, v] of Object.entries(headers)) {
          try { xhr.setRequestHeader(k, v); } catch (e) {}
        }
        xhr.onload = () => {
          let data = xhr.response;
          if (!responseType || responseType === 'text') {
            try { data = JSON.parse(xhr.responseText); } catch {}
          }
          resolve({ status: xhr.status, data, headers: xhr.getAllResponseHeaders() });
        };
        xhr.onerror = () => reject(new Error('XHR network error (CORS/CSP/Network)'));
        xhr.ontimeout = () => reject(new Error('XHR timeout'));
        xhr.send(body);
      });
    }

    async function doRequest(kind, method, path, headers = {}, body = null, opts = {}) {
      const url = API + path;
      if (kind === 'xhr') {
        return xhrSend({ method, url, headers, body, ...opts });
      }
      const res = await fetch(url, {
        method,
        headers,
        body,
        credentials: opts.credentials || 'include',
      });
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('json') ? await res.json() : await res.text();
      return { status: res.status, data };
    }

    const CASES = [
      { key: 'preflight', method: 'POST', path: '/api/preflight-fail', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hello: 'preflight' }), check: (r) => r.status === 200 && r.data.ok === true },
      { key: 'json-auth', method: 'POST', path: '/api/json-auth', headers: { 'Content-Type': 'application/json', 'X-Token': 'secret' }, body: JSON.stringify({ name: 'net-forge' }), check: (r) => r.status === 200 && r.data.authOk === true },
      { key: 'origin', method: 'POST', path: '/api/check-origin', headers: { 'Content-Type': 'text/plain' }, body: 'ping', check: (r) => r.status === 200 && typeof r.data.origin === 'string' },
      { key: 'cookie', method: 'GET', path: '/api/cookie', headers: {}, body: null, check: (r) => r.status === 200 && r.data.hasSeedCookie === true },
      { key: 'formdata', method: 'POST', path: '/api/echo', headers: {}, body: (() => { const fd = new FormData(); fd.append('field1', '中文值'); fd.append('file', new Blob(['abc123'], { type: 'text/plain' }), 'a.txt'); return fd; })(), check: (r) => r.status === 200 && r.data.byteLength > 0 },
      { key: 'echo-binary', method: 'POST', path: '/api/echo', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array([0, 1, 2, 127, 128, 255, 13, 10]), check: (r) => r.status === 200 && r.data.byteLength === 8 },
    ];

    async function test(key, kind = 'fetch') {
      const c = CASES.find(x => x.key === key);
      if (!c) return;
      try {
        const r = await doRequest(kind, c.method, c.path, c.headers, c.body);
        const pass = c.check(r);
        print('[' + kind.toUpperCase() + '] ' + key, pass, { status: r.status, ...({ body: r.data }) });
      } catch (e) {
        print('[' + kind.toUpperCase() + '] ' + key, false, String(e && e.message || e) + ' （若是未开启扩展的预期拦截，此为正常现象）');
      }
    }

    async function runSuite(kind) {
      outEl.textContent = '';
      print('=== 开始 ' + kind.toUpperCase() + ' 测试套件 ===', true, '页面 Origin: ' + location.origin);
      for (const c of CASES) {
        await test(c.key, kind);
      }
    }

    function seedCookieDirect() {
      // 同源策略不允许跨源 JS fetch 读取响应时种 cookie 且受 CSP 限制，使用隐藏窗口或新标签最可靠
      const w = window.open('${API_HOST}/seed-cookie', '_blank', 'width=500,height=300');
      if (!w) print('弹窗被拦截', false, '请手动点击右上角「新标签打开种 Cookie」');
    }
  </script>
</body>
</html>`;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
    // 故意不加任何 Access-Control-Allow-* 头
  });
  res.end(body);
}

const pageServer = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://localhost:${PAGE_PORT}`);
  // 同源 JSON 接口：验证「本地直连改写通道」（无跨域、无需代发权限）
  if (urlObj.pathname === '/local/api/user') {
    stats.localUserHits += 1;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Local-Tag': 'original',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ code: 0, data: { name: 'Alice', role: 'user' }, ts: Date.now() }));
    return;
  }
  if (req.url === '/' || req.url.startsWith('/index.html')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      // 严格 CSP：禁止连任何非 self 的源（验证后台代发绕过页面 CSP connect-src）
      'Content-Security-Policy': "default-src 'self'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:",
      'Cache-Control': 'no-store',
    });
    res.end(PAGE_HTML);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

// 模拟「服务端已支持跨域」的前端业务站点（无严格 CSP，跨源由接口返回 CORS 头放行）
const corsPageHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><title>CORS 业务系统模拟页</title></head>
<body><h3>CORS Business SPA (port ${CORS_PAGE_PORT})</h3><p>页面地址：${'http://localhost:' + CORS_PAGE_PORT}</p></body></html>`;

const corsPageServer = http.createServer((req, res) => {
  if (req.url === '/' || req.url.startsWith('/index.html') || req.url.startsWith('/login')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(corsPageHtml);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

const apiServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://api.localhost:${API_PORT}`);
  const pathname = url.pathname;
  stats.lastReqHeaders = { ...req.headers };
  stats.lastReqOrigin = req.headers.origin ?? null;
  stats.lastReqCookie = req.headers.cookie ?? null;

  if (req.method === 'OPTIONS') {
    // 已支持 CORS 的接口：预检正常 204 放行
    if (pathname === '/api/cors-me' || pathname === '/permission/v1/currentUser/menus') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': req.headers.origin || '*',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Token',
        'Access-Control-Allow-Credentials': 'true',
      });
      res.end();
      return;
    }
    stats.optionsCount += 1;
    stats.optionsPaths.push(pathname);
    console.log(`[API] 收到 OPTIONS 预检请求: ${pathname} -> 返回 403（拒绝预检）`);
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Preflight forbidden by server policy');
    return;
  }

  if (pathname === '/seed-cookie') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': 'nf_seed=hello-net-forge; Path=/; SameSite=Lax',
    });
    res.end(`<html><body style="font-family:sans-serif;padding:24px">
      <h3>✅ 已种下 Cookie：<code>nf_seed=hello-net-forge</code> (SameSite=Lax, domain=api.localhost)</h3>
      <p>你现在可以关闭本标签页，回到验证页面点击「4. Cookie 携带检查」。</p>
      <p><a href="/">点这里查看 API 根信息</a></p></body></html>`);
    return;
  }

  const body = await readBody(req);

  if (pathname === '/api/stats') {
    sendJson(res, 200, { stats });
    return;
  }

  if (pathname === '/api/empty-204') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === '/api/slow') {
    setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 200, { slow: true });
      }
    }, 4000);
    return;
  }

  if (pathname === '/api/auth-profile') {
    stats.authProfileHits += 1;
    sendJson(res, 401, {
      code: 40101,
      msg: 'token expired',
      data: { role: 'guest' },
    });
    return;
  }

  if (pathname === '/api/cors-me') {
    stats.corsMeHits += 1;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Credentials': 'true',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ code: 0, msg: 'ok', data: { name: 'Bob', roles: ['guest'] } }));
    return;
  }

  if (pathname === '/permission/v1/currentUser/menus') {
    stats.menusHits += 1;
    stats.lastMenusBody = body.toString('utf8');
    let types = [];
    try {
      const parsed = JSON.parse(stats.lastMenusBody);
      if (Array.isArray(parsed?.type)) types = parsed.type;
    } catch {}
    // 模拟真实权限系统：type 含 3 视为渠道管理员菜单，含 1 视为普通运营菜单，其它为空菜单
    let menus = [];
    if (types.includes(3)) menus = [{ id: 1, title: '真实渠道管理菜单' }];
    else if (types.includes(1)) menus = [{ id: 2, title: '真实普通运营菜单' }];
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Credentials': 'true',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ code: 0, data: { types, menus } }));
    return;
  }

  if (pathname === '/api/preflight-fail') {
    sendJson(res, 200, {
      ok: true,
      receivedAt: new Date().toISOString(),
      body: body.toString('utf8'),
      origin: req.headers.origin ?? null,
      optionsCountSoFar: stats.optionsCount,
    });
    return;
  }

  if (pathname === '/api/json-auth') {
    const ct = req.headers['content-type'] || '';
    const token = req.headers['x-token'];
    const ok = ct.includes('application/json') && token === 'secret';
    sendJson(res, ok ? 200 : 401, {
      authOk: ok,
      receivedContentType: ct,
      receivedToken: token ?? null,
      body: body.toString('utf8'),
    });
    return;
  }

  if (pathname === '/api/check-origin') {
    sendJson(res, 200, { origin: req.headers.origin ?? null });
    return;
  }

  if (pathname === '/api/cookie') {
    const cookie = req.headers.cookie ?? '';
    sendJson(res, 200, {
      cookie,
      hasSeedCookie: cookie.includes('nf_seed=hello-net-forge'),
    });
    return;
  }

  if (pathname === '/api/echo') {
    const ct = req.headers['content-type'] || '';
    sendJson(res, 200, {
      method: req.method,
      contentType: ct,
      byteLength: body.byteLength,
      isMultipart: ct.includes('multipart/form-data'),
      bodyPreview: ct.includes('octet-stream') ? Array.from(body.subarray(0, 32)) : body.toString('utf8').slice(0, 400),
      origin: req.headers.origin ?? null,
    });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
});

pageServer.listen(PAGE_PORT, '127.0.0.1', () => {
  console.log(`[PAGE] 前端测试页: http://localhost:${PAGE_PORT} （带严格 CSP connect-src 'self'）`);
});

corsPageServer.listen(CORS_PAGE_PORT, '127.0.0.1', () => {
  console.log(`[CORS_PAGE] CORS 业务模拟页: http://localhost:${CORS_PAGE_PORT} （无严格 CSP）`);
});

apiServer.listen(API_PORT, '127.0.0.1', () => {
  console.log(`[API] 跨域测试 API: ${API_HOST} （OPTIONS 一律返回 403，正常响应不带 CORS 头）`);
  console.log('');
  console.log('验证步骤：');
  console.log('1. 在 chrome://extensions 开启开发者模式，加载扩展目录 .output/chrome-mv3');
  console.log('2. 打开 http://localhost:3000 ，先不授权跑测试 → 应全部失败（验证零干预）');
  console.log('3. 点击扩展图标 →「允许此页」（或一键允许所有网页注入）→ 添加规则 targetOrigin=http://api.localhost:8787 并点击授权');
  console.log('4. 回到 http://localhost:3000 点「一键跑全部 fetch 测试」与「XHR 测试」');
});
