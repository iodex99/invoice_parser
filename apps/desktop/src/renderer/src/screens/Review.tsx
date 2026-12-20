import type {
  BBox,
  ClaimResult,
  DocumentDetail,
  DocumentSummary,
  Field,
  Issue,
  User,
  VoucherCategory,
} from '@invoice-parser/shared-types';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ApiError, del, errorMessage, get, patch, post } from '../api';
import { BookingPanel } from '../components/BookingPanel';
import { PageViewer } from '../components/PageViewer';
import { PagesDialog, type PagesChange } from '../components/PagesDialog';
import {
  Button,
  DocStatusBadge,
  ErrorBox,
  FieldStatusBadge,
  IconButton,
  Kbd,
  Loading,
  MethodTag,
  Modal,
  Notice,
  PromptDialog,
} from '../components/ui';
import { useInterval } from '../hooks';
import { candidatesFrom, skippedNote } from '../lib/access';
import { createGate } from '../lib/gate';
import {
  attentionPaths,
  displayValue,
  effectiveMethod,
  effectiveValue,
  evidenceBoxes,
  fieldOrder,
  fromEditText,
  getAtPath,
  getField,
  GROUPS,
  issuesByPath,
  issuesFor,
  issueTarget,
  ITEM_COLUMNS,
  kindOf,
  nextAttention,
  sortIssues,
  toEditText,
  worstSeverity,
  DOCUMENT_TYPES,
} from '../lib/fields';
import { formatConfidence, formatDate, formatDateTime, formatINR } from '../lib/format';
import {
  DEFAULT_LINE_FILTER,
  FIELD_SHOWS,
  ISSUE_FILTERS,
  ISSUE_ORDERS,
  LINE_SORTS,
  fieldShown,
  filterIssues,
  filterLines,
  isLineFiltered,
  issueCounts,
  type FieldShow,
  type IssueOrder,
  type IssueSeverityFilter,
  type LineFilter,
  type LineSort,
} from '../lib/reviewFilter';
import { routeLabel } from '../lib/history';
import { canArrangePages, queueAfter } from '../lib/pages';
import { useSession } from '../state/session';

const EDITABLE = new Set(['needs_review', 'auto_ready', 'blocked']);
const DECIDED = new Set(['approved', 'rejected', 'duplicate', 'excluded']);
const RETRYABLE = new Set(['failed', 'password_required', 'unsupported']);
/** In the reading queue: the screen looks again every two seconds until it is done. */
const BEING_READ = new Set(['queued', 'processing']);
const LOCK_REFRESH_MS = 5 * 60_000;
/** Away from the keyboard this long, the invoice is let go, so a colleague can take it (the server's lock lasts 15). */
const AWAY_MS = 10 * 60_000;
const AUTOSAVE_MS = 800;

const CATEGORIES: { value: VoucherCategory; label: string }[] = [
  { value: 'purchase', label: 'Purchase' },
  { value: 'sales', label: 'Sales' },
  { value: 'credit_note', label: 'Credit note' },
  { value: 'debit_note', label: 'Debit note' },
];

function lockedBy(e: ApiError): LockState {
  const name = e.detail.locked_by_name;
  return { k: 'other', holder: String(e.detail.locked_by ?? ''), ...(typeof name === 'string' ? { name } : {}) };
}

type LockState =
  | { k: 'none' }
  | { k: 'pending' }
  | { k: 'mine' }
  /** let go after a while without typing or clicking, so colleagues are not kept waiting */
  | { k: 'away' }
  | { k: 'other'; holder: string; name?: string };
type SaveState = 'idle' | 'pending' | 'saving' | 'saved' | 'error';
interface LineOps {
  add: number;
  remove: number[];
  restore: number[];
}
const NO_LINE_OPS: LineOps = { add: 0, remove: [], restore: [] };
type Dialog = null | 'reject' | 'exclude' | 'duplicate' | 'retry' | 'delete' | 'pages' | 'help';

function fieldDomId(path: string): string {
  return `f-${path.replace(/\./g, '-')}`;
}

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable;
}

/** Focus the next / previous editable field in document order. */
function moveFocus(from: HTMLElement, dir: 1 | -1): void {
  const all = [...document.querySelectorAll<HTMLElement>('[data-field]')].filter((el) => !el.hasAttribute('disabled'));
  const i = all.indexOf(from);
  all[i + dir]?.focus();
}

// ------------------------------------------------------------------------------------------ field editors
interface EditorProps {
  path: string;
  field: Field | null;
  rawValue?: unknown; // for address lines (not a Field)
  draft: string | undefined;
  error: string | undefined;
  editable: boolean;
  compact?: boolean;
  label: string;
  onDraft: (path: string, text: string) => void;
  onFocus: (path: string) => void;
  onAccept: (path: string, el: HTMLElement) => void;
}

function FieldInput(p: EditorProps): ReactNode {
  const kind = kindOf(p.path);
  const value = p.field ? effectiveValue(p.field) : p.rawValue;
  const text = p.draft ?? toEditText(value, kind);
  const common = {
    id: fieldDomId(p.path),
    'data-field': p.path,
    className: `input field-input${p.error ? ' input-invalid' : ''}${p.draft !== undefined ? ' input-dirty' : ''}`,
    disabled: !p.editable,
    'aria-label': p.compact ? p.label : undefined,
    'aria-invalid': p.error ? true : undefined,
    onFocus: () => p.onFocus(p.path),
    title: p.error ?? undefined,
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing && (kind !== 'lines' || e.ctrlKey)) {
      e.preventDefault();
      p.onAccept(p.path, e.currentTarget);
    }
  };
  if (kind === 'bool') {
    return (
      <select {...common} value={text} onChange={(e) => p.onDraft(p.path, e.target.value)} onKeyDown={onKeyDown}>
        <option value="">—</option>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </select>
    );
  }
  if (kind === 'doctype') {
    return (
      <select {...common} value={text} onChange={(e) => p.onDraft(p.path, e.target.value)} onKeyDown={onKeyDown}>
        <option value="">—</option>
        {DOCUMENT_TYPES.map((t) => (
          <option key={t} value={t}>
            {t.replace(/_/g, ' ')}
          </option>
        ))}
      </select>
    );
  }
  if (kind === 'lines') {
    return (
      <textarea {...common} rows={Math.min(4, Math.max(2, text.split('\n').length))} value={text}
        onChange={(e) => p.onDraft(p.path, e.target.value)} onKeyDown={onKeyDown} />
    );
  }
  const numeric = kind === 'amount' || kind === 'number' || kind === 'rate';
  return (
    <input
      {...common}
      className={`${common.className}${numeric ? ' num' : ''}${kind === 'gstin' ? ' mono' : ''}`}
      type="text"
      inputMode={numeric ? 'decimal' : undefined}
      placeholder={kind === 'date' ? 'DD-MM-YYYY' : undefined}
      spellCheck={false}
      autoComplete="off"
      value={text}
      onChange={(e) => p.onDraft(p.path, e.target.value)}
      onKeyDown={onKeyDown}
    />
  );
}

function FieldRow(
  props: EditorProps & { issues: Issue[]; focused: boolean },
): ReactNode {
  const { field, issues, focused, label, path } = props;
  const sev = worstSeverity(issues);
  const conf = field?.evidence?.confidence;
  return (
    <div className={`frow${focused ? ' frow-focus' : ''}${sev ? ` sev-${sev}` : ''} fs-row-${field?.status ?? 'none'}`}>
      <label htmlFor={fieldDomId(path)} className="frow-label">
        {label}
      </label>
      <div className="frow-input">
        <FieldInput {...props} />
        {props.error ? <div className="hint hint-error">{props.error}</div> : null}
      </div>
      <div className="frow-meta">
        {field ? <FieldStatusBadge status={field.status} /> : null}
        {field ? <MethodTag method={effectiveMethod(field)} /> : null}
        {conf !== null && conf !== undefined && field?.user_value == null ? (
          <span className={`conf${conf < 0.6 ? ' conf-low' : conf < 0.85 ? ' conf-mid' : ''}`} title="Engine confidence (a hint, not a probability)">
            {formatConfidence(conf)}
          </span>
        ) : null}
        {sev ? (
          <span className={`sev-dot sev-dot-${sev}`} title={issues.map((i) => i.message).join('\n')} aria-label={`${issues.length} issue(s)`}>
            !
          </span>
        ) : null}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ screen
export function ReviewScreen({ docId, queue }: { docId: string; queue: string[] }): ReactNode {
  const { can, readOnly, navigate, notify, user, previous, back, leave } = useSession();
  // the list this invoice was opened from (the queue, a search, the dashboard); the queue when opened directly
  const fromList = previous && previous.name !== 'review' ? previous : null;
  const listLabel = fromList ? routeLabel(fromList) : 'Document queue';
  const toList = (): void => (fromList ? back() : leave({ name: 'queue' }));
  const [doc, setDoc] = useState<DocumentDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lock, setLock] = useState<LockState>({ k: 'pending' });
  const [page, setPage] = useState(0);
  const [zoom, setZoom] = useState(0);
  const [focused, setFocused] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [fieldShow, setFieldShow] = useState<FieldShow>('usual');
  const [fieldQ, setFieldQ] = useState('');
  const [issueSev, setIssueSev] = useState<IssueSeverityFilter>('all');
  const [issueOrder, setIssueOrder] = useState<IssueOrder>('serious');
  const [lineFilter, setLineFilter] = useState<LineFilter>(DEFAULT_LINE_FILTER);
  const [showBoxes, setShowBoxes] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [acting, setActing] = useState<string | null>(null);
  const [users, setUsers] = useState<Record<string, string>>({});

  // refs read by the serialized save chain (always the latest values)
  const docRef = useRef<DocumentDetail | null>(null);
  docRef.current = doc;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const categoryRef = useRef<VoucherCategory | null>(null);
  /** Line operations waiting for the next save (sent with any pending drafts, in the same request). */
  const lineOpsRef = useRef<LineOps>(NO_LINE_OPS);
  const chain = useRef<Promise<boolean>>(Promise.resolve(true));
  const timer = useRef<number | null>(null);
  const lockRef = useRef(lock);
  lockRef.current = lock;
  const [decisionGate] = useState(createGate);
  /** The latest flush, for the unmount cleanup (which belongs to the first render). */
  const flushRef = useRef<() => Promise<boolean>>(() => Promise.resolve(true));

  const inv = doc?.extraction ?? null;
  const issueMap = useMemo(() => issuesByPath(inv?.issues), [inv]);
  const issues = useMemo(() => sortIssues(inv?.issues ?? []), [inv]);
  const order = useMemo(() => fieldOrder(inv), [inv]);
  const attention = useMemo(() => attentionPaths(inv, issueMap, drafts), [inv, issueMap, drafts]);
  // list positions are kept (edit paths use them), removed lines are listed apart
  const lines = useMemo(() => (inv?.items ?? []).map((item, i) => ({ item, i })), [inv]);
  const activeLines = useMemo(() => lines.filter((l) => !l.item.removed), [lines]);
  const attentionSet = useMemo(() => new Set(attention), [attention]);
  // the line being edited stays shown whatever the filters
  const editingLine = focused && /^items\.(\d+)\./.test(focused) ? Number(/^items\.(\d+)\./.exec(focused)![1]) : null;
  const shownLines = useMemo(
    () => filterLines(activeLines, issueMap, attentionSet, lineFilter, editingLine),
    [activeLines, issueMap, attentionSet, lineFilter, editingLine],
  );
  const issueN = useMemo(() => issueCounts(issues), [issues]);
  const shownIssues = useMemo(() => filterIssues(inv?.issues ?? [], issueSev, issueOrder), [inv, issueSev, issueOrder]);
  const removedLines = useMemo(() => lines.filter((l) => l.item.removed), [lines]);
  const editable =
    !!doc && EDITABLE.has(doc.status) && lock.k === 'mine' && can('review') && !readOnly && !conflict && !!inv;

  const pages = useMemo(() => {
    if (!doc) return [0];
    const [from, to] = doc.pages;
    const a = from ?? 0;
    const b = to ?? (doc.page_count ? doc.page_count - 1 : a);
    return Array.from({ length: Math.max(1, b - a + 1) }, (_, i) => a + i);
  }, [doc]);

  // ---------------------------------------------------------------- load + lock
  const load = useCallback(async (): Promise<DocumentDetail | null> => {
    try {
      const d = await get<DocumentDetail>(`/api/documents/${docId}`);
      setDoc(d);
      setLoadError(null);
      return d;
    } catch (e) {
      setLoadError(errorMessage(e));
      return null;
    }
  }, [docId]);

  const takeLock = useCallback(async (): Promise<void> => {
    try {
      await post<DocumentSummary>(`/api/documents/${docId}/lock`);
      setLock({ k: 'mine' });
    } catch (e) {
      if (e instanceof ApiError && e.status === 423) setLock(lockedBy(e));
      else setLock({ k: 'none' });
    }
  }, [docId]);

  useEffect(() => {
    let live = true;
    void (async () => {
      const d = await load();
      if (!live || !d) return;
      setPage(d.pages[0] ?? 0);
      if (EDITABLE.has(d.status) && can('review') && !readOnly) await takeLock();
      else setLock({ k: 'none' });
    })();
    return () => {
      live = false;
      // leaving by the sidebar, Ctrl+K or a decision elsewhere: an autosave still waiting for its timer is sent
      // now (it used to be dropped), and the lock is released only after it, so the save is not refused
      const pending = timer.current !== null;
      const save = pending ? flushRef.current() : Promise.resolve(true);
      if (lockRef.current.k === 'mine') {
        void save.catch(() => false).finally(() => void del(`/api/documents/${docId}/lock`).catch(() => undefined));
      }
    };
  }, [docId]); // load once per document; the screen is keyed by docId

  // Keep the invoice while working on it; let it go when away, so it does not sit locked through a lunch break.
  const lastInput = useRef(Date.now());
  const lastRefresh = useRef(Date.now());
  useEffect(() => {
    const mark = (): void => {
      lastInput.current = Date.now();
    };
    const opts = { capture: true, passive: true };
    for (const ev of ['keydown', 'pointerdown', 'wheel'] as const) window.addEventListener(ev, mark, opts);
    return () => {
      for (const ev of ['keydown', 'pointerdown', 'wheel'] as const) window.removeEventListener(ev, mark, opts);
    };
  }, []);
  useInterval(
    () => {
      const now = Date.now();
      if (now - lastInput.current >= AWAY_MS) {
        // an autosave still waiting is sent first; the lock is released only after it, so it is not refused
        const pending = timer.current !== null ? flushRef.current() : Promise.resolve(true);
        setLock({ k: 'away' });
        void pending.catch(() => false).finally(() => void del(`/api/documents/${docId}/lock`).catch(() => undefined));
      } else if (now - lastRefresh.current >= LOCK_REFRESH_MS) {
        lastRefresh.current = now;
        void takeLock();
      }
    },
    lock.k === 'mine' ? 60_000 : null,
  );

  useInterval(
    () =>
      void load().then((d) => {
        if (!d || BEING_READ.has(d.status)) return;
        setPage(d.pages[0] ?? 0);
        if (EDITABLE.has(d.status) && can('review') && !readOnly) void takeLock();
      }),
    doc && BEING_READ.has(doc.status) ? 2000 : null,
  );

  useEffect(() => {
    if (!can('manage_users')) return;
    get<User[]>('/api/users')
      .then((list) => setUsers(Object.fromEntries(list.map((u) => [u.id, u.display_name]))))
      .catch(() => undefined);
  }, [can]);

  // ---------------------------------------------------------------- saving
  const doSave = useCallback(async (): Promise<boolean> => {
    const current = docRef.current;
    if (!current) return true;
    const snapshot = { ...draftsRef.current };
    const category = categoryRef.current;
    const ops = lineOpsRef.current;
    const hasOps = ops.add > 0 || ops.remove.length > 0 || ops.restore.length > 0;
    lineOpsRef.current = NO_LINE_OPS;
    const changes: Record<string, unknown> = {};
    const errors: Record<string, string> = {};
    for (const [path, text] of Object.entries(snapshot)) {
      const parsed = fromEditText(text, kindOf(path));
      if (parsed.ok) changes[path] = parsed.value;
      else errors[path] = parsed.error;
    }
    setFieldErrors(errors);
    if (!Object.keys(changes).length && !category && !hasOps) {
      setSaveState(Object.keys(errors).length ? 'error' : 'idle');
      return !Object.keys(errors).length;
    }
    setSaveState('saving');
    try {
      const body: Record<string, unknown> = { version: current.version, changes };
      if (category) body.category = category;
      if (ops.add) body.add_lines = ops.add;
      if (ops.remove.length) body.remove_lines = ops.remove;
      if (ops.restore.length) body.restore_lines = ops.restore;
      const updated = await patch<DocumentDetail>(`/api/documents/${current.id}`, body);
      docRef.current = updated;
      setDoc(updated);
      if (categoryRef.current === category) categoryRef.current = null;
      setDrafts((d) => {
        const next = { ...d };
        for (const [path, text] of Object.entries(snapshot)) if (path in changes && next[path] === text) delete next[path];
        return next;
      });
      setSaveError(null);
      setSaveState(Object.keys(errors).length ? 'error' : 'saved');
      return !Object.keys(errors).length;
    } catch (e) {
      const msg = errorMessage(e);
      if (e instanceof ApiError && (e.code === 'stale' || e.code === 'not_editable')) setConflict(msg);
      else if (e instanceof ApiError && e.status === 423) setLock(lockedBy(e));
      else if (e instanceof ApiError && e.code === 'invalid_edit') {
        const path = Object.keys(changes).find((p) => msg.includes(p));
        if (path) setFieldErrors((f) => ({ ...f, [path]: msg }));
      }
      if (e instanceof ApiError && e.code === 'company_not_found') categoryRef.current = null;
      setSaveError(msg);
      setSaveState('error');
      return false;
    }
  }, []);

  /** Save everything pending now (serialized after any save already running). */
  const flush = useCallback((): Promise<boolean> => {
    if (timer.current) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    chain.current = chain.current.then(doSave, doSave);
    return chain.current;
  }, [doSave]);
  flushRef.current = flush;

  const schedule = useCallback(() => {
    setSaveState('pending');
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), AUTOSAVE_MS);
  }, [flush]);

  const onDraft = useCallback(
    (path: string, text: string) => {
      setDrafts((d) => {
        const next = { ...d, [path]: text };
        draftsRef.current = next;
        return next;
      });
      schedule();
    },
    [schedule],
  );

  const onAccept = useCallback(
    (path: string, el: HTMLElement) => {
      // Enter: keep what is typed; on an uncertain/conflicting value with no edit, confirm the extracted value
      if (!(path in draftsRef.current)) {
        const f = getField(docRef.current?.extraction, path);
        if (f && (f.status === 'uncertain' || f.status === 'conflict') && f.value !== null && f.user_value === null) {
          const text = toEditText(f.value, kindOf(path));
          draftsRef.current = { ...draftsRef.current, [path]: text };
          setDrafts(draftsRef.current);
        }
      }
      void flush();
      moveFocus(el, 1);
    },
    [flush],
  );

  const setCategory = (c: VoucherCategory): void => {
    categoryRef.current = c;
    void flush();
  };

  // ---------------------------------------------------------------- line items
  const removeLine = (pos: number): void => {
    // unsaved typing on the line would be refused once it is removed: drop it
    const prefix = `items.${pos}.`;
    const kept = Object.fromEntries(Object.entries(draftsRef.current).filter(([p]) => !p.startsWith(prefix)));
    draftsRef.current = kept;
    setDrafts(kept);
    if (focused?.startsWith(prefix)) setFocused(null);
    lineOpsRef.current = { ...lineOpsRef.current, remove: [...lineOpsRef.current.remove, pos] };
    void flush().then((ok) => {
      if (ok) notify(`Line ${docRef.current?.extraction?.items[pos]?.index ?? pos + 1} removed. It is kept under "Removed lines" and can be restored.`, 'success');
    });
  };
  const restoreLine = (pos: number): void => {
    lineOpsRef.current = { ...lineOpsRef.current, restore: [...lineOpsRef.current.restore, pos] };
    void flush();
  };
  const addLine = (): void => {
    const pos = docRef.current?.extraction?.items.length ?? 0;
    lineOpsRef.current = { ...lineOpsRef.current, add: lineOpsRef.current.add + 1 };
    void flush().then((ok) => {
      if (ok) focusPath(`items.${pos}.description`);
    });
  };

  const applyCandidate = (path: string, value: unknown): void => {
    onDraft(path, toEditText(value, kindOf(path)));
    void flush();
  };

  // ---------------------------------------------------------------- navigation + decisions
  const idx = queue.indexOf(docId);
  /**
   * Open the first of ``candidates`` that nobody else has open, taking it in the same step: two people working through
   * the same queue never land on the same invoice. Says which invoices were passed over and who has them.
   */
  const openFirstFree = useCallback(
    async (candidates: string[], rest: string[]): Promise<boolean> => {
      if (!candidates.length) return false;
      let target: string | null = candidates[0]!;
      if (can('review') && !readOnly) {
        try {
          const r = await post<ClaimResult>('/api/documents/claim-next', { candidates });
          const note = skippedNote(r.skipped);
          if (note) notify(note, 'info');
          target = r.document_id;
        } catch {
          // the server could not be asked: open the next one; its page says if a colleague has it
        }
      }
      if (!target) return false;
      navigate({ name: 'review', docId: target, queue: rest });
      return true;
    },
    [can, navigate, notify, readOnly],
  );

  const go = useCallback(
    async (dir: 1 | -1) => {
      const candidates = candidatesFrom(queue, idx, dir);
      if (!candidates.length) return;
      await flush();
      if (!(await openFirstFree(candidates, queue))) {
        notify(`Colleagues have every ${dir === 1 ? 'later' : 'earlier'} invoice in this list open.`, 'info');
      }
    },
    [flush, idx, notify, openFirstFree, queue],
  );

  const afterDecision = (label: string): void => {
    notify(label, 'success');
    lockRef.current = { k: 'none' };
    const rest = queue.filter((id) => id !== docId);
    // onward first, then back: the nearest invoice nobody else has open
    const candidates = [...candidatesFrom(queue, idx, 1), ...candidatesFrom(queue, idx, -1)];
    void openFirstFree(candidates, rest).then((opened) => {
      if (!opened) toList();
    });
  };

  const decide = async (
    action: 'approve' | 'reject' | 'exclude' | 'mark-duplicate' | 'reopen' | 'retry',
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    if (!doc) return;
    // one decision at a time: A pressed twice (or A while a dialog's decision runs) must not post twice
    await decisionGate.run(() => runDecision(doc, action, extra));
  };

  const runDecision = async (
    doc: DocumentDetail,
    action: 'approve' | 'reject' | 'exclude' | 'mark-duplicate' | 'reopen' | 'retry',
    extra: Record<string, unknown>,
  ): Promise<void> => {
    setActing(action);
    setActionError(null);
    try {
      if (action !== 'reopen' && action !== 'retry' && !(await flush())) {
        setActionError('Fix the highlighted fields (or clear them) before deciding.');
        return;
      }
      const version = docRef.current?.version ?? doc.version;
      await post<DocumentSummary>(`/api/documents/${doc.id}/${action}`, { version, ...extra });
      setDialog(null);
      if (action === 'reopen' || action === 'retry') {
        notify(action === 'reopen' ? 'Reopened for review.' : 'Queued for processing again.', 'success');
        const d = await load();
        if (d && EDITABLE.has(d.status)) await takeLock();
        return;
      }
      afterDecision(
        {
          approve: 'Approved.',
          reject: 'Rejected.',
          exclude: 'Excluded (kept, never exported).',
          'mark-duplicate': 'Marked as duplicate.',
        }[action],
      );
    } catch (e) {
      if (e instanceof ApiError && e.code === 'stale') setConflict(errorMessage(e));
      setActionError(errorMessage(e));
    } finally {
      setActing(null);
    }
  };

  const removeDocument = async (reason: string): Promise<void> => {
    if (!doc || reason.length < 3) {
      setActionError('Give a reason of at least 3 characters.');
      return;
    }
    setActionError(null);
    await decisionGate.run(async () => {
      try {
        const version = docRef.current?.version ?? doc.version;
        await del(`/api/documents/${doc.id}`, { version, reason });
        setDialog(null);
        afterDecision('Document deleted.');
      } catch (e) {
        if (e instanceof ApiError && e.code === 'stale') setConflict(errorMessage(e));
        setActionError(errorMessage(e));
        setDialog(null);
      }
    });
  };

  const dropDrafts = (): void => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = null; // nothing is pending any more (the unmount cleanup checks this)
    draftsRef.current = {};
    categoryRef.current = null;
    setDrafts({});
    setFieldErrors({});
    setConflict(null);
    setSaveState('idle');
    setSaveError(null);
  };

  /** Split this invoice's pages, or join them with its neighbour's; the server reads them again. */
  const arrangePages = async (change: PagesChange): Promise<void> => {
    if (!doc) return;
    setActionError(null);
    await decisionGate.run(async () => {
      setActing('pages');
      try {
        await flush(); // a save on its way would change the version in between; what it saves is dropped anyway
        const version = docRef.current?.version ?? doc.version;
        let next: string[];
        if ('split' in change) {
          const r = await post<{ new_document: DocumentSummary }>(`/api/documents/${doc.id}/split`, {
            version,
            first_page: change.split,
          });
          next = queueAfter(queue, doc.id, { added: r.new_document.id });
          notify('Split into two invoices. The second one is next in the list.', 'success');
        } else {
          const other = change.join.part;
          await post(`/api/documents/${doc.id}/join`, { version, other_id: other.id, other_version: other.version });
          next = queueAfter(queue, doc.id, { removed: other.id });
          notify('Joined into one invoice.', 'success');
        }
        dropDrafts();
        setFocused(null);
        setDialog(null);
        setLock({ k: 'none' }); // taken again when the pages have been read
        navigate({ name: 'review', docId: doc.id, queue: next });
        const d = await load();
        setPage(d?.pages[0] ?? 0);
      } catch (e) {
        setActionError(errorMessage(e));
        if (e instanceof ApiError && e.code === 'stale') void load(); // the neighbour changed: show it as it is now
      } finally {
        setActing(null);
      }
    });
  };

  const reloadAfterConflict = async (): Promise<void> => {
    dropDrafts();
    const d = await load();
    if (d && EDITABLE.has(d.status) && can('review') && !readOnly) await takeLock();
  };

  const focusPath = useCallback(
    (path: string) => {
      const doFocus = (): boolean => {
        const el = document.getElementById(fieldDomId(path));
        if (el) {
          el.focus();
          el.scrollIntoView({ block: 'nearest' });
          return true;
        }
        return false;
      };
      setFocused(path);
      if (!doFocus()) {
        // hidden by a filter: show every field and line, keeping the chosen order
        setFieldShow('all');
        setFieldQ('');
        setLineFilter((f) => ({ ...DEFAULT_LINE_FILTER, sort: f.sort }));
        window.setTimeout(doFocus, 30);
      }
    },
    [],
  );

  // ---------------------------------------------------------------- focus -> evidence on the page
  const focusField = focused ? getField(inv, focused) : null;
  let focusBox: BBox | null = null;
  let focusPage: number | null = null;
  if (focusField?.evidence?.bbox) {
    focusBox = focusField.evidence.bbox;
    focusPage = focusField.evidence.page;
  } else if (focused) {
    const m = /^items\.(\d+)\./.exec(focused);
    const item = m ? inv?.items[Number(m[1])] : undefined;
    if (item?.bbox) {
      focusBox = item.bbox;
      focusPage = item.page;
    }
  }
  useEffect(() => {
    if (focusPage !== null && focusPage !== undefined && pages.includes(focusPage)) setPage(focusPage);
  }, [focusPage, pages]);
  const boxes = useMemo(() => (showBoxes ? evidenceBoxes(inv, page) : []), [showBoxes, inv, page]);

  // ---------------------------------------------------------------- keyboard
  const canApprove = can('approve') && editable;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.ctrlKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        void flush();
        return;
      }
      if (dialog) return;
      const typing = isTypingTarget(e.target);
      if (typing) {
        if (e.key === 'Escape') (e.target as HTMLElement).blur();
        return;
      }
      if (e.altKey || e.metaKey) return;
      if (e.ctrlKey) {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          void go(1);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          void go(-1);
        }
        return;
      }
      const k = e.key;
      const run = (fn: () => void): void => {
        e.preventDefault();
        fn();
      };
      if (k === '?') run(() => setDialog('help'));
      else if (k === 'j' || k === 'J') run(() => void go(1));
      else if (k === 'k' || k === 'K') run(() => void go(-1));
      else if ((k === 'a' || k === 'A') && canApprove) run(() => void decide('approve'));
      else if ((k === 'r' || k === 'R') && editable) run(() => setDialog('reject'));
      else if ((k === 'e' || k === 'E') && editable) run(() => setDialog('exclude'));
      else if ((k === 'd' || k === 'D') && editable) run(() => setDialog('duplicate'));
      else if (k === 'b' || k === 'B') run(() => setShowBoxes((v) => !v));
      else if (k === 'n' || k === 'N') {
        const target = nextAttention(order, attention, focused, e.shiftKey ? -1 : 1);
        if (target) run(() => focusPath(target));
      }
      else if (k === 'f' || k === 'F') {
        const first = issues.map((i) => issueTarget(i, inv)).find(Boolean);
        if (first) run(() => focusPath(first));
      } else if (k === '[' || k === 'PageUp') {
        const i = pages.indexOf(page);
        if (i > 0) run(() => setPage(pages[i - 1]!));
      } else if (k === ']' || k === 'PageDown') {
        const i = pages.indexOf(page);
        if (i < pages.length - 1) run(() => setPage(pages[i + 1]!));
      } else if (k === '+' || k === '=') run(() => setZoom((z) => ({ 0: 1.25, 0.75: 1, 1: 1.25, 1.25: 1.5, 1.5: 2, 2: 3, 3: 3 })[z] ?? 1));
      else if (k === '-') run(() => setZoom((z) => ({ 3: 2, 2: 1.5, 1.5: 1.25, 1.25: 1, 1: 0.75, 0.75: 0.75, 0: 0.75 })[z] ?? 1));
      else if (k === '0') run(() => setZoom(0));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---------------------------------------------------------------- render
  if (loadError && !doc) {
    return (
      <div>
        <ErrorBox message={loadError} onRetry={() => void load()} />
        <Button onClick={toList}>Back to {listLabel}</Button>
      </div>
    );
  }
  if (!doc) return <Loading label="Opening document…" />;

  const cls = doc.classification;
  const dupes = doc.duplicate_candidates ?? [];
  const pendingCount = Object.keys(drafts).length;
  const holder =
    lock.k === 'other'
      ? lock.holder === user.id
        ? 'you (another window)'
        : (lock.name ?? users[lock.holder] ?? 'another user')
      : null;
  const editorProps = (path: string, label: string, compact = false): EditorProps => ({
    path,
    field: getField(inv, path),
    rawValue: getAtPath(inv, path),
    draft: drafts[path],
    error: fieldErrors[path],
    editable,
    compact,
    label,
    onDraft,
    onFocus: setFocused,
    onAccept,
  });

  return (
    <div className="review">
      <div className="review-bar">
        <div className="review-title">
          <Button
            small
            variant="ghost"
            onClick={() => void flush().then(toList)}
            title={`Back to ${listLabel} (Alt + \u2190)`}
          >
            ← {fromList ? listLabel : 'Queue'}
          </Button>
          <strong className="ellipsis" title={doc.original_name}>
            {doc.original_name}
          </strong>
          {doc.part_index ? <span className="muted small">part {doc.part_index + 1}</span> : null}
          <DocStatusBadge status={doc.status} />
          <span className={`save-state save-${saveState}`} role="status" aria-live="polite">
            {saveState === 'saving'
              ? 'Saving…'
              : saveState === 'pending'
                ? 'Unsaved changes'
                : saveState === 'saved'
                  ? 'All changes saved'
                  : saveState === 'error'
                    ? 'Not saved'
                    : ''}
          </span>
        </div>
        <div className="review-actions">
          <span className="small muted">
            {idx >= 0 ? `${idx + 1} / ${queue.length}` : ''}
          </span>
          <Button small disabled={idx <= 0} onClick={() => void go(-1)} title="Previous document (K or Ctrl+←)">
            ‹ Prev
          </Button>
          <Button small disabled={idx < 0 || idx >= queue.length - 1} onClick={() => void go(1)} title="Next document (J or Ctrl+→)">
            Next ›
          </Button>
          {editable && attention.length ? (
            <Button
              small
              onClick={() => {
                const target = nextAttention(order, attention, focused, 1);
                if (target) focusPath(target);
              }}
              title="Go to the next field that still needs a look (N; Shift+N goes back)"
            >
              Next to check ({attention.length})
            </Button>
          ) : null}
          {editable ? (
            <>
              <Button small onClick={() => void flush()} disabled={!pendingCount && saveState !== 'error'} title="Save now (Ctrl+S)">
                Save
              </Button>
              <Button small onClick={() => setDialog('duplicate')} title="Mark duplicate (D)">
                Duplicate…
              </Button>
              <Button small onClick={() => setDialog('exclude')} title="Not an accounting voucher (E)">
                Exclude…
              </Button>
              <Button small variant="danger" onClick={() => setDialog('reject')} title="Reject (R)">
                Reject…
              </Button>
              {can('approve') ? (
                <Button small variant="primary" busy={acting === 'approve'} onClick={() => void decide('approve')} title="Approve (A)">
                  Approve
                </Button>
              ) : null}
            </>
          ) : null}
          {DECIDED.has(doc.status) && can('approve') && !readOnly ? (
            <Button small busy={acting === 'reopen'} onClick={() => void decide('reopen')}>
              Reopen
            </Button>
          ) : null}
          {RETRYABLE.has(doc.status) && can('upload') && !readOnly && (!doc.part_index || doc.pages_fixed) ? (
            <Button small onClick={() => setDialog('retry')}>
              Retry…
            </Button>
          ) : null}
          {can('manage_settings') && doc.status !== 'processing' ? (
            <IconButton icon="trash" danger label="Delete this document" onClick={() => setDialog('delete')} />
          ) : null}
          <Button small variant="ghost" onClick={() => setDialog('help')} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">
            ?
          </Button>
        </div>
      </div>

      {conflict ? (
        <Notice kind="warning">
          <strong>This document changed since you opened it.</strong> {conflict}{' '}
          {pendingCount ? `${pendingCount} unsaved edit(s) will be discarded. ` : ''}
          <Button small variant="primary" onClick={() => void reloadAfterConflict()}>
            Reload document
          </Button>
        </Notice>
      ) : null}
      {lock.k === 'away' ? (
        <Notice>
          You were away for a while, so this invoice was let go for colleagues. Your changes are saved.{' '}
          <Button
            small
            variant="primary"
            onClick={() => {
              lastInput.current = Date.now();
              lastRefresh.current = Date.now();
              void takeLock();
            }}
          >
            Continue reviewing
          </Button>
        </Notice>
      ) : null}
      {lock.k === 'other' ? (
        <Notice kind="warning">
          Read-only: {holder} is reviewing this document. You can look, but not change it.{' '}
          <Button small onClick={() => void takeLock()}>
            Try again
          </Button>
        </Notice>
      ) : null}
      {readOnly ? <Notice kind="warning">The licence is read-only; changes are blocked.</Notice> : null}
      {BEING_READ.has(doc.status) ? (
        <Notice>Reading the pages… This screen shows the invoice as soon as it is done.</Notice>
      ) : !EDITABLE.has(doc.status) ? (
        <Notice>
          This document is <strong>{doc.status.replace(/_/g, ' ')}</strong>
          {doc.reviewed_by_name && DECIDED.has(doc.status)
            ? ` by ${doc.reviewed_by_name}${doc.reviewed_at ? ` (${formatDateTime(doc.reviewed_at)})` : ''}`
            : ''}
          {doc.status_reason ? ` — ${doc.status_reason}` : ''}. {DECIDED.has(doc.status) ? 'Reopen it to make changes.' : ''}
        </Notice>
      ) : null}
      <ErrorBox message={actionError} />
      {saveError && !conflict ? <ErrorBox message={`Saving failed: ${saveError}`} /> : null}

      <div className="split">
        <PageViewer
          docId={doc.id}
          pages={pages}
          page={page}
          onPage={setPage}
          zoom={zoom}
          onZoom={setZoom}
          focusBox={focusPage === page ? focusBox : null}
          focusLabel={focused}
          boxes={boxes}
          showBoxes={showBoxes}
          onToggleBoxes={() => setShowBoxes((v) => !v)}
          onBoxClick={focusPath}
          onArrange={
            editable && canArrangePages(pages.length, doc.file_parts ?? [], doc.id)
              ? () => {
                  setActionError(null);
                  setDialog('pages');
                }
              : undefined
          }
        />

        <div className="form-pane">
          {!inv ? (
            <Notice>No extracted data for this document yet ({doc.status_reason ?? doc.status.replace(/_/g, ' ')}).</Notice>
          ) : (
            <>
              {/* classification */}
              <section className={`panel${!cls?.category || cls?.needs_review ? ' panel-attn' : ''}`} aria-labelledby="cls-h">
                <h2 id="cls-h">Voucher type</h2>
                <div className="row gap wrap">
                  <label className="label" htmlFor="cls-select">
                    Book as
                  </label>
                  <select
                    id="cls-select"
                    data-field="classification"
                    className="input input-inline"
                    disabled={!editable}
                    value={cls?.category ?? ''}
                    onChange={(e) => e.target.value && setCategory(e.target.value as VoucherCategory)}
                  >
                    <option value="">— choose —</option>
                    {CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                  {cls?.override_category ? <span className="badge fs-corrected">Set by reviewer</span> : null}
                  {cls?.detected_category ? <span className="small muted">Detected: {cls.detected_category.replace('_', ' ')}</span> : null}
                  {cls?.suggested_category && !cls.category ? (
                    <Button small onClick={() => setCategory(cls.suggested_category!)} disabled={!editable}>
                      Use suggestion: {cls.suggested_category.replace('_', ' ')}
                    </Button>
                  ) : null}
                  {cls?.perspective ? <span className="small muted">Company is the {cls.perspective}</span> : null}
                  {cls ? <span className="small muted">Confidence {formatConfidence(cls.confidence)}</span> : null}
                </div>
                {cls?.reason ? <div className="small attn-text">{cls.reason}</div> : null}
                {cls?.evidence?.length ? (
                  <details>
                    <summary className="small">Why ({cls.evidence.length})</summary>
                    <ul className="compact-list small">
                      {cls.evidence.map((ev, i) => (
                        <li key={i}>{ev}</li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </section>

              {cls?.category ? (
                <BookingPanel
                  docId={doc.id}
                  version={doc.version}
                  companyId={doc.company_id}
                  editable={editable}
                  decided={DECIDED.has(doc.status) || doc.status === 'exported'}
                  flush={flush}
                  currentVersion={() => docRef.current?.version ?? doc.version}
                  onChanged={() => void load()}
                />
              ) : null}

              {/* duplicates */}
              {dupes.length ? (
                <section className="panel panel-attn" aria-labelledby="dup-h">
                  <h2 id="dup-h">Possible duplicates ({dupes.length})</h2>
                  <ul className="compact-list small">
                    {dupes.map((d) => (
                      <li key={d.document_id}>
                        <span className="badge">{d.kind.replace(/_/g, ' ')}</span> {d.detail}{' '}
                        <span className="muted">score {formatConfidence(d.score)}</span>{' '}
                        <Button small variant="ghost" onClick={() => void flush().then(() => navigate({ name: 'review', docId: d.document_id, queue: [d.document_id, docId] }))}>
                          Open
                        </Button>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {/* issues */}
              <section className="panel" aria-labelledby="iss-h">
                <h2 id="iss-h">
                  Issues ({issues.length})
                  {issues.some((i) => i.severity === 'error') ? (
                    <span className="small muted">
                      {' '}
                      {issues.filter((i) => i.severity === 'error').length} to fix before approval
                    </span>
                  ) : null}
                </h2>
                {issues.length === 0 ? (
                  <div className="small muted">No issues found.</div>
                ) : (
                  <>
                  {issues.length > 1 ? (
                    <div className="row gap wrap review-filters">
                      <div className="chips" role="group" aria-label="Issues to show">
                        {ISSUE_FILTERS.filter((o) => o.value === 'all' || issueN[o.value] > 0 || issueSev === o.value).map((o) => {
                          const on = issueSev === o.value;
                          return (
                            <button key={o.value} type="button" className={`chip${on ? ' chip-on' : ''}`} aria-pressed={on}
                              onClick={() => setIssueSev(o.value)}>
                              {o.label}
                              <span className="chip-n">{issueN[o.value]}</span>
                            </button>
                          );
                        })}
                      </div>
                      <label className="sort small">
                        <span className="muted">Order</span>
                        <select className="input" value={issueOrder} onChange={(e) => setIssueOrder(e.target.value as IssueOrder)}>
                          {ISSUE_ORDERS.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  ) : null}
                  <ul className="issues">
                    {shownIssues.map((i, n) => {
                      const target = issueTarget(i, inv);
                      return (
                        <li key={n} className={`issue issue-${i.severity}`}>
                          <button type="button" className="issue-btn" disabled={!target} onClick={() => target && focusPath(target)}>
                            <span className={`sev-tag sev-tag-${i.severity}`}>{i.severity}</span> {i.message}
                            {i.expected || i.actual ? (
                              <span className="muted small">
                                {' '}
                                {i.expected ? `expected ${i.expected}` : ''} {i.actual ? `found ${i.actual}` : ''}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  </>
                )}
              </section>

              {/* focused field detail */}
              {focused && focusField ? (
                <section className="panel panel-focus" aria-labelledby="fd-h">
                  <h2 id="fd-h">{focused}</h2>
                  <dl className="kv small">
                    <dt>Extracted</dt>
                    <dd>{displayValue(focusField.value, kindOf(focused))}</dd>
                    {focusField.user_value !== null ? (
                      <>
                        <dt>Corrected to</dt>
                        <dd>{displayValue(focusField.user_value, kindOf(focused))}</dd>
                      </>
                    ) : null}
                    <dt>Read as</dt>
                    <dd className="mono">{focusField.evidence?.raw_text ?? focusField.raw ?? '—'}</dd>
                    <dt>How</dt>
                    <dd>
                      <MethodTag method={focusField.evidence?.method ?? null} />{' '}
                      {focusField.evidence?.rule ? <span className="muted">{focusField.evidence.rule}</span> : null}{' '}
                      {focusField.evidence?.page !== null && focusField.evidence?.page !== undefined
                        ? `page ${pages.indexOf(focusField.evidence.page) + 1}`
                        : ''}
                    </dd>
                  </dl>
                  {focusField.messages.length ? (
                    <ul className="compact-list small">
                      {focusField.messages.map((m, i) => (
                        <li key={i}>{m}</li>
                      ))}
                    </ul>
                  ) : null}
                  {focusField.candidates.length ? (
                    <div className="row gap wrap small">
                      <span>Other values seen:</span>
                      {focusField.candidates.slice(0, 8).map((c, i) => (
                        <Button key={i} small disabled={!editable} onClick={() => applyCandidate(focused, c)}>
                          {displayValue(c, kindOf(focused))}
                        </Button>
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}

              <div className="row gap wrap form-tools">
                <input
                  className="input field-find"
                  type="search"
                  placeholder="Find a field, e.g. GSTIN"
                  aria-label="Find a field"
                  value={fieldQ}
                  maxLength={60}
                  onChange={(e) => setFieldQ(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setFieldQ('');
                    }
                  }}
                />
                <label className="sort small">
                  <span className="muted">Show</span>
                  <select className="input" value={fieldShow} onChange={(e) => setFieldShow(e.target.value as FieldShow)}>
                    {FIELD_SHOWS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="small muted">
                  <Kbd>Tab</Kbd> next field · <Kbd>Enter</Kbd> accept · <Kbd>Esc</Kbd> leave field · <Kbd>?</Kbd> shortcuts
                </span>
              </div>

              {GROUPS.map((g) => {
                const rows = g.fields
                  .map((def) => ({ def, path: `${g.root}.${def.key}` }))
                  .filter(({ def, path }) => {
                    const f = getField(inv, path);
                    const value = f ? effectiveValue(f) : getAtPath(inv, path);
                    const look = attentionSet.has(path) || focused === path;
                    return fieldShown(def, g.title, value, issuesFor(issueMap, path), look, fieldShow, fieldQ);
                  });
                if (!rows.length) return null;
                return (
                  <section key={g.id} className="panel" aria-labelledby={`g-${g.id}`}>
                    <h2 id={`g-${g.id}`}>{g.title}</h2>
                    {rows.map(({ def, path }) => (
                      <FieldRow
                        key={path}
                        {...editorProps(path, def.label)}
                        issues={issuesFor(issueMap, path)}
                        focused={focused === path}
                      />
                    ))}
                  </section>
                );
              })}

              <section className="panel" aria-labelledby="items-h">
                <div className="row between">
                  <h2 id="items-h">Line items ({activeLines.length})</h2>
                  {editable ? (
                    <Button small variant="secondary" onClick={addLine} title="Add a line the reader missed">
                      + Add line
                    </Button>
                  ) : null}
                </div>
                {activeLines.length > 1 ? (
                  <div className="row gap wrap review-filters">
                    <input
                      className="input field-find"
                      type="search"
                      placeholder="Find a line, e.g. box or 4819"
                      aria-label="Find a line"
                      value={lineFilter.q}
                      maxLength={60}
                      onChange={(e) => setLineFilter((f) => ({ ...f, q: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setLineFilter((f) => ({ ...f, q: '' }));
                        }
                      }}
                    />
                    <label className="check small">
                      <input
                        type="checkbox"
                        checked={lineFilter.problems}
                        onChange={(e) => setLineFilter((f) => ({ ...f, problems: e.target.checked }))}
                      />{' '}
                      Only lines that need a look
                    </label>
                    <label className="sort small">
                      <span className="muted">Sort</span>
                      <select
                        className="input"
                        value={lineFilter.sort}
                        onChange={(e) => setLineFilter((f) => ({ ...f, sort: e.target.value as LineSort }))}
                      >
                        {LINE_SORTS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    {isLineFiltered(lineFilter) ? (
                      <span className="small muted" role="status">
                        Showing {shownLines.length} of {activeLines.length}
                        {' · '}
                        <button type="button" className="link" onClick={() => setLineFilter((f) => ({ ...DEFAULT_LINE_FILTER, sort: f.sort }))}>
                          Clear filters
                        </button>
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {activeLines.length > 0 && shownLines.length === 0 ? (
                  <div className="small muted">No line matches these filters.</div>
                ) : null}
                {activeLines.length === 0 ? (
                  <div className="small muted">
                    {inv.items.length ? 'Every line was removed.' : 'No line items were read.'}
                    {editable ? ' Use "Add line" to type one in.' : ''}
                  </div>
                ) : shownLines.length === 0 ? null : (
                  <div className="items-scroll">
                    <table className="table items">
                      <thead>
                        <tr>
                          <th>#</th>
                          {ITEM_COLUMNS.map((c) => (
                            <th key={c.key}>{c.label}</th>
                          ))}
                          {editable ? <th><span className="sr-only">Remove</span></th> : null}
                        </tr>
                      </thead>
                      <tbody>
                        {shownLines.map(({ item, i }) => {
                          const rowIssues = issueMap.get(`items.${i}`) ?? [];
                          return (
                            <tr key={i} className={rowIssues.length ? `sev-${worstSeverity(rowIssues)}` : undefined}>
                              <td
                                className="muted"
                                title={[
                                  item.added_by_user ? 'Added by a reviewer (not read from the page)' : '',
                                  ...rowIssues.map((x) => x.message),
                                ]
                                  .filter(Boolean)
                                  .join('\n')}
                              >
                                {item.index ?? i + 1}
                                {item.added_by_user ? (
                                  <span className="line-added" aria-label="added by a reviewer">
                                    +
                                  </span>
                                ) : null}
                              </td>
                              {ITEM_COLUMNS.map((c) => {
                                const path = `items.${i}.${c.key}`;
                                const f = getField(inv, path);
                                const cellIssues = issuesFor(issueMap, path);
                                const sev = worstSeverity(issueMap.get(path));
                                return (
                                  <td
                                    key={c.key}
                                    className={`cell fs-cell-${f?.status ?? 'none'}${sev ? ` sev-${sev}` : ''}${focused === path ? ' cell-focus' : ''}`}
                                    title={[
                                      f ? `${f.status}${f.evidence?.confidence != null ? ` · ${formatConfidence(f.evidence.confidence)}` : ''}` : '',
                                      ...cellIssues.map((x) => x.message),
                                    ]
                                      .filter(Boolean)
                                      .join('\n')}
                                  >
                                    <FieldInput {...editorProps(path, `Item ${item.index ?? i + 1} ${c.label}`, true)} />
                                  </td>
                                );
                              })}
                              {editable ? (
                                <td>
                                  <button
                                    type="button"
                                    className="line-remove"
                                    onClick={() => removeLine(i)}
                                    aria-label={`Remove line ${item.index ?? i + 1}`}
                                    title="Remove this line (for example a total or a note read as an item). It can be restored."
                                  >
                                    ×
                                  </button>
                                </td>
                              ) : null}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                {removedLines.length ? (
                  <details className="removed-lines">
                    <summary>Removed lines ({removedLines.length})</summary>
                    <p className="small muted">
                      Not counted in the checks or exported. What was read stays here, with its place on the page.
                    </p>
                    <ul>
                      {removedLines.map(({ item, i }) => {
                        const desc = effectiveValue(item.description);
                        const amount = effectiveValue(item.taxable_value);
                        return (
                          <li key={i}>
                            <span>
                              Line {item.index ?? i + 1}: {desc ? displayValue(desc, 'text') : '(no description)'}
                              {amount != null ? ` · ${displayValue(amount, 'amount')}` : ''}
                            </span>
                            {editable ? (
                              <Button small variant="ghost" onClick={() => restoreLine(i)}>
                                Restore
                              </Button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </details>
                ) : null}
              </section>

              <section className="panel small muted" aria-label="Document information">
                Grand total {formatINR(doc.grand_total)} · Invoice date {formatDate(doc.invoice_date)} · Score{' '}
                {doc.score ?? '—'} ({doc.route ?? '—'}) · Text from {inv.text_source}
                {inv.ocr_mean_confidence != null ? ` (OCR ${formatConfidence(inv.ocr_mean_confidence)})` : ''} · Version {doc.version}
                {doc.reviewed_at ? ` · Reviewed ${formatDateTime(doc.reviewed_at)}` : ''}
              </section>
            </>
          )}
        </div>
      </div>

      {dialog === 'reject' ? (
        <PromptDialog title="Reject document" label="Reason (shown in the audit log)" confirmLabel="Reject" danger
          onClose={() => setDialog(null)} onSubmit={(t) => decide('reject', t ? { reason: t } : {})} />
      ) : null}
      {dialog === 'exclude' ? (
        <PromptDialog title="Exclude from export" label="Reason" confirmLabel="Exclude"
          initial="Not an accounting voucher." onClose={() => setDialog(null)}
          onSubmit={(t) => decide('exclude', t ? { reason: t } : {})}>
          <p className="small">
            Use this for quotations, statements, cancelled invoices and other papers that must not become vouchers. The
            file is kept.
          </p>
        </PromptDialog>
      ) : null}
      {dialog === 'delete' ? (
        <PromptDialog title="Delete document" label="Reason (kept in the audit log)" confirmLabel="Delete permanently"
          danger requireText onClose={() => setDialog(null)} onSubmit={removeDocument}>
          <p className="small">
            This removes the document, everything read from it and its page images from this server. The original
            file is removed too unless another document uses it. Backups made earlier still contain it until they are
            pruned, and files already imported into Tally are not affected. This cannot be undone.
          </p>
        </PromptDialog>
      ) : null}
      {dialog === 'retry' ? (
        <PromptDialog title="Process again" label="PDF open password (only if the file is protected)" password
          confirmLabel="Retry" onClose={() => setDialog(null)}
          onSubmit={(t) => decide('retry', t ? { password: t } : {})} />
      ) : null}
      {dialog === 'duplicate' ? (
        <Modal title="Mark as duplicate" onClose={() => setDialog(null)}>
          {dupes.length === 0 ? (
            <p>The engine found no likely original for this document. Open the original from the queue to compare.</p>
          ) : (
            <>
              <p className="small">Choose the document this one duplicates. It will not be exported.</p>
              <ul className="choice-list">
                {dupes.map((d) => (
                  <li key={d.document_id}>
                    <Button
                      busy={acting === 'mark-duplicate'}
                      onClick={() => void decide('mark-duplicate', { duplicate_of: d.document_id })}
                    >
                      Duplicate of {d.detail} ({d.kind.replace(/_/g, ' ')}, {formatConfidence(d.score)})
                    </Button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <ErrorBox message={actionError} />
        </Modal>
      ) : null}
      {dialog === 'pages' ? (
        <PagesDialog
          doc={doc}
          pages={pages}
          busy={acting === 'pages'}
          error={actionError}
          onApply={(c) => void arrangePages(c)}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'help' ? <ShortcutHelp onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

function ShortcutHelp({ onClose }: { onClose: () => void }): ReactNode {
  const rows: [string, string][] = [
    ['A', 'Approve'],
    ['R', 'Reject'],
    ['E', 'Exclude (not a voucher)'],
    ['D', 'Mark duplicate'],
    ['J  or  Ctrl+→', 'Next document'],
    ['K  or  Ctrl+←', 'Previous document'],
    ['Ctrl+S', 'Save now (edits also save automatically)'],
    ['Tab / Shift+Tab', 'Next / previous field'],
    ['Enter', 'Accept the field and move on (confirms an uncertain value)'],
    ['Ctrl+Enter', 'Accept in a multi-line field'],
    ['Esc', 'Leave the field (then letter shortcuts work)'],
    ['F', 'Jump to the first issue'],
    ['N  /  Shift+N', 'Next / previous field that still needs a look (uncertain, missing, invalid or flagged)'],
    ['[  ]  or  PgUp PgDn', 'Previous / next page'],
    ['+  −  0', 'Zoom in / out / fit'],
    ['B', 'Show all evidence boxes'],
    ['?', 'This help'],
  ];
  return (
    <Modal title="Keyboard shortcuts" onClose={onClose}>
      <table className="table">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <td>
                <Kbd>{k}</Kbd>
              </td>
              <td>{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="small muted">Letter shortcuts work when the cursor is not in a field.</p>
    </Modal>
  );
}
