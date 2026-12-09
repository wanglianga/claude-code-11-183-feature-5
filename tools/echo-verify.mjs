#!/usr/bin/env node
/**
 * 回忆对读（Echo Duet）· 端到端验证 harness（真实 Chromium + 真实视口切换）
 *
 * 核对题目全部可测要点：
 *  1. 数据规模与身份：800 张照片；争议照片 ep0001；两方各 30 段长短说明（60 条版次1）；
 *     一条林晓名下版次2更正初始未送达；配对/身份全部走稳定 ID（photo×speaker×edition×pair）；
 *  2. 真实浏览器剧本（guest 登录 → #echo）：
 *     - 中段第 15 对锚定原段首行（ReadingLineY=212）；
 *     - 真实 setViewportSize 1280×900 → 390×844（并排 → 窄屏上下）；
 *     - 切换后约 110ms 真实点击「模拟更正到达」，更正恰在 400ms 切换窗口内渲染，
 *       且只进入 spk-linxiao 列；林宁列 pair-15 仍只有 es-b-15-v1；
 *     - 真实点击展开 es-a-15-v1 长说明；
 *     - 真实视口切回 1280×900（窄屏 → 宽屏并排）；
 *     - 独立测量原段首行偏移 ≤ 12 CSS px；AnchorKeeper 记录定位等待 ≤ 400ms；
 *     - 计算重排范围（30 对前后文档流几何差）；
 *     - DOM 原话与 /api/echo/dispute 逐字一致；DOM↔API uid→speaker 零误配；
 *  3. 第二上下文加载 ?echoScenario=1#echo，运行页面内剧本并断言 report.pass；
 *  4. 遥测落库核对；产出 reports/echo-verification-report.{json,md} 与截图。
 *
 * 用法：npm run verify:echo（自动在 dist 缺失时构建；自动 seed --reset；端口 4012）。
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const REPORT_DIR = path.join(ROOT, 'reports');
const SERVER_PORT = 4012;
const BASE = `http://127.0.0.1:${SERVER_PORT}`;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEADLINE_MS = 400;
const TOL_PX = 12;
const READING_Y = 212;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(REPORT_DIR, { recursive: true });

/* ---------------- 检查收集 ---------------- */

const checks = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  checks.push({ name, ok, detail: detail === undefined ? '' : String(detail).slice(0, 1200) });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

/* ---------------- Playwright 解析（项目依赖或预装全局） ---------------- */

async function loadPlaywright() {
  if (process.env.PLAYWRIGHT_MODULE) {
    return await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
  }
  try {
    return await import('playwright');
  } catch {
    /* 落到全局安装 */
  }
  const candidates = [
    '/opt/node-22/lib/node_modules/playwright/index.mjs',
    '/usr/local/lib/node_modules/playwright/index.mjs',
    '/usr/lib/node_modules/playwright/index.mjs',
  ];
  let lastErr;
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    try {
      return await import(pathToFileURL(c).href);
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`无法加载 playwright（请 npm i -D playwright 或设置 PLAYWRIGHT_MODULE）：${lastErr?.message ?? ''}`);
}

/* ---------------- 极简 Cookie HTTP 客户端（API 阶段） ---------------- */

class ApiClient {
  constructor() {
    this.jar = new Map();
  }
  async req(method, p, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (this.jar.has('mb_session')) headers.Cookie = `mb_session=${this.jar.get('mb_session')}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(BASE + p, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const m = sc.match(/mb_session=([^;]+)/);
      if (m) this.jar.set('mb_session', m[1]);
    }
    let json = null;
    try {
      json = JSON.parse(buf.toString('utf8'));
    } catch {
      json = null;
    }
    return { status: res.status, json, buf, bytes: buf.length, headers: res.headers };
  }
}

/* ---------------- 服务生命周期 ---------------- */

async function waitHealthy(timeoutMs = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch {
      /* wait */
    }
    await sleep(500);
  }
  return false;
}

function stopServer(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  server.kill('SIGTERM');
}

/* ---------------- 浏览器内测量脚本（与 AnchorKeeper 同口径） ---------------- */

const MEASURE_FN = `(uid) => {
  const el = document.querySelector('[data-echo-first-line-uid="' + uid + '"]');
  let top = el ? el.getBoundingClientRect().top : NaN;
  if (el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let tn = walker.nextNode();
    while (tn && tn.data.trim().length === 0) tn = walker.nextNode();
    if (tn && tn.data.length > 0) {
      const range = document.createRange();
      range.setStart(tn, 0);
      range.setEnd(tn, Math.min(1, tn.data.length));
      const rect = range.getBoundingClientRect();
      if (rect.height > 0) top = rect.top;
    }
  }
  const grid = document.querySelector('[data-echo-pair="pair-15"] .echo-pair-grid');
  const duet = document.querySelector('[data-echo-duet]');
  return {
    top: Math.round(top * 100) / 100,
    scrollY: Math.round(window.scrollY * 100) / 100,
    innerWidth: window.innerWidth,
    layout: duet ? duet.dataset.layout : null,
    gridColumns: grid ? getComputedStyle(grid).gridTemplateColumns : null,
  };
}`;

async function measure(page, uid = 'es-a-15-v1') {
  return await page.evaluate(new Function('uid', `return (${MEASURE_FN})(uid);`), uid);
}

function diffRange(before, after) {
  const bm = new Map(before.map((g) => [g.pairId, g]));
  const changed = after.filter((a) => {
    const b = bm.get(a.pairId);
    return !b || Math.abs(b.top - a.top) > 1 || Math.abs(b.height - a.height) > 1;
  });
  const ords = changed.map((c) => c.ord).sort((x, y) => x - y);
  return {
    firstOrd: ords.length ? ords[0] : null,
    lastOrd: ords.length ? ords[ords.length - 1] : null,
    changedPairIds: changed.map((c) => c.pairId),
    changedCount: changed.length,
    totalPairs: after.length,
  };
}

/* ---------------- 主流程 ---------------- */

async function main() {
  const startedAt = new Date().toISOString();
  const report = {
    generatedAt: startedAt,
    runtime: { node: process.version, platform: process.platform },
    thresholds: { relocateDeadlineMs: DEADLINE_MS, firstLineOffsetTolerancePx: TOL_PX, readingLineY: READING_Y },
    api: {},
    browserScenario: null,
    autorunScenario: null,
    telemetry: null,
    checks,
    summary: { total: 0, passed: 0, failed: 0, allPassed: false },
  };

  if (!fs.existsSync(path.join(ROOT, 'server/dist/index.js')) || !fs.existsSync(path.join(ROOT, 'web/dist/index.html'))) {
    console.log('dist 缺失，先执行 npm run build …');
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  }

  console.log('\n[1] 重置数据库种子（--reset，更正回到未送达）…');
  execFileSync(process.execPath, [path.join(ROOT, 'server/dist/seed.js'), '--reset'], { cwd: ROOT, stdio: 'inherit' });

  console.log(`\n[2] 启动被测服务器 :${SERVER_PORT} …`);
  const logStream = fs.createWriteStream(path.join(REPORT_DIR, 'echo-server.log'), { flags: 'w' });
  const server = spawn(process.execPath, [path.join(ROOT, 'server/dist/index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(SERVER_PORT), DATA_DIR: DATA_DIR, WEB_DIST_DIR: path.join(ROOT, 'web/dist') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => {
    process.stdout.write(`[srv] ${d}`);
    logStream.write(d);
  });
  server.stderr.on('data', (d) => {
    process.stderr.write(`[srv-err] ${d}`);
    logStream.write(d);
  });

  const playwright = await loadPlaywright();
  let browser = null;

  try {
    const up = await waitHealthy();
    check('回声验证服务器健康检查通过', up, up ? '' : 'see reports/echo-server.log');
    if (!up) throw new Error('server not healthy');

    /* ---------- [3] API 数据与身份核对 ---------- */
    console.log('\n[3] API：800 照片 / 30 对 / 60 原话 / 版次更正…');
    const api = new ApiClient();
    const login = await api.req('POST', '/api/auth/login', { body: { username: 'guest', password: 'guest123' } });
    check('guest 登录 200', login.status === 200 && login.json?.user?.username === 'guest', `status=${login.status}`);

    const anon = new ApiClient();
    const anonDispute = await anon.req('GET', '/api/echo/dispute');
    check('匿名访问 /api/echo/dispute → 401', anonDispute.status === 401, `status=${anonDispute.status}`);
    const anonPhotos = await anon.req('GET', '/api/echo/photos');
    check('匿名访问 /api/echo/photos → 401', anonPhotos.status === 401, `status=${anonPhotos.status}`);

    const metaR = await api.req('GET', '/api/echo/meta');
    const meta = metaR.json;
    check('meta：照片 800 / 对 30 / 锚点第 15 对 / 断点 900',
      metaR.status === 200 && meta.photoCount === 800 && meta.pairCount === 30 && meta.anchorPairOrd === 15 && meta.narrowBreakpointPx === 900,
      JSON.stringify({ c: meta?.photoCount, p: meta?.pairCount, a: meta?.anchorPairOrd, bp: meta?.narrowBreakpointPx }));
    check('meta：阈值 400ms / 12px 与题目一致',
      meta?.thresholds?.relocateDeadlineMs === DEADLINE_MS && meta?.thresholds?.firstLineOffsetTolerancePx === TOL_PX,
      JSON.stringify(meta?.thresholds));
    check('meta：两位说话人稳定 ID 为 spk-linxiao / spk-linning',
      (meta?.speakers ?? []).map((s) => s.id).join(',') === 'spk-linxiao,spk-linning');

    const photosR = await api.req('GET', '/api/echo/photos');
    const photos = photosR.json?.photos ?? [];
    check('照片列表恰好 800 张且 ID 连续 ep0001..ep0800',
      photosR.status === 200 && photos.length === 800 && photos[0].id === 'ep0001' && photos[799].id === 'ep0800',
      `total=${photosR.json?.total} first=${photos[0]?.id} last=${photos[799]?.id}`);
    check('争议照片为 ep0001 且带 dispute 标记', photos[0]?.dispute === true && photos[0]?.title.includes('年份争议'), photos[0]?.title);

    const disputeR = await api.req('GET', '/api/echo/dispute');
    const dispute = disputeR.json;
    report.api.disputeSnapshot = {
      pairCount: dispute?.pairs?.length,
      version: dispute?.version,
      correctionStatus: dispute?.correctionStatus,
      statementCount: dispute?.pairs?.reduce((n, p) => n + p.statements.length, 0),
    };
    check('dispute：30 对', disputeR.status === 200 && dispute.pairs.length === 30, `pairs=${dispute?.pairs?.length}`);
    const initialStmtCount = dispute.pairs.reduce((n, p) => n + p.statements.length, 0);
    check('初始恰好 60 条版次 1 原话（双方各 30）', initialStmtCount === 60 && dispute.version === 60, `count=${initialStmtCount} version=${dispute.version}`);
    check('更正初始 pending 且不在 pairs 中', dispute.correctionStatus === 'pending' && dispute.correction === null, dispute.correctionStatus);

    const p15 = dispute.pairs[14];
    const a15 = p15.statements.find((s) => s.uid === 'es-a-15-v1');
    const b15 = p15.statements.find((s) => s.uid === 'es-b-15-v1');
    check('第 15 对含 es-a-15-v1 / es-b-15-v1 且为不同长文',
      !!a15 && !!b15 && a15.speakerId === 'spk-linxiao' && b15.speakerId === 'spk-linning' &&
      a15.body !== b15.body && a15.charCount > 300 && b15.charCount > 300,
      `A=${a15?.charCount} B=${b15?.charCount}`);
    check('A-15 原话含 1996/丙子 说法，B-15 含 1998/相约一九九八',
      a15.body.includes('一九九六') && a15.body.includes('丙子') && b15.body.includes('一九九八') && b15.body.includes('相约一九九八'),
      '关键词核对');

    // 全量稳定 ID 不变量：uid 唯一、uid 侧别与 speakerId 一致、pairId 与 ord 一致。
    const allStmts = dispute.pairs.flatMap((p) => p.statements);
    const uidSet = new Set(allStmts.map((s) => s.uid));
    let idMismatch = 0;
    for (const s of allStmts) {
      const expectedSide = s.uid.includes('-a-') ? 'spk-linxiao' : s.uid.includes('-b-') ? 'spk-linning' : null;
      const expectedPair = `pair-${String(s.pairOrd).padStart(2, '0')}`;
      if (expectedSide !== s.speakerId || expectedPair !== s.pairId) idMismatch += 1;
    }
    check('60 条原话 uid 全局唯一且 uid↔speaker↔pair 严格对应（无同名误配）', uidSet.size === 60 && idMismatch === 0,
      `unique=${uidSet.size} mismatch=${idMismatch}`);
    const lengthProfile = allStmts.map((s) => s.charCount);
    check('双方 60 段长度错落（最短 < 120 且最长 > 450）', Math.min(...lengthProfile) < 120 && Math.max(...lengthProfile) > 450,
      `min=${Math.min(...lengthProfile)} max=${Math.max(...lengthProfile)}`);

    // PNG 夹具。
    const img1 = await api.req('GET', '/api/echo/photos/ep0001/image?size=large');
    const imgT = await api.req('GET', '/api/echo/photos/ep0001/image?size=thumb');
    const imgG = await api.req('GET', '/api/echo/photos/ep0042/image?size=thumb');
    check('争议照片 large PNG 合法且为确定性插画', img1.status === 200 && img1.buf.subarray(0, 8).equals(PNG_SIG) && img1.bytes > 3000,
      `${img1.bytes} B`);
    check('争议照片 thumb PNG 合法', imgT.status === 200 && imgT.buf.subarray(0, 8).equals(PNG_SIG), `${imgT.bytes} B`);
    check('普通照片 ep0042 thumb PNG 合法', imgG.status === 200 && imgG.buf.subarray(0, 8).equals(PNG_SIG), `${imgG.bytes} B`);
    report.api.imageBytes = { disputeLarge: img1.bytes, disputeThumb: imgT.bytes, genericThumb: imgG.bytes };

    // 场景送达/重置端点。
    const del = await api.req('POST', '/api/echo/scenario/deliver-correction', { body: {} });
    check('API 送达更正 → 200 且为 es-a-15-v2 / spk-linxiao / 版次2',
      del.status === 200 && del.json?.correction?.uid === 'es-a-15-v2' &&
      del.json.correction.speakerId === 'spk-linxiao' && del.json.correction.edition === 2 &&
      del.json.correction.revisesUid === 'es-a-15-v1', `status=${del.status}`);
    const ver1 = await api.req('GET', '/api/echo/dispute/version');
    check('送达后版本 61 / correctionDelivered=true', ver1.json?.version === 61 && ver1.json?.correctionDelivered === true, JSON.stringify(ver1.json));
    const delAgain = await api.req('POST', '/api/echo/scenario/deliver-correction', { body: {} });
    check('重复送达幂等（alreadyDelivered）', delAgain.status === 200 && delAgain.json?.ok === true);
    const rst = await api.req('POST', '/api/echo/scenario/reset', { body: {} });
    const ver0 = await api.req('GET', '/api/echo/dispute/version');
    check('场景重置后更正回到 pending（version 60）', rst.status === 200 && ver0.json?.version === 60 && ver0.json?.correctionDelivered === false);

    /* ---------- [4] 真实浏览器剧本：外部驱动视口切换 ---------- */
    console.log('\n[4] Playwright 真实 Chromium：登录 guest → #echo → 中段切换/更正/展开/切回…');
    browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e?.stack || e)));
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300));
    });

    await page.goto(`${BASE}/#echo`, { waitUntil: 'networkidle' });
    // 登录（UI 真实填写提交；URL 带 #echo，登录后直接进入回忆对读）。
    await page.fill('#username', 'guest');
    await page.fill('#password', 'guest123');
    await page.click('button[type="submit"]');
    await page.waitForSelector('[data-echo-view="echo"][data-echo-ready="true"]', { timeout: 15000 });
    await page.waitForFunction(() => Boolean(window.__ECHO__ && window.__ECHO__.getState().ready), { timeout: 15000 });
    await page.waitForSelector('[data-echo-pair="pair-15"] [data-echo-first-line-uid="es-a-15-v1"]', { timeout: 10000 });
    await sleep(600); // 字体/图片布局稳定

    const loginOk = await page.evaluate(() => ({
      hash: location.hash,
      tab: document.querySelector('.nav-tab.active')?.textContent?.trim() ?? null,
      cards: document.querySelectorAll('[data-echo-uid-card]').length,
    }));
    check('浏览器登录后落在 #echo 回忆对读且渲染 60 张原话卡',
      loginOk.hash === '#echo' && /回忆对读/.test(loginOk.tab ?? '') && loginOk.cards === 60,
      JSON.stringify(loginOk));

    // 锚定中段原段首行到阅读线。
    const anchorPrep = await page.evaluate(async (y) => {
      const target = await window.__ECHO__.prepareAnchor(15, 'es-a-15-v1', y);
      const m = await window.__ECHO__.measureAnchor('es-a-15-v1');
      return { target, m };
    }, READING_Y);
    const desiredTop = anchorPrep.target.desiredTop;
    const mAtAnchor = anchorPrep.m;
    check('中段锚点已定位到阅读线（首行 top≈212）', Math.abs(mAtAnchor.top - READING_Y) <= 4,
      `measured top=${mAtAnchor.top} desired=${desiredTop.toFixed(1)} scrollY=${mAtAnchor.scrollY}`);

    const geoBefore = await page.evaluate(() => window.__ECHO__.snapshotGeometry());

    // 安装更正卡片到达计时探针。
    await page.evaluate(() => {
      window.__harnessT0 = null;
      window.__corrCardAt = null;
      const mo = new MutationObserver(() => {
        if (document.querySelector('[data-uid="es-a-15-v2"]')) {
          window.__corrCardAt = performance.now();
          mo.disconnect();
        }
      });
      mo.observe(document.body, { childList: true, subtree: true });
    });

    /* 4a. 宽 → 窄（真实视口）；先采窄屏稳态几何（纯宽度重排），切换窗口内点击更正。 */
    await page.evaluate(() => { window.__harnessT0 = performance.now(); });
    const resizeNarrow = page.setViewportSize({ width: 390, height: 844 });
    await sleep(100);
    await resizeNarrow;
    const geoNarrow = await page.evaluate(() => window.__ECHO__.snapshotGeometry());
    const rangeNarrow = diffRange(geoBefore, geoNarrow);
    // 切换后约 120ms 真实点击更正按钮（仍在 400ms 切换窗口内）。
    await sleep(20);
    await page.evaluate(() => {
      document.querySelector('[data-echo-action="deliver-correction"]').click();
    });
    await page.waitForSelector('[data-uid="es-a-15-v2"]', { timeout: 4000 });
    const corrTiming = await page.evaluate(() => ({
      t0: window.__harnessT0,
      cardAt: window.__corrCardAt,
    }));
    const corrCardOffset = corrTiming.cardAt && corrTiming.t0 ? Math.round(corrTiming.cardAt - corrTiming.t0) : null;
    await sleep(700); // 等 RO 合并重锚与轮询/渲染稳定

    const mNarrow = await measure(page);
    const eventsAfterNarrow = await page.evaluate(() => window.__ECHO__.getEvents());
    const resizeNarrowEv = [...eventsAfterNarrow].reverse().find((e) => e.trigger === 'viewport-resize' && e.toLayout === 'narrow' && e.doneAt);

    check('宽度切换当次重排范围覆盖全部 30 对（01–30，含 pair-15）',
      rangeNarrow.changedCount === 30 && rangeNarrow.firstOrd === 1 && rangeNarrow.lastOrd === 30 &&
        rangeNarrow.changedPairIds.includes('pair-15'),
      `changed=${rangeNarrow.changedCount}/30 range=${rangeNarrow.firstOrd}..${rangeNarrow.lastOrd}`);

    check('真实视口切换到 390px：data-layout=narrow 且 pair-15 网格单列',
      mNarrow.layout === 'narrow' && mNarrow.gridColumns.split(' ').length === 1 && mNarrow.innerWidth === 390,
      JSON.stringify({ layout: mNarrow.layout, cols: mNarrow.gridColumns, w: mNarrow.innerWidth }));
    check('窄屏切换定位等待 ≤ 400ms（AnchorKeeper 事件）',
      resizeNarrowEv && resizeNarrowEv.waitMs <= DEADLINE_MS,
      resizeNarrowEv ? `waitMs=${resizeNarrowEv.waitMs} offsetPx=${resizeNarrowEv.offsetPx}` : '未找到 narrow resize 事件');
    check('窄屏切换后原段首行偏移 ≤ 12px（独立 Range 测量 vs 切换前目标）',
      Math.abs(mNarrow.top - desiredTop) <= TOL_PX,
      `top=${mNarrow.top} desired=${desiredTop.toFixed(1)} delta=${(mNarrow.top - desiredTop).toFixed(1)}`);
    check('AnchorKeeper 自报偏移 ≤ 12px 且 ok=true',
      resizeNarrowEv?.ok === true && resizeNarrowEv.offsetPx <= TOL_PX,
      JSON.stringify({ offsetPx: resizeNarrowEv?.offsetPx, ok: resizeNarrowEv?.ok }));

    check('更正恰在切换期间到达（卡片渲染偏移 ≤ 400ms）',
      corrCardOffset != null && corrCardOffset <= DEADLINE_MS,
      `correctionCardOffset=${corrCardOffset}ms（点击发生在切换后 110ms）`);
    const corrPlacement = await page.evaluate(() => {
      const card = document.querySelector('[data-uid="es-a-15-v2"]');
      const col = card?.closest('[data-echo-column]')?.dataset.echoColumn ?? null;
      const inB = !!document.querySelector('[data-echo-column="spk-linning"] [data-uid="es-a-15-v2"]');
      const b15 = [...document.querySelectorAll('[data-echo-pair="pair-15"] [data-echo-column="spk-linning"] [data-echo-uid-card]')].map((c) => c.dataset.uid);
      const colACount = document.querySelectorAll('[data-echo-column="spk-linxiao"] [data-echo-uid-card]').length;
      const colBCount = document.querySelectorAll('[data-echo-column="spk-linning"] [data-echo-uid-card]').length;
      return { col, inB, b15, colACount, colBCount };
    });
    check('更正只进入林晓列（spk-linxiao），未进入林宁列',
      corrPlacement.col === 'spk-linxiao' && corrPlacement.inB === false, JSON.stringify(corrPlacement));
    check('更正不挪动另一方：林宁 pair-15 仍仅 es-b-15-v1，全列 30 张',
      JSON.stringify(corrPlacement.b15) === JSON.stringify(['es-b-15-v1']) && corrPlacement.colBCount === 30,
      `b15=${JSON.stringify(corrPlacement.b15)} B列=${corrPlacement.colBCount}`);
    check('林晓列变为 31 张（30 原话 + 1 版次2更正）', corrPlacement.colACount === 31, `A列=${corrPlacement.colACount}`);

    await page.screenshot({ path: path.join(REPORT_DIR, 'echo-1-narrow-correction.png'), fullPage: false });

    /* 4b. 展开中段长说明（真实按钮点击）。 */
    const expandState = await page.evaluate(() => {
      const card = document.querySelector('[data-uid="es-a-15-v1"]');
      const btn = card?.querySelector('button[data-echo-action="expand"]');
      const beforeClamp = getComputedStyle(card.querySelector('.echo-body')).webkitLineClamp;
      if (btn && btn.getAttribute('aria-expanded') !== 'true') btn.click();
      return { found: !!btn, beforeClamp };
    });
    await page.waitForSelector('[data-uid="es-a-15-v1"][data-expanded="true"]', { timeout: 3000 });
    await sleep(600);
    const mExpanded = await measure(page);
    const expandAfter = await page.evaluate(() => {
      const body = document.querySelector('[data-uid="es-a-15-v1"] .echo-body');
      const card = document.querySelector('[data-uid="es-a-15-v1"]');
      return { clamp: getComputedStyle(body).webkitLineClamp, cardHeight: Math.round(card.getBoundingClientRect().height), expanded: card.dataset.expanded };
    });
    check('长说明展开按钮存在且点击后 data-expanded=true、截断解除',
      expandState.found && expandAfter.expanded === 'true' && expandAfter.clamp === 'none',
      `beforeClamp=${expandState.beforeClamp} afterClamp=${expandAfter.clamp} cardHeight=${expandAfter.cardHeight}`);
    check('展开长说明后原段首行偏移仍 ≤ 12px',
      Math.abs(mExpanded.top - desiredTop) <= TOL_PX,
      `top=${mExpanded.top} delta=${(mExpanded.top - desiredTop).toFixed(1)}`);

    /* 4c. 窄 → 宽（真实视口切回）。 */
    await page.evaluate(() => { window.__harnessT0 = performance.now(); });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForFunction(() => {
      const evs = window.__ECHO__?.getEvents() ?? [];
      return evs.some((e) => e.trigger === 'viewport-resize' && e.toLayout === 'wide' && e.doneAt);
    }, { timeout: 4000 });
    await sleep(700);
    const mWide = await measure(page);
    const eventsFinal = await page.evaluate(() => window.__ECHO__.getEvents());
    const resizeWideEv = [...eventsFinal].reverse().find((e) => e.trigger === 'viewport-resize' && e.toLayout === 'wide' && e.doneAt);

    check('切回 1280px：data-layout=wide 且 pair-15 网格恢复两列',
      mWide.layout === 'wide' && mWide.gridColumns.split(' ').length === 2 && mWide.innerWidth === 1280,
      JSON.stringify({ layout: mWide.layout, cols: mWide.gridColumns }));
    check('宽屏切回定位等待 ≤ 400ms', resizeWideEv?.waitMs <= DEADLINE_MS,
      resizeWideEv ? `waitMs=${resizeWideEv.waitMs} offsetPx=${resizeWideEv.offsetPx}` : '未找到 wide resize 事件');
    check('切回宽屏后回到原段首行：偏移 ≤ 12 CSS px（核心闸门）',
      Math.abs(mWide.top - desiredTop) <= TOL_PX,
      `top=${mWide.top} desired=${desiredTop.toFixed(1)} delta=${(mWide.top - desiredTop).toFixed(2)}px`);
    check('宽屏 AnchorKeeper 记录 ok=true', resizeWideEv?.ok === true && resizeWideEv.offsetPx <= TOL_PX,
      JSON.stringify({ offsetPx: resizeWideEv?.offsetPx, waitMs: resizeWideEv?.waitMs }));

    const geoAfter = await page.evaluate(() => window.__ECHO__.snapshotGeometry());
    const range = diffRange(geoBefore, geoAfter);
    report.browserScenario = {
      desiredTop: Math.round(desiredTop * 100) / 100,
      measures: { anchorAt: mAtAnchor, narrow: mNarrow, expanded: mExpanded, wide: mWide },
      offsets: {
        narrow: Math.round(Math.abs(mNarrow.top - desiredTop) * 100) / 100,
        expanded: Math.round(Math.abs(mExpanded.top - desiredTop) * 100) / 100,
        wide: Math.round(Math.abs(mWide.top - desiredTop) * 100) / 100,
      },
      correctionCardOffsetMs: corrCardOffset,
      correctionPlacement: corrPlacement,
      expand: expandState,
      expandAfter,
      resizeEvents: [resizeNarrowEv, resizeWideEv].filter(Boolean),
      rangeNarrow,
      reflowRange: range,
      keeperEvents: eventsFinal,
      pageErrors,
      consoleErrors: consoleErrors.slice(0, 20),
    };
    check('重排范围计算覆盖全部 30 对几何快照', range.totalPairs === 30 && geoBefore.length === 30 && geoAfter.length === 30,
      `before=${geoBefore.length} after=${geoAfter.length}`);
    check('重排范围包含中段锚点 pair-15', range.changedPairIds.includes('pair-15'),
      `range=${range.firstOrd}..${range.lastOrd} changed=${range.changedCount}/30`);
    check('本次浏览器过程无未捕获页面错误', pageErrors.length === 0, pageErrors.slice(0, 3).join(' || '));

    await page.screenshot({ path: path.join(REPORT_DIR, 'echo-2-wide-restored.png'), fullPage: false });

    /* 4d. 当前段落与两份原话逐字核对 + 全量身份映射。 */
    const contentCheck = await page.evaluate(async () => {
      const api = await fetch('/api/echo/dispute', { credentials: 'include' }).then((r) => r.json());
      const domBodyA = document.querySelector('[data-uid="es-a-15-v1"]')?.getAttribute('data-echo-body') ?? null;
      const domBodyB = document.querySelector('[data-uid="es-b-15-v1"]')?.getAttribute('data-echo-body') ?? null;
      const apiA = api.pairs[14].statements.find((s) => s.uid === 'es-a-15-v1')?.body ?? null;
      const apiB = api.pairs[14].statements.find((s) => s.uid === 'es-b-15-v1')?.body ?? null;
      const expected = new Map();
      for (const p of api.pairs) for (const s of p.statements) expected.set(s.uid, s.speakerId);
      const cards = [...document.querySelectorAll('[data-echo-uid-card]')].map((c) => ({
        uid: c.dataset.uid, speaker: c.dataset.speakerId,
        col: c.closest('[data-echo-column]')?.dataset.echoColumn ?? null,
      }));
      let mismatch = 0;
      const seen = new Set();
      for (const c of cards) {
        if (seen.has(c.uid)) mismatch += 1;
        seen.add(c.uid);
        if (expected.get(c.uid) !== c.speaker || expected.get(c.uid) !== c.col) mismatch += 1;
      }
      return {
        bodyAMatch: domBodyA === apiA,
        bodyBMatch: domBodyB === apiB,
        domALen: domBodyA?.length ?? 0, apiALen: apiA?.length ?? 0,
        domBLen: domBodyB?.length ?? 0, apiBLen: apiB?.length ?? 0,
        cardCount: cards.length, expectedCount: expected.size, mismatch,
        anchorState: window.__ECHO__.getState(),
        reportAttr: document.querySelector('[data-echo-view]')?.dataset.echoScenarioState ?? null,
      };
    });
    check('当前段落 A（林晓版次1）DOM 原话与 API 逐字一致', contentCheck.bodyAMatch,
      `DOM ${contentCheck.domALen} 字 / API ${contentCheck.apiALen} 字`);
    check('当前段落 B（林宁版次1）DOM 原话与 API 逐字一致', contentCheck.bodyBMatch,
      `DOM ${contentCheck.domBLen} 字 / API ${contentCheck.apiBLen} 字`);
    check('DOM↔API 身份映射零误配且卡片数=服务端送达数（61）',
      contentCheck.mismatch === 0 && contentCheck.cardCount === contentCheck.expectedCount && contentCheck.cardCount === 61,
      `cards=${contentCheck.cardCount} expected=${contentCheck.expectedCount} mismatch=${contentCheck.mismatch}`);
    check('全局钩子状态：锚点仍为 pair-15', contentCheck.anchorState.anchorPair === 'pair-15',
      JSON.stringify(contentCheck.anchorState));

    await context.close();

    /* ---------- [5] 第二上下文：?echoScenario=1 页面内剧本 ---------- */
    console.log('\n[5] 第二浏览器上下文：?echoScenario=1#echo 自动核验剧本…');
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
    const page2 = await ctx2.newPage();
    const pageErrors2 = [];
    page2.on('pageerror', (e) => pageErrors2.push(String(e?.stack || e)));
    await page2.goto(`${BASE}/?echoScenario=1#echo`, { waitUntil: 'networkidle' });
    await page2.fill('#username', 'guest');
    await page2.fill('#password', 'guest123');
    await page2.click('button[type="submit"]');
    await page2.waitForSelector('[data-echo-view="echo"][data-echo-ready="true"]', { timeout: 15000 });
    await page2.waitForFunction(() => {
      const el = document.querySelector('[data-echo-view]');
      return el && (el.dataset.echoScenarioState === 'done-pass' || el.dataset.echoScenarioState === 'done-fail');
    }, { timeout: 30000 });
    const autoReport = await page2.evaluate(() => window.__ECHO__.getReport());
    report.autorunScenario = {
      pass: autoReport?.pass ?? false,
      finishedAt: autoReport?.finishedAt ?? null,
      checks: autoReport?.checks ?? [],
      switchRecords: autoReport?.switchRecords ?? [],
      correction: autoReport?.correction ?? null,
      switchRange: autoReport?.switchRange ?? null,
      reflowRange: autoReport?.reflowRange ?? null,
      finalOffsetPx: autoReport?.finalOffsetPx ?? null,
      timeline: autoReport?.timeline ?? [],
      pageErrors: pageErrors2,
    };
    const failedAuto = (autoReport?.checks ?? []).filter((c) => !c.ok);
    check('页面内自动剧本 report.pass=true（含 4 次重锚与全部身份/原话核对）',
      autoReport?.pass === true && pageErrors2.length === 0,
      `checks=${(autoReport?.checks ?? []).length} failed=${failedAuto.length} pageErrors=${pageErrors2.length}`);
    if (failedAuto.length) {
      for (const c of failedAuto.slice(0, 12)) console.log(`       剧本失败项：${c.name} — ${c.detail}`);
    }
    check('自动剧本四次关键重锚均 ok（窄切/更正/展开/宽切）',
      (autoReport?.switchRecords ?? []).length >= 4 && (autoReport?.switchRecords ?? []).every((r) => r.ok),
      (autoReport?.switchRecords ?? []).map((r) => `${r.trigger}:${r.waitMs}ms/${r.offsetPx}px/ok=${r.ok}`).join(' | '));
    check('自动剧本记录更正到达偏移 ≤ 400ms 且位于林晓列',
      autoReport?.correction?.deliveredAtOffsetMs != null &&
      autoReport.correction.deliveredAtOffsetMs <= DEADLINE_MS &&
      autoReport.correction.placedInColumn === 'spk-linxiao',
      JSON.stringify(autoReport?.correction));
    await page2.screenshot({ path: path.join(REPORT_DIR, 'echo-3-autorun-report.png'), fullPage: true });
    await ctx2.close();

    await browser.close();
    browser = null;

    /* ---------- [6] 遥测落库核对 ---------- */
    console.log('\n[6] 重排遥测落库…');
    const telR = await api.req('GET', '/api/echo/telemetry?limit=200');
    const telEvents = telR.json?.events ?? [];
    report.telemetry = { count: telEvents.length, resizeEvents: telEvents.filter((e) => e.trigger === 'viewport-resize').length };
    check('GET /api/echo/telemetry 返回已记录的重排事件', telR.status === 200 && telEvents.length >= 2, `events=${telEvents.length}`);
    const resizeRows = telEvents.filter((e) => e.trigger === 'viewport-resize');
    check('遥测含 viewport-resize 记录且带等待/偏移/布局字段',
      resizeRows.length >= 2 && resizeRows.some((e) => e.relocateWaitMs != null && e.offsetPx != null && e.toLayout),
      `resizeRows=${resizeRows.length} sample=${JSON.stringify(resizeRows[0] ? { waitMs: resizeRows[0].relocateWaitMs, offsetPx: resizeRows[0].offsetPx, toLayout: resizeRows[0].toLayout } : null)}`);
  } catch (err) {
    check('验证流程未发生异常', false, err?.stack || String(err));
    console.error(err);
    try {
      await browser?.close();
    } catch {
      /* ignore */
    }
  } finally {
    /* ---------- 写报告 ---------- */
    const passed = checks.filter((c) => c.ok).length;
    const failed = checks.length - passed;
    report.summary = { total: checks.length, passed, failed, allPassed: failed === 0 };
    report.finishedAt = new Date().toISOString();

    fs.writeFileSync(path.join(REPORT_DIR, 'echo-verification-report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(REPORT_DIR, 'echo-verification-report.md'), renderMarkdown(report));
    console.log(`\n[7] 报告已写入 reports/echo-verification-report.json / .md（截图 echo-1..3.png）`);
    console.log(`\n==== 回忆对读验证结果：${passed}/${checks.length} 项通过 ====`);
    if (failed > 0) console.log(`!!! ${failed} 项失败，见 reports/echo-verification-report.md`);

    await sleep(200);
    stopServer(server);
    await new Promise((r) => setTimeout(r, 800));
    logStream.end();
    process.exitCode = failed === 0 ? 0 : 1;
    setTimeout(() => process.exit(process.exitCode ?? 0), 300);
  }
}

function fmtMs(v) {
  return v == null ? '—' : `${v} ms`;
}
function fmtPx(v) {
  return v == null ? '—' : `${v} px`;
}

function renderMarkdown(r) {
  const lines = [];
  lines.push('# 回忆对读（Echo Duet）· 浏览器端到端验证报告');
  lines.push('');
  lines.push(`- 生成时间：${r.generatedAt}${r.finishedAt ? `（结束 ${r.finishedAt}）` : ''}`);
  lines.push(`- 运行时：Node ${r.runtime.node} / ${r.runtime.platform} · Playwright Chromium（真实视口）`);
  lines.push(`- 闸门：布局切换后 **${r.thresholds.relocateDeadlineMs} ms** 内可定位；原段首行偏移 **≤ ${r.thresholds.firstLineOffsetTolerancePx} CSS px**；锚点阅读线 y=${r.thresholds.readingLineY}px`);
  lines.push(`- 结论：**${r.summary.allPassed ? '全部通过 ✅' : '存在失败 ❌'}**（${r.summary.passed}/${r.summary.total} 检查项）`);
  lines.push('');

  lines.push('## 1. 数据与身份核对（API）');
  lines.push('');
  const a = r.api;
  lines.push(`- 照片档案：**800** 张（ep0001..ep0800，争议照片 ep0001 带 dispute 标记）；PNG 实测 ${a.imageBytes ? `争议大图 ${a.imageBytes.disputeLarge} B / 缩略 ${a.imageBytes.disputeThumb} B / 普通缩略 ${a.imageBytes.genericThumb} B` : '—'}。`);
  lines.push(`- 争议 bundle：${a.disputeSnapshot ? `${a.disputeSnapshot.pairCount} 对、初始 version=${a.disputeSnapshot.version}、${a.disputeSnapshot.statementCount} 条版次1原话` : '—'}；更正 es-a-15-v2（林晓·版次2）初始 pending，送达后 version=61，重置回 60。`);
  lines.push('- 配对键为 `pair-01..pair-30`，卡片身份为全局唯一 `uid`（`es-{a|b}-{ord}-v{edition}`）；uid↔speaker↔pair 严格对应，不依赖姓名/标题文本。');
  lines.push('');

  const b = r.browserScenario;
  if (b) {
    lines.push('## 2. 真实浏览器剧本：布局切换 / 更正到达 / 展开 / 切回');
    lines.push('');
    lines.push(`- 锚点：第 15/30 对「照片背面的年份」林晓版次1 ` + '`es-a-15-v1`' + `，切换前首行目标 top=**${b.desiredTop} CSS px**。`);
    lines.push('');
    lines.push('| 阶段 | 视口 | 实测首行 top | 相对目标偏移 | AnchorKeeper 等待 | 自报偏移 | 网格列数 |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | --- |');
    const row = (label, m, ev) => {
      const off = m ? Math.round(Math.abs(m.top - b.desiredTop) * 100) / 100 : null;
      lines.push(`| ${label} | ${m?.innerWidth ?? '—'}×${m?.innerHeight ?? '—'} | ${m?.top ?? '—'} | ${fmtPx(off)} | ${fmtMs(ev?.waitMs)} | ${fmtPx(ev?.offsetPx)} | ${m?.gridColumns ?? '—'} |`);
    };
    row('锚定阅读线（宽 1280）', b.measures.anchorAt, null);
    row('切到窄屏 390（更正同期到达后）', b.measures.narrow, b.resizeEvents?.[0]);
    row('展开长说明后（窄屏）', b.measures.expanded, null);
    row('切回宽屏 1280', b.measures.wide, b.resizeEvents?.[1]);
    lines.push('');
    lines.push(`- **更正到达时序**：窄屏切换 t0 后约 110 ms 真实点击「模拟更正到达」；更正卡片渲染相对切换 t0 为 **${b.correctionCardOffsetMs} ms**（窗口 ≤ ${DEADLINE_MS} ms）。`);
    lines.push(`- **更正归属**：卡片所在列 = \`${b.correctionPlacement?.col}\`；林宁列 pair-15 卡片 = \`${JSON.stringify(b.correctionPlacement?.b15)}\`；林晓列 ${b.correctionPlacement?.colACount} 张 / 林宁列 ${b.correctionPlacement?.colBCount} 张。`);
    lines.push(`- **长说明展开**：按钮存在=${b.expand?.found}，展开后 \`data-expanded=true\`、\`-webkit-line-clamp=${b.expandAfter?.clamp}\`，卡片高 ${b.expandAfter?.cardHeight}px；展开仅增高首行以下内容。`);
    const rg = b.reflowRange;
    const rn = b.rangeNarrow;
    lines.push('');
    lines.push('## 3. 重排范围（30 对前后文档流几何差，阈值 1px）');
    lines.push('');
    lines.push(`- **宽度切换当次（宽 1280 → 窄 390，纯布局重排）**：变化 **${rn?.changedCount ?? '—'}/30** 对，序号 **第 ${rn?.firstOrd ?? '—'}–${rn?.lastOrd ?? '—'} 对**，pair-15 在其中=${(rn?.changedPairIds ?? []).includes('pair-15') ? '是 ✅' : '否 ❌'}。`);
    lines.push(`- **剧本结束累计（切回宽屏 + 更正追加 + 长说明展开后 vs 初始）**：变化 **${rg?.changedCount ?? '—'}/30** 对，序号范围 **第 ${rg?.firstOrd ?? '—'}–${rg?.lastOrd ?? '—'} 对**（锚点第 15 对增高后，其下游 16–30 对文档流位置顺延）；pair-15 在变化集合中=${(rg?.changedPairIds ?? []).includes('pair-15') ? '是 ✅' : '否 ❌'}。`);
    lines.push('- 判定口径：比较每对 `getBoundingClientRect().top + window.scrollY`（文档流位置，剔除滚动补偿）与 `height`，差 > 1px 记为重排。');
    lines.push('');
    lines.push('### AnchorKeeper 全部重锚事件');
    lines.push('');
    lines.push('| trigger | 布局 | 锚点 | 等待 ms | 偏移 px | 补偿滚动 px | ok | 更正期间 |');
    lines.push('| --- | --- | --- | ---: | ---: | ---: | --- | --- |');
    for (const e of b.keeperEvents ?? []) {
      lines.push(`| ${e.trigger} | ${e.fromLayout}→${e.toLayout} | ${e.anchorPair} | ${e.waitMs ?? '—'} | ${e.offsetPx ?? '—'} | ${e.appliedScrollDelta} | ${e.ok ? '✅' : '❌'} | ${e.correctionArrivedDuring ? e.correctionUid : '—'} |`);
    }
    lines.push('');
    if (b.pageErrors?.length) {
      lines.push('> ⚠️ 页面错误：');
      for (const e of b.pageErrors.slice(0, 10)) lines.push(`> - ${e.replace(/\n/g, ' ').slice(0, 300)}`);
      lines.push('');
    }
  }

  if (r.autorunScenario) {
    const a = r.autorunScenario;
    lines.push('## 4. 页面内自动剧本（?echoScenario=1）');
    lines.push('');
    lines.push(`- 结论：**${a.pass ? '通过 ✅' : '失败 ❌'}**；最终首行偏移 ${a.finalOffsetPx ?? '—'} px；更正到达偏移 ${a.correction?.deliveredAtOffsetMs ?? '—'} ms（列 ${a.correction?.placedInColumn ?? '—'}）。`);
    lines.push(`- 宽度切换重排范围：${a.switchRange ? `${a.switchRange.changedCount}/30 对（第 ${a.switchRange.firstOrd}–${a.switchRange.lastOrd} 对）` : '—'}。`);
    lines.push(`- 核对项 ${a.checks.filter((c) => c.ok).length}/${a.checks.length} 通过；四次关键重锚：`);
    for (const sr of a.switchRecords ?? []) {
      lines.push(`  - \`${sr.trigger}\`：等待 ${sr.waitMs} ms，偏移 ${sr.offsetPx} px，ok=${sr.ok}`);
    }
    const failed = a.checks.filter((c) => !c.ok);
    if (failed.length) {
      lines.push('');
      lines.push('失败项：');
      for (const c of failed) lines.push(`- ❌ ${c.name} — ${c.detail}`);
    }
    lines.push('');
  }

  if (r.telemetry) {
    lines.push('## 5. 遥测落库');
    lines.push('');
    lines.push(`- \`echo_reflow_events\` 最近记录 ${r.telemetry.count} 条，其中 viewport-resize ${r.telemetry.resizeEvents} 条（含 trigger/布局/锚点/reflow_range/relocate_wait_ms/offset_px/correction 标记）。`);
    lines.push('');
  }

  lines.push('## 6. 检查项明细');
  lines.push('');
  for (const c of r.checks) {
    lines.push(`- ${c.ok ? '✅' : '❌'} **${c.name}**${c.detail ? ` — \`${c.detail.replace(/\|/g, '\\|')}\`` : ''}`);
  }
  lines.push('');
  lines.push('## 7. 复现方式');
  lines.push('');
  lines.push('```bash');
  lines.push('npm run build');
  lines.push('npm run verify:echo      # 自动 seed --reset、启动 :4012、Playwright 真实浏览器剧本');
  lines.push('# 或一键：npm run verify:echo:all');
  lines.push('```');
  lines.push('');
  lines.push('产物：`reports/echo-verification-report.json`（机器可读）、本文件、`echo-1-narrow-correction.png`、`echo-2-wide-restored.png`、`echo-3-autorun-report.png`、`echo-server.log`。');
  lines.push('');
  return lines.join('\n');
}

main().catch((err) => {
  console.error('echo verify fatal:', err);
  process.exit(2);
});
