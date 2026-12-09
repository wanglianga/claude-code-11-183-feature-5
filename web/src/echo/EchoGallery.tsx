import { useEffect, useMemo, useState } from 'react';
import { echoApi, safeEchoUrl, type EchoPhotoDto } from './echoApi';

interface EchoGalleryProps {
  onOpenDispute: () => void;
}

/** 800 张照片档案：确定性生成的同源缩略图、年份/场景筛选、灯箱核对。 */
export default function EchoGallery({ onOpenDispute }: EchoGalleryProps) {
  const [photos, setPhotos] = useState<EchoPhotoDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [year, setYear] = useState<string>('all');
  const [selected, setSelected] = useState<EchoPhotoDto | null>(null);

  useEffect(() => {
    let cancelled = false;
    echoApi
      .photos()
      .then((r) => !cancelled && setPhotos(r.photos))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : '照片档案加载失败'));
    return () => {
      cancelled = true;
    };
  }, []);

  const years = useMemo(() => {
    if (!photos) return [];
    return Array.from(new Set(photos.map((p) => p.year).filter((y): y is number => y != null))).sort((a, b) => b - a);
  }, [photos]);

  const filtered = useMemo(() => {
    if (!photos) return [];
    const q = query.trim().toLowerCase();
    return photos.filter((p) => {
      if (year !== 'all' && String(p.year) !== year) return false;
      if (q && !(`${p.title} ${p.scene} ${p.id}`.toLowerCase().includes(q))) return false;
      return true;
    });
  }, [photos, query, year]);

  if (error) {
    return <div className="notice notice-error">照片档案加载失败：{error}</div>;
  }
  if (!photos) {
    return (
      <div className="panel" style={{ display: 'grid', placeItems: 'center', padding: '70px 20px' }}>
        <div className="loading-note"><span className="spinner" /> 正在整理 800 张照片档案…</div>
      </div>
    );
  }

  return (
    <div className="echo-gallery" data-echo-gallery="1">
      <div className="panel echo-gallery-bar">
        <div className="echo-gallery-filters">
          <input
            className="echo-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索标题 / 场景 / 编号，如：春节、枣树、ep0042"
            aria-label="搜索照片"
          />
          <select value={year} onChange={(e) => setYear(e.target.value)} aria-label="按年份筛选">
            <option value="all">全部年份（1985–2024）</option>
            {years.map((y) => (
              <option key={y} value={y}>{y} 年</option>
            ))}
          </select>
          <span className="echo-gallery-count">
            共 <b>{photos.length}</b> 张 · 当前显示 <b>{filtered.length}</b> 张
          </span>
        </div>
        <button type="button" className="btn btn-gold btn-sm" onClick={onOpenDispute} data-echo-action="open-dispute">
          🧵 打开争议照片的回忆对读（ep0001）
        </button>
      </div>

      <div className="echo-photo-grid">
        {filtered.map((p) => {
          const src = safeEchoUrl(p.thumbUrl);
          return (
            <button
              type="button"
              key={p.id}
              className={`echo-photo-cell ${p.dispute ? 'is-dispute' : ''}`}
              onClick={() => setSelected(p)}
              data-echo-photo={p.id}
              aria-label={`查看照片 ${p.id} ${p.title}`}
            >
              <span className="echo-photo-imgwrap">
                {src ? (
                  <img src={src} alt={p.title} loading="lazy" decoding="async" referrerPolicy="no-referrer" />
                ) : (
                  <span className="echo-img-fallback">🖼</span>
                )}
                {p.dispute && <span className="echo-dispute-badge">年份争议 · 对读</span>}
                <span className="echo-photo-seq">{p.id}</span>
              </span>
              <span className="echo-photo-meta">
                <b>{p.title}</b>
                <span>{p.year ? `${p.year} 年 · ` : ''}{p.scene}</span>
              </span>
            </button>
          );
        })}
        {filtered.length === 0 && <div className="empty-state">没有匹配的照片，换个关键词或年份试试。</div>}
      </div>

      {selected && (
        <div className="lightbox" role="dialog" aria-modal="true" onClick={() => setSelected(null)} data-echo-lightbox="1">
          <div className="lightbox-panel echo-lightbox-panel" onClick={(e) => e.stopPropagation()}>
            <div className="lightbox-img-wrap">
              {safeEchoUrl(selected.largeUrl) && (
                <img src={safeEchoUrl(selected.largeUrl)} alt={selected.title} referrerPolicy="no-referrer" />
              )}
            </div>
            <div className="lightbox-caption">
              <div className="lb-text">
                <h3>{selected.title}</h3>
                <p className="mono">{selected.id} · {selected.year ?? '年份待考'} · {selected.scene}</p>
                {selected.dispute && (
                  <p style={{ marginTop: 8 }}>
                    这张照片的年份有两种说法：<b style={{ color: 'var(--green-deep)' }}>林晓（甲）初版称 1996 年</b>
                    （后补交版次 2 更正为 1997 年），<b style={{ color: 'var(--burgundy)' }}>林宁（乙）坚持 1998 年</b>。
                    请到「回忆对读」并列阅读双方原话与版次。
                  </p>
                )}
              </div>
              <button type="button" className="lightbox-close" aria-label="关闭" onClick={() => setSelected(null)}>✕</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
