/**
 * Tally ledger names for one company, as a form. The JSON text stays the single source of truth (the "Edit as JSON"
 * view shows exactly what is saved); the form reads it and writes it back on every change.
 *
 * Each group of names folds away behind a one-line summary ("4 of 5 set"), so a new company does not open on a wall
 * of empty boxes; the few settings fold the same way.
 */
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { optionsSummary, sectionCount, voucherTypeCount, type SectionCount } from '../lib/companySteps';
import { countOf, formatPairs, LEDGER_SECTIONS, PAIR_LISTS, parsePairs, previewName, VOUCHER_TYPES } from '../lib/ledger';
import { ledgerNameKnown } from '../lib/masters';
import {
  DEFAULT_LEDGER_FILTER,
  isLedgerFiltered,
  LEDGER_ORDERS,
  LEDGER_SHOWS,
  ledgerFieldShown,
  orderLedgerFields,
  type LedgerFilter,
  type LedgerOrder,
  type LedgerShow,
} from '../lib/ledgerFilter';
import { Button } from './ui';

type Obj = Record<string, unknown>;

/** Parse the JSON view; returns the object or a readable error. */
export function parseLedgerJson(text: string): { ok: true; value: Obj } | { ok: false; error: string } {
  if (!text.trim()) return { ok: true, value: {} };
  try {
    const v: unknown = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'The mapping must be a JSON object { … }.' };
    return { ok: true, value: v as Obj };
  } catch (e) {
    return { ok: false, error: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A typed ledger name the client's Tally does not have (as far as the app knows), and what can be done about it. */
interface Unknown {
  pattern: boolean;
  onAdd?: () => string | null;
}

function Text({
  label,
  value,
  onChange,
  preview,
  placeholder,
  list,
  unknown,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  preview?: string;
  placeholder?: string;
  /** The id of a list of known ledger names to pick from. */
  list?: string;
  unknown?: Unknown;
}): ReactNode {
  const id = useId();
  const [addError, setAddError] = useState<string | null>(null);
  return (
    <div className="lm-row">
      <label htmlFor={id} className="lm-label">
        {label}
      </label>
      <input
        id={id}
        className="input"
        value={value}
        maxLength={200}
        placeholder={placeholder}
        spellCheck={false}
        list={list}
        aria-describedby={unknown ? `${id}-unknown` : undefined}
        onChange={(e) => {
          setAddError(null);
          onChange(e.target.value);
        }}
      />
      <span className="lm-preview small muted" aria-label={preview ? `At 18%: ${preview}` : undefined}>
        {preview ? `18% → ${preview}` : ''}
      </span>
      {unknown ? (
        <div id={`${id}-unknown`} className="lm-unknown small">
          {unknown.pattern ? (
            'No ledger in the client’s Tally fits this at any rate. Pick one from the list as you type.'
          ) : (
            <>
              Not in the client’s Tally. Pick one from the list as you type
              {unknown.onAdd ? (
                <>
                  , or{' '}
                  <button type="button" className="link" onClick={() => setAddError(unknown.onAdd?.() ?? null)}>
                    note it as created in Tally since
                  </button>
                </>
              ) : null}
              .{addError ? <span className="hint-error"> {addError}</span> : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function Pairs({
  label,
  hint,
  example,
  value,
  upperKeys,
  onChange,
  onError,
}: {
  label: string;
  hint: string;
  example: string;
  value: unknown;
  upperKeys?: boolean;
  onChange: (v: Record<string, string>) => void;
  onError: (e: string | null) => void;
}): ReactNode {
  const id = useId();
  // local text, so half-typed lines are kept while the user types
  const [text, setText] = useState(() => formatPairs(value));
  const parsed = useMemo(() => parsePairs(text, upperKeys), [text, upperKeys]);
  const error = parsed.ok ? null : parsed.error;
  useEffect(() => onError(error), [error]);
  return (
    <div className="form-row">
      <label htmlFor={id} className="label">
        {label}
      </label>
      <textarea
        id={id}
        className={`input mono${error ? ' input-invalid' : ''}`}
        rows={Math.min(8, Math.max(2, text.split('\n').length + 1))}
        spellCheck={false}
        placeholder={example}
        value={text}
        aria-invalid={!!error}
        aria-describedby={`${id}-hint`}
        onChange={(e) => {
          setText(e.target.value);
          const p = parsePairs(e.target.value, upperKeys);
          if (p.ok) onChange(p.value);
        }}
      />
      <div id={`${id}-hint`} className={error ? 'hint hint-error' : 'hint'} role={error ? 'alert' : undefined}>
        {error ?? `${hint} One per line, e.g. ${example}`}
      </div>
    </div>
  );
}

/** A group of settings that folds away behind its title and a one-line summary. */
function Fold({
  title,
  count,
  summary,
  hint,
  open,
  unknown = 0,
  children,
}: {
  title: string;
  count?: SectionCount;
  summary?: string;
  hint?: string;
  open?: boolean;
  /** Names in this group the client's Tally does not have. */
  unknown?: number;
  children: ReactNode;
}): ReactNode {
  const all = count ? count.set === count.total : true;
  const chip = count
    ? all
      ? 'All filled in'
      : count.set
        ? `${count.set} of ${count.total} filled in`
        : 'Standard names'
    : summary;
  return (
    <details className="lm-fold" open={open}>
      <summary>
        <span className="lm-fold-title">{title}</span>
        {unknown ? (
          <span className="lm-chip lm-chip-warn">{unknown} not in the client’s Tally</span>
        ) : chip ? (
          <span className={`lm-chip${count && all ? ' lm-chip-ok' : ''}`}>{chip}</span>
        ) : null}
      </summary>
      <div className="lm-fold-body">
        {hint ? <div className="hint">{hint}</div> : null}
        {children}
      </div>
    </details>
  );
}

export function LedgerMappingEditor({
  text,
  onText,
  onValidity,
  ledgerNames,
  onAddLedger,
}: {
  text: string;
  onText: (t: string) => void;
  /** Called with false while some part of the form cannot be saved. */
  onValidity: (ok: boolean) => void;
  /** The client's ledgers (Tally file and added by hand), when its file was read: offered while typing, and checked. */
  ledgerNames?: string[];
  /** Notes a typed name as a ledger created in Tally after the file was read; returns an error, or null. */
  onAddLedger?: (name: string) => string | null;
}): ReactNode {
  const listId = useId();
  /** What to say under a ledger name box whose name the client's Tally does not have. */
  const unknownOf = (key: string, v: string): Unknown | undefined => {
    if (!ledgerNames || key === 'godown' || !v.trim() || ledgerNameKnown(v, ledgerNames)) return undefined;
    const pattern = /\{(rate|half)\}/.test(v);
    return { pattern, onAdd: pattern || !onAddLedger ? undefined : () => onAddLedger(v) };
  };
  const [mode, setMode] = useState<'form' | 'json'>('form');
  const [pairErrors, setPairErrors] = useState<Record<string, string | null>>({});
  const [lf, setLf] = useState<LedgerFilter>(DEFAULT_LEDGER_FILTER);
  const setL = (part: Partial<LedgerFilter>): void => setLf((x) => ({ ...x, ...part }));
  const filtering = isLedgerFiltered(lf);
  const parsed = useMemo(() => parseLedgerJson(text), [text]);
  const jsonId = useId();
  const valid = parsed.ok && (mode === 'json' || Object.values(pairErrors).every((e) => !e));
  useEffect(() => onValidity(valid), [valid]);

  const m: Obj = parsed.ok ? parsed.value : {};
  /** Set one setting; ``undefined`` removes it so the server's standard value applies. */
  const update = (key: string, v: unknown): void => {
    const next: Obj = { ...m, [key]: v };
    if (v === undefined) delete next[key];
    onText(JSON.stringify(next, null, 2));
  };
  const vt = (m.voucher_type_names && typeof m.voucher_type_names === 'object' ? m.voucher_type_names : {}) as Obj;
  const listCount = PAIR_LISTS.reduce((n, p) => n + countOf(m[p.key]), 0);
  const anyShown =
    LEDGER_SECTIONS.some((s) => s.fields.some((f) => ledgerFieldShown(f.label, str(m[f.key]), f.placeholder ?? '', s.title, lf))) ||
    VOUCHER_TYPES.some((t) => ledgerFieldShown(t.label, str(vt[t.key]), t.label, 'Voucher types', lf));
  const listError = Object.values(pairErrors).some(Boolean);

  return (
    <div className="ledger-map ledger-map-part">
      {ledgerNames ? (
        <datalist id={listId}>
          {ledgerNames.map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
      ) : null}
      <div className="row between">
        <div className="hint">
          Type names exactly as in the client’s TallyPrime. An empty box uses the standard name shown in grey.
        </div>
        {mode === 'json' || !parsed.ok ? (
          <Button
            small
            onClick={() => {
              setPairErrors({});
              setMode('form');
            }}
            disabled={!parsed.ok}
            title={parsed.ok ? undefined : 'Fix the text first'}
          >
            Back to the form
          </Button>
        ) : null}
      </div>

      {mode === 'json' || !parsed.ok ? (
        <div className="form-row">
          <label htmlFor={jsonId} className="sr-only">
            Ledger mapping as JSON
          </label>
          <textarea
            id={jsonId}
            className={`input mono${parsed.ok ? '' : ' input-invalid'}`}
            rows={16}
            spellCheck={false}
            value={text}
            aria-invalid={!parsed.ok}
            aria-describedby={`${jsonId}-hint`}
            onChange={(e) => onText(e.target.value)}
          />
          <div id={`${jsonId}-hint`} className={parsed.ok ? 'hint' : 'hint hint-error'} role={parsed.ok ? undefined : 'alert'}>
            {parsed.ok
              ? '{rate} = full GST rate, {half} = CGST/SGST rate. Unknown keys are refused by the server.'
              : parsed.error}
          </div>
        </div>
      ) : (
        <>
          <div className="row gap wrap review-filters">
            <input
              className="input field-find"
              type="search"
              placeholder="Find a name, e.g. freight or IGST"
              aria-label="Find a ledger name"
              value={lf.q}
              maxLength={80}
              onChange={(e) => setL({ q: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setL({ q: '' });
              }}
            />
            <label className="sort small">
              <span className="muted">Show</span>
              <select className="input" value={lf.show} onChange={(e) => setL({ show: e.target.value as LedgerShow })}>
                {LEDGER_SHOWS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="sort small">
              <span className="muted">Order</span>
              <select className="input" value={lf.order} onChange={(e) => setL({ order: e.target.value as LedgerOrder })}>
                {LEDGER_ORDERS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            {filtering ? (
              <span className="small muted" role="status">
                Settings and name lists are hidden while filtering ·{' '}
                <button type="button" className="link" onClick={() => setLf({ ...DEFAULT_LEDGER_FILTER, order: lf.order })}>
                  Clear filters
                </button>
              </span>
            ) : null}
          </div>
          {filtering && !anyShown ? <p className="small muted">No name matches these filters.</p> : null}
          {LEDGER_SECTIONS.map((s) => {
            const fields = orderLedgerFields(s.fields, lf.order).filter((f) =>
              ledgerFieldShown(f.label, str(m[f.key]), f.placeholder ?? '', s.title, lf),
            );
            if (!fields.length) return null;
            return (
                // opened while filtering, so the boxes found are in view
                <Fold
                  key={`${s.title}${filtering ? '-found' : ''}`}
                  title={s.title}
                  count={sectionCount(s, m)}
                  hint={s.hint}
                  open={filtering || undefined}
                  unknown={s.fields.filter((f) => unknownOf(f.key, str(m[f.key]))).length}
                >
                  {fields.map((f) => {
                    const v = str(m[f.key]);
                    return (
                      <Text
                        key={f.key}
                        label={f.label}
                        value={v}
                        placeholder={f.placeholder ?? (f.optional ? 'Same as in-state' : 'Standard name')}
                        preview={f.rated && v ? previewName(v, 18) : undefined}
                        list={ledgerNames && f.key !== 'godown' ? listId : undefined}
                        unknown={unknownOf(f.key, v)}
                        onChange={(x) => update(f.key, x.trim() ? x : f.optional ? null : undefined)}
                      />
                    );
                  })}
                </Fold>
            );
          })}
          {(() => {
            const types = orderLedgerFields(VOUCHER_TYPES, lf.order).filter((t) =>
              ledgerFieldShown(t.label, str(vt[t.key]), t.label, 'Voucher types', lf),
            );
            if (!types.length) return null;
            return (
          <Fold
            key={`vt${filtering ? '-found' : ''}`}
            title="Voucher types"
            count={voucherTypeCount(m)}
            hint="Voucher type names in Tally, if the company uses its own."
            open={filtering || undefined}
          >
              {types.map((t) => (
                <Text
                  key={t.key}
                  label={t.label}
                  value={str(vt[t.key])}
                  placeholder={t.label}
                  onChange={(x) => {
                    const next: Obj = { ...vt, [t.key]: x };
                    if (!x.trim()) delete next[t.key];
                    update('voucher_type_names', next);
                  }}
                />
              ))}
          </Fold>
            );
          })()}
          {filtering ? null : (
          <>
          <Fold title="Settings" summary={optionsSummary(m)} hint="The defaults suit most companies.">
            <div className="stack">
              <label className="check">
                <input type="checkbox" checked={m.use_inventory === true} onChange={(e) => update('use_inventory', e.target.checked)} />{' '}
                <span>
                  <strong>Stock items (inventory)</strong>
                  <span className="hint block">Write invoice lines as stock items with quantity and rate.</span>
                </span>
              </label>
              <label className="check">
                <input type="checkbox" checked={m.bill_by_bill !== false} onChange={(e) => update('bill_by_bill', e.target.checked)} />{' '}
                <span>
                  <strong>Bill-wise details</strong>
                  <span className="hint block">Each invoice becomes a bill on the party ledger, named by its number.</span>
                </span>
              </label>
              <label className="check">
                <input type="checkbox" checked={m.deduct_tds === true} onChange={(e) => update('deduct_tds', e.target.checked)} />{' '}
                <span>
                  <strong>Deduct TDS on purchase bills</strong>
                  <span className="hint block">
                    {countOf(m.tds_natures)
                      ? `Set up in the client’s Tally (${countOf(m.tds_natures)} nature(s) of payment). Leave off if TDS is booked at payment.`
                      : 'Needs the TDS set-up from the Tally files (step 2).'}
                  </span>
                </span>
              </label>
              <Text
                label="Narration"
                value={str(m.narration_template)}
                onChange={(x) => update('narration_template', x.trim() ? x : undefined)}
                placeholder="{doc_label} {number} dated {date}"
              />
            </div>
          </Fold>
          <Fold
              title="Advanced: name lists"
              summary={listError ? 'Has an error' : listCount ? `${listCount} entr${listCount === 1 ? 'y' : 'ies'}` : 'Rarely needed'}
              hint="Only for names that differ between the invoice and Tally. Mostly filled from the Tally file."
              open={listError}
            >
              {PAIR_LISTS.map((p) => (
                <Pairs
                  key={p.key}
                  label={`${p.label}${countOf(m[p.key]) ? ` (${countOf(m[p.key])})` : ''}`}
                  hint={p.hint}
                  example={p.example}
                  upperKeys={p.upperKeys}
                  value={m[p.key]}
                  onChange={(v) => update(p.key, v)}
                  onError={(e) => setPairErrors((x) => (x[p.key] === e ? x : { ...x, [p.key]: e }))}
                />
              ))}
              <button
                type="button"
                className="link small"
                onClick={() => {
                  setPairErrors({});
                  setMode('json');
                }}
              >
                Edit all names as text (JSON)
              </button>
          </Fold>
          </>
          )}
        </>
      )}
    </div>
  );
}
