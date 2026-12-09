/**
 * AnchorKeeper —— 布局重排后的阅读位置保持器。
 *
 * 背景：回忆对读在宽屏「左右并排」与窄屏「上下排列」之间切换，
 * 宽度变化会让所有段落重新换行、文档流位置整体移动；更正到达与长说明展开
 * 也会改变高度。本模块以「原段首行」的视口坐标为锚：
 *   1. 切换前 pin 住目标段首行（Range 取首个字符的行盒顶，精确到行）；
 *   2. 重排后用双 rAF 等 React/CSS 提交，测量锚点新位置；
 *   3. 用 window.scrollTo 瞬时补偿差值，迭代到 |偏移| ≤ 0.5px；
 *   4. 记录从切换触发到收敛的等待毫秒与最终偏移（题目闸门 400ms / 12px）。
 *
 * 所有滚动都作用于 window（页面级滚动），因此鼠标滚轮、键盘、scrollTo、
 * Playwright 滚轮等各种定位方式都与同一套锚点坐标一致。
 */
import {
  ECHO_CONST,
  type EchoEffectiveLayout,
  type ReflowRecord,
  type ReflowRange,
} from './echoApi';

export interface AnchorTarget {
  pairId: string;
  uid: string;
  /** 切换前原段首行相对视口顶部的目标 CSS 像素。 */
  desiredTop: number;
}

export interface RestoreMeta {
  trigger: string;
  /** 触发时刻（performance.now 同一时钟）；缺省为本次请求时刻。 */
  startedAt?: number;
  fromLayout?: EchoEffectiveLayout | null;
  toLayout?: EchoEffectiveLayout | null;
  correctionArrivedDuring?: boolean;
  correctionUid?: string | null;
  sessionTag?: string;
}

interface PairGeo {
  pairId: string;
  ord: number;
  top: number;
  height: number;
}

const FRAME = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let eventSeq = 0;
function newEventId(): string {
  eventSeq += 1;
  return `rf-${Date.now().toString(36)}-${eventSeq}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 取元素内第一个非空文本节点。 */
function firstTextNode(el: Element): Text | null {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode() as Text | null;
  while (node && node.data.trim().length === 0) node = walker.nextNode() as Text | null;
  return node;
}

/**
 * 测量段首行第一字所在行盒的顶部（视口坐标）。
 * 用 Range 选第一个字符，避免把段落 padding/上边距误算成首行偏移。
 */
export function firstLineViewportTop(el: HTMLElement): number {
  const tn = firstTextNode(el);
  if (tn && tn.data.length > 0) {
    const range = document.createRange();
    try {
      range.setStart(tn, 0);
      range.setEnd(tn, Math.min(1, tn.data.length));
      const rect = range.getBoundingClientRect();
      if (rect && rect.height > 0) return rect.top;
    } catch {
      /* fall through */
    }
  }
  return el.getBoundingClientRect().top;
}

export class AnchorKeeper {
  readonly events: ReflowRecord[] = [];
  private pinned: AnchorTarget | null = null;
  private tracked: AnchorTarget | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private resizeListener: (() => void) | null = null;
  private scrollListener: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private roTimer: ReturnType<typeof setTimeout> | null = null;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;
  private attached = false;
  /** 最近一次真实视口布局（resize 事件瞬间 matchMedia 即为新值，不依赖 React 状态提交）。 */
  private lastViewportLayout: EchoEffectiveLayout =
    typeof window !== 'undefined' &&
    window.matchMedia(`(max-width: ${ECHO_CONST.narrowBreakpointPx}px)`).matches
      ? 'narrow'
      : 'wide';

  constructor(
    private readonly root: HTMLElement,
    private readonly sessionTag: string,
    private readonly resolveLayout: () => EchoEffectiveLayout,
    private readonly onRecord?: (rec: ReflowRecord) => void,
  ) {}

  attach(): void {
    if (this.attached) return;
    this.attached = true;

    this.resizeListener = () => {
      // 真实视口切换（含 Playwright setViewportSize / 用户拖拽窗口）。
      // 用 matchMedia 同步读取切换后的布局，避免读到尚未刷新的 React ref。
      const to = this.layoutFromViewport();
      const from = this.lastViewportLayout;
      this.lastViewportLayout = to;
      void this.requestRestore({
        trigger: 'viewport-resize',
        startedAt: performance.now(),
        fromLayout: from,
        toLayout: to,
      });
    };
    window.addEventListener('resize', this.resizeListener, { passive: true });

    // 内容尺寸变化（更正插入、长说明展开、布局 class 切换）→ 合并后重锚。
    this.resizeObserver = new ResizeObserver(() => {
      if (this.roTimer) clearTimeout(this.roTimer);
      const firedAt = performance.now();
      this.roTimer = setTimeout(() => {
        void this.requestRestore({
          trigger: 'content-reflow',
          startedAt: firedAt,
          fromLayout: this.lastKnownLayout,
          toLayout: this.resolveLayout(),
        });
      }, 60);
    });
    this.resizeObserver.observe(this.root);

    // 阅读位置持续跟踪（滚动停止 120ms 后记录当前对的首行坐标）。
    this.scrollListener = () => {
      if (this.scrollTimer) clearTimeout(this.scrollTimer);
      this.scrollTimer = setTimeout(() => this.trackReading(), 120);
    };
    window.addEventListener('scroll', this.scrollListener, { passive: true });
  }

  detach(): void {
    if (this.resizeListener) window.removeEventListener('resize', this.resizeListener);
    if (this.scrollListener) window.removeEventListener('scroll', this.scrollListener);
    this.resizeObserver?.disconnect();
    if (this.roTimer) clearTimeout(this.roTimer);
    if (this.scrollTimer) clearTimeout(this.scrollTimer);
    this.attached = false;
  }

  private lastKnownLayout: EchoEffectiveLayout = 'wide';
  noteLayout(layout: EchoEffectiveLayout): void {
    this.lastKnownLayout = layout;
  }

  /** 按 CSS 断点直接判断当前视口布局（与 echo.css 的 900px 断点一致）。 */
  private layoutFromViewport(): EchoEffectiveLayout {
    return window.matchMedia(`(max-width: ${ECHO_CONST.narrowBreakpointPx}px)`).matches ? 'narrow' : 'wide';
  }

  /** 剧本/外部驱动：显式钉住某个段首行作为跨切换的唯一锚点。 */
  pin(target: AnchorTarget): void {
    this.pinned = { ...target };
  }

  clearPin(): void {
    this.pinned = null;
  }

  get anchor(): AnchorTarget | null {
    return this.pinned ?? this.tracked;
  }

  private resolveEl(uid: string): HTMLElement | null {
    return document.querySelector<HTMLElement>(`[data-echo-first-line-uid="${cssEscape(uid)}"]`);
  }

  /**
   * 把指定段的首行瞬时放到视口 y 像素处，并把实测坐标钉为锚点。
   * 供验证剧本与「回到中段」按钮使用。
   */
  async prepareAnchor(pairId: string, uid: string, y: number = ECHO_CONST.readingLineY): Promise<AnchorTarget> {
    const el = this.resolveEl(uid);
    if (!el) throw new Error(`锚点段尚未渲染：${uid}`);
    const top = firstLineViewportTop(el);
    window.scrollTo(0, Math.max(0, window.scrollY + top - y));
    await FRAME();
    await sleep(40);
    const after = this.resolveEl(uid);
    const desiredTop = after ? firstLineViewportTop(after) : y;
    const target: AnchorTarget = { pairId, uid, desiredTop };
    this.pin(target);
    this.tracked = { ...target };
    return target;
  }

  /** 滚动到某一对（目录跳转），使用 scroll-margin 避开吸顶栏。 */
  scrollToPair(pairOrd: number): void {
    const el = document.querySelector<HTMLElement>(`[data-echo-pair-ord="${pairOrd}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /** 滚动停止后跟踪当前阅读对（取视口上方最近的一对）。 */
  trackReading(): void {
    const pairs = [...document.querySelectorAll<HTMLElement>('[data-echo-pair]')];
    let current: HTMLElement | null = null;
    for (const p of pairs) {
      const top = p.getBoundingClientRect().top;
      if (top <= 170) current = p;
      else break;
    }
    if (!current) return;
    const ord = Number(current.getAttribute('data-echo-pair-ord') ?? 0);
    const pairId = current.getAttribute('data-echo-pair') ?? `pair-${ord}`;
    const uid = `es-a-${String(ord).padStart(2, '0')}-v1`;
    const el = this.resolveEl(uid);
    if (!el) return;
    this.tracked = { pairId, uid, desiredTop: firstLineViewportTop(el) };
  }

  /* ---------------- 几何重排范围 ---------------- */

  snapshotGeometry(): PairGeo[] {
    return [...document.querySelectorAll<HTMLElement>('[data-echo-pair]')].map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        pairId: el.getAttribute('data-echo-pair') || '',
        ord: Number(el.getAttribute('data-echo-pair-ord') || 0),
        top: Math.round((rect.top + window.scrollY) * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
      };
    });
  }

  diffRange(before: PairGeo[], after: PairGeo[]): ReflowRange {
    const beforeMap = new Map(before.map((g) => [g.pairId, g]));
    const changed = after.filter((a) => {
      const b = beforeMap.get(a.pairId);
      return !b || Math.abs(b.top - a.top) > 1 || Math.abs(b.height - a.height) > 1;
    });
    const ords = changed.map((c) => c.ord).filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
    return {
      before,
      after,
      firstOrd: ords.length ? ords[0] : null,
      lastOrd: ords.length ? ords[ords.length - 1] : null,
      changedPairIds: changed.map((c) => c.pairId),
      changedRows: changed.length,
      changedCount: changed.length,
    };
  }

  /* ---------------- 重锚执行（串行化，避免并发补偿互相覆盖） ---------------- */

  requestRestore(meta: RestoreMeta): Promise<ReflowRecord> {
    const run = this.chain.then(() => this.runOnce(meta));
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runOnce(meta: RestoreMeta): Promise<ReflowRecord> {
    const target = this.pinned ?? this.tracked;
    const startedAt = meta.startedAt ?? performance.now();
    const rec: ReflowRecord = {
      id: newEventId(),
      ts: Date.now(),
      sessionTag: this.sessionTag,
      trigger: meta.trigger,
      startedAt: Math.round(startedAt * 100) / 100,
      doneAt: null,
      fromLayout: meta.fromLayout ?? this.lastKnownLayout,
      toLayout: meta.toLayout ?? this.resolveLayout(),
      anchorPair: target?.pairId ?? '',
      anchorUid: target?.uid ?? '',
      waitMs: null,
      offsetPx: null,
      appliedScrollDelta: 0,
      frames: 0,
      ok: false,
      correctionArrivedDuring: meta.correctionArrivedDuring === true,
      correctionUid: meta.correctionUid ?? null,
      reflowRange: null,
      detail: {},
    };

    if (!target) {
      rec.doneAt = performance.now();
      rec.waitMs = Math.round(rec.doneAt - startedAt);
      rec.ok = true; // 没有锚点时无需定位
      this.finish(rec);
      return rec;
    }

    // 等待新布局提交与首帧绘制（React 状态 + CSS 媒体/属性切换）。
    await FRAME();
    await FRAME();

    let appliedDelta = 0;
    let frames = 0;
    let finalErr = Number.NaN;
    for (let i = 0; i < 18; i += 1) {
      const el = this.resolveEl(target.uid);
      if (!el) {
        await FRAME();
        frames += 1;
        continue;
      }
      const top = firstLineViewportTop(el);
      const err = top - target.desiredTop;
      finalErr = err;
      if (Math.abs(err) <= 0.5) break;
      const delta = err; // 元素偏下(err>0) → 向下滚动 delta
      window.scrollTo(0, Math.max(0, window.scrollY + delta));
      appliedDelta += delta;
      await FRAME();
      frames += 1;
    }

    // 再取一次稳态坐标（滚动后浏览器即时更新视口 rect）。
    const el = this.resolveEl(target.uid);
    if (el) finalErr = firstLineViewportTop(el) - target.desiredTop;

    const doneAt = performance.now();
    rec.doneAt = Math.round(doneAt * 100) / 100;
    rec.waitMs = Math.round(doneAt - startedAt);
    rec.offsetPx = Math.round(Math.abs(finalErr) * 100) / 100;
    rec.appliedScrollDelta = Math.round(appliedDelta * 100) / 100;
    rec.frames = frames;
    rec.ok = Number.isFinite(rec.offsetPx)
      && rec.offsetPx <= ECHO_CONST.firstLineOffsetTolerancePx
      && (rec.waitMs ?? 9999) <= ECHO_CONST.relocateDeadlineMs;

    this.finish(rec);
    return rec;
  }

  private finish(rec: ReflowRecord): void {
    this.events.push(rec);
    if (this.events.length > 120) this.events.shift();
    this.onRecord?.(rec);
  }
}

function cssEscape(s: string): string {
  // uid 仅含字母数字与连字符，这里仍做稳妥转义。
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : s.replace(/(["\\])/g, '\\$1');
}
