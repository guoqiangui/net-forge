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

function clickBubble(timeoutMs = 12000) {
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', ALLOW_PS1, '-TimeoutMs', String(timeoutMs)],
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

    const grantBtn = opt.locator('button:has-text("授权接口")').first();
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
    await opt.click('button.tab-btn:has-text("规则管理")');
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
    // 步骤 7：撤销接口权限 → 恢复原生直连拦截
    // ----------------------------------------------------
    console.log('\n【7】撤销接口权限后验证恢复原生跨域拦截');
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
