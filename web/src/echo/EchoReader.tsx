import { useCallback, useEffect, useRef, useState } from 'react';
import {
  echoApi,
  ECHO_CONST,
  safeEchoUrl,
  pairIdFor,
  uidFor,
  type EchoDispute,
  type EchoEffectiveLayout,
  type EchoLayoutMode,
  type EchoMeta,
  type EchoSpeaker,
  type EchoStatementDto,
  type ReflowRecord,
} from './echoApi';
import { AnchorKeeper } from './anchorKeeper';
import { runEchoScenario, type ScenarioReport } from './scenario';
import EchoGallery from './EchoGallery';
import './echo.css';

/* ---------------- 浏览器自动化/外部核验钩子 ---------------- */

export interface EchoGlobalApi {
  version: number;
  getState: () => {
    ready: boolean;
    subView: 'duet' | 'gallery';
    layoutMode: EchoLayoutMode;
    effectiveLayout: EchoEffectiveLayout;
    correctionDelivered: boolean;
    anchorPair: string | null;
    eventCount: number;
    scenarioState: string;
  };
  getReport: () => ScenarioReport | null;
  getEvents: () => ReflowRecord[];
  prepareAnchor: (pairOrd?: number, uid?: string, y?: number) => Promise<unknown>;
  /** 独立测量锚点段首行视口坐标与当前布局/列数（验证脚本复用同一口径）。 */
  measureAnchor: (uid?: string) => { top: number; scrollY: number; innerWidth: number; innerHeight: number; layout: string | null; gridColumns: string | null };
  snapshotGeometry: () => Array<{ pairId: string; ord: number; top: number; height: number }>;
  setLayout: (mode: EchoLayoutMode) => void;
  deliverCorrection: () => Promise<EchoStatementDto>;
  resetCorrection: () => Promise<void>;
  runScenario: () => Promise<ScenarioReport | null>;
  scrollToPair: (pairOrd: number) => void;
  flushTelemetry: () => Promise<void>;
}

declare global {
  interface Window {
    __ECHO__?: EchoGlobalApi;
  }
}

type SubView = 'duet' | 'gallery';

/* ---------------- 单条原话卡片 ---------------- */

interface SpeechCardProps {
  st: EchoStatementDto;
  speaker: EchoSpeaker;
  expanded: boolean;
  onToggleExpand: (uid: string) => void;
}

function SpeechCard({ st, speaker, expanded, onToggleExpand }: SpeechCardProps) {
  const isCorrection = st.kind === 'correction';
  const clamp = st.expandable && !expanded;
  const paragraphs = st.body.split('\n\n');
  return (
    <article
      className={[
        'echo-speech',
        speaker.side === 'A' ? 'echo-speech-a' : 'echo-speech-b',
        isCorrection ? 'echo-correction' : '',
        expanded ? 'is-expanded' : '',
      ].join(' ')}
      data-echo-uid-card=""
      data-uid={st.uid}
      data-speaker-id={st.speakerId}
      data-edition={st.edition}
      data-kind={st.kind}
      data-expanded={expanded ? 'true' : 'false'}
      data-echo-body={st.body}
    >
      <div className="echo-speech-head">
        <span className="echo-speaker-chip" style={{ '--spk-color': speaker.color, '--spk-soft': speaker.softColor } as React.CSSProperties}>
          <span className="echo-speaker-dot" />
          <b>{speaker.displayName}</b>
          <small>{speaker.claimYear}</small>
        </span>
        <span className={`echo-edition-tag ${isCorrection ? 'echo-edition-correction' : 'echo-edition-original'}`}>
          {isCorrection ? `补交更正 · 版次 ${st.edition}` : `原话 · 版次 ${st.edition}`}
        </span>
      </div>

      {isCorrection && (
        <div className="echo-correction-ribbon">
          📨 补交更正到达：仅新增「{speaker.name}」一方的版次 {st.edition} 证据；
          不替换版次 1 原话，也不改动另一方段落。
        </div>
      )}

      <div className={`echo-body ${clamp ? 'echo-clamp' : ''}`}>
        {paragraphs.map((p, i) => (
          <p
            key={i}
            data-echo-first-line={i === 0 ? '1' : undefined}
            data-echo-first-line-uid={i === 0 ? st.uid : undefined}
          >
            {p}
          </p>
        ))}
      </div>

      <div className="echo-speech-foot">
        <span className="echo-chars">
          {st.charCount} 字 · {isCorrection ? '更正证据（独立版次）' : '初版原话'}
          {isCorrection && st.deliveredAt ? ` · 送达 ${new Date(st.deliveredAt).toLocaleTimeString('zh-CN', { hour12: false })}` : ''}
        </span>
        {st.expandable && (
          <button
            type="button"
            className="btn btn-ghost btn-sm echo-expand"
            data-echo-action="expand"
            aria-expanded={expanded}
            onClick={() => onToggleExpand(st.uid)}
          >
            {expanded ? '收起长说明 ↑' : `展开长说明（全文 ${st.charCount} 字）↓`}
          </button>
        )}
      </div>
    </article>
  );
}

/* ---------------- 一对对读行（稳定 pairId 配对） ---------------- */

interface PairRowProps {
  pair: EchoDispute['pairs'][number];
  speakers: EchoSpeaker[];
  expanded: Set<string>;
  onToggleExpand: (uid: string) => void;
  anchorUid: string;
}

function PairRow({ pair, speakers, expanded, onToggleExpand, anchorUid }: PairRowProps) {
  const speakerA = speakers.find((s) => s.id === ECHO_CONST.speakerA);
  const speakerB = speakers.find((s) => s.id === ECHO_CONST.speakerB);
  const byEdition = (x: EchoStatementDto, y: EchoStatementDto) => x.edition - y.edition;
  const listA = pair.statements.filter((s) => s.speakerId === ECHO_CONST.speakerA).sort(byEdition);
  const listB = pair.statements.filter((s) => s.speakerId === ECHO_CONST.speakerB).sort(byEdition);
  const isAnchor = pair.ord === ECHO_CONST.anchorPairOrd;

  const renderColumn = (speaker: EchoSpeaker | undefined, list: EchoStatementDto[], colClass: string) => {
    if (!speaker) return null;
    return (
      <div className={`echo-column ${colClass}`} data-echo-column={speaker.id} data-column-side={speaker.side}>
        {list.map((st) => (
          <SpeechCard
            key={st.uid}
            st={st}
            speaker={speaker}
            expanded={expanded.has(st.uid)}
            onToggleExpand={onToggleExpand}
          />
        ))}
      </div>
    );
  };

  return (
    <section
      className={`echo-pair ${isAnchor ? 'echo-pair-anchor' : ''}`}
      data-echo-pair={pair.pairId}
      data-echo-pair-ord={pair.ord}
      data-anchor-pair={isAnchor ? 'true' : undefined}
      aria-label={`第 ${pair.ord} 对回忆：${pair.topic}`}
    >
      <header className="echo-pair-head">
        <span className="echo-pair-no">第 {String(pair.ord).padStart(2, '0')} / {ECHO_CONST.pairCount} 对</span>
        <h3>{pair.topic}</h3>
        {isAnchor && <span className="echo-anchor-flag" data-echo-anchor-flag="1">◆ 中段锚点 · 年份争议核心</span>}
        <span className="echo-pair-key">配对键 {pair.pairId}（不按姓名/标题匹配）</span>
      </header>
      <div className="echo-pair-grid">
        {renderColumn(speakerA, listA, 'echo-column-a')}
        {renderColumn(speakerB, listB, 'echo-column-b')}
      </div>
      {isAnchor && (
        <div className="echo-anchor-note">
          收件人读到此处时触发布局切换与更正到达；锚点段首行
          <code className="mono"> [{anchorUid}]</code> 的位置在切换后由 AnchorKeeper 自动回到 ±12px 内、400ms 内完成。
        </div>
      )}
    </section>
  );
}

/* ---------------- 核验记录面板 ---------------- */

function RecordPanel({ records, report }: { records: ReflowRecord[]; report: ScenarioReport | null }) {
  const shown = [...records].reverse().slice(0, 12);
  return (
    <section className="panel echo-record-panel" data-echo-records-panel="1">
      <div className="panel-head">
        <h2>🧭 重排范围与定位等待记录</h2>
        <span className="spacer" />
        <span className="panel-desc" style={{ margin: 0 }}>
          阈值：切换后 {ECHO_CONST.relocateDeadlineMs}ms 内定位 · 首行偏移 ≤ {ECHO_CONST.firstLineOffsetTolerancePx} CSS px
        </span>
      </div>

      {report && (
        <div className={`echo-report-banner ${report.pass ? 'pass' : 'fail'}`} data-echo-scenario-banner={report.pass ? 'pass' : 'fail'}>
          <b>{report.pass ? '✅ 核验剧本全部通过' : '❌ 核验剧本存在失败项'}</b>
          <span>
            {report.checks.filter((c) => c.ok).length}/{report.checks.length} 项核对通过 ·
            最终首行偏移 {report.finalOffsetPx ?? '—'}px ·
            重排范围第 {report.reflowRange?.firstOrd ?? '—'}–{report.reflowRange?.lastOrd ?? '—'} 对
            （{report.reflowRange?.changedCount ?? 0}/30 对几何变化）
          </span>
        </div>
      )}

      <div className="table-wrap">
        <table className="matrix echo-record-table" data-echo-records="1">
          <thead>
            <tr>
              <th>触发</th><th>布局</th><th>锚点</th><th>定位等待</th><th>首行偏移</th><th>滚动补偿</th><th>更正期间</th><th>结果</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr><td colSpan={8} className="empty-state">尚无布局切换记录——拖动窗口跨过 {ECHO_CONST.narrowBreakpointPx}px 或运行核验剧本。</td></tr>
            )}
            {shown.map((r) => (
              <tr key={r.id} data-echo-record-id={r.id}>
                <td className="photo-cell"><b>{r.trigger}</b><span className="mono">{r.id.slice(0, 18)}</span></td>
                <td>{r.fromLayout ?? '—'} → {r.toLayout ?? '—'}</td>
                <td className="mono">{r.anchorPair || '—'}<br />{r.anchorUid || ''}</td>
                <td style={{ color: r.waitMs != null && r.waitMs <= ECHO_CONST.relocateDeadlineMs ? 'var(--green-deep)' : 'var(--burgundy)', fontWeight: 700 }}>
                  {r.waitMs ?? '—'} ms
                </td>
                <td style={{ color: r.offsetPx != null && r.offsetPx <= ECHO_CONST.firstLineOffsetTolerancePx ? 'var(--green-deep)' : 'var(--burgundy)', fontWeight: 700 }}>
                  {r.offsetPx ?? '—'} px
                </td>
                <td className="mono">{r.appliedScrollDelta} px</td>
                <td>{r.correctionArrivedDuring ? `📨 ${r.correctionUid ?? ''}` : '—'}</td>
                <td>{r.ok ? '✅' : '⚠️'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {report && (
        <details className="echo-report-json">
          <summary>查看剧本机器可读报告（window.__ECHO__.getReport() 同源）</summary>
          <pre data-echo-report-json="1">{JSON.stringify(report, null, 2)}</pre>
        </details>
      )}
    </section>
  );
}

/* ---------------- 主视图 ---------------- */

interface EchoReaderProps {
  autoRun?: boolean;
}

export default function EchoReader({ autoRun = false }: EchoReaderProps) {
  const [meta, setMeta] = useState<EchoMeta | null>(null);
  const [bundle, setBundle] = useState<EchoDispute | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [subView, setSubView] = useState<SubView>('duet');
  const [layoutMode, setLayoutMode] = useState<EchoLayoutMode>('auto');
  const [vpNarrow, setVpNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined'
      ? window.matchMedia(`(max-width: ${ECHO_CONST.narrowBreakpointPx}px)`).matches
      : false,
  );
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [records, setRecords] = useState<ReflowRecord[]>([]);
  const [report, setReport] = useState<ScenarioReport | null>(null);
  const [running, setRunning] = useState(false);
  const [phase, setPhase] = useState<string>('');
  const [toast, setToast] = useState<string | null>(null);

  const duetRef = useRef<HTMLDivElement | null>(null);
  const [duetReady, setDuetReady] = useState(false);
  const setDuetRef = useCallback((el: HTMLDivElement | null) => {
    duetRef.current = el;
    setDuetReady(Boolean(el));
  }, []);
  const keeperRef = useRef<AnchorKeeper | null>(null);
  const effectiveRef = useRef<EchoEffectiveLayout>('wide');
  const bundleRef = useRef<EchoDispute | null>(null);
  const layoutModeRef = useRef<EchoLayoutMode>(layoutMode);
  const expandedRef = useRef<Set<string>>(expanded);
  const autoRanRef = useRef(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const postedEventIds = useRef<Set<string>>(new Set());
  const sessionTagRef = useRef<string>('');
  if (!sessionTagRef.current) sessionTagRef.current = `echo-${Math.random().toString(36).slice(2, 10)}`;

  const effective: EchoEffectiveLayout = layoutMode === 'auto' ? (vpNarrow ? 'narrow' : 'wide') : layoutMode;

  useEffect(() => {
    bundleRef.current = bundle;
  }, [bundle]);
  useEffect(() => {
    layoutModeRef.current = layoutMode;
  }, [layoutMode]);
  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);
  useEffect(() => {
    effectiveRef.current = effective;
    keeperRef.current?.noteLayout(effective);
  }, [effective]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 6000);
  }, []);

  /* 遥测：按记录 id 去重后批量落库（自动记录与剧本记录同源不重复）。 */
  const postRecords = useCallback(async (recs: ReflowRecord[]) => {
    const fresh = recs.filter((r) => !postedEventIds.current.has(r.id));
    if (fresh.length === 0) return;
    fresh.forEach((r) => postedEventIds.current.add(r.id));
    try {
      await echoApi.telemetry(fresh);
    } catch {
      fresh.forEach((r) => postedEventIds.current.delete(r.id));
    }
  }, []);

  /* 初始加载。 */
  useEffect(() => {
    let cancelled = false;
    Promise.all([echoApi.meta(), echoApi.dispute()])
      .then(([m, d]) => {
        if (cancelled) return;
        setMeta(m);
        setBundle(d);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : '回忆对读加载失败');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /* 视口跨过窄屏断点。 */
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${ECHO_CONST.narrowBreakpointPx}px)`);
    const onChange = (e: MediaQueryListEvent) => setVpNarrow(e.matches);
    setVpNarrow(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  /* 更正版本轮询：任何外部送达（API/其他会话）都能在 1s 内反映到本页。 */
  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        const v = await echoApi.version();
        if (v.correctionDelivered && bundleRef.current?.correctionStatus === 'pending') {
          const d = await echoApi.dispute();
          setBundle(d);
          showToast('林晓一方补交的更正（版次 2）已到达，仅加入其本人列，另一方位置与内容不变。');
        }
      } catch {
        /* 轮询失败不打断阅读 */
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [showToast]);

  /* 创建 AnchorKeeper：对读容器（bundle 到达后才挂载）经回调 ref 就绪后创建一次；
     bundle 轮询刷新只替换数据、不更换 DOM 节点，因此不会重建 keeper、丢失锚点/事件。 */
  useEffect(() => {
    if (subView !== 'duet' || !duetReady) return;
    const root = duetRef.current;
    if (!root) return;
    const keeper = new AnchorKeeper(root, sessionTagRef.current, () => effectiveRef.current, (rec) => {
      setRecords((prev) => [...prev.slice(-60), rec]);
      void postRecords([rec]);
    });
    keeper.attach();
    keeper.noteLayout(effectiveRef.current);
    keeperRef.current = keeper;
    return () => {
      keeper.detach();
      keeperRef.current = null;
    };
  }, [subView, duetReady, postRecords]);

  const toggleExpand = useCallback((uid: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  }, []);

  const deliverCorrection = useCallback(async (): Promise<EchoStatementDto> => {
    const r = await echoApi.deliverCorrection();
    const dto = r.correction;
    setBundle((prev) => {
      if (!prev) return prev;
      const pairs = prev.pairs.map((p) => {
        if (p.pairId !== dto.pairId) return p;
        const rest = p.statements.filter((s) => s.uid !== dto.uid);
        return { ...p, statements: [...rest, dto] };
      });
      return { ...prev, pairs, correction: dto, correctionStatus: 'delivered', version: prev.version + (r.alreadyDelivered ? 0 : 1) };
    });
    showToast('更正（版次 2）已送达：只新增林晓名下证据。');
    return dto;
  }, [showToast]);

  const resetCorrection = useCallback(async () => {
    await echoApi.resetCorrection();
    const d = await echoApi.dispute();
    setBundle(d);
    setReport(null);
  }, []);

  const runScenario = useCallback(async (): Promise<ScenarioReport | null> => {
    const keeper = keeperRef.current;
    if (!keeper || !bundleRef.current || running) return null;
    setRunning(true);
    setReport(null);
    setPhase('启动核验剧本…');
    try {
      const rep = await runEchoScenario({
        sessionTag: sessionTagRef.current,
        keeper,
        setLayoutMode,
        deliverCorrection,
        resetCorrection,
        getBundle: () => bundleRef.current,
        postTelemetry: (recs) => void postRecords(recs),
        onPhase: setPhase,
      });
      setReport(rep);
      setRecords([...keeper.events.slice(-60)]);
      return rep;
    } catch (e) {
      showToast(e instanceof Error ? e.message : '核验剧本执行异常');
      return null;
    } finally {
      setRunning(false);
      setPhase('');
    }
  }, [deliverCorrection, resetCorrection, postRecords, running, showToast]);

  /* ?echoScenario=1：数据与锚点器就绪后自动跑剧本（供无人工操作的核验）。 */
  useEffect(() => {
    if (autoRun && bundle && duetReady && keeperRef.current && !autoRanRef.current) {
      autoRanRef.current = true;
      void runScenario();
    }
  }, [autoRun, bundle, duetReady, runScenario]);

  /* 对外稳定钩子（Playwright / 外部核验使用）。 */
  useEffect(() => {
    const api: EchoGlobalApi = {
      version: 1,
      getState: () => ({
        ready: Boolean(bundle),
        subView,
        layoutMode: layoutModeRef.current,
        effectiveLayout: effectiveRef.current,
        correctionDelivered: bundleRef.current?.correctionStatus === 'delivered',
        anchorPair: keeperRef.current?.anchor?.pairId ?? null,
        eventCount: keeperRef.current?.events.length ?? 0,
        scenarioState: running ? 'running' : report ? (report.pass ? 'done-pass' : 'done-fail') : 'idle',
      }),
      getReport: () => report,
      getEvents: () => keeperRef.current?.events ?? [],
      prepareAnchor: (pairOrd = ECHO_CONST.anchorPairOrd, uid = uidFor(pairOrd, ECHO_CONST.speakerA), y = ECHO_CONST.readingLineY) =>
        keeperRef.current?.prepareAnchor(pairIdFor(pairOrd), uid, y) ?? Promise.reject(new Error('keeper not ready')),
      measureAnchor: (uid = ECHO_CONST.longExpandUid) => {
        const el = document.querySelector<HTMLElement>(`[data-echo-first-line-uid="${uid}"]`);
        let top = el ? el.getBoundingClientRect().top : Number.NaN;
        if (el) {
          // 与 AnchorKeeper 同一口径：Range 取首字行盒顶。
          const tn = (() => {
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            let n = walker.nextNode() as Text | null;
            while (n && n.data.trim().length === 0) n = walker.nextNode() as Text | null;
            return n;
          })();
          if (tn && tn.data.length > 0) {
            const range = document.createRange();
            range.setStart(tn, 0);
            range.setEnd(tn, Math.min(1, tn.data.length));
            const rect = range.getBoundingClientRect();
            if (rect.height > 0) top = rect.top;
          }
        }
        const grid = document.querySelector<HTMLElement>('[data-echo-pair="pair-15"] .echo-pair-grid');
        const duet = document.querySelector<HTMLElement>('[data-echo-duet]');
        return {
          top: Math.round(top * 100) / 100,
          scrollY: Math.round(window.scrollY * 100) / 100,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          layout: duet?.dataset.layout ?? null,
          gridColumns: grid ? getComputedStyle(grid).gridTemplateColumns : null,
        };
      },
      snapshotGeometry: () => keeperRef.current?.snapshotGeometry() ?? [],
      setLayout: (m) => setLayoutMode(m),
      deliverCorrection,
      resetCorrection,
      runScenario: () => runScenario(),
      scrollToPair: (ord) => keeperRef.current?.scrollToPair(ord),
      flushTelemetry: async () => {
        const k = keeperRef.current;
        if (k) await postRecords(k.events);
      },
    };
    window.__ECHO__ = api;
    return () => {
      delete window.__ECHO__;
    };
  }, [bundle, subView, report, running, deliverCorrection, resetCorrection, runScenario, postRecords]);

  const gotoAnchor = useCallback(async () => {
    const k = keeperRef.current;
    if (!k) return;
    setSubView('duet');
    await new Promise((r) => setTimeout(r, 60));
    await k.prepareAnchor(pairIdFor(ECHO_CONST.anchorPairOrd), ECHO_CONST.longExpandUid, ECHO_CONST.readingLineY);
  }, []);

  if (loadError) {
    return (
      <div className="panel">
        <div className="notice notice-error">回忆对读加载失败：{loadError}。请确认服务与数据库已启动并完成种子。</div>
      </div>
    );
  }
  if (!meta || !bundle) {
    return (
      <div className="panel" style={{ display: 'grid', placeItems: 'center', padding: '80px 20px' }}>
        <div className="loading-note" style={{ fontSize: 15 }}>
          <span className="spinner" /> 正在展开 800 张照片与两方 30 段原话…
        </div>
      </div>
    );
  }

  const disputeSrc = safeEchoUrl(bundle.photo.largeUrl);
  const lastRecord = records.length ? records[records.length - 1] : null;
  const scenarioStateAttr = running ? 'running' : report ? (report.pass ? 'done-pass' : 'done-fail') : 'idle';

  return (
    <div
      className="echo-view"
      data-echo-view="echo"
      data-echo-ready="true"
      data-echo-scenario-state={scenarioStateAttr}
      data-echo-pass={report ? String(report.pass) : ''}
    >
      {toast && <div className="sync-toast" data-echo-toast="1">{toast}</div>}

      {/* 顶部：标题 + 场景说明 + 子视图/布局/剧本控制 */}
      <section className="echo-hero panel">
        <div className="echo-hero-main">
          <div className="echo-hero-title-row">
            <span className="echo-seal">🧵</span>
            <div>
              <h2>回忆对读 · 同一张照片的两个年份</h2>
              <p className="echo-hero-sub">
                两位亲友对 <b>{bundle.photo.id}</b>「{bundle.photo.title}」的年份各执一词；
                主人同意收件人并列阅读两方原话。文字按照片 × 说话人 × 版次保存，
                配对只认稳定对号，同名标题也不会误配。
              </p>
            </div>
          </div>
          <div className="echo-stat-pills">
            <span className="meta-pill">🖼 照片档案 <b>{meta.photoCount}</b> 张</span>
            <span className="meta-pill">👥 说话人 <b>{meta.speakers.length}</b> 位</span>
            <span className="meta-pill">📖 争议对读 <b>{meta.pairCount}</b> 对 × 2 方 = <b>60</b> 段原话</span>
            <span className="meta-pill">📝 补交更正 <b>1</b> 条（林晓 · 版次 2）</span>
            <span className="meta-pill">📐 窄屏断点 <b>{meta.narrowBreakpointPx}px</b></span>
            <span className="meta-pill">⏱ 定位闸门 <b>{meta.thresholds.relocateDeadlineMs}ms / {meta.thresholds.firstLineOffsetTolerancePx}px</b></span>
          </div>
        </div>

        <div className="echo-control-bar">
          <div className="echo-seg" role="tablist" aria-label="回忆对读子视图">
            <button
              type="button"
              className={`echo-seg-btn ${subView === 'duet' ? 'active' : ''}`}
              data-echo-subview="duet"
              onClick={() => setSubView('duet')}
            >
              📖 回忆对读（30 对）
            </button>
            <button
              type="button"
              className={`echo-seg-btn ${subView === 'gallery' ? 'active' : ''}`}
              data-echo-subview="gallery"
              onClick={() => setSubView('gallery')}
            >
              🖼 800 张照片档案
            </button>
          </div>

          {subView === 'duet' && (
            <>
              <div className="echo-seg" role="group" aria-label="布局切换">
                {(['auto', 'wide', 'narrow'] as EchoLayoutMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`echo-seg-btn ${layoutMode === m ? 'active' : ''}`}
                    data-echo-layout-mode={m}
                    onClick={() => setLayoutMode(m)}
                    title={m === 'auto' ? `随窗口宽度（≤ ${ECHO_CONST.narrowBreakpointPx}px 上下排列）` : m === 'wide' ? '强制左右并排' : '强制窄屏上下排列'}
                  >
                    {m === 'auto' ? '自动布局' : m === 'wide' ? '⇔ 并排宽屏' : '⇕ 上下窄屏'}
                  </button>
                ))}
              </div>
              <div className="echo-actions">
                <button type="button" className="btn btn-primary btn-sm" data-echo-action="run-scenario" onClick={() => void runScenario()} disabled={running}>
                  {running ? `剧本执行中… ${phase}` : '▶ 运行对读核验剧本'}
                </button>
                <button type="button" className="btn btn-gold btn-sm" data-echo-action="deliver-correction" onClick={() => void deliverCorrection()}>
                  📨 模拟更正到达
                </button>
                <button type="button" className="btn btn-ghost btn-sm" data-echo-action="reset-correction" onClick={() => void resetCorrection()}>
                  ↺ 收回更正
                </button>
                <button type="button" className="btn btn-ghost btn-sm" data-echo-action="goto-anchor" onClick={() => void gotoAnchor()}>
                  ◎ 回到中段第 15 对
                </button>
              </div>
            </>
          )}
        </div>

        {subView === 'duet' && (
          <div className="echo-status-strip" data-echo-status="1">
            <span className={`echo-status-chip layout-${effective}`} data-echo-layout-badge={effective}>
              布局：{effective === 'wide' ? '左右并排（宽屏）' : '上下排列（窄屏）'}
              <code className="mono">data-layout={effective} · viewport {typeof window !== 'undefined' ? window.innerWidth : '—'}px</code>
            </span>
            <span className={`echo-status-chip ${bundle.correctionStatus === 'delivered' ? 'corr-on' : 'corr-off'}`} data-echo-correction-status={bundle.correctionStatus}>
              更正：{bundle.correctionStatus === 'delivered' ? '✅ 林晓版次 2 已送达（仅新增其证据）' : '⏳ 林晓版次 2 待送达（切换期间到达）'}
            </span>
            <span className="echo-status-chip" data-echo-last-restore={lastRecord ? `${lastRecord.waitMs}ms/${lastRecord.offsetPx}px` : ''}>
              最近定位：
              {lastRecord ? (
                <b className={lastRecord.ok ? 'echo-ok' : 'echo-bad'}>
                  {lastRecord.trigger} · {lastRecord.waitMs}ms · 偏移 {lastRecord.offsetPx}px {lastRecord.ok ? '✓' : '✗'}
                </b>
              ) : (
                <b>尚未切换布局</b>
              )}
            </span>
          </div>
        )}
      </section>

      {subView === 'gallery' ? (
        <EchoGallery onOpenDispute={() => setSubView('duet')} />
      ) : (
        <>
          {/* 争议照片与两方年份说法 */}
          <section className="echo-dispute-hero panel" data-echo-dispute-hero="1">
            <div className="echo-dispute-photo">
              {disputeSrc ? (
                <img src={disputeSrc} alt={bundle.photo.title} referrerPolicy="no-referrer" data-echo-dispute-image="1" />
              ) : (
                <div className="echo-img-fallback" style={{ aspectRatio: '4/3' }}>🖼</div>
              )}
              <span className="echo-dispute-photo-tag">争议照片 · {bundle.photo.id}</span>
            </div>
            <div className="echo-dispute-claims">
              <h3>同一张照片，两种年份说法</h3>
              <div className="echo-claim-cards">
                {bundle.speakers.map((s) => {
                  const st = bundle.pairs[ECHO_CONST.anchorPairOrd - 1]?.statements.find(
                    (x) => x.speakerId === s.id && x.edition === 1,
                  );
                  return (
                    <div
                      key={s.id}
                      className={`echo-claim-card echo-claim-${s.side.toLowerCase()}`}
                      data-echo-claim={s.id}
                      style={{ '--spk-color': s.color, '--spk-soft': s.softColor } as React.CSSProperties}
                    >
                      <div className="echo-claim-head">
                        <span className="echo-speaker-dot" />
                        <b>{s.displayName}</b>
                        <span className="echo-claim-year">{s.claimYear}</span>
                      </div>
                      <p>{st ? st.body.split('\n\n')[0] : ''}</p>
                      <span className="echo-claim-more">第 15 对首段 · 全文见下方对读列（{st?.charCount ?? 0} 字，可展开）</span>
                    </div>
                  );
                })}
              </div>
              <p className="echo-dispute-rule">
                阅读规则：两列按 <code className="mono">pair-01…pair-30</code> 对齐同一时刻的回忆；
                每条文字带全局唯一 <code className="mono">uid</code> 与版次。
                窄屏时同一对的两方改为上下排列；更正只作为对应说话人的新版次追加。
              </p>
            </div>
          </section>

          {/* 对读主体（AnchorKeeper 的几何观察根） */}
          <div className="echo-duet" ref={setDuetRef} data-layout={effective} data-echo-duet="1">
            <div className="echo-pairs">
              {bundle.pairs.map((pair) => (
                <PairRow
                  key={pair.pairId}
                  pair={pair}
                  speakers={meta.speakers}
                  expanded={expanded}
                  onToggleExpand={toggleExpand}
                  anchorUid={ECHO_CONST.longExpandUid}
                />
              ))}
            </div>
            <div className="echo-end-note">
              — 30 对原话已全部对读完毕；林晓版次 2 更正以独立版次保存在第 15 对其本人列下 —
            </div>
          </div>

          <RecordPanel records={records} report={report} />
        </>
      )}
    </div>
  );
}
