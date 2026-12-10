import type { Company, LearnedRule, TallyMastersSuggestion, VoucherCategory } from '@invoice-parser/shared-types';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { ApiError, errorMessage, get, patch, post, unwrap } from '../api';
import { LedgerMappingEditor, parseLedgerJson } from '../components/LedgerMappingEditor';
import { Button, Empty, ErrorBox, Loading, Notice, PageHeader, SelectField, TextField } from '../components/ui';
import { useLoad } from '../hooks';
import { formatCount, formatDateTime } from '../lib/format';
import { mergeMapping, sourceLine } from '../lib/tally';
import { useSession } from '../state/session';

function lines(s: string): string[] {
  return s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

interface Draft {
  name: string;
  gstins: string;
  aliases: string;
  pans: string;
  state_code: string;
  ledger: string;
  received: VoucherCategory;
  archived: boolean;
}

/** Add new lines (GSTINs, PANs) to what is already typed, without repeats. */
function mergeLines(current: string, add: string[]): string {
  const have = lines(current);
  return [...have, ...add.filter((x) => !have.includes(x))].join('\n');
}

function tallySummary(c: Record<string, number>): string {
  const parts = [
    ...((c.files ?? 1) > 1 ? [`${formatCount(c.files ?? 0)} files`] : []),
    `${formatCount(c.gst_registrations ?? 0)} GST registration(s)`,
    `${formatCount(c.ledgers ?? 0)} ledgers (${formatCount(c.parties_linked ?? 0)} parties linked by GSTIN)`,
    `${formatCount(c.stock_items ?? 0)} stock items (${formatCount(c.stock_item_rates ?? 0)} with a GST rate)`,
    `${formatCount(c.voucher_types ?? 0)} voucher types`,
  ];
  return parts.join(', ');
}

function toDraft(c: Company | null): Draft {
  return {
    name: c?.name ?? '',
    gstins: (c?.gstins ?? []).join('\n'),
    aliases: (c?.aliases ?? []).join('\n'),
    pans: (c?.pans ?? []).join('\n'),
    state_code: c?.state_code ?? '',
    ledger: c ? JSON.stringify(c.ledger_mapping, null, 2) : '{}',
    received: c?.settings.received_credit_note_as ?? 'debit_note',
    archived: c?.archived ?? false,
  };
}

function CompanyEditor({
  company,
  onSaved,
  onCancel,
}: {
  company: Company | null;
  onSaved: (c: Company) => void;
  onCancel: () => void;
}): ReactNode {
  const { can, readOnly } = useSession();
  const [d, setD] = useState<Draft>(() => toDraft(company));
  const [version, setVersion] = useState(company?.version ?? 0);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const ledger = useMemo(() => parseLedgerJson(d.ledger), [d.ledger]);
  const [ledgerFormOk, setLedgerFormOk] = useState(true);
  const [tally, setTally] = useState<TallyMastersSuggestion | null>(null);
  const [reading, setReading] = useState(false);
  const [fills, setFills] = useState(0); // remounts the ledger form so it shows names filled from Tally
  const editable = can('manage_companies') && !readOnly;
  const set = <K extends keyof Draft>(k: K, v: Draft[K]): void => setD((x) => ({ ...x, [k]: v }));

  const save = async (): Promise<void> => {
    if (!ledger.ok || !ledgerFormOk) {
      setError(ledger.ok ? 'Fix the highlighted ledger names first.' : ledger.error);
      return;
    }
    if (d.state_code && !/^\d{2}$/.test(d.state_code)) {
      setError('State code is two digits, e.g. 27 for Maharashtra.');
      return;
    }
    setBusy(true);
    setError(null);
    const body = {
      name: d.name.trim(),
      gstins: lines(d.gstins),
      aliases: lines(d.aliases),
      pans: lines(d.pans),
      state_code: d.state_code || null,
      ledger_mapping: ledger.value,
      settings: { received_credit_note_as: d.received },
      ...(tally ? { tally_import_id: tally.import_id } : {}),
    };
    try {
      const saved = company
        ? await patch<Company>(`/api/companies/${company.id}`, { ...body, version, archived: d.archived })
        : await post<Company>('/api/companies', body);
      onSaved(saved);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'stale') setStale(true);
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const readTally = async (): Promise<void> => {
    if (!ledger.ok) {
      setError(`Fix the ledger settings first: ${ledger.error}`);
      return;
    }
    setReading(true);
    setError(null);
    try {
      const r = unwrap(await window.ip.chooseTallyMasters());
      if (r.cancelled) return;
      const s = r.suggestion;
      setD((x) => ({
        ...x,
        gstins: mergeLines(x.gstins, s.gstins),
        pans: mergeLines(x.pans, s.pans),
        state_code: x.state_code || s.state_code || '',
        ledger: JSON.stringify(mergeMapping(ledger.value, s.ledger_mapping), null, 2),
      }));
      setTally(s);
      setFills((n) => n + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setReading(false);
    }
  };

  const reload = async (): Promise<void> => {
    if (!company) return;
    try {
      const fresh = await get<Company>(`/api/companies/${company.id}`);
      setD(toDraft(fresh));
      setVersion(fresh.version);
      setStale(false);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <section className="card" aria-label={company ? `Edit ${company.name}` : 'New company'}>
      <h2>{company ? `Edit ${company.name}` : 'New company'}</h2>
      {stale ? (
        <Notice kind="warning">
          Someone else changed this company. <Button small onClick={() => void reload()}>Reload latest</Button> (your
          unsaved changes here will be replaced).
        </Notice>
      ) : null}
      {editable ? (
        <div className="tally-fill">
          <div>
            <strong>{company ? 'Update from TallyPrime' : 'Fill from TallyPrime'}</strong>
            <p className="small muted">
              In TallyPrime: Export → Masters, Type of Master <strong>All Masters</strong>, format JSON. All Masters
              holds everything the other choices (All Accounting, Inventory, Statutory, Payroll Masters) hold, plus
              the company's GST registration, so one file is enough; parts can still be chosen together. The file is
              read on this server and fills the GSTIN, state, PAN and ledger names below; you can change anything
              before saving. Stock items' GST rates are kept to check invoice lines.
            </p>
          </div>
          <Button busy={reading} onClick={() => void readTally()}>
            Choose masters files…
          </Button>
        </div>
      ) : null}
      {tally ? (
        <Notice kind="success">
          Read from Tally: {tallySummary(tally.counts)}. Check the details below, then{' '}
          {company ? 'save' : 'create the company'}.
          {tally.sources.length ? (
            <ul className="compact-list small">
              {tally.sources.map((src, i) => (
                <li key={i}>
                  {tally.sources.length > 1 ? `File ${i + 1}: ` : ''}
                  {sourceLine(src)}
                </li>
              ))}
            </ul>
          ) : null}
          {tally.notes.length ? (
            <ul className="compact-list small">
              {tally.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          ) : null}
        </Notice>
      ) : company?.tally_masters ? (
        <p className="small muted">
          TallyPrime masters read on {formatDateTime(company.tally_masters.imported_at)} (
          {formatCount(company.tally_masters.counts.ledgers ?? 0)} ledgers). Exports are checked against them.
        </p>
      ) : null}
      <fieldset disabled={!editable} className="stack">
        <TextField label="Name" value={d.name} onChange={(v) => set('name', v)} required maxLength={256} />
        <div className="grid-3">
          <TextAreaField label="GSTINs (one per line)" value={d.gstins} onChange={(v) => set('gstins', v.toUpperCase())} rows={3} />
          <TextAreaField label="PANs (one per line)" value={d.pans} onChange={(v) => set('pans', v.toUpperCase())} rows={3} />
          <TextAreaField label="Other names / aliases" value={d.aliases} onChange={(v) => set('aliases', v)} rows={3} />
        </div>
        <div className="grid-3">
          <TextField label="State code" value={d.state_code} onChange={(v) => set('state_code', v.replace(/\D/g, '').slice(0, 2))}
            hint="Two digits. Taken from the first GSTIN if left empty." />
          <SelectField<VoucherCategory>
            label="A credit note received from a supplier is booked as"
            value={d.received}
            onChange={(v) => set('received', v)}
            options={[
              { value: 'debit_note', label: 'Debit note (default)' },
              { value: 'credit_note', label: 'Credit note' },
              { value: 'purchase', label: 'Purchase' },
              { value: 'sales', label: 'Sales' },
            ]}
          />
          {company ? (
            <div className="form-row">
              <span className="label">Status</span>
              <label className="check">
                <input type="checkbox" checked={d.archived} onChange={(e) => set('archived', e.target.checked)} /> Archived
              </label>
            </div>
          ) : null}
        </div>
        <LedgerMappingEditor
          key={`${version}-${fills}`}
          text={d.ledger}
          onText={(t) => set('ledger', t)}
          onValidity={setLedgerFormOk}
        />
      </fieldset>
      <ErrorBox message={error} />
      <div className="row gap">
        {editable ? (
          <Button variant="primary" busy={busy} disabled={!d.name.trim() || !ledger.ok || !ledgerFormOk} onClick={() => void save()}>
            {company ? 'Save changes' : 'Create company'}
          </Button>
        ) : null}
        <Button onClick={onCancel}>{editable ? 'Cancel' : 'Close'}</Button>
      </div>
    </section>
  );
}

function TextAreaField({
  label,
  value,
  onChange,
  rows,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  rows: number;
}): ReactNode {
  const id = useId();
  return (
    <div className="form-row">
      <label htmlFor={id} className="label">
        {label}
      </label>
      <textarea id={id} className="input mono" rows={rows} value={value} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

const RULE_FIELD: Record<string, string> = {
  'supplier.legal_name': 'Supplier name',
  'supplier.trade_name': 'Supplier trade name',
  'supplier.state': 'Supplier state',
  'supplier.pincode': 'Supplier PIN',
  'buyer.legal_name': 'Buyer name',
  'buyer.trade_name': 'Buyer trade name',
  'buyer.state': 'Buyer state',
  'buyer.pincode': 'Buyer PIN',
  'items.hsn_sac': 'Item HSN/SAC',
  'items.uom': 'Item unit',
};

/** Corrections remembered per supplier GSTIN; applied only when a new invoice has the same original reading. */
function LearnedRules({ company }: { company: Company }): ReactNode {
  const { can, readOnly, notify } = useSession();
  const rules = useLoad(() => get<LearnedRule[]>(`/api/companies/${company.id}/rules`), [company.id]);
  const [error, setError] = useState<string | null>(null);
  const switchOff = async (r: LearnedRule): Promise<void> => {
    setError(null);
    try {
      await post(`/api/rules/${r.id}/deactivate`);
      notify('Rule switched off.', 'success');
      await rules.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <section className="card">
      <h2>Learned corrections</h2>
      <p className="small muted">
        When a reviewer corrects a supplier or buyer detail, or an item’s HSN/SAC or unit, and approves the invoice,
        the correction is remembered for that supplier. It is applied to later invoices only when they read exactly
        the same as before, and those values are marked “learned” in review.
      </p>
      <ErrorBox message={rules.error ?? error} onRetry={() => void rules.reload()} />
      {rules.data && rules.data.length === 0 ? <Empty>No learned corrections yet.</Empty> : null}
      {rules.data && rules.data.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              <th>Supplier GSTIN</th>
              <th>Field</th>
              <th>Document reads</th>
              <th>Corrected to</th>
              <th className="right">Confirmed</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rules.data.map((r) => (
              <tr key={r.id}>
                <td className="mono">{r.supplier_gstin}</td>
                <td>{RULE_FIELD[r.field] ?? r.field}</td>
                <td>{r.original || '—'}</td>
                <td>{r.value}</td>
                <td className="right num">{r.confirmations}</td>
                <td className="right">
                  {can('approve') && !readOnly ? (
                    <Button small onClick={() => void switchOff(r)}>
                      Switch off
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}

export function CompaniesScreen(): ReactNode {
  const { can, readOnly, reloadCompanies, setCompanyId, notify } = useSession();
  const [showArchived, setShowArchived] = useState(false);
  const list = useLoad(() => get<Company[]>('/api/companies', { include_archived: showArchived }), [showArchived]);
  const [editing, setEditing] = useState<Company | 'new' | null>(null);

  return (
    <div>
      <PageHeader
        title="Companies"
        sub="Client companies whose invoices are processed. Each has its own GSTINs and Tally ledger names."
        actions={
          <>
            <label className="check">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived
            </label>
            {can('manage_companies') && !readOnly ? (
              <Button variant="primary" onClick={() => setEditing('new')}>
                New company
              </Button>
            ) : null}
          </>
        }
      />
      {editing ? (
        <CompanyEditor
          key={editing === 'new' ? 'new' : `${editing.id}:${editing.version}`}
          company={editing === 'new' ? null : editing}
          onCancel={() => setEditing(null)}
          onSaved={(c) => {
            notify(`Saved ${c.name}.`, 'success');
            setEditing(null);
            void list.reload();
            void reloadCompanies();
            if (editing === 'new') setCompanyId(c.id);
          }}
        />
      ) : null}
      {editing && editing !== 'new' ? <LearnedRules company={editing} /> : null}
      <ErrorBox message={list.error} onRetry={() => void list.reload()} />
      {list.loading && !list.data ? <Loading /> : null}
      {list.data && list.data.length === 0 ? <Empty>No companies yet.</Empty> : null}
      {list.data && list.data.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>GSTINs</th>
              <th>PANs</th>
              <th>State</th>
              <th>Credit note received as</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((c) => (
              <tr key={c.id} className={c.archived ? 'row-muted' : undefined}>
                <td>
                  {c.name}
                  {c.archived ? <span className="badge">Archived</span> : null}
                  {c.aliases.length ? <div className="muted small">{c.aliases.join(', ')}</div> : null}
                </td>
                <td className="mono">{c.gstins.join(', ') || '—'}</td>
                <td className="mono">{c.pans.join(', ') || '—'}</td>
                <td>{c.state_code ?? '—'}</td>
                <td className="cap">{c.settings.received_credit_note_as.replace('_', ' ')}</td>
                <td className="right">
                  <Button small onClick={() => setEditing(c)}>
                    {can('manage_companies') && !readOnly ? 'Edit' : 'View'}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
