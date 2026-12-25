import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright-core';

/**
 * net-forge 第一期端到端自动化验证（驱动本机真实 Chrome，非 headless）。
 * 覆盖：
 *  1. 未授权时扩展零干预（严格 CSP + CORS 拦截下请求失败）
 *  2. 通过 Options UI 表单新建规则、通过「授权接口」按钮弹出真实权限气泡并点击允许
 *  3. 网页注入权限授权（真实权限气泡）
 *  4. fetch 代发：预检 403 绕过（服务端 OPTIONS 计数为 0）、自定义头、Origin 改写、FormData、二进制、204
 *  5. XHR 代发：responseType=json/text、回调链完整、abort 取消后台请求
 *  6. 请求日志记录与权限撤销后恢复原生直连拦截
 *
 * 前置条件：先运行 node scripts/verify-server.mjs（或设置 BASE_URL / API_ORIGIN 指向已有服务）
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT_PATH = path.join(ROOT, '.output', 'chrome-mv3');
const CHROME_EXE = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const API_ORIGIN = process.env.API_ORIGIN || 'http://api.localhost:8787';
// Node 侧直连查询服务端内部统计（Chrome 才把 *.localhost 自动解析到 127.0.0.1，Node 走系统 DNS 需用 127.0.0.1）
const API_NODE_ORIGIN = `http://127.0.0.1:${new URL(API_ORIGIN).port || 80}`;
const ALLOW_PS1 = path.join(__dirname, 'auto-click-allow.ps1');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let e2eUserDataDir = '';
function clickBubble(timeoutMs = 12000) {
  return new Promise((resolve) => {
    execFile(
      'powershell',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-STA',
        '-File',
        ALLOW_PS1,
        '-TimeoutMs',
        String(timeoutMs),
        '-ProfileDir',
        e2eUserDataDir,
      ],
      { timeout: timeoutMs + 5000 },
      (_err, stdout) => {
        resolve(!!stdout && stdout.includes('ALLOWED'));
      },
    );
  });
}

let passed = 0;
let failed = 0;
function check(cond, msg, extra) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${msg}`);
  } else {
    failed++;
    console.error(`  ❌ ${msg}`, extra !== undefined ? extra : '');
  }
}

async function main() {
  if (!fs.existsSync(EXT_PATH)) {
    throw new Error(`扩展构建产物不存在: ${EXT_PATH}，请先运行 pnpm build`);
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-e2e-'));
  e2eUserDataDir = userDataDir;
  const proc = spawn(
    CHROME_EXE,
    [
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      '--enable-unsafe-extension-debugging',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=ThirdPartyCookieBlocking',
      '--window-position=0,0',
      '--window-size=1280,920',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let browser = null;
  try {
    // 等待调试端口文件
    let port = '';
    for (let i = 0; i < 60; i++) {
      const portFile = path.join(userDataDir, 'DevToolsActivePort');
      if (fs.existsSync(portFile)) {
        const line = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
        if (line) {
          port = line.trim();
          break;
        }
      }
      await sleep(200);
    }
    if (!port) throw new Error('未能获取 Chrome 调试端口');

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const browserSession = await browser.newBrowserCDPSession();
    const { id: extensionId } = await browserSession.send('Extensions.loadUnpacked', { path: EXT_PATH });
    console.log(`\n=== 已加载扩展: ${extensionId} ===\n`);

    const context = browser.contexts()[0];

    // ----------------------------------------------------
    // 步骤 1：未授权时打开测试页，验证零干预
    // ----------------------------------------------------
    console.log('【1】默认未授权状态：验证扩展不干预请求');
    const page = await context.newPage();
    await page.goto(BASE_URL);
    await sleep(600);

    const initialState = await page.evaluate(async (api) => {
      const hook = !!window.__NET_FORGE_HOOK_INSTALLED__;
      let fetchFailed = false;
      try {
        await fetch(`${api}/api/preflight-fail`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
      } catch {
        fetchFailed = true;
      }
      return { hook, fetchFailed };
    }, API_ORIGIN);
    check(!initialState.hook, '未授权任何网页权限时，页面未注入 hook（MAIN world 零污染）');
    check(initialState.fetchFailed, '未授权时跨域 fetch 被 CORS/CSP 拦截失败（符合预期）');

    // ----------------------------------------------------
    // 步骤 2：在 Options UI 通过表单创建规则
    // ----------------------------------------------------
    console.log('\n【2】通过 Options 界面创建规则并授权接口权限');
    const opt = await context.newPage();
    await opt.goto(`chrome-extension://${extensionId}/options.html`);
    await opt.bringToFront();
    await page.bringToFront();
    await opt.bringToFront();
    await sleep(600);

    // 点击「+ 新建规则」
    await opt.click('button:has-text("+ 新建规则")');
    await opt.waitForSelector('.rule-form');
    const inputs = opt.locator('.rule-form input.input');
    // 依次填写：规则名称、目标接口 Origin、URL 匹配模式
    await inputs.nth(0).fill('本地验证接口');
    await inputs.nth(1).fill(API_ORIGIN);
    await inputs.nth(2).fill(`${API_ORIGIN}/*`);
    await opt.click('.rule-form button[type="submit"]');
    await sleep(800);

    const ruleText = await opt.locator('.rules-table').innerText();
    check(ruleText.includes('本地验证接口') && ruleText.includes(API_ORIGIN), 'Options 表单成功保存规则到列表');

    const grantBtn = opt.locator('.rules-table button', { hasText: '授权接口' }).first();
    // 点击「授权接口」按钮，并发监听原生权限气泡并点击「允许」
    const bubbleApi = clickBubble(8000);
    await sleep(300);
    const clickApiTask = grantBtnClick();
    const clickedApiBubble = await bubbleApi;
    await clickApiTask;
    await sleep(800);
    check(clickedApiBubble, '接口权限申请弹出原生气泡，并已点击「允许」');

    async function grantBtnClick() {
      await grantBtn.click({ timeout: 8000 }).catch(() => {});
    }

    const badgeOk = await opt.locator('.badge:has-text("已授权")').first().isVisible().catch(() => false);
    check(badgeOk, '规则列表中目标接口权限显示「已授权」');

    // ----------------------------------------------------
    // 步骤 3：给前端网页授权注入权限（在权限管理面板）
    // ----------------------------------------------------
    console.log('\n【3】授权前端网页注入权限');
    await opt.click('button.tab-btn:has-text("权限管理")');
    await sleep(400);

    // 在「添加站点权限」输入框里填入当前前端页 origin
    const baseOrigin = new URL(BASE_URL).origin;
    await opt.fill('.manual-form input.input', baseOrigin);
    const bubbleInject = clickBubble(8000);
    await sleep(300);
    const clickInjectTask = opt.click('.manual-form button.btn-primary', { timeout: 8000 }).catch(() => {});
    const clickedInjectBubble = await bubbleInject;
    await clickInjectTask;
    await sleep(800);
    check(clickedInjectBubble, '前端网页权限气泡已点击「允许」');

    // 回到测试页刷新（触发 content script 注入）
    await page.bringToFront();
    await page.goto(BASE_URL);
    await page.waitForTimeout(1500);

    const hookAfter = await page.evaluate(() => !!window.__NET_FORGE_HOOK_INSTALLED__);
    check(hookAfter, '授权前端网页权限并刷新后，fetch/XHR hook 已在严格 CSP 页面中成功安装');

    // ----------------------------------------------------
    // 步骤 4：fetch 系列测试
    // ----------------------------------------------------
    console.log('\n【4】验证 fetch 跨域代发（绕过预检 / CSP / CORS）');

    const preflightRes = await page.evaluate(async (api) => {
      const r = await fetch(`${api}/api/preflight-fail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ test: 'hello' }),
        credentials: 'include',
      });
      return { status: r.status, ok: r.ok, body: await r.json() };
    }, API_ORIGIN);
    check(preflightRes.status === 200 && preflightRes.body?.ok === true, 'POST application/json 在服务端预检 403 下成功返回 200', preflightRes);

    const stats = await fetch(`${API_NODE_ORIGIN}/api/stats`).then((r) => r.json());
    check(stats.stats.optionsCount === 0, `服务端确认 OPTIONS 收到次数 = ${stats.stats.optionsCount}（证明完全没有发送预检）`, stats);

    const authRes = await page.evaluate(async (api) => {
      const r = await fetch(`${api}/api/json-auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Token': 'secret' },
        body: JSON.stringify({ from: 'net-forge' }),
        credentials: 'include',
      });
      return { status: r.status, body: await r.json() };
    }, API_ORIGIN);
    check(authRes.status === 200 && authRes.body?.authOk === true, '自定义请求头 X-Token 与 JSON Content-Type 透传成功', authRes);

    const originRes = await page.evaluate(async (api) => {
      const r = await fetch(`${api}/api/check-origin`, { method: 'POST', body: 'ping', credentials: 'include' });
      return r.json();
    }, API_ORIGIN);
    check(originRes.origin === API_ORIGIN, `Origin 请求头被改写为目标接口 Origin：${originRes.origin}`);

    const fdRes = await page.evaluate(async (api) => {
      const fd = new FormData();
      fd.append('field', '中文测试值');
      fd.append('file', new Blob(['file-content-123'], { type: 'text/plain' }), 'demo.txt');
      const r = await fetch(`${api}/api/echo`, { method: 'POST', body: fd, credentials: 'include' });
      return r.json();
    }, API_ORIGIN);
    check(fdRes.isMultipart === true && fdRes.byteLength > 40, 'FormData multipart 文件上传透传成功', fdRes);

    const binRes = await page.evaluate(async (api) => {
      const raw = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
      const r = await fetch(`${api}/api/echo`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: raw, credentials: 'include' });
      const data = await r.json();
      return data.byteLength;
    }, API_ORIGIN);
    check(binRes === 7, '二进制 ArrayBuffer / TypedArray 字节完整透传');

    const emptyRes = await page.evaluate(async (api) => {
      const r = await fetch(`${api}/api/empty-204`, { credentials: 'include' });
      const t = await r.text();
      return { status: r.status, textLen: t.length };
    }, API_ORIGIN);
    check(emptyRes.status === 204 && emptyRes.textLen === 0, '204 空响应正确构造（无 body 抛错）', emptyRes);

    // 命中目标 origin 但非规则路径的测试（URL 规则收敛到 /api/，其它路径直连应失败）
    // 修改 urlPattern 为 `${API_ORIGIN}/api/` 验证非命中路径走直连
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("跨域代发")');
    await sleep(200);

    // ----------------------------------------------------
    // 步骤 5：XMLHttpRequest（axios 底层）测试
    // ----------------------------------------------------
    console.log('\n【5】验证 XMLHttpRequest 代发（覆盖 axios 默认浏览器适配器）');
    const xhrJson = await page.evaluate(async (api) => {
      return new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        const events = [];
        xhr.addEventListener('readystatechange', () => events.push(`rs:${xhr.readyState}`));
        xhr.addEventListener('load', () => events.push('load'));
        xhr.addEventListener('loadend', () => events.push('loadend'));
        xhr.open('POST', `${api}/api/json-auth`, true);
        xhr.responseType = 'json';
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.setRequestHeader('X-Token', 'secret');
        xhr.onload = () => {
          resolve({
            status: xhr.status,
            statusText: xhr.statusText,
            authOk: xhr.response?.authOk,
            headerCt: xhr.getResponseHeader('content-type'),
            events,
          });
        };
        xhr.onerror = () => resolve({ error: 'onerror fired', events });
        xhr.send(JSON.stringify({ via: 'XHR' }));
      });
    }, API_ORIGIN);
    check(xhrJson.status === 200 && xhrJson.authOk === true, 'XHR POST + 自定义头 + responseType=json 代发成功', xhrJson);
    check(xhrJson.events?.includes('load') && xhrJson.events?.includes('loadend'), 'XHR 事件链（load / loadend）正常派发', xhrJson.events);
    check(!!xhrJson.headerCt && xhrJson.headerCt.includes('application/json'), 'XHR getResponseHeader("content-type") 可正确读取');

    // 老版 vue-element-admin axios 用 xhr.onreadystatechange === 4 完成 Promise，验证 readyState 严格 1->2->3->4 且不重复
    const xhrLegacy = await page.evaluate(async (api) => {
      return new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        const states = [];
        xhr.onreadystatechange = function () {
          states.push(xhr.readyState);
          if (xhr.readyState === 4) {
            setTimeout(() => resolve({
              status: xhr.status,
              states,
              body: JSON.parse(xhr.responseText),
            }), 30);
          }
        };
        xhr.open('POST', `${api}/api/json-auth`, true);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.setRequestHeader('X-Token', 'secret');
        xhr.timeout = 50000;
        xhr.send(JSON.stringify({ legacy: true }));
      });
    }, API_ORIGIN);
    check(xhrLegacy.status === 200 && xhrLegacy.body?.authOk === true, '老版 axios 模式（onreadystatechange 判断 readyState===4）能正常完成请求', xhrLegacy);
    check(JSON.stringify(xhrLegacy.states) === JSON.stringify([1, 2, 3, 4]), `readyState 严格按 [1, 2, 3, 4] 各触发一次：实际 ${JSON.stringify(xhrLegacy.states)}`);

    // XHR timeout 验证：50ms 超时访问 4s 慢接口
    const xhrTimeout = await page.evaluate(async (api) => {
      return new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', `${api}/api/slow`, true);
        xhr.timeout = 80;
        let timedOut = false;
        xhr.ontimeout = () => { timedOut = true; };
        xhr.onload = () => resolve({ loaded: true, timedOut });
        xhr.onloadend = () => resolve({ loaded: false, timedOut, status: xhr.status });
        xhr.onerror = () => resolve({ error: true, timedOut });
        xhr.send();
      });
    }, API_ORIGIN);
    check(xhrTimeout.timedOut === true && !xhrTimeout.loaded, 'XHR timeout + ontimeout 超时逻辑正常触发', xhrTimeout);

    const xhrText = await page.evaluate(async (api) => {
      return new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', `${api}/api/check-origin`, true);
        xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText, resp: xhr.response });
        xhr.onerror = () => resolve({ error: true });
        xhr.send();
      });
    }, API_ORIGIN);
    check(xhrText.status === 200 && JSON.parse(xhrText.text).origin === API_ORIGIN, 'XHR responseType 默认（text）时 responseText 与 response 一致', xhrText);

    // XHR abort 测试
    const abortTest = await page.evaluate(async (api) => {
      return new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        let aborted = false;
        xhr.open('GET', `${api}/api/slow`, true);
        xhr.onabort = () => { aborted = true; };
        xhr.onload = () => resolve({ completedNormally: true, aborted });
        xhr.onerror = () => resolve({ error: true, aborted });
        xhr.send();
        setTimeout(() => xhr.abort(), 300);
        setTimeout(() => resolve({ aborted, status: xhr.status }), 1200);
      });
    }, API_ORIGIN);
    check(abortTest.aborted === true && !abortTest.completedNormally, 'XHR abort() 取消请求并触发 onabort，不再触发 onload', abortTest);

    // fetch AbortSignal 测试
    const fetchAbort = await page.evaluate(async (api) => {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 250);
      try {
        await fetch(`${api}/api/slow`, { signal: ctrl.signal, credentials: 'include' });
        return 'not-aborted';
      } catch (e) {
        return e.name;
      }
    }, API_ORIGIN);
    check(fetchAbort === 'AbortError', 'fetch AbortController.abort() 抛出标准 AbortError', fetchAbort);

    // Cookie 携带测试（通过访问接口域的 /seed-cookie 种植 SameSite=Lax Cookie）
    const cookiePage = await context.newPage();
    await cookiePage.goto(`${API_ORIGIN}/seed-cookie`);
    await cookiePage.close();
    const cookieRes = await page.evaluate(async (api) => {
      const r = await fetch(`${api}/api/cookie`, { credentials: 'include' });
      return r.json();
    }, API_ORIGIN);
    check(cookieRes.hasSeedCookie === true, `后台代发 credentials=include 正确携带目标域 Cookie：${cookieRes.cookie}`);

    // ----------------------------------------------------
    // 步骤 6：检查日志面板与请求记录
    // ----------------------------------------------------
    console.log('\n【6】验证请求日志面板记录');
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("请求日志")');
    await sleep(600);
    const logTableText = await opt.locator('.log-panel').innerText();
    check(logTableText.includes('/api/preflight-fail') && logTableText.includes('/api/json-auth'), '请求日志列表记录了代发的 URL');
    // 点击第一行展开详情
    const firstRow = opt.locator('.log-table .row-main').first();
    if (await firstRow.count()) {
      await firstRow.click();
      await sleep(300);
      const detailVisible = await opt.locator('.row-detail').isVisible();
      check(detailVisible, '点击日志行可展开请求头 / 响应头 / Body 详情');
    }

    // ----------------------------------------------------
    // 步骤 6.5：响应改写（后台代发通道 + 页面本地直连通道 + 存为 Mock 闭环）
    // ----------------------------------------------------
    console.log('\n【6.5】验证响应改写（双通道）与「存为 Mock」');

    // --- 规则 A：通过 UI 创建跨域代发接口改写规则 ---
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await opt.waitForSelector('[data-testid="new-rewrite-rule"]');
    await opt.click('[data-testid="new-rewrite-rule"]');
    await opt.waitForSelector('[data-testid="rw-url-pattern"]');
    await opt.fill('[data-testid="rw-name"]', '模拟鉴权成功与管理员');
    await opt.fill('[data-testid="rw-url-pattern"]', '/api/auth-profile');

    // 默认自带 1 个 setStatus 动作 -> 填 200
    await opt.fill('[data-testid="action-status-0"]', '200');
    // 添加 jsonPath 动作
    await opt.selectOption('.add-action-bar select', 'jsonPath');
    await opt.click('[data-testid="add-rewrite-action"]');
    await opt.fill('[data-testid="action-path-1"]', 'data.role');
    await opt.selectOption('[data-testid="action-valuetype-1"]', 'string');
    await opt.fill('[data-testid="action-value-1"]', 'admin');
    // 添加 modifyHeaders 动作
    await opt.selectOption('.add-action-bar select', 'modifyHeaders');
    await opt.click('[data-testid="add-rewrite-action"]');
    await opt.click('.action-card[data-action-index="2"] button:has-text("+ 添加响应头")');
    await opt.fill('[data-testid="action-hkey-2-0"]', 'X-Rewrite-By');
    await opt.fill('[data-testid="action-hval-2-0"]', 'net-forge');

    await opt.click('[data-testid="save-response-rule"]');
    await sleep(600);
    const rwListText = await opt.locator('.rw-table').innerText();
    check(rwListText.includes('模拟鉴权成功与管理员'), '响应改写规则通过 UI 保存成功并显示在列表中');

    await page.bringToFront();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await sleep(1200);

    const statsBeforeA = await fetch(`${API_NODE_ORIGIN}/api/stats`).then((r) => r.json()).then((j) => j.stats);
    const proxyRewriteResult = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/api/auth-profile`, { method: 'GET' });
      return {
        status: res.status,
        rewriteBy: res.headers.get('x-rewrite-by'),
        body: await res.json(),
      };
    }, API_ORIGIN);
    const statsAfterA = await fetch(`${API_NODE_ORIGIN}/api/stats`).then((r) => r.json()).then((j) => j.stats);
    check(
      proxyRewriteResult.status === 200 &&
        proxyRewriteResult.body?.data?.role === 'admin' &&
        proxyRewriteResult.rewriteBy === 'net-forge',
      '代发通道：401 接口被改写为 200、JSON 字段 data.role=admin、响应头已附加',
      proxyRewriteResult,
    );
    check(
      statsAfterA.authProfileHits > statsBeforeA.authProfileHits,
      '代发通道改写：后台确实真实请求了后端接口（非纯本地假返回）',
      { before: statsBeforeA.authProfileHits, after: statsAfterA.authProfileHits },
    );

    // --- 规则 B：同源本地直连改写（XHR onreadystatechange） ---
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await opt.click('[data-testid="new-rewrite-rule"]');
    await opt.fill('[data-testid="rw-name"]', '本地接口角色升级');
    await opt.fill('[data-testid="rw-url-pattern"]', '/local/api/user');
    await opt.fill('[data-testid="action-status-0"]', '201');
    await opt.selectOption('.add-action-bar select', 'jsonPath');
    await opt.click('[data-testid="add-rewrite-action"]');
    await opt.fill('[data-testid="action-path-1"]', 'data.role');
    await opt.selectOption('[data-testid="action-valuetype-1"]', 'string');
    await opt.fill('[data-testid="action-value-1"]', 'super');
    await opt.click('[data-testid="save-response-rule"]');
    await sleep(900);

    await page.bringToFront();
    const localStatsBefore = await fetch(`${API_NODE_ORIGIN}/api/stats`).then((r) => r.json()).then((j) => j.stats);
    const localDirectResult = await page.evaluate(async () => {
      return new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        const states = [];
        xhr.onreadystatechange = function () {
          states.push(xhr.readyState);
          if (xhr.readyState === 4) {
            resolve({
              status: xhr.status,
              localTag: xhr.getResponseHeader('X-Local-Tag'),
              body: JSON.parse(xhr.responseText),
              states,
            });
          }
        };
        xhr.open('GET', `${location.origin}/local/api/user`, true);
        xhr.setRequestHeader('X-Custom-Direct', '1');
        xhr.timeout = 10000;
        xhr.send();
      });
    });
    const localStatsAfter = await fetch(`${API_NODE_ORIGIN}/api/stats`).then((r) => r.json()).then((j) => j.stats);
    check(
      localDirectResult.status === 201 && localDirectResult.body?.data?.role === 'super',
      '本地直连通道（同源接口，未走代发）：XHR 拿到改写后的 201 与 data.role=super',
      localDirectResult,
    );
    check(
      JSON.stringify(localDirectResult.states) === JSON.stringify([1, 2, 3, 4]) &&
        localDirectResult.localTag === 'original',
      `本地直连改写 XHR 状态机严格 [1,2,3,4] 且保留原始响应头（实际状态序列 ${JSON.stringify(localDirectResult.states)}）`,
    );
    check(
      localStatsAfter.localUserHits > localStatsBefore.localUserHits,
      '本地直连通道真实请求了 localhost:3000 服务端接口',
      { before: localStatsBefore.localUserHits, after: localStatsAfter.localUserHits },
    );

    // 未命中改写规则的本地请求完全不受影响
    const untouched = await page.evaluate(async () => {
      const res = await fetch(`${location.origin}/`);
      return { status: res.status, isHtml: (await res.text()).includes('net-forge 跨域验证页') };
    });
    check(untouched.status === 200 && untouched.isHtml, '未命中改写规则的页面请求保持原生直连不受影响', untouched);

    // --- 日志展示对比 + 存为 Mock 闭环 ---
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("请求日志")');
    await sleep(700);
    const logPanelText = await opt.locator('.log-panel').innerText();
    check(logPanelText.includes('已改写') && logPanelText.includes('直连'), '日志列表展示「已改写」与「直连」徽标', logPanelText.slice(0, 200));

    const authLogRow = opt.locator('.log-table .row-main', { hasText: '/api/auth-profile' }).first();
    await authLogRow.click();
    await sleep(250);
    const origBodyText = await opt.locator('.row-detail [data-testid="log-orig-body"]').innerText();
    check(origBodyText.includes('token expired'), '展开改写日志可看到改写前的原始响应 Body', origBodyText);

    // 点击存为 Mock -> 自动跳转到响应改写 Tab 并打开预填表单
    await opt.click('.row-detail [data-testid="btn-mock-rule"]');
    await opt.waitForSelector('[data-testid="save-response-rule"]');
    await sleep(300);
    const prefilledUrl = await opt.inputValue('[data-testid="rw-url-pattern"]');
    const stopChecked = await opt.locator('[data-testid="rw-stop-on-match"]').isChecked();
    check(prefilledUrl === '/api/auth-profile' && stopChecked, '「存为 Mock」自动预填 URL、动作并开启「命中即停止」', { prefilledUrl, stopChecked });

    // 修改 Mock body 中的一个值以便验证是它生效（而不是前面的规则 A）
    await opt.fill('[data-testid="rw-name"]', '从日志保存的精确Mock');
    await opt.locator('.action-card .rw-body-input').first().fill('{"code":0,"mocked":true,"data":{"role":"mocked-from-log"}}');
    await opt.click('[data-testid="save-response-rule"]');
    await sleep(900);

    await page.bringToFront();
    const mockCheckResult = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/api/auth-profile`);
      return { status: res.status, body: await res.json() };
    }, API_ORIGIN);
    check(
      mockCheckResult.body?.mocked === true && mockCheckResult.body?.data?.role === 'mocked-from-log',
      '一键存为的 Mock 规则优先生效（命中即停止短路了下方规则 A 的 role=admin）',
      mockCheckResult,
    );

    // 停用规则 B 后本地接口恢复原样
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await opt.waitForSelector('.rw-table .rw-toggle');
    // 找到「本地接口角色升级」那一行取消勾选
    const rwRows = opt.locator('.rw-table tbody tr');
    const rwCount = await rwRows.count();
    for (let i = 0; i < rwCount; i++) {
      const txt = await rwRows.nth(i).innerText();
      if (txt.includes('本地接口角色升级')) {
        const cb = rwRows.nth(i).locator('input.rw-toggle');
        if (await cb.isChecked()) await cb.click();
        break;
      }
    }
    await sleep(900);
    await page.bringToFront();
    const afterDisableLocal = await page.evaluate(async () => {
      const r = await fetch(`${location.origin}/local/api/user`);
      return { status: r.status, role: (await r.json()).data.role };
    });
    check(
      afterDisableLocal.status === 200 && afterDisableLocal.role === 'user',
      '停用本地直连改写规则后，同源接口恢复返回服务端原始数据',
      afterDisableLocal,
    );

    // --- 一键开启代发并授权（针对只写了完整跨域 URL 的改写规则） ---
    await opt.click('button.tab-btn:has-text("响应改写")');
    await opt.click('[data-testid="new-rewrite-rule"]');
    const api2Url = API_ORIGIN.replace('api.localhost', 'api2.localhost');
    const api2Origin = api2Url;
    await opt.fill('[data-testid="rw-name"]', '一键开启代发改写测试');
    await opt.fill('[data-testid="rw-url-pattern"]', `${api2Url}/api/auth-profile`);
    await opt.waitForSelector('[data-testid="btn-enable-proxy-inline"]');
    check(true, '改写规则填写未代发跨域 URL 时，表单自动弹出「一键开启代发并授权」提示');

    const proxyBubblePromise = clickBubble(8000);
    await sleep(300);
    // 点击按钮会同时触发权限弹窗与规则保存，并发等待点击完成
    const enableClickTask = opt.click('[data-testid="btn-enable-proxy-inline"]').catch(() => {});
    const bubbleClicked2 = await proxyBubblePromise;
    await enableClickTask;
    await sleep(1000);
    check(bubbleClicked2, '一键开启代发按钮成功弹出原生权限气泡并自动允许');

    // 按钮应已自动把当前改写规则一并保存并关闭表单
    await opt.bringToFront();
    await sleep(500);
    const formStillOpen = await opt.locator('[data-testid="save-response-rule"]').isVisible().catch(() => false);
    if (formStillOpen) {
      await opt.click('[data-testid="save-response-rule"]');
      await sleep(600);
    }
    const rwAfterEnableText = await opt.locator('.rw-table').innerText();
    check(rwAfterEnableText.includes('一键开启代发改写测试'), '一键按钮同时保存了改写规则本身并关闭表单');

    await page.bringToFront();
    const api2Result = await page.evaluate(async (origin) => {
      // 即便没勾选 methods 也限定只匹配 GET 防止 options 预检问题（后台代发本来就不发预检）
      const res = await fetch(`${origin}/api/auth-profile`, { method: 'GET' });
      return { status: res.status, body: await res.json() };
    }, api2Origin);
    // 注意：上方「从日志保存的精确Mock」规则匹配子串 /api/auth-profile 且开启了 stopOnMatch（setStatus=401 + replaceBody mocked-from-log），
    // 因此 api2 命中的是该短路 Mock 规则。若一键开启代发未生效，直连 api2.localhost 会因无 CORS 头直接抛 Failed to fetch。
    check(
      api2Result.body?.mocked === true && api2Result.body?.data?.role === 'mocked-from-log',
      '一键开启代发后，跨域接口自动走后台代发通道并完成响应改写',
      api2Result,
    );
    // 清理 api2 代发权限与规则避免干扰后续用例（此测试规则可保留用于下一步撤销验证？撤销步骤只撤 api.localhost，因此在这里主动停用该改写规则并撤销 api2 权限）
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await sleep(300);
    const api2Rows = opt.locator('.rw-table tbody tr');
    const api2Count = await api2Rows.count();
    for (let i = 0; i < api2Count; i++) {
      if ((await api2Rows.nth(i).innerText()).includes('一键开启代发改写测试')) {
        opt.once('dialog', (d) => d.accept());
        await api2Rows.nth(i).locator('button:has-text("删除")').click();
        break;
      }
    }
    await sleep(500);

    // --- 已放行 CORS 的跨域接口：本地直连改写（不开启跨域代发）+ 已打开页面授权后立即注入（不刷新页面） ---
    console.log('\n【6.6】验证「服务端已支持 CORS」的跨域接口：本地直连改写 & 已打开页面免刷新即时注入');
    const corsPage = await context.newPage();
    await corsPage.goto('http://localhost:3001/login');
    await sleep(800);
    const hookBeforeAuth = await corsPage.evaluate(() => !!window.__NET_FORGE_HOOK_INSTALLED__);
    check(!hookBeforeAuth, '未授权注入权限的新站点 localhost:3001 页面默认未安装 hook');

    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("权限管理")');
    await sleep(300);
    await opt.fill('.manual-form input.input', 'http://localhost:3001');
    const bubble3001 = clickBubble(8000);
    await sleep(300);
    const click3001Task = opt.click('.manual-form button.btn-primary', { timeout: 8000 }).catch(() => {});
    const clicked3001 = await bubble3001;
    await click3001Task;
    await sleep(2000); // 等待后台补注入 + MAIN world hook 安装 + hello 握手完成
    check(clicked3001, '为 localhost:3001 弹出原生注入权限气泡并点击允许');

    // 故意不刷新 corsPage，直接验证已打开页面是否已被注入
    await corsPage.bringToFront();
    const hookAfterAuthNoReload = await corsPage.evaluate(() => !!window.__NET_FORGE_HOOK_INSTALLED__);
    check(
      hookAfterAuthNoReload,
      '已打开的业务页面授权后无需刷新，MAIN world hook 立即生效（executeScript world=MAIN）',
    );

    // 未加改写规则前：CORS 接口原生直连可拿到原始 roles: ['guest']
    const rawCorsMe = await corsPage.evaluate(async (api) => {
      const r = await fetch(`${api}/api/cors-me`, { credentials: 'include' });
      return { status: r.status, body: await r.json() };
    }, API_ORIGIN);
    check(rawCorsMe.status === 200 && rawCorsMe.body?.data?.roles?.[0] === 'guest', '已通 CORS 跨域接口未配改写时原生直连返回原始数据', rawCorsMe);

    // 复刻用户截图配法：单个「修改 JSON 字段」动作，set data.roles，值类型 JSON，值先填 [] 再改 ["admin"]
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await opt.click('[data-testid="new-rewrite-rule"]');
    await opt.fill('[data-testid="rw-name"]', '渠道后台模拟管理员');
    await opt.fill('[data-testid="rw-url-pattern"]', `${API_ORIGIN}/api/cors-me`);
    // 把默认动作 0 从 setStatus 切换为 jsonPath（与截图一致：只有 1 个 jsonPath 动作）
    await opt.selectOption('[data-testid="action-type-0"]', 'jsonPath');
    await opt.selectOption('[data-testid="action-op-0"]', 'set');
    await opt.fill('[data-testid="action-path-0"]', 'data.roles');
    await opt.selectOption('[data-testid="action-valuetype-0"]', 'json');
    await opt.fill('[data-testid="action-value-0"]', '[]');
    await opt.click('[data-testid="save-response-rule"]');
    await sleep(900);

    const corsStatsBefore = await fetch(`${API_NODE_ORIGIN}/api/stats`).then((r) => r.json()).then((j) => j.stats);
    const corsDirectResult = await corsPage.evaluate(async (api) => {
      const r = await fetch(`${api}/api/cors-me`, { credentials: 'include' });
      return { status: r.status, body: await r.json() };
    }, API_ORIGIN);
    const corsStatsAfter = await fetch(`${API_NODE_ORIGIN}/api/stats`).then((r) => r.json()).then((j) => j.stats);
    check(
      corsDirectResult.status === 200 &&
        Array.isArray(corsDirectResult.body?.data?.roles) &&
        corsDirectResult.body.data.roles.length === 0 &&
        corsStatsAfter.corsMeHits > corsStatsBefore.corsMeHits,
      '未开启代发的 CORS 跨域接口：fetch 本地直连真实请求接口并改写 data.roles 为 []',
      corsDirectResult,
    );

    // XHR 通道（axios / 老后台常用）同样验证本地直连改写
    const corsXhrResult = await corsPage.evaluate(async (api) => {
      return await new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', `${api}/api/cors-me`, true);
        xhr.onreadystatechange = () => {
          if (xhr.readyState === 4) {
            let parsed = null;
            try { parsed = JSON.parse(xhr.responseText); } catch {}
            resolve({ status: xhr.status, body: parsed });
          }
        };
        xhr.onerror = () => resolve({ status: 0, error: 'xhr error' });
        xhr.send();
      });
    }, API_ORIGIN);
    check(
      corsXhrResult.status === 200 && Array.isArray(corsXhrResult.body?.data?.roles) && corsXhrResult.body.data.roles.length === 0,
      '未开启代发的 CORS 跨域接口：XHR（axios 默认路径）本地直连改写 data.roles 为 []',
      corsXhrResult,
    );

    // 改为 ["admin"] 再验证一次
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await sleep(300);
    const corsRuleRows = opt.locator('.rw-table tbody tr');
    const corsRowCount = await corsRuleRows.count();
    for (let i = 0; i < corsRowCount; i++) {
      if ((await corsRuleRows.nth(i).innerText()).includes('渠道后台模拟管理员')) {
        await corsRuleRows.nth(i).locator('button:has-text("编辑")').click();
        break;
      }
    }
    await opt.waitForSelector('[data-testid="action-value-0"]');
    await opt.fill('[data-testid="action-value-0"]', '["admin"]');
    await opt.click('[data-testid="save-response-rule"]');
    await sleep(900);

    await corsPage.bringToFront();
    const adminRolesResult = await corsPage.evaluate(async (api) => {
      const r = await fetch(`${api}/api/cors-me`);
      return (await r.json()).data.roles;
    }, API_ORIGIN);
    check(
      Array.isArray(adminRolesResult) && adminRolesResult.length === 1 && adminRolesResult[0] === 'admin',
      '将 JSON 值改为 ["admin"] 后，CORS 跨域直连接口正确返回 ["admin"]',
      adminRolesResult,
    );

    // --- 6.7 参数匹配：URL + Payload（type 为数组 [3]）与 URL Query ---
    console.log('\n【6.7】验证 Payload 参数匹配（type=[3] 才改，type=[1] 保持原生）与 URL 参数匹配');
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await opt.click('[data-testid="new-rewrite-rule"]');
    await opt.fill('[data-testid="rw-name"]', '菜单仅匹配type3');
    await opt.fill('[data-testid="rw-url-pattern"]', `${API_ORIGIN}/permission/v1/currentUser/menus`);
    await opt.locator('.method-chips .chip', { hasText: 'POST' }).click();

    // 使用「粘贴示例 JSON 自动提取条件」一键生成 type 等于 [3] 的条件
    await opt.click('[data-testid="btn-toggle-payload-import"]');
    await opt.fill('[data-testid="payload-import-text"]', '{"type":[3]}');
    await opt.click('[data-testid="btn-apply-payload-import"]');
    const autoKey = await opt.inputValue('[data-testid="body-cond-key-0"]');
    const autoVt = await opt.locator('[data-testid="body-cond-vt-0"]').inputValue();
    const autoVal = await opt.inputValue('[data-testid="body-cond-value-0"]');
    check(
      autoKey === 'type' && autoVt === 'json' && autoVal === '[3]',
      '粘贴 {"type":[3]} 自动提取为「type 等于 JSON [3]」条件',
      { autoKey, autoVt, autoVal },
    );

    // 动作 0 改为修改 JSON data.menus
    await opt.selectOption('[data-testid="action-type-0"]', 'jsonPath');
    await opt.fill('[data-testid="action-path-0"]', 'data.menus');
    await opt.selectOption('[data-testid="action-valuetype-0"]', 'json');
    await opt.fill('[data-testid="action-value-0"]', '[{"id":99,"title":"模拟超级菜单"}]');
    await opt.click('[data-testid="save-response-rule"]');
    await sleep(900);

    // 在规则列表中能看到筛选条件标签
    await opt.click('button.tab-btn:has-text("响应改写")');
    await sleep(300);
    const condChipText = await opt.locator('.cond-chip').allInnerTexts();
    check(condChipText.some((t) => t.includes('type') && t.includes('[3]')), '规则列表显示参数筛选标签（Payload type 等于 [3]）', condChipText);

    await corsPage.bringToFront();
    const statsBeforeMenus = await fetch(`${API_NODE_ORIGIN}/api/stats`).then((r) => r.json()).then((j) => j.stats);
    const menusFetchResults = await corsPage.evaluate(async (api) => {
      const post = async (bodyObj) => {
        const r = await fetch(`${api}/permission/v1/currentUser/menus`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(bodyObj),
        });
        return (await r.json()).data;
      };
      return {
        t3: await post({ type: [3] }),
        t1: await post({ type: [1] }),
        num3: await post({ type: 3 }),
      };
    }, API_ORIGIN);
    const statsAfterMenus = await fetch(`${API_NODE_ORIGIN}/api/stats`).then((r) => r.json()).then((j) => j.stats);
    check(
      menusFetchResults.t3.menus?.[0]?.title === '模拟超级菜单',
      'Payload 匹配 fetch：POST body 为 {"type":[3]} 时返回改写后的菜单',
      menusFetchResults.t3,
    );
    check(
      menusFetchResults.t1.menus?.[0]?.title === '真实普通运营菜单' &&
        Array.isArray(menusFetchResults.num3.menus) &&
        menusFetchResults.num3.menus.length === 0,
      'Payload 不匹配（type=[1] 或数字 3）时完全走原生请求，返回服务端真实结果',
      { t1: menusFetchResults.t1, num3: menusFetchResults.num3 },
    );
    check(
      statsAfterMenus.menusHits - statsBeforeMenus.menusHits === 3,
      '3 个请求均真实到达服务端（非本地短路 Mock），改写只作用于命中的响应',
      { before: statsBeforeMenus.menusHits, after: statsAfterMenus.menusHits },
    );

    // XHR（axios 路径）同样验证
    const menusXhrResults = await corsPage.evaluate(async (api) => {
      const send = (payload) =>
        new Promise((resolve) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', `${api}/permission/v1/currentUser/menus`, true);
          xhr.setRequestHeader('Content-Type', 'application/json');
          xhr.onreadystatechange = () => {
            if (xhr.readyState === 4) {
              try { resolve(JSON.parse(xhr.responseText).data); } catch (e) { resolve({ err: String(e), raw: xhr.responseText }); }
            }
          };
          xhr.send(payload);
        });
      return { t3: await send(JSON.stringify({ type: [3] })), t1: await send(JSON.stringify({ type: [1] })) };
    }, API_ORIGIN);
    check(
      menusXhrResults.t3.menus?.[0]?.title === '模拟超级菜单' &&
        menusXhrResults.t1.menus?.[0]?.title === '真实普通运营菜单',
      'Payload 匹配 XHR（axios）：type=[3] 命中改写，type=[1] 原生直连不受影响',
      menusXhrResults,
    );

    // 传入 Request 对象时 clone 预读不消耗原 body
    const reqCloneSafe = await corsPage.evaluate(async (api) => {
      const req = new Request(`${api}/permission/v1/currentUser/menus`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"type":[1]}',
      });
      const r = await fetch(req);
      const j = await r.json();
      return j.data.menus?.[0]?.title;
    }, API_ORIGIN);
    check(reqCloneSafe === '真实普通运营菜单', '传入 Request 对象时预读 payload 使用 clone() 不消耗原请求流', reqCloneSafe);

    // Query 参数匹配测试
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await opt.click('[data-testid="new-rewrite-rule"]');
    await opt.fill('[data-testid="rw-name"]', 'Query参数匹配测试');
    await opt.fill('[data-testid="rw-url-pattern"]', `${API_ORIGIN}/api/cors-me`);
    await opt.click('[data-testid="btn-add-query-cond"]');
    await opt.fill('[data-testid="query-cond-key-0"]', 'scope');
    await opt.selectOption('[data-testid="query-cond-vt-0"]', 'string');
    await opt.fill('[data-testid="query-cond-value-0"]', 'special');
    await opt.selectOption('[data-testid="action-type-0"]', 'jsonPath');
    await opt.fill('[data-testid="action-path-0"]', 'data.name');
    await opt.selectOption('[data-testid="action-valuetype-0"]', 'string');
    await opt.fill('[data-testid="action-value-0"]', 'QueryHit');
    await opt.click('[data-testid="save-response-rule"]');
    await sleep(900);

    await corsPage.bringToFront();
    const queryResults = await corsPage.evaluate(async (api) => {
      const a = await (await fetch(`${api}/api/cors-me?scope=special`)).json();
      const b = await (await fetch(`${api}/api/cors-me?scope=other`)).json();
      return { specialName: a.data.name, otherName: b.data.name };
    }, API_ORIGIN);
    check(
      queryResults.specialName === 'QueryHit' && queryResults.otherName === 'Bob',
      'URL Query 参数匹配：?scope=special 命中改写，?scope=other 返回原始数据',
      queryResults,
    );

    // 清理参数匹配测试规则
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await sleep(300);
    for (let i = 0; i < (await opt.locator('.rw-table tbody tr').count()); i++) {
      const row = opt.locator('.rw-table tbody tr').nth(i);
      const txt = await row.innerText();
      if (txt.includes('菜单仅匹配type3') || txt.includes('Query参数匹配测试')) {
        opt.once('dialog', (d) => d.accept());
        await row.locator('button:has-text("删除")').click();
        await sleep(400);
        i--;
      }
    }
    await sleep(500);

    // 清理 CORS 测试规则，避免影响后续用例
    await opt.bringToFront();
    await opt.click('button.tab-btn:has-text("响应改写")');
    await sleep(300);
    const cleanRows = opt.locator('.rw-table tbody tr');
    const cleanCount = await cleanRows.count();
    for (let i = 0; i < cleanCount; i++) {
      if ((await cleanRows.nth(i).innerText()).includes('渠道后台模拟管理员')) {
        opt.once('dialog', (d) => d.accept());
        await cleanRows.nth(i).locator('button:has-text("删除")').click();
        break;
      }
    }
    await sleep(500);
    await corsPage.close();

    // ----------------------------------------------------
    // 步骤 7：撤销接口权限 → 恢复原生直连拦截
    // ----------------------------------------------------
    console.log('\n【7】撤销接口权限后验证恢复原生跨域拦截');
    await opt.click('button.tab-btn:has-text("权限管理")');
    await sleep(400);
    // 权限撤销前，先关闭跨域改写规则 A（URL 匹配 /api/ 会命中撤销测试用的接口；避免撤销权限后页面本地直连改写对它造成干扰）
    await opt.click('button.tab-btn:has-text("响应改写")');
    await opt.waitForSelector('.rw-table .rw-toggle');
    const rwRowsEnd = opt.locator('.rw-table tbody tr');
    const rwCountEnd = await rwRowsEnd.count();
    for (let i = 0; i < rwCountEnd; i++) {
      const txt = await rwRowsEnd.nth(i).innerText();
      if (txt.includes('/api/auth-profile')) {
        const cb = rwRowsEnd.nth(i).locator('input.rw-toggle');
        if (await cb.isChecked()) await cb.click();
      }
    }
    await sleep(500);

    await opt.click('button.tab-btn:has-text("权限管理")');
    await sleep(400);
    // 找到目标 API 权限对应的撤销按钮（精确匹配包含 API_ORIGIN 端口或 host 的行）
    const permItems = opt.locator('.perm-item');
    const count = await permItems.count();
    for (let i = 0; i < count; i++) {
      const txt = await permItems.nth(i).innerText();
      if (txt.includes('api.localhost')) {
        await permItems.nth(i).locator('button:has-text("撤销")').click();
        break;
      }
    }
    await sleep(1000);

    const afterRevoke = await page.evaluate(async (api) => {
      // 清理缓存的原生 fetch 之外的当前 hook 状态：权限已撤销，后台 coarseOrigins 应已剔除
      await new Promise((r) => setTimeout(r, 500));
      try {
        await fetch(`${api}/api/preflight-fail`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          credentials: 'include',
        });
        return 'unexpected-success';
      } catch {
        return 'blocked-by-cors-or-csp';
      }
    }, API_ORIGIN);
    check(afterRevoke === 'blocked-by-cors-or-csp', '撤销目标接口权限后，跨域请求恢复被浏览器 CORS/CSP 拦截（安全兜底）');

    // 步骤 8：Popup 结构清晰性检查（响应改写规则独立成块；勾选了但未授权的代发规则明确标「未生效」）
    console.log('\n【8】验证 Popup 中「响应改写规则」与「跨域代发规则」独立分块与真实生效状态');
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
    await sleep(600);
    const rwCardVisible = await popupPage.locator('.rewrite-card').isVisible();
    const rwCardText = rwCardVisible ? await popupPage.locator('.rewrite-card').innerText() : '';
    check(
      rwCardVisible && rwCardText.includes('响应改写规则'),
      'Popup 将「响应改写规则」作为独立卡片展示（不与跨域代发规则混放）',
    );

    const proxyItems = popupPage.locator('section.card', { hasText: '跨域代发规则' }).locator('.rule-item');
    const pCount = await proxyItems.count();
    let sawRevokedPending = false;
    for (let i = 0; i < pCount; i++) {
      const txt = await proxyItems.nth(i).innerText();
      if (txt.includes('api.localhost') && !txt.includes('api2.localhost')) {
        if (txt.includes('未生效·未授权')) sawRevokedPending = true;
      }
    }
    check(
      sawRevokedPending,
      'Popup 对「已勾选但未授予接口权限」的代发规则明确标注「未生效·未授权」，不误导为代发生效',
    );
    await popupPage.close();
  } finally {
    try {
      if (browser) await browser.close();
    } catch {
      // ignore
    }
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    // 清理临时目录（尽最大努力）
    setTimeout(() => {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }, 500);
  }

  console.log(`\n========================================`);
  console.log(`E2E 结果: 通过 ${passed} 项，失败 ${failed} 项`);
  console.log(`========================================\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('E2E 异常退出:', err);
  process.exit(1);
});
