import type { BBox } from '@invoice-parser/shared-types';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { errorMessage, unwrap } from '../api';
import { bboxStyle, pathLabel } from '../lib/fields';
import { Button, ErrorBox, Loading } from './ui';

export const ZOOMS = [0, 0.75, 1, 1.25, 1.5, 2, 3] as const; // 0 = fit to width
const DPI = 110;

/** Small LRU of rendered pages (data URLs) so paging back and forth does not re-fetch. */
const cache = new Map<string, string>();
const CACHE_MAX = 48;

export async function loadPage(docId: string, page: number, dpi: number = DPI): Promise<string> {
  const key = `${docId}:${page}:${dpi}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const url = unwrap(await window.ip.pageImage(docId, page, dpi));
  cache.set(key, url);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return url;
}

export function PageViewer({
  docId,
  pages,
  page,
  onPage,
  zoom,
  onZoom,
  focusBox,
  note,
  boxes,
  showBoxes,
  onBoxClick,
  onArrange,
}: {
  docId: string;
  pages: number[];
  page: number;
  onPage: (p: number) => void;
  zoom: number;
  onZoom: (z: number) => void;
  focusBox: BBox | null;
  /** About the value being looked at: what it is and how it was read. */
  note: string | null;
  boxes: { path: string; bbox: BBox }[];
  showBoxes: boolean;
  onBoxClick: (path: string) => void;
  /** opens "Pages of this invoice" (split, join); left out where there is nothing to split or join */
  onArrange?: () => void;
}): ReactNode {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const hlRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    setSrc(null);
    setError(null);
    loadPage(docId, page)
      .then((u) => live && setSrc(u))
      .catch((e: unknown) => live && setError(errorMessage(e)));
    // prefetch the next page in the background
    const idx = pages.indexOf(page);
    const next = pages[idx + 1];
    if (next !== undefined) void loadPage(docId, next).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [docId, page, pages, attempt]);

  useEffect(() => {
    if (focusBox && src) hlRef.current?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
  }, [focusBox, src]);

  const idx = pages.indexOf(page);
  const zi = ZOOMS.indexOf(zoom as (typeof ZOOMS)[number]);
  const width = zoom === 0 || !natural ? '100%' : `${Math.round(natural.w * zoom)}px`;

  return (
    <div className="viewer">
      <div className="viewer-bar" role="toolbar" aria-label="Page image">
        {pages.length > 1 ? (
          <>
            <Button small disabled={idx <= 0} onClick={() => onPage(pages[idx - 1]!)} aria-label="Previous page" title="Previous page ( [ )">
              ‹
            </Button>
            <span className="small nowrap" aria-live="polite">
              Page {idx + 1} of {pages.length}
            </span>
            <Button small disabled={idx >= pages.length - 1} onClick={() => onPage(pages[idx + 1]!)} aria-label="Next page" title="Next page ( ] )">
              ›
            </Button>
          </>
        ) : null}
        {onArrange ? (
          <Button small onClick={onArrange} title="Two invoices read as one, or one read as two? Split or join pages">
            Split / join…
          </Button>
        ) : null}
        {note ? <span className="small muted ellipsis viewer-note">{note}</span> : null}
        <span className="viewer-gap" />
        <Button small disabled={zi <= 0} onClick={() => onZoom(ZOOMS[Math.max(0, zi - 1)]!)} aria-label="Zoom out">
          −
        </Button>
        <Button small onClick={() => onZoom(0)} aria-pressed={zoom === 0} title="Fit the width">
          {zoom === 0 ? 'Fit' : `${Math.round(zoom * 100)}%`}
        </Button>
        <Button small disabled={zi >= ZOOMS.length - 1} onClick={() => onZoom(ZOOMS[Math.min(ZOOMS.length - 1, zi + 1)]!)}
          aria-label="Zoom in">
          +
        </Button>
      </div>
      <div className="viewer-scroll">
        {error ? <ErrorBox message={error} onRetry={() => setAttempt((a) => a + 1)} /> : null}
        {!src && !error ? <Loading label="Opening the page…" /> : null}
        {src ? (
          <div className="page" style={{ width }}>
            <img
              src={src}
              alt={`Page ${idx + 1} of the invoice`}
              draggable={false}
              onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            />
            {showBoxes
              ? boxes.map((b) => (
                  <button
                    key={b.path}
                    type="button"
                    tabIndex={-1}
                    className="box"
                    style={bboxStyle(b.bbox)}
                    title={pathLabel(b.path)}
                    aria-label={`Go to ${pathLabel(b.path)}`}
                    onClick={() => onBoxClick(b.path)}
                  />
                ))
              : null}
            {focusBox ? <div ref={hlRef} className="highlight" style={bboxStyle(focusBox)} aria-hidden /> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
