/**
 * 回忆对读 · 核验剧本（可由页面按钮或 ?echoScenario=1 自动执行）。
 *
 * 时序严格对应题目：
 *   读到中段（第 15/30 对）→ 并排切窄屏上下排列 → 更正恰在切换期间到达
 *   （只新增林晓名下版次 2）→ 展开该段长说明 → 切回宽屏并排 →
 *   核对当前段落与两份原话、稳定 ID 配对、重排范围与定位等待/偏移。
 * 剧本通过真实 DOM 点击与应用 action 驱动，不直接篡改滚动或数据。
 */
import {
  ECHO_CONST,
  type EchoDispute,
  type EchoLayoutMode,
  type EchoStatementDto,
  type ReflowRange,
  type ReflowRecord,
} from './echoApi';
import { AnchorKeeper, firstLineViewportTop } from './anchorKeeper';

export interface ScenarioCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface TimelineEntry {
  t: number;
  event: string;
  detail?: string;
}

export interface ScenarioReport {
  id: string;
  mode: 'in-page-scenario';
  startedAt: string;
  finishedAt: string | null;
  pass: boolean;
  thresholds: { relocateDeadlineMs: number; firstLineOffsetTolerancePx: number };
  anchor: { pairId: string; uid: string; desiredTop: number } | null;
  switchRecords: ReflowRecord[];
  /** 宽度切换（宽↔窄）当次的重排范围：切换前 vs 窄屏稳态几何。 */
  switchRange: ReflowRange | null;
  /** 全剧本结束（含更正/展开持久变化）相对最初的累计几何差。 */
  reflowRange: ReflowRange | null;
  finalOffsetPx: number | null;
  correction: {
    uid: string;
    speakerId: string;
    deliveredAtOffsetMs: number | null;
    duringSwitchWindowMs: number;
    placedInColumn: string | null;
  } | null;
  expand: { uid: string; clicked: boolean; expanded: boolean } | null;
  checks: ScenarioCheck[];
  timeline: TimelineEntry[];
}

export interface ScenarioContext {
  sessionTag: string;
  keeper: AnchorKeeper;
  setLayoutMode: (mode: EchoLayoutMode) => void;
  deliverCorrection: () => Promise<EchoStatementDto>;
  resetCorrection: () => Promise<void>;
  getBundle: () => EchoDispute | null;
  postTelemetry: (events: ReflowRecord[]) => void;
  onPhase?: (phase: string) => void;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nextFrames = (n: number) =>
  new Promise<void>((resolve) => {
    let left = n;
    const tick = () => {
      left -= 1;
      if (left <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

async function waitForSelector(selector: string, timeoutMs = 2000): Promise<Element | null> {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    const el = document.querySelector(selector);
    if (el) return el;
    await wait(40);
  }
  return document.querySelector(selector);
}

function cardByUid(uid: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-uid="${uid}"]`);
}

export async function runEchoScenario(ctx: ScenarioContext): Promise<ScenarioReport> {
  const startedPerf = performance.now();
  const startedAt = new Date().toISOString();
  const timeline: TimelineEntry[] = [];
  const checks: ScenarioCheck[] = [];
  const addCheck = (name: string, ok: boolean, detail = ''): void => {
    checks.push({ name, ok, detail: String(detail).slice(0, 500) });
    timeline.push({ t: Math.round(performance.now() - startedPerf), event: `check:${name}`, detail: ok ? detail : `FAIL ${detail}` });
  };
  const mark = (event: string, detail?: string): void => {
    timeline.push({ t: Math.round(performance.now() - startedPerf), event, detail });
    ctx.onPhase?.(event);
  };

  const report: ScenarioReport = {
    id: `echo-scenario-${Date.now()}`,
    mode: 'in-page-scenario',
    startedAt,
    finishedAt: null,
    pass: false,
    thresholds: {
      relocateDeadlineMs: ECHO_CONST.relocateDeadlineMs,
      firstLineOffsetTolerancePx: ECHO_CONST.firstLineOffsetTolerancePx,
    },
    anchor: null,
    switchRecords: [],
    switchRange: null,
    finalOffsetPx: null,
    correction: null,
    expand: null,
    reflowRange: null,
    checks,
    timeline,
  };

  const anchorUid = ECHO_CONST.longExpandUid;
  const anchorPairId = `pair-${String(ECHO_CONST.anchorPairOrd).padStart(2, '0')}`;
  const switchRecords: ReflowRecord[] = [];

  try {
    /* 0. 回到干净初始态：更正收回、宽屏、数据就绪。 */
    mark('reset-correction');
    await ctx.resetCorrection();
    ctx.setLayoutMode('wide');
    await nextFrames(3);
    await wait(180);
    const bundle0 = ctx.getBundle();
    addCheck('剧本开始时争议 bundle 已加载 30 对', !!bundle0 && bundle0.pairs.length === ECHO_CONST.pairCount,
      `pairs=${bundle0?.pairs.length ?? 0}`);
    addCheck('剧本开始时更正处于未送达', bundle0?.correctionStatus === 'pending', bundle0?.correctionStatus ?? 'null');

    /* 1. 读到中段：把第 15 对林晓长说明首行放到阅读线并钉锚。 */
    mark('prepare-mid-anchor', anchorPairId);
    const target = await ctx.keeper.prepareAnchor(anchorPairId, anchorUid, ECHO_CONST.readingLineY);
    report.anchor = { pairId: target.pairId, uid: target.uid, desiredTop: Math.round(target.desiredTop * 100) / 100 };
    await wait(260); // 等待滚动跟踪稳定
    addCheck('中段锚点为首段长说明 es-a-15-v1', target.uid === anchorUid, `desiredTop=${target.desiredTop.toFixed(1)}`);

    const geoBefore = ctx.keeper.snapshotGeometry();

    /* 2. 并排 → 窄屏上下排列（切换时刻 t0）。 */
    const tNarrow = performance.now();
    mark('switch-wide-to-narrow');
    ctx.setLayoutMode('narrow');
    const rNarrow = await ctx.keeper.requestRestore({
      trigger: 'scenario-wide-to-narrow',
      startedAt: tNarrow,
      fromLayout: 'wide',
      toLayout: 'narrow',
    });
    switchRecords.push(rNarrow);
    addCheck('窄屏切换后 400ms 内完成定位', (rNarrow.waitMs ?? 9999) <= ECHO_CONST.relocateDeadlineMs,
      `waitMs=${rNarrow.waitMs}`);
    addCheck('窄屏切换后原段首行偏移 ≤ 12px', (rNarrow.offsetPx ?? 999) <= ECHO_CONST.firstLineOffsetTolerancePx,
      `offsetPx=${rNarrow.offsetPx}`);
    const narrowGrid = document.querySelector<HTMLElement>('[data-echo-pair="pair-15"] .echo-pair-grid');
    const narrowCols = narrowGrid ? getComputedStyle(narrowGrid).gridTemplateColumns : '';
    addCheck('窄屏为上下单列排列', narrowCols.split(' ').length === 1, `gridTemplateColumns=${narrowCols}`);

    // 宽度切换当次的重排范围（窄屏稳态 vs 切换前）：宽度变化使 30 对全部重排。
    const geoNarrow = ctx.keeper.snapshotGeometry();
    const switchRange = ctx.keeper.diffRange(geoBefore, geoNarrow);
    report.switchRange = switchRange;
    addCheck(
      '宽度切换重排范围覆盖全部 30 对（序号 01–30，含锚点 pair-15）',
      switchRange.changedCount === ECHO_CONST.pairCount &&
        switchRange.firstOrd === 1 &&
        switchRange.lastOrd === ECHO_CONST.pairCount &&
        switchRange.changedPairIds.includes(anchorPairId),
      `changed=${switchRange.changedCount}/${ECHO_CONST.pairCount} range=${switchRange.firstOrd}..${switchRange.lastOrd}`,
    );

    /* 3. 更正恰在切换期间到达（切换后约 120ms 送达）。 */
    const CORR_DELAY_MS = 120;
    const elapsed = performance.now() - tNarrow;
    if (elapsed < CORR_DELAY_MS) await wait(CORR_DELAY_MS - elapsed);
    const corrAt = performance.now();
    mark('correction-arrives-during-switch', `+${Math.round(corrAt - tNarrow)}ms`);
    const corr = await ctx.deliverCorrection();
    const deliveredOffset = Math.round(performance.now() - tNarrow);
    const corrEl = await waitForSelector(`[data-uid="${corr.uid}"]`, 2000);
    addCheck('更正卡片已渲染', !!corrEl, corr.uid);
    const corrColumn = corrEl?.closest<HTMLElement>('[data-echo-column]')?.dataset.echoColumn ?? null;
    addCheck('更正只进入林晓（spk-linxiao）列', corrColumn === ECHO_CONST.speakerA, `column=${corrColumn} speaker=${corr.speakerId}`);
    addCheck('更正为版次 2 且修订版次 1', corr.edition === 2 && corr.revisesUid === anchorUid,
      `edition=${corr.edition} revises=${corr.revisesUid}`);
    addCheck('更正到达发生在切换窗口 400ms 内', deliveredOffset <= ECHO_CONST.relocateDeadlineMs,
      `deliveredAtOffset=${deliveredOffset}ms`);

    const earlyColA = document.querySelectorAll('[data-echo-column="spk-linxiao"] [data-echo-uid-card]').length;
    const earlyColB = document.querySelectorAll('[data-echo-column="spk-linning"] [data-echo-uid-card]').length;
    addCheck('更正送达后林晓列 31 张（30 原话 + 1 更正）、林宁列 30 张',
      earlyColA === 31 && earlyColB === 30, `A=${earlyColA} B=${earlyColB}`);

    // 等待 RO 合并的自动重锚先落链，再记录本次更正触发的显式重锚耗时（只计收敛）。
    await wait(160);
    const tCorrRestore = performance.now();
    const rCorr = await ctx.keeper.requestRestore({
      trigger: 'scenario-correction-arrive',
      startedAt: tCorrRestore,
      fromLayout: 'narrow',
      toLayout: 'narrow',
      correctionArrivedDuring: true,
      correctionUid: corr.uid,
    });
    switchRecords.push(rCorr);

    // 关键不变量：林宁（另一方）第 15 对仍只有其版次 1，且顺序/身份未变。
    const b15Cards = [...document.querySelectorAll<HTMLElement>('[data-echo-pair="pair-15"] [data-echo-column="spk-linning"] [data-uid]')]
      .map((el) => el.dataset.uid);
    addCheck('更正未挪动/混入林宁列（pair-15 仍仅 es-b-15-v1）',
      b15Cards.length === 1 && b15Cards[0] === 'es-b-15-v1', JSON.stringify(b15Cards));

    /* 4. 展开中段长说明（真实点击展开按钮）。 */
    const longCard = cardByUid(anchorUid);
    const expandBtn = longCard?.querySelector<HTMLButtonElement>('button[data-echo-action="expand"]') ?? null;
    let clicked = false;
    if (expandBtn && expandBtn.getAttribute('aria-expanded') !== 'true') {
      expandBtn.click();
      clicked = true;
      mark('expand-long-statement');
    }
    const expandedCard = await waitForSelector(`[data-uid="${anchorUid}"][data-expanded="true"]`, 1500);
    const expanded = !!expandedCard;
    report.expand = { uid: anchorUid, clicked, expanded };
    addCheck('长说明展开成功（data-expanded=true）', expanded, `clicked=${clicked}`);
    await wait(160); // 让 RO 自动重锚与高度变化稳定
    const rExpand = await ctx.keeper.requestRestore({
      trigger: 'scenario-expand-long',
      startedAt: performance.now(),
      fromLayout: 'narrow',
      toLayout: 'narrow',
    });
    switchRecords.push(rExpand);
    const firstLineAfterExpand = (() => {
      const el = document.querySelector<HTMLElement>(`[data-echo-first-line-uid="${anchorUid}"]`);
      return el ? firstLineViewportTop(el) : null;
    })();
    addCheck('展开长说明后锚点首行仍在目标 ±12px',
      firstLineAfterExpand != null && Math.abs(firstLineAfterExpand - target.desiredTop) <= ECHO_CONST.firstLineOffsetTolerancePx,
      `top=${firstLineAfterExpand?.toFixed(1)} desired=${target.desiredTop.toFixed(1)}`);

    /* 5. 切回宽屏并排。 */
    const tWide = performance.now();
    mark('switch-narrow-to-wide');
    ctx.setLayoutMode('wide');
    const rWide = await ctx.keeper.requestRestore({
      trigger: 'scenario-narrow-to-wide',
      startedAt: tWide,
      fromLayout: 'narrow',
      toLayout: 'wide',
    });
    switchRecords.push(rWide);
    addCheck('切回宽屏后 400ms 内完成定位', (rWide.waitMs ?? 9999) <= ECHO_CONST.relocateDeadlineMs, `waitMs=${rWide.waitMs}`);
    addCheck('切回宽屏后原段首行偏移 ≤ 12px', (rWide.offsetPx ?? 999) <= ECHO_CONST.firstLineOffsetTolerancePx, `offsetPx=${rWide.offsetPx}`);
    const wideGrid = document.querySelector<HTMLElement>('[data-echo-pair="pair-15"] .echo-pair-grid');
    const wideCols = wideGrid ? getComputedStyle(wideGrid).gridTemplateColumns : '';
    addCheck('宽屏恢复左右两列并排', wideCols.split(' ').length === 2, `gridTemplateColumns=${wideCols}`);

    /* 6. 重排范围（文档流几何差，与滚动补偿无关）。 */
    const geoAfter = ctx.keeper.snapshotGeometry();
    const range = ctx.keeper.diffRange(geoBefore, geoAfter);
    report.reflowRange = range;
    mark('reflow-range', `pairs ${range.firstOrd}–${range.lastOrd}, changed ${range.changedCount}/30`);
    addCheck('重排覆盖中段锚点所在对（pair-15 在变化集合）', range.changedPairIds.includes(anchorPairId),
      `range=${range.firstOrd}..${range.lastOrd} changed=${range.changedCount}`);
    addCheck('重排范围记录了 30 对的前后几何', geoBefore.length === 30 && geoAfter.length === 30, `before=${geoBefore.length} after=${geoAfter.length}`);

    /* 7. 最终独立测量：原段首行相对切换前目标的偏移。 */
    const finalEl = document.querySelector<HTMLElement>(`[data-echo-first-line-uid="${anchorUid}"]`);
    const finalTop = finalEl ? firstLineViewportTop(finalEl) : null;
    const finalOffset = finalTop != null ? Math.round(Math.abs(finalTop - target.desiredTop) * 100) / 100 : null;
    report.finalOffsetPx = finalOffset;
    addCheck('最终回到原段首行：偏移 ≤ 12 CSS px', finalOffset != null && finalOffset <= ECHO_CONST.firstLineOffsetTolerancePx,
      `finalOffset=${finalOffset}px (top=${finalTop?.toFixed(1)}, desired=${target.desiredTop.toFixed(1)})`);

    /* 8. 核对当前段落与两份原话（DOM data-echo-body 与服务端 DTO 逐字一致）。 */
    const bundle = ctx.getBundle();
    const a15 = bundle?.pairs[ECHO_CONST.anchorPairOrd - 1]?.statements.find((s) => s.uid === anchorUid) ?? null;
    const b15 = bundle?.pairs[ECHO_CONST.anchorPairOrd - 1]?.statements.find((s) => s.uid === 'es-b-15-v1') ?? null;
    const domA = cardByUid(anchorUid)?.getAttribute('data-echo-body') ?? null;
    const domB = cardByUid('es-b-15-v1')?.getAttribute('data-echo-body') ?? null;
    addCheck('当前段落 A（林晓版次1）原话与服务端逐字一致', !!a15 && domA === a15.body,
      `dom=${domA?.length ?? 0}字 api=${a15?.body.length ?? 0}字`);
    addCheck('当前段落 B（林宁版次1）原话与服务端逐字一致', !!b15 && domB === b15.body,
      `dom=${domB?.length ?? 0}字 api=${b15?.body.length ?? 0}字`);
    addCheck('两份原话为不同文本（不存在同名误配成同一段）', !!a15 && !!b15 && a15.body !== b15.body,
      `A=${a15?.charCount}字 B=${b15?.charCount}字`);

    /* 9. 全量身份映射：DOM 每张卡片的 uid→speaker 必须与 API 稳定 ID 完全一致。 */
    const expected = new Map<string, string>();
    for (const p of bundle?.pairs ?? []) {
      for (const s of p.statements) expected.set(s.uid, s.speakerId);
    }
    const domCards = [...document.querySelectorAll<HTMLElement>('[data-echo-uid-card]')];
    let mismatch = 0;
    const seen = new Set<string>();
    for (const card of domCards) {
      const uid = card.dataset.uid || '';
      const speaker = card.dataset.speakerId || '';
      if (seen.has(uid)) mismatch += 1;
      seen.add(uid);
      if (expected.get(uid) !== speaker) mismatch += 1;
    }
    addCheck('DOM↔API 身份映射零误配（含更正版次2）', mismatch === 0 && seen.size === expected.size,
      `domCards=${domCards.length} apiStatements=${expected.size} mismatch=${mismatch}`);
    const colA = document.querySelectorAll('[data-echo-column="spk-linxiao"] [data-echo-uid-card]').length;
    const colB = document.querySelectorAll('[data-echo-column="spk-linning"] [data-echo-uid-card]').length;
    addCheck('林晓列 31 张（30 原话 + 1 更正）、林宁列 30 张', colA === 31 && colB === 30, `A=${colA} B=${colB}`);

    report.correction = {
      uid: corr.uid,
      speakerId: corr.speakerId,
      deliveredAtOffsetMs: deliveredOffset,
      duringSwitchWindowMs: ECHO_CONST.relocateDeadlineMs,
      placedInColumn: corrColumn,
    };
    report.switchRecords = switchRecords;
    report.pass = checks.every((c) => c.ok) && switchRecords.every((r) => r.ok);

    // 遥测落库（四份关键记录）。
    try {
      ctx.postTelemetry(switchRecords);
    } catch {
      /* 遥测失败不影响剧本结论 */
    }
  } catch (err) {
    addCheck('剧本执行无异常', false, err instanceof Error ? err.stack || err.message : String(err));
    report.pass = false;
  } finally {
    report.finishedAt = new Date().toISOString();
    if (!report.switchRecords.length) report.switchRecords = switchRecords;
  }
  return report;
}
