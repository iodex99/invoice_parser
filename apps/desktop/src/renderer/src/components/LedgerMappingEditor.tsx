/**
 * Tally ledger names for one company, as a form. The JSON text stays the single source of truth (the "Edit as JSON"
 * view shows exactly what is saved); the form reads it and writes it back on every change.
 *
 * Each group of names folds away behind a one-line summary ("4 of 5 set"), so a new company does not open on a wall
 * of empty boxes. ``part`` shows the ledger names or the options only, for the company form's steps.
 */
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { sectionCount, voucherTypeCount, type SectionCount } from '../lib/companySteps';
import { countOf, formatPairs, LEDGER_SECTIONS, PAIR_LISTS, parsePairs, previewName, VOUCHER_TYPES } from '../lib/ledger';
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

function Text({
  label,
  value,
  onChange,
  preview,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  preview?: string;
  placeholder?: string;
}): ReactNode {
  const id = useId();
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
        onChange={(e) => onChange(e.target.value)}
      />
      <span className="lm-preview small muted" aria-label={preview ? `At 18%: ${preview}` : undefined}>
        {preview ? `18% → ${preview}` : ''}
      </span>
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
  children,
}: {
  title: string;
  count?: SectionCount;
  summary?: string;
  hint?: string;
  open?: boolean;
  children: ReactNode;
}): ReactNode {
  const all = count ? count.set === count.total : true;
  const chip = count
    ? all
      ? 'All set'
      : count.set
        ? `${count.set} of ${count.total} set`
        : 'Standard names'
    : summary;
  return (
    <details className="lm-fold" open={open}>
      <summary>
        <span className="lm-fold-title">{title}</span>
        {chip ? <span className={`lm-chip${count && all ? ' lm-chip-ok' : ''}`}>{chip}</span> : null}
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
  part = 'all',
}: {
  text: string;
  onText: (t: string) => void;
  /** Called with false while some part of the form cannot be saved. */
  onValidity: (ok: boolean) => void;
  /** ledgers: names and voucher types; options: switches and name lists; all: both. */
  part?: 'all' | 'ledgers' | 'options';
}): ReactNode {
  const [mode, setMode] = useState<'form' | 'json'>('form');
  const [pairErrors, setPairErrors] = useState<Record<string, string | null>>({});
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
  const showLedgers = part !== 'options';
  const showOptions = part !== 'ledgers';
  const listCount = PAIR_LISTS.reduce((n, p) => n + countOf(m[p.key]), 0);
  const listError = Object.values(pairErrors).some(Boolean);

  return (
    <div className={part === 'all' ? 'ledger-map' : 'ledger-map ledger-map-part'}>
      <div className="row between">
        <div>
          {part === 'all' ? <div className="label">Tally ledger names</div> : null}
          <div className="hint">
            {showLedgers
              ? 'Exactly as they exist in the client’s TallyPrime company. A name left empty uses the standard name shown in grey. Open a group to see or change its names.'
              : 'How invoices are written for Tally. The defaults suit most companies.'}
          </div>
        </div>
        {showLedgers ? (
          <Button
            small
            variant="ghost"
            onClick={() => {
              setPairErrors({});
              setMode(mode === 'form' ? 'json' : 'form');
            }}
            disabled={mode === 'json' && !parsed.ok}
            title={mode === 'json' && !parsed.ok ? 'Fix the JSON first' : undefined}
          >
            {mode === 'form' ? 'Edit as JSON (advanced)' : 'Back to the form'}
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
          {showLedgers
            ? LEDGER_SECTIONS.map((s) => (
                <Fold key={s.title} title={s.title} count={sectionCount(s, m)} hint={s.hint}>
                  {s.fields.map((f) => {
                    const v = str(m[f.key]);
                    return (
                      <Text
                        key={f.key}
                        label={f.label}
                        value={v}
                        placeholder={f.placeholder ?? (f.optional ? 'Same as in-state' : 'Standard name')}
                        preview={f.rated && v ? previewName(v, 18) : undefined}
                        onChange={(x) => update(f.key, x.trim() ? x : f.optional ? null : undefined)}
                      />
                    );
                  })}
                </Fold>
              ))
            : null}
          {showLedgers ? (
            <Fold title="Voucher types" count={voucherTypeCount(m)} hint="Voucher type names in Tally, if the company uses its own.">
              {VOUCHER_TYPES.map((t) => (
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
          ) : null}
          {showOptions ? (
            <fieldset className="lm-section">
              <legend>How invoices are written</legend>
              <label className="check">
                <input type="checkbox" checked={m.use_inventory === true} onChange={(e) => update('use_inventory', e.target.checked)} />{' '}
                <span>
                  <strong>Inventory mode</strong>
                  <span className="hint block">Export line items as stock items (quantity, rate, unit, godown).</span>
                </span>
              </label>
              <label className="check">
                <input type="checkbox" checked={m.bill_by_bill !== false} onChange={(e) => update('bill_by_bill', e.target.checked)} />{' '}
                <span>
                  <strong>Bill-by-bill references</strong>
                  <span className="hint block">A New Ref on the party ledger, named after the invoice number.</span>
                </span>
              </label>
              <label className="check">
                <input type="checkbox" checked={m.deduct_tds === true} onChange={(e) => update('deduct_tds', e.target.checked)} />{' '}
                <span>
                  <strong>Deduct TDS on purchase bills</strong>
                  <span className="hint block">
                    {countOf(m.tds_natures)
                      ? `${countOf(m.tds_natures)} nature(s) of payment and ${countOf(m.tds_parties)} party(ies) from the Tally masters. Leave off if the firm books TDS at payment.`
                      : 'Needs the TDS set-up from the Tally masters (read them in the first step).'}
                  </span>
                </span>
              </label>
              <Text
                label="Narration"
                value={str(m.narration_template)}
                onChange={(x) => update('narration_template', x.trim() ? x : undefined)}
                placeholder="{doc_label} {number} dated {date}"
              />
            </fieldset>
          ) : null}
          {showOptions ? (
            <Fold
              title="Advanced: name lists"
              summary={listError ? 'Has an error' : listCount ? `${listCount} entr${listCount === 1 ? 'y' : 'ies'}` : 'Empty'}
              hint="For names that differ between the invoice and Tally. Filled from the Tally masters where it can be."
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
            </Fold>
          ) : null}
        </>
      )}
    </div>
  );
}
