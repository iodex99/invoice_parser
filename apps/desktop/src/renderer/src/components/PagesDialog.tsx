import type { DocumentDetail } from '@invoice-parser/shared-types';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { neighbours, pagesLabel, type Neighbour } from '../lib/pages';
import { loadPage } from './PageViewer';
import { Button, ErrorBox, Modal } from './ui';

export type PagesChange = { split: number } | { join: Neighbour };

function Thumb({ docId, page }: { docId: string; page: number }): ReactNode {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    loadPage(docId, page, 50)
      .then((u) => live && setSrc(u))
      .catch(() => undefined); // the page number under it is enough to go by
    return () => {
      live = false;
    };
  }, [docId, page]);
  return (
    <figure className="page-thumb">
      {src ? <img src={src} alt={`Page ${page + 1}`} draggable={false} /> : <div className="page-thumb-empty" aria-hidden />}
      <figcaption className="small">Page {page + 1}</figcaption>
    </figure>
  );
}

/**
 * Where one invoice ends and the next begins. Shows this invoice's pages with a Split between each two, and the
 * neighbouring invoices of the same file with a Join.
 */
export function PagesDialog({
  doc,
  pages,
  busy,
  error,
  onApply,
  onClose,
}: {
  doc: DocumentDetail;
  pages: number[];
  busy: boolean;
  error: string | null;
  onApply: (change: PagesChange) => void;
  onClose: () => void;
}): ReactNode {
  const [choice, setChoice] = useState<PagesChange | null>(null);
  const { before, after } = neighbours(doc.file_parts, doc.id);
  const first = pages[0]!;
  const last = pages[pages.length - 1]!;

  const side = (n: Neighbour | null, which: 'before' | 'after'): ReactNode =>
    n ? (
      <div className="page-neighbour">
        <Thumb docId={n.part.id} page={(which === 'before' ? n.part.pages[1] : n.part.pages[0]) ?? 0} />
        <div className="small">
          Invoice {which}: {n.where}
          {n.what ? <div className="muted">{n.what}</div> : null}
        </div>
        {n.problem ? (
          <div className="small muted">{n.problem}</div>
        ) : (
          <Button small aria-pressed={!!choice && 'join' in choice && choice.join.part.id === n.part.id}
            onClick={() => setChoice({ join: n })}>
            Join with this invoice
          </Button>
        )}
      </div>
    ) : null;

  const summary = !choice
    ? null
    : 'split' in choice
      ? `${cap(pagesLabel([first, choice.split - 1]))} and ${pagesLabel([choice.split, last])} become two invoices.`
      : `${cap(pagesLabel([Math.min(first, choice.join.part.pages[0] ?? first), Math.max(last, choice.join.part.pages[1] ?? last)]))} become one invoice.`;

  return (
    <Modal
      title="Pages of this invoice"
      wide
      closable={!busy}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} disabled={!choice} onClick={() => choice && onApply(choice)}>
            {choice && 'join' in choice ? 'Join' : 'Split'} and read again
          </Button>
        </>
      }
    >
      <p className="small">
        {pages.length > 1
          ? 'Two invoices read as one? Click Split here where the second one begins.'
          : 'One invoice read as two? Join it with the one before or after.'}
        {pages.length > 1 && (before || after) ? ' Pages missing? Join with the invoice before or after.' : ''}
      </p>
      <div className="page-strip">
        {side(before, 'before')}
        <div className="page-own" role="group" aria-label="This invoice">
          {pages.map((p, i) => (
            <Fragment key={p}>
              {i > 0 ? (
                <Button small aria-pressed={!!choice && 'split' in choice && choice.split === p}
                  aria-label={`Split before page ${p + 1}`} onClick={() => setChoice({ split: p })}>
                  Split here
                </Button>
              ) : null}
              <Thumb docId={doc.id} page={p} />
            </Fragment>
          ))}
        </div>
        {side(after, 'after')}
      </div>
      {summary ? (
        <p aria-live="polite">
          <strong>{summary}</strong> Their pages are read again; anything typed or corrected on them is dropped.
        </p>
      ) : null}
      <ErrorBox message={error} />
    </Modal>
  );
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
