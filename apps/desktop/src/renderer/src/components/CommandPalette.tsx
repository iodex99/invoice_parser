/** Ctrl+K: jump to a screen, run an action or open a document by typing. Everything runs against the local API. */
import type { DocumentList, DocumentSummary } from '@invoice-parser/shared-types';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { get } from '../api';
import { rankItems, resultsFor, type SearchAnswer } from '../lib/commands';
import { formatDate, formatINR } from '../lib/format';
import { DocStatusBadge } from './ui';
import { Icon, type IconName } from './Icon';

export interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: IconName;
  keywords?: string;
  shortcut?: string;
  run: () => void;
}

type Row = { kind: 'cmd'; cmd: Command } | { kind: 'doc'; doc: DocumentSummary };

function useDocSearch(query: string, companyId: string | null): { docs: DocumentSummary[]; searching: boolean } {
  const [answer, setAnswer] = useState<SearchAnswer<DocumentSummary> | null>(null);
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setAnswer(null);
      setSearching(false);
      return;
    }
    let live = true;
    setSearching(true);
    const t = window.setTimeout(() => {
      const params: Record<string, string> = { q, limit: '6', sort: 'created', order: 'desc' };
      if (companyId) params.company_id = companyId;
      get<DocumentList>('/api/documents', params)
        .then((r) => live && setAnswer({ q, items: r.items }))
        .catch(() => live && setAnswer({ q, items: [] }))
        .finally(() => live && setSearching(false));
    }, 180);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [query, companyId]);
  // results of the previous query stay in state until the new answer arrives; they are not shown (or opened)
  const docs = useMemo(() => resultsFor(answer, query), [answer, query]);
  return { docs, searching };
}

export function CommandPalette({
  commands,
  companyId,
  onOpenDocument,
  onClose,
}: {
  commands: Command[];
  companyId: string | null;
  onOpenDocument: (doc: DocumentSummary, all: DocumentSummary[]) => void;
  onClose: () => void;
}): ReactNode {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const { docs, searching } = useDocSearch(query, companyId);

  const ranked = useMemo(() => rankItems(query, commands), [query, commands]);
  const rows: Row[] = useMemo(
    () => [...ranked.map((cmd) => ({ kind: 'cmd' as const, cmd })), ...docs.map((doc) => ({ kind: 'doc' as const, doc }))],
    [ranked, docs],
  );

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => prev?.focus?.();
  }, []);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (r: Row | undefined): void => {
    if (!r) return;
    onClose();
    if (r.kind === 'cmd') r.cmd.run();
    else onOpenDocument(r.doc, docs);
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.nativeEvent.isComposing) return; // Enter that ends an IME composition is not "open"
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (rows.length ? (a + 1) % rows.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (rows.length ? (a - 1 + rows.length) % rows.length : 0));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActive(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActive(Math.max(0, rows.length - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(rows[active]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  // group headers, in the order the rows come
  let lastGroup = '';
  const optionId = (i: number): string => `${listId}-o${i}`;

  return (
    <div className="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Search and commands">
        <div className="palette-input">
          <Icon name="search" size={18} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder="Type a screen, an action, or search invoices by number, party, GSTIN or amount…"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={rows.length ? optionId(active) : undefined}
            aria-autocomplete="list"
            spellCheck={false}
            maxLength={100}
          />
          {searching ? <span className="spinner" aria-label="Searching" /> : <kbd className="kbd">Esc</kbd>}
        </div>
        <div className="palette-list" id={listId} role="listbox" ref={listRef} aria-label="Results">
          {rows.length === 0 ? (
            <div className="palette-empty">
              {query.trim().length >= 2 && !searching ? 'Nothing matches. Try an invoice number, a GSTIN or an amount.' : 'Start typing…'}
            </div>
          ) : null}
          {rows.map((r, i) => {
            const group = r.kind === 'cmd' ? r.cmd.group : 'Documents';
            const head = group !== lastGroup ? group : null;
            lastGroup = group;
            return (
              <div key={r.kind === 'cmd' ? r.cmd.id : r.doc.id}>
                {head ? <div className="palette-group">{head}</div> : null}
                <div
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === active}
                  className={`palette-item${i === active ? ' active' : ''}`}
                  onMouseMove={() => i !== active && setActive(i)}
                  onClick={() => run(r)}
                >
                  {r.kind === 'cmd' ? (
                    <>
                      <span className="palette-icon">
                        <Icon name={r.cmd.icon} size={17} />
                      </span>
                      <span className="palette-label">{r.cmd.label}</span>
                      {r.cmd.hint ? <span className="palette-hint">{r.cmd.hint}</span> : null}
                      {r.cmd.shortcut ? <kbd className="kbd">{r.cmd.shortcut}</kbd> : null}
                    </>
                  ) : (
                    <>
                      <span className="palette-icon palette-icon-doc">
                        <Icon name="file" size={17} />
                      </span>
                      <span className="palette-label">
                        {r.doc.invoice_number ?? r.doc.original_name}
                        <span className="palette-sub">
                          {[r.doc.supplier, r.doc.invoice_date ? formatDate(r.doc.invoice_date) : null, r.doc.original_name]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </span>
                      {r.doc.grand_total ? <span className="palette-amount num">{formatINR(r.doc.grand_total)}</span> : null}
                      <DocStatusBadge status={r.doc.status} />
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="palette-foot">
          <span>
            <kbd className="kbd">↑</kbd> <kbd className="kbd">↓</kbd> move
          </span>
          <span>
            <kbd className="kbd">Enter</kbd> open
          </span>
          <span className="spacer" />
          <span>Searches run on this server only</span>
        </div>
      </div>
    </div>
  );
}
