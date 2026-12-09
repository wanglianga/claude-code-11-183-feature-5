/**
 * 回忆对读前端 API 客户端：同源 Cookie 会话；所有图片地址均为服务端签发的
 * /api/echo/... 相对路径。配对/版次全部使用服务端稳定 ID，不按姓名或标题匹配。
 */

export const ECHO_CONST = {
  feature: 'echo-memory-duet',
  disputePhotoId: 'ep0001',
  pairCount: 30,
  anchorPairOrd: 15,
  narrowBreakpointPx: 900,
  relocateDeadlineMs: 400,
  firstLineOffsetTolerancePx: 12,
  speakerA: 'spk-linxiao',
  speakerB: 'spk-linning',
  correctionUid: 'es-a-15-v2',
  longExpandUid: 'es-a-15-v1',
  /** 剧本把锚点首行放到视口顶部以下的目标行（避开吸顶导航）。 */
  readingLineY: 212,
} as const;

export type EchoLayoutMode = 'auto' | 'wide' | 'narrow';
export type EchoEffectiveLayout = 'wide' | 'narrow';

export interface EchoSpeaker {
  id: string;
  name: string;
  displayName: string;
  accountUsername: 'jia' | 'yi';
  side: 'A' | 'B';
  claimYear: string;
  color: string;
  softColor: string;
  sortOrder: number;
}

export interface EchoPhotoDto {
  id: string;
  seq: number;
  title: string;
  year: number | null;
  scene: string;
  dispute: boolean;
  thumbUrl: string;
  largeUrl: string;
}

export interface EchoStatementDto {
  uid: string;
  pairId: string;
  pairOrd: number;
  speakerId: string;
  edition: number;
  revisesUid: string | null;
  kind: 'original' | 'correction';
  title: string;
  body: string;
  charCount: number;
  expandable: boolean;
  delivered: boolean;
  deliveredAt: string | null;
}

export interface EchoPairDto {
  pairId: string;
  ord: number;
  topic: string;
  statements: EchoStatementDto[];
}

export interface EchoDispute {
  photo: EchoPhotoDto;
  speakers: EchoSpeaker[];
  pairs: EchoPairDto[];
  correction: EchoStatementDto | null;
  correctionStatus: 'pending' | 'delivered';
  pendingCorrection: {
    uid: string;
    pairId: string;
    pairOrd: number;
    speakerId: string;
    edition: number;
    revisesUid: string;
  } | null;
  version: number;
}

export interface EchoMeta {
  feature: string;
  title: string;
  photoCount: number;
  disputePhotoId: string;
  pairCount: number;
  anchorPairOrd: number;
  narrowBreakpointPx: number;
  thresholds: { relocateDeadlineMs: number; firstLineOffsetTolerancePx: number };
  speakers: EchoSpeaker[];
  correctionTarget: {
    uid: string;
    pairId: string;
    pairOrd: number;
    speakerId: string;
    edition: number;
    revisesUid: string;
  };
  layoutModes: EchoLayoutMode[];
}

export interface EchoVersion {
  version: number;
  correctionDelivered: boolean;
  correctionDeliveredAt: string | null;
  serverTime: string;
}

export interface ReflowRange {
  before?: Array<{ pairId: string; ord: number; top: number; height: number }>;
  after?: Array<{ pairId: string; ord: number; top: number; height: number }>;
  firstOrd: number | null;
  lastOrd: number | null;
  changedPairIds: string[];
  changedRows: number;
  /** 几何发生变化（top 或 height 差 > 1px）的对数。 */
  changedCount: number;
}

export interface ReflowRecord {
  /** 客户端生成的事件 id。 */
  id: string;
  ts: number;
  sessionTag: string;
  trigger: string;
  startedAt: number;
  doneAt: number | null;
  fromLayout: EchoEffectiveLayout | null;
  toLayout: EchoEffectiveLayout | null;
  anchorPair: string;
  anchorUid: string;
  waitMs: number | null;
  offsetPx: number | null;
  appliedScrollDelta: number;
  frames: number;
  ok: boolean;
  correctionArrivedDuring: boolean;
  correctionUid: string | null;
  reflowRange?: ReflowRange | null;
  detail?: Record<string, unknown>;
}

async function echoRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...options });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg =
      typeof data === 'object' && data && 'message' in data
        ? String((data as { message: unknown }).message)
        : `回忆对读请求失败（${res.status}）`;
    throw new Error(msg);
  }
  return data as T;
}

export const echoApi = {
  meta: () => echoRequest<EchoMeta>('/api/echo/meta'),
  photos: () => echoRequest<{ photos: EchoPhotoDto[]; total: number }>('/api/echo/photos'),
  dispute: () => echoRequest<EchoDispute>('/api/echo/dispute'),
  version: () => echoRequest<EchoVersion>('/api/echo/dispute/version'),
  deliverCorrection: (reason?: string) =>
    echoRequest<{ ok: boolean; alreadyDelivered: boolean; correction: EchoStatementDto }>(
      '/api/echo/scenario/deliver-correction',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Stage': 'echo-correction' },
        body: JSON.stringify({ reason: reason ?? '布局切换期间补交更正到达（剧本）' }),
      },
    ),
  resetCorrection: () =>
    echoRequest<{ ok: boolean; correctionStatus: string }>('/api/echo/scenario/reset', {
      method: 'POST',
      headers: { 'X-Stage': 'echo-scenario' },
    }),
  telemetry: (events: ReflowRecord[]) =>
    echoRequest<{ ok: boolean; inserted: number }>('/api/echo/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Stage': 'echo-telemetry' },
      body: JSON.stringify({ events }),
    }),
  telemetryList: (limit = 100) =>
    echoRequest<{ events: Array<Record<string, unknown>> }>(`/api/echo/telemetry?limit=${limit}`),
};

/** 只允许同源 /api/echo 相对地址进入 <img src>。 */
export function safeEchoUrl(url: string | undefined | null): string | undefined {
  if (typeof url !== 'string') return undefined;
  if (url.startsWith('/api/echo/') && !url.includes('//')) return url;
  return undefined;
}

export function uidFor(pairOrd: number, speakerId: string, edition = 1): string {
  const side = speakerId === ECHO_CONST.speakerA ? 'a' : 'b';
  return `es-${side}-${String(pairOrd).padStart(2, '0')}-v${edition}`;
}

export function pairIdFor(pairOrd: number): string {
  return `pair-${String(pairOrd).padStart(2, '0')}`;
}
