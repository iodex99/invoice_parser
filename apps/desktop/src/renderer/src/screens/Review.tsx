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
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ApiError, del, errorMessage, get, patch, post } from '../api';
import { BookingPanel } from '../components/BookingPanel';
import { Icon } from '../components/Icon';
import { MenuButton } from '../components/Menu';
import { PageViewer } from '../components/PageViewer';
import { PagesDialog, type PagesChange } from '../components/PagesDialog';
import { SetAsideDialog, type AsideChoice } from '../components/SetAsideDialog';
import {
  Button,
  DOC_STATUS_LABEL,
  DocStatusBadge,
  ErrorBox,
  FieldStatusBadge,
  Kbd,
  Loading,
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
  METHOD_LABEL,
  nextAttention,
  pathLabel,
  sortIssues,
  STATUS_LABEL,
  toEditText,
  worstSeverity,
  DOCUMENT_TYPES,
} from '../lib/fields';
import { fillOffer } from '../lib/fill';
import { formatConfidence, formatDateTime } from '../lib/format';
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
import { SHORT_LIST } from '../lib/listTools';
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

const SEVERITY_LABEL: Record<Issue['severity'], string> = { error: 'Must fix', warning: 'Check', info: 'Note' };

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
type Dialog = null | AsideChoice | 'retry' | 'delete' | 'pages' | 'help';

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
            {t.charAt(0).toUpperCase() + t.slice(1).replace(/_/g, ' ')}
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

/** How a value was got, for the tooltip and the bar above the page: "From the scan · 92% sure". */
function howRead(field: Field): string {
  const method = effectiveMethod(field);
  const conf = field.user_value === null ? field.evidence?.confidence : null;
  return [method ? METHOD_LABEL[method] : '', conf !== null && conf !== undefined ? `${formatConfidence(conf)} sure` : '']
    .filter(Boolean)
    .join(' · ');
}

/** What stood on the page and which rule took it: for the tooltip. */
function foundAs(field: Field): string {
  const e = field.evidence;
  const read = e?.raw_text ?? field.raw;
  if (!read && !e) return '';
  return [read ? `On the page: ${read}` : '', e?.rule ?? '']
    .filter(Boolean)
    .join(' · ');
}

/** Whether there is more to say about a value than how it was read. */
const hasMore = (f: Field): boolean =>
  f.user_value !== null || f.messages.length > 0 || f.candidates.length > 0 || (f.status !== 'ok' && f.status !== 'missing');

/** Under the value being edited: what was read, why it is doubted, and the other readings to pick from. */
function FieldDetail({
  path,
  field,
  editable,
  onPick,
}: {
  path: string;
  field: Field;
  editable: boolean;
  onPick: (path: string, value: unknown) => void;
}): ReactNode {
  const kind = kindOf(path);
  const read = field.evidence?.raw_text ?? field.raw;
  return (
    <div className="fdetail small">
      {field.user_value !== null ? (
        <div>
          Was read as <strong>{displayValue(field.value, kind)}</strong>
        </div>
      ) : null}
      {read ? (
        <div className="muted">
          On the page: <span className="mono">{read}</span>
        </div>
      ) : null}
      {field.messages.map((m, i) => (
        <div key={i}>{m}</div>
      ))}
      {field.candidates.length ? (
        <div className="row gap wrap">
          <span>Or is it:</span>
          {field.candidates.slice(0, 8).map((c, i) => (
            <Button key={i} small disabled={!editable} onClick={() => onPick(path, c)}>
              {displayValue(c, kind)}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function FieldRow(
  props: EditorProps & { issues: Issue[]; focused: boolean; look: boolean; onPick: (path: string, value: unknown) => void },
): ReactNode {
  const { field, issues, focused, label, path } = props;
  const sev = worstSeverity(issues);
  const how = field ? howRead(field) : '';
  /** Empty, and that is fine: said by nothing at all. */
  const calm = field?.status === 'missing' && !props.look;
  return (
    <div className={`frow${focused ? ' frow-focus' : ''}${sev ? ` sev-${sev}` : ''} fs-row-${calm ? 'none' : (field?.status ?? 'none')}`}>
      <label htmlFor={fieldDomId(path)} className="frow-label">
        {label}
      </label>
      <div className="frow-input">
        <FieldInput {...props} />
        {props.error ? <div className="hint hint-error">{props.error}</div> : null}
      </div>
      <div className="frow-meta" title={[...issues.map((i) => i.message), how, field ? foundAs(field) : ''].filter(Boolean).join('\n')}>
        {sev === 'error' || sev === 'warning' ? (
          <span className={`sev-dot sev-dot-${sev}`} role="img" aria-label={issues.map((i) => i.message).join(' ')}>
            !
          </span>
        ) : field?.status === 'ok' ? (
          <span className="fok" role="img" aria-label={STATUS_LABEL.ok}>
            <Icon name="check" size={14} strokeWidth={2.4} />
          </span>
        ) : field && !calm ? (
          <FieldStatusBadge status={field.status} />
        ) : null}
      </div>
      {focused && field && hasMore(field) ? (
        <FieldDetail path={path} field={field} editable={props.editable} onPick={props.onPick} />
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ screen
export function ReviewScreen({ docId, queue }: { docId: string; queue: string[] }): ReactNode {
  const { can, readOnly, navigate, notify, user, previous, back, leave } = useSession();
  // the list this invoice was opened from (the queue, a search, the dashboard); the queue when opened directly
  const fromList = previous && previous.name !== 'review' ? previous : null;
  const listLabel = fromList ? routeLabel(fromList) : 'Invoices';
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
  /** The line value typed last, which can be put on other lines too. */
  const [typed, setTyped] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  /** Ask why it is set aside, without the message of something tried before. */
  const aside = (why: 'reject' | 'exclude' | 'duplicate'): void => {
    setActionError(null);
    setDialog(why);
  };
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
      setTyped((t) => (path.startsWith('items.') ? path : t));
      schedule();
    },
    [schedule],
  );

  /** The same value on several lines, as if typed on each. */
  const fillLines = (paths: string[], text: string): void => {
    const next = { ...draftsRef.current };
    for (const p of paths) next[p] = text;
    draftsRef.current = next;
    setDrafts(next);
    schedule();
    notify(`Filled in on ${paths.length} ${paths.length === 1 ? 'line' : 'lines'}.`, 'success');
  };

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
        setActionError('Correct the values marked in red (or clear them) first.');
        return;
      }
      const version = docRef.current?.version ?? doc.version;
      await post<DocumentSummary>(`/api/documents/${doc.id}/${action}`, { version, ...extra });
      setDialog(null);
      if (action === 'reopen' || action === 'retry') {
        notify(action === 'reopen' ? 'Open again: you can change it now.' : 'Being read again.', 'success');
        const d = await load();
        if (d && EDITABLE.has(d.status)) await takeLock();
        return;
      }
      afterDecision(
        {
          approve: 'Approved.',
          reject: 'Rejected. It is kept, and never exported.',
          exclude: 'Set aside as not an invoice. It is kept, and never exported.',
          'mark-duplicate': 'Set aside as a duplicate. It is kept, and never exported.',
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
        afterDecision('Deleted.');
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
      else if ((k === 'r' || k === 'R') && editable) run(() => aside('reject'));
      else if ((k === 'e' || k === 'E') && editable) run(() => aside('exclude'));
      else if ((k === 'd' || k === 'D') && editable) run(() => aside('duplicate'));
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
  if (!doc) return <Loading label="Opening the invoice…" />;

  const cls = doc.classification;
  /** The kind of bill, or whose it is, needs a person: said in "Book as", so nothing claims all is well. */
  const unsure = !cls?.category || cls.needs_review;
  const dupes = doc.duplicate_candidates ?? [];
  const pendingCount = Object.keys(drafts).length;
  const mustFix = issues.filter((i) => i.severity === 'error').length;
  const fill = editable ? fillOffer(activeLines, typed, drafts) : null;
  const fillLine = fill ? Number(/^items\.(\d+)/.exec(typed!)![1]) : null;
  const canArrange = editable && canArrangePages(pages.length, doc.file_parts ?? [], doc.id);
  // which part of an invoice the page is showing, and how it was read
  const seen = focused && focusField ? [pathLabel(focused), howRead(focusField)].filter(Boolean).join(': ') : focused ? pathLabel(focused) : null;
  const allFields = fieldShow === 'all';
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
            ← {listLabel}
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
                ? 'Saving…'
                : saveState === 'saved'
                  ? 'Saved'
                  : saveState === 'error'
                    ? 'Not saved'
                    : ''}
          </span>
        </div>
        <div className="review-actions">
          {idx >= 0 && queue.length > 1 ? (
            <span className="step-nav">
              <Button small variant="ghost" disabled={idx <= 0} onClick={() => void go(-1)} aria-label="Previous invoice" title="Previous invoice (K or Ctrl+←)">
                ‹
              </Button>
              <span className="small muted num">
                {idx + 1} of {queue.length}
              </span>
              <Button small variant="ghost" disabled={idx >= queue.length - 1} onClick={() => void go(1)} aria-label="Next invoice" title="Next invoice (J or Ctrl+→)">
                ›
              </Button>
            </span>
          ) : null}
          {editable && attention.length ? (
            <Button
              small
              onClick={() => {
                const target = nextAttention(order, attention, focused, 1);
                if (target) focusPath(target);
              }}
              title="Go to the next value that needs a look (N; Shift+N goes back)"
            >
              Next to check ({attention.length})
            </Button>
          ) : null}
          {editable && saveState === 'error' ? (
            <Button small onClick={() => void flush()} title="Save now (Ctrl+S)">
              Try saving again
            </Button>
          ) : null}
          {editable ? (
            <Button
              small
              onClick={() => aside(dupes.length ? 'duplicate' : 'exclude')}
              title="A duplicate, not an invoice, or to be rejected: keep it, but never export it"
            >
              Set aside…
            </Button>
          ) : null}
          <MenuButton
            label="More"
            items={[
              canArrange && {
                label: 'Split or join pages…',
                icon: 'split',
                onSelect: () => {
                  setActionError(null);
                  setDialog('pages');
                },
              },
              inv && {
                label: showBoxes ? 'Hide the marks on the page' : 'Mark everything read on the page',
                icon: 'eye',
                hint: 'B',
                onSelect: () => setShowBoxes((v) => !v),
              },
              editable && { label: 'Save now', icon: 'check', hint: 'Ctrl+S. Changes also save by themselves', onSelect: () => void flush() },
              { label: 'Keyboard shortcuts', icon: 'help', hint: '?', onSelect: () => setDialog('help') },
              can('manage_settings') && doc.status !== 'processing'
                ? { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => setDialog('delete') }
                : null,
            ]}
          />
          {editable && can('approve') ? (
            <Button variant="primary" busy={acting === 'approve'} onClick={() => void decide('approve')} title="Approve (A)">
              Approve
            </Button>
          ) : null}
          {DECIDED.has(doc.status) && can('approve') && !readOnly ? (
            <Button busy={acting === 'reopen'} onClick={() => void decide('reopen')}>
              Reopen to change
            </Button>
          ) : null}
          {RETRYABLE.has(doc.status) && can('upload') && !readOnly && (!doc.part_index || doc.pages_fixed) ? (
            <Button variant="primary" onClick={() => setDialog('retry')}>
              {doc.status === 'password_required' ? 'Enter its password…' : 'Read it again…'}
            </Button>
          ) : null}
        </div>
      </div>

      {conflict ? (
        <Notice kind="warning">
          <strong>This invoice changed since you opened it.</strong> {conflict}{' '}
          {pendingCount ? `${pendingCount} unsaved edit(s) will be discarded. ` : ''}
          <Button small variant="primary" onClick={() => void reloadAfterConflict()}>
            Load it again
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
            Carry on
          </Button>
        </Notice>
      ) : null}
      {lock.k === 'other' ? (
        <Notice kind="warning">
          {holder} has this invoice open. You can look, but not change it.{' '}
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
          <strong>{DOC_STATUS_LABEL[doc.status] ?? doc.status}</strong>
          {doc.reviewed_by_name && DECIDED.has(doc.status)
            ? ` by ${doc.reviewed_by_name}${doc.reviewed_at ? ` (${formatDateTime(doc.reviewed_at)})` : ''}`
            : ''}
          {doc.status_reason ? `: ${doc.status_reason.replace(/\.$/, '')}` : ''}.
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
          note={seen}
          boxes={boxes}
          showBoxes={showBoxes}
          onBoxClick={focusPath}
          onArrange={
            canArrange
              ? () => {
                  setActionError(null);
                  setDialog('pages');
                }
              : undefined
          }
        />

        <div className="form-pane">
          {!inv ? (
            <Notice>Nothing has been read from it{doc.status_reason ? `: ${doc.status_reason.replace(/\.$/, '')}` : ' yet'}.</Notice>
          ) : (
            <>
              {/* what needs a person, first */}
              {issues.length || dupes.length ? (
                <section className={`panel${mustFix || dupes.length ? ' panel-attn' : ''}`} aria-labelledby="iss-h">
                  <h2 id="iss-h">
                    To check
                    {mustFix ? <span className="h-note"> · {mustFix} must be fixed before approval</span> : null}
                  </h2>
                  {dupes.length ? (
                    <ul className="issues">
                      {dupes.map((d) => (
                        <li key={d.document_id} className="dupe">
                          <span>
                            <strong>Looks like another invoice:</strong> {d.detail}{' '}
                            <span className="muted small">
                              ({d.kind.replace(/_/g, ' ')}, {formatConfidence(d.score)} alike)
                            </span>
                          </span>
                          <Button
                            small
                            onClick={() =>
                              void flush().then(() => navigate({ name: 'review', docId: d.document_id, queue: [d.document_id, docId] }))
                            }
                          >
                            Compare
                          </Button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {issues.length > SHORT_LIST || issueSev !== 'all' ? (
                    <div className="row gap wrap review-filters">
                      <div className="lt-tabs" role="group" aria-label="What to show">
                        {ISSUE_FILTERS.filter((o) => o.value === 'all' || issueN[o.value] > 0 || issueSev === o.value).map((o) => (
                          <button
                            key={o.value}
                            type="button"
                            className={`lt-tab${issueSev === o.value ? ' lt-on' : ''}`}
                            aria-pressed={issueSev === o.value}
                            onClick={() => setIssueSev(o.value)}
                          >
                            {o.label}
                            <span className="lt-n">{issueN[o.value]}</span>
                          </button>
                        ))}
                      </div>
                      <select
                        className="input"
                        aria-label="Order"
                        value={issueOrder}
                        onChange={(e) => setIssueOrder(e.target.value as IssueOrder)}
                      >
                        {ISSUE_ORDERS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}
                  <ul className="issues">
                    {shownIssues.map((i, n) => {
                      const target = issueTarget(i, inv);
                      // figures the message already gives are not repeated under it
                      const said = (v?: string | null) => !v || (v.length > 3 && i.message.includes(v));
                      return (
                        <li key={n} className={`issue issue-${i.severity}`}>
                          <button type="button" className="issue-btn" disabled={!target} onClick={() => target && focusPath(target)}>
                            <span className={`sev-tag sev-tag-${i.severity}`}>{SEVERITY_LABEL[i.severity]}</span>
                            <span>
                              {i.message}
                              {(i.expected || i.actual) && !(said(i.expected) && said(i.actual)) ? (
                                <span className="muted small">
                                  {' '}
                                  {i.expected ? `expected ${i.expected}` : ''} {i.actual ? `found ${i.actual}` : ''}
                                </span>
                              ) : null}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : unsure ? null : (
                <div className="all-ok small">
                  <Icon name="check" size={15} strokeWidth={2.4} /> Nothing was flagged.
                </div>
              )}

              {/* how it is booked */}
              <section className={`panel${unsure ? ' panel-attn' : ''}`} aria-label="Voucher type">
                <div className="cls-row">
                  <label htmlFor="cls-select">Book as</label>
                  <select
                    id="cls-select"
                    data-field="classification"
                    className="input input-inline"
                    disabled={!editable}
                    value={cls?.category ?? ''}
                    onChange={(e) => e.target.value && setCategory(e.target.value as VoucherCategory)}
                  >
                    <option value="">Choose…</option>
                    {CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                  {cls?.suggested_category && !cls.category ? (
                    <Button small onClick={() => setCategory(cls.suggested_category!)} disabled={!editable}>
                      Use {cls.suggested_category.replace('_', ' ')}
                    </Button>
                  ) : null}
                  {cls?.override_category ? <span className="badge fs-corrected">Set by a person</span> : null}
                  {cls ? (
                    <details className="cls-why small">
                      <summary>Why?</summary>
                      <ul className="compact-list">
                        {cls.detected_category ? (
                          <li>
                            Read as {cls.detected_category.replace('_', ' ')}, {formatConfidence(cls.confidence)} sure
                          </li>
                        ) : null}
                        {cls.perspective ? <li>Your company is the {cls.perspective}</li> : null}
                        {cls.evidence.map((ev, i) => (
                          <li key={i}>{ev}</li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </div>
                {cls?.reason ? <div className="small attn-text">{cls.reason}</div> : null}
              </section>

              {cls?.category ? (
                <BookingPanel
                  docId={doc.id}
                  version={doc.version}
                  companyId={doc.company_id}
                  editable={editable}
                  decided={DECIDED.has(doc.status) || doc.status === 'exported'}
                  said={issues.map((i) => i.message)}
                  flush={flush}
                  currentVersion={() => docRef.current?.version ?? doc.version}
                  onChanged={() => void load()}
                />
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
                <select
                  className="input"
                  aria-label="Fields to show"
                  value={fieldShow}
                  onChange={(e) => setFieldShow(e.target.value as FieldShow)}
                >
                  {FIELD_SHOWS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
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
                        look={attentionSet.has(path)}
                        onPick={applyCandidate}
                      />
                    ))}
                  </section>
                );
              })}

              {allFields || fieldQ ? null : (
                <button type="button" className="link small more-fields" onClick={() => setFieldShow('all')}>
                  Show every field, also the empty ones
                </button>
              )}

              <section className="panel" aria-labelledby="items-h">
                <div className="row between">
                  <h2 id="items-h">Line items ({activeLines.length})</h2>
                  {editable ? (
                    <Button small variant="secondary" onClick={addLine} title="Add a line the reader missed">
                      <Icon name="plus" size={14} /> Add line
                    </Button>
                  ) : null}
                </div>
                {activeLines.length > SHORT_LIST || isLineFiltered(lineFilter) || lineFilter.sort !== 'invoice' ? (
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
                      <select
                        className="input"
                        aria-label="Order of the lines"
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
                          Clear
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
                          const cell = focused?.startsWith(`items.${i}.`) ? getField(inv, focused) : null;
                          return (
                            <Fragment key={i}>
                            <tr className={rowIssues.length ? `sev-${worstSeverity(rowIssues)}` : undefined}>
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
                                      f && f.status !== 'ok' ? STATUS_LABEL[f.status] : '',
                                      f ? howRead(f) : '',
                                      f ? foundAs(f) : '',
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
                            {fill && fillLine === i ? (
                              <tr className="line-more">
                                <td />
                                <td colSpan={ITEM_COLUMNS.length + 1}>
                                  <div className="row gap wrap small">
                                    <span>
                                      Put {fill.column} <strong>{fill.text}</strong> on
                                    </span>
                                    {fill.same.length && fill.same.length < fill.empty.length ? (
                                      <Button small onClick={() => fillLines(fill.same, fill.text)}>
                                        {fill.same.length === 1 ? 'the other line' : `the ${fill.same.length} other lines`} of this item
                                      </Button>
                                    ) : null}
                                    <Button small onClick={() => fillLines(fill.empty, fill.text)}>
                                      {fill.empty.length === 1 ? 'the line' : `all ${fill.empty.length} lines`} without one
                                    </Button>
                                  </div>
                                </td>
                              </tr>
                            ) : null}
                            {cell && hasMore(cell) ? (
                              <tr className="line-more">
                                <td />
                                <td colSpan={ITEM_COLUMNS.length + 1}>
                                  <FieldDetail path={focused!} field={cell} editable={editable} onPick={applyCandidate} />
                                </td>
                              </tr>
                            ) : null}
                            </Fragment>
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

              <details className="read-info small muted">
                <summary>How this invoice was read</summary>
                Score {doc.score ?? '—'} ({doc.route ?? '—'}) · Text from {inv.text_source}
                {inv.ocr_mean_confidence != null ? ` (OCR ${formatConfidence(inv.ocr_mean_confidence)})` : ''} · Version {doc.version}
                {doc.reviewed_at ? ` · Reviewed ${formatDateTime(doc.reviewed_at)}` : ''}
              </details>
            </>
          )}
        </div>
      </div>

      {dialog === 'reject' || dialog === 'exclude' || dialog === 'duplicate' ? (
        <SetAsideDialog
          first={dialog}
          dupes={dupes}
          busy={!!acting}
          error={actionError}
          onClose={() => setDialog(null)}
          onSubmit={(choice, detail) =>
            void (choice === 'duplicate'
              ? decide('mark-duplicate', { duplicate_of: detail })
              : decide(choice, detail ? { reason: detail } : {}))
          }
        />
      ) : null}
      {dialog === 'delete' ? (
        <PromptDialog title="Delete this invoice" label="Reason (kept in the audit log)" confirmLabel="Delete permanently"
          danger requireText onClose={() => setDialog(null)} onSubmit={removeDocument}>
          <p className="small">
            This removes the invoice, everything read from it and its page images from this server. The original
            file is removed too unless another invoice uses it. Backups made earlier still contain it until they are
            pruned, and files already imported into Tally are not affected. This cannot be undone.
          </p>
        </PromptDialog>
      ) : null}
      {dialog === 'retry' ? (
        <PromptDialog title="Read it again" label="Password of the PDF (only if it asks for one)" password
          confirmLabel="Read again" onClose={() => setDialog(null)}
          onSubmit={(t) => decide('retry', t ? { password: t } : {})} />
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
    ['D  E  R', 'Set aside: a duplicate, not an invoice, reject'],
    ['J  or  Ctrl+→', 'Next invoice'],
    ['K  or  Ctrl+←', 'Previous invoice'],
    ['Ctrl+S', 'Save now (edits also save automatically)'],
    ['Tab / Shift+Tab', 'Next / previous field'],
    ['Enter', 'Accept the value and move on (confirms a doubtful one)'],
    ['Ctrl+Enter', 'Accept in a multi-line field'],
    ['Esc', 'Leave the field (then letter shortcuts work)'],
    ['F', 'Go to the first thing to check'],
    ['N  /  Shift+N', 'Next / previous value that needs a look'],
    ['[  ]  or  PgUp PgDn', 'Previous / next page'],
    ['+  −  0', 'Zoom in / out / fit'],
    ['B', 'Mark everything read on the page'],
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
