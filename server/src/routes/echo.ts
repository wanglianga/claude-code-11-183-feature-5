import { Router } from 'express';
import type { Response } from 'express';
import { query, pool } from '../db';
import { requireAuth, type AuthedRequest } from '../auth';
import {
  buildEchoDataset,
  renderEchoPhotoPng,
  CORRECTION_UID,
  DISPUTE_PHOTO_ID,
  PAIR_COUNT,
  ANCHOR_PAIR_ORD,
  NARROW_BREAKPOINT_PX,
  RELOCATE_DEADLINE_MS,
  FIRST_LINE_OFFSET_TOLERANCE_PX,
  type EchoPhotoDef,
  type EchoSpeakerDef,
  type EchoStatementDef,
} from '../echo-content';

export const echoRouter = Router();

/* ---------------- 行类型 ---------------- */

interface EchoPhotoRow {
  id: string;
  seq: number;
  title: string;
  year: number | null;
  scene: string;
  motif: number;
  dispute: boolean;
  seed: string;
  palette_index: number;
}

interface EchoSpeakerRow extends EchoSpeakerDef {}

interface EchoStatementRow {
  uid: string;
  photo_id: string;
  pair_id: string;
  pair_ord: number;
  speaker_id: string;
  edition: number;
  revises_uid: string | null;
  kind: 'original' | 'correction';
  title: string;
  body: string;
  char_count: number;
  expandable: boolean;
  delivered: boolean;
  delivered_at: string | null;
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

function toStatementDto(r: EchoStatementRow): EchoStatementDto {
  return {
    uid: r.uid,
    pairId: r.pair_id,
    pairOrd: r.pair_ord,
    speakerId: r.speaker_id,
    edition: r.edition,
    revisesUid: r.revises_uid,
    kind: r.kind,
    title: r.title,
    body: r.body,
    charCount: Number(r.char_count),
    expandable: r.expandable,
    delivered: r.delivered,
    deliveredAt: r.delivered_at ?? null,
  };
}

function photoImageUrl(id: string, size: 'thumb' | 'large'): string {
  return `/api/echo/photos/${id}/image?size=${size}`;
}

function toPhotoDto(p: EchoPhotoRow) {
  return {
    id: p.id,
    seq: Number(p.seq),
    title: p.title,
    year: p.year == null ? null : Number(p.year),
    scene: p.scene,
    dispute: p.dispute,
    thumbUrl: photoImageUrl(p.id, 'thumb'),
    largeUrl: photoImageUrl(p.id, 'large'),
  };
}

/* ---------------- 确定性 PNG 内存缓存 ---------------- */

const pngCache = new Map<string, Buffer>();
function getEchoPng(id: string, size: 'thumb' | 'large'): Buffer {
  const dims = size === 'large' ? { w: 960, h: 720 } : { w: 240, h: 180 };
  const key = `${id}:${size}`;
  let buf = pngCache.get(key);
  if (!buf) {
    buf = renderEchoPhotoPng(id, dims.w, dims.h);
    pngCache.set(key, buf);
  }
  return buf;
}

/* ---------------- 元信息（含题目阈值，前端/验证共用） ---------------- */

echoRouter.get('/meta', requireAuth, (_req: AuthedRequest, res: Response) => {
  const ds = buildEchoDataset();
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({
    feature: 'echo-memory-duet',
    title: '回忆对读 · 同一张照片的两个年份',
    photoCount: ds.photos.length,
    disputePhotoId: DISPUTE_PHOTO_ID,
    pairCount: PAIR_COUNT,
    anchorPairOrd: ANCHOR_PAIR_ORD,
    narrowBreakpointPx: NARROW_BREAKPOINT_PX,
    thresholds: { relocateDeadlineMs: RELOCATE_DEADLINE_MS, firstLineOffsetTolerancePx: FIRST_LINE_OFFSET_TOLERANCE_PX },
    speakers: ds.speakers.map((s) => ({
      id: s.id, name: s.name, displayName: s.displayName, accountUsername: s.accountUsername,
      side: s.side, claimYear: s.claimYear, color: s.color, softColor: s.softColor, sortOrder: s.sortOrder,
    })),
    correctionTarget: {
      uid: CORRECTION_UID,
      pairId: `pair-${String(ANCHOR_PAIR_ORD).padStart(2, '0')}`,
      pairOrd: ANCHOR_PAIR_ORD,
      speakerId: 'spk-linxiao',
      edition: 2,
      revisesUid: 'es-a-15-v1',
    },
    layoutModes: ['auto', 'wide', 'narrow'] as const,
  });
});

/* ---------------- 800 张照片档案（轻量 DTO，不含字节） ---------------- */

echoRouter.get('/photos', requireAuth, async (_req: AuthedRequest, res: Response, next) => {
  try {
    const rows = await query<EchoPhotoRow>(
      `SELECT id, seq, title, year, scene, motif, dispute, seed, palette_index
         FROM echo_photos ORDER BY seq`,
    );
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ photos: rows.map(toPhotoDto), total: rows.length });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 照片 PNG（登录即可；确定性生成、同源） ---------------- */

echoRouter.get('/photos/:id/image', requireAuth, async (req: AuthedRequest, res: Response, next) => {
  try {
    const id = String(req.params.id);
    const size = req.query.size === 'large' ? 'large' : 'thumb';
    const exists = await query<{ id: string }>('SELECT id FROM echo_photos WHERE id = $1', [id]);
    if (exists.length === 0) {
      res.status(404).json({ error: 'photo_not_found', message: '回声照片不存在' });
      return;
    }
    const buf = getEchoPng(id, size);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

/* ---------------- 争议照片对读 bundle（按送达版次组装） ---------------- */

async function loadDisputeBundle() {
  const photoRows = await query<EchoPhotoRow>(
    `SELECT id, seq, title, year, scene, motif, dispute, seed, palette_index
       FROM echo_photos WHERE id = $1`,
    [DISPUTE_PHOTO_ID],
  );
  const speakerRows = await query<EchoSpeakerRow>(
    `SELECT id, name, display_name AS "displayName", account_username AS "accountUsername",
            side, claim_year AS "claimYear", color, soft_color AS "softColor", sort_order AS "sortOrder"
       FROM echo_speakers ORDER BY sort_order`,
  );
  const stmtRows = await query<EchoStatementRow>(
    `SELECT uid, photo_id, pair_id, pair_ord, speaker_id, edition, revises_uid, kind,
            title, body, char_count, expandable, delivered, delivered_at
       FROM echo_statements
      WHERE photo_id = $1
      ORDER BY pair_ord,
               CASE speaker_id WHEN 'spk-linxiao' THEN 0 ELSE 1 END,
               edition, created_seq`,
    [DISPUTE_PHOTO_ID],
  );
  return { photo: photoRows[0], speakers: speakerRows, statements: stmtRows };
}

echoRouter.get('/dispute', requireAuth, async (_req: AuthedRequest, res: Response, next) => {
  try {
    const { photo, speakers, statements } = await loadDisputeBundle();
    if (!photo) {
      res.status(500).json({ error: 'echo_not_seeded', message: '回忆对读内容尚未初始化' });
      return;
    }
    const delivered = statements.filter((s) => s.delivered);
    const pairs = Array.from({ length: PAIR_COUNT }, (_, idx) => {
      const ord = idx + 1;
      const pairId = `pair-${String(ord).padStart(2, '0')}`;
      const list = delivered
        .filter((s) => s.pair_ord === ord)
        .map(toStatementDto);
      return { pairId, ord, topic: list[0]?.title ?? `第 ${ord} 对`, statements: list };
    });
    const correctionRow = statements.find((s) => s.uid === CORRECTION_UID);
    const correctionDto = correctionRow?.delivered ? toStatementDto(correctionRow) : null;

    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      photo: toPhotoDto(photo),
      speakers: speakers.map((s) => ({
        id: s.id, name: s.name, displayName: s.displayName, accountUsername: s.accountUsername,
        side: s.side, claimYear: s.claimYear, color: s.color, softColor: s.softColor, sortOrder: s.sortOrder,
      })),
      pairs,
      correction: correctionDto,
      correctionStatus: correctionRow?.delivered ? 'delivered' : 'pending',
      pendingCorrection: correctionRow
        ? {
            uid: correctionRow.uid, pairId: correctionRow.pair_id, pairOrd: correctionRow.pair_ord,
            speakerId: correctionRow.speaker_id, edition: correctionRow.edition, revisesUid: correctionRow.revises_uid,
          }
        : null,
      version: delivered.length,
    });
  } catch (err) {
    next(err);
  }
});

/** 轻量版本轮询：更正送达后 version 60 → 61。 */
echoRouter.get('/dispute/version', requireAuth, async (_req: AuthedRequest, res: Response, next) => {
  try {
    const rows = await query<{ delivered_count: number; correction_delivered: boolean; delivered_at: string | null }>(
      `SELECT COUNT(*) FILTER (WHERE delivered)::int AS delivered_count,
              bool_or(uid = $2 AND delivered) AS correction_delivered,
              MAX(delivered_at) FILTER (WHERE uid = $2) AS delivered_at
         FROM echo_statements WHERE photo_id = $1`,
      [DISPUTE_PHOTO_ID, CORRECTION_UID],
    );
    const row = rows[0];
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      version: Number(row?.delivered_count ?? 0),
      correctionDelivered: Boolean(row?.correction_delivered),
      correctionDeliveredAt: row?.delivered_at ?? null,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 场景控制：在布局切换期间送达 / 重置更正 ---------------- */

echoRouter.post('/scenario/deliver-correction', requireAuth, async (req: AuthedRequest, res: Response, next) => {
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 300) : '场景：布局切换期间补交更正到达';
    const rows = await query<EchoStatementRow>(
      `UPDATE echo_statements SET delivered = true, delivered_at = now()
        WHERE uid = $1 AND kind = 'correction'
        RETURNING uid, photo_id, pair_id, pair_ord, speaker_id, edition, revises_uid, kind,
                  title, body, char_count, expandable, delivered, delivered_at`,
      [CORRECTION_UID],
    );
    const row = rows[0];
    if (!row) {
      res.status(404).json({ error: 'correction_missing', message: '更正记录不存在（请先执行 seed）' });
      return;
    }
    console.log(`[echo] 更正 ${CORRECTION_UID} 已送达（by ${req.user?.username ?? '?'}：${reason}）`);
    res.json({ ok: true, alreadyDelivered: false, correction: toStatementDto(row) });
  } catch (err) {
    next(err);
  }
});

/** 重置场景：把更正收回为未送达（供验证剧本重复执行；不删遥测）。 */
echoRouter.post('/scenario/reset', requireAuth, async (_req: AuthedRequest, res: Response, next) => {
  try {
    await pool.query(
      `UPDATE echo_statements SET delivered = false, delivered_at = NULL WHERE uid = $1`,
      [CORRECTION_UID],
    );
    res.json({ ok: true, correctionStatus: 'pending' });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 重排 / 定位遥测（前端 AnchorKeeper 记录） ---------------- */

interface ReflowEventInput {
  sessionTag?: unknown;
  trigger?: unknown;
  fromLayout?: unknown;
  toLayout?: unknown;
  anchorPair?: unknown;
  anchorUid?: unknown;
  reflowRange?: unknown;
  changedRows?: unknown;
  relocateWaitMs?: unknown;
  offsetPx?: unknown;
  correctionArrivedDuring?: unknown;
  correctionUid?: unknown;
  detail?: unknown;
}

function asString(v: unknown, max = 200): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  return String(v).slice(0, max);
}
function asInt(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}
/** 前端 ReflowRecord 用 waitMs；兼容早期/外部载荷的 relocateWaitMs。 */
function waitMsOf(e: ReflowEventInput): number | null {
  return asInt((e as { waitMs?: unknown }).waitMs ?? e.relocateWaitMs);
}
function asNum(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}
function asBool(v: unknown): boolean {
  return v === true || v === 'true' || v === 1;
}

echoRouter.post('/telemetry', requireAuth, async (req: AuthedRequest, res: Response, next) => {
  try {
    const rawEvents: ReflowEventInput[] = Array.isArray(req.body?.events)
      ? req.body.events
      : req.body && typeof req.body === 'object'
        ? [req.body as ReflowEventInput]
        : [];
    if (rawEvents.length === 0) {
      res.status(400).json({ error: 'bad_request', message: '缺少 events' });
      return;
    }
    let inserted = 0;
    for (const e of rawEvents.slice(0, 50)) {
      const trigger = asString(e.trigger, 64) ?? 'unknown';
      const range = e.reflowRange && typeof e.reflowRange === 'object' ? JSON.stringify(e.reflowRange) : null;
      const detail = e.detail && typeof e.detail === 'object' ? JSON.stringify(e.detail) : null;
      await pool.query(
        `INSERT INTO echo_reflow_events
           (viewer, session_tag, trigger, from_layout, to_layout, anchor_pair, anchor_uid,
            reflow_range, changed_rows, relocate_wait_ms, offset_px,
            correction_arrived_during, correction_uid, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14::jsonb)`,
          [
          req.user?.username ?? null,
          asString(e.sessionTag, 80),
          trigger,
          asString(e.fromLayout, 24),
          asString(e.toLayout, 24),
          asString(e.anchorPair, 40),
          asString(e.anchorUid, 80),
          range,
          asInt(e.changedRows),
          waitMsOf(e),
          asNum(e.offsetPx),
          asBool(e.correctionArrivedDuring),
          asString(e.correctionUid, 80),
          detail,
        ],
      );
      inserted += 1;
    }
    res.json({ ok: true, inserted });
  } catch (err) {
    next(err);
  }
});

echoRouter.get('/telemetry', requireAuth, async (req: AuthedRequest, res: Response, next) => {
  try {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const rows = await query<Record<string, unknown>>(
      `SELECT id, ts, viewer, session_tag AS "sessionTag", trigger,
              from_layout AS "fromLayout", to_layout AS "toLayout",
              anchor_pair AS "anchorPair", anchor_uid AS "anchorUid",
              reflow_range AS "reflowRange", changed_rows AS "changedRows",
              relocate_wait_ms AS "relocateWaitMs", offset_px AS "offsetPx",
              correction_arrived_during AS "correctionArrivedDuring",
              correction_uid AS "correctionUid", detail
         FROM echo_reflow_events ORDER BY id DESC LIMIT $1`,
      [limit],
    );
    res.json({ events: rows });
  } catch (err) {
    next(err);
  }
});
