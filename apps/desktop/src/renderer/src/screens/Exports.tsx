import type { ExportRecord } from '@invoice-parser/shared-types';
import { Fragment, useState, type FormEvent, type ReactNode } from 'react';
import { del, errorMessage, get, post, unwrap } from '../api';
import { DateField } from '../components/DateField';
import { Button, Empty, ErrorBox, Loading, Notice, PageHeader, PromptDialog } from '../components/ui';
import { useLoad } from '../hooks';
import { formatCount, formatDateTime, parseUserDate } from '../lib/format';
import { useSession } from '../state/session';

const MASTER_LABEL: Record<string, string> = {
  ledgers: 'Ledgers',
  stock_items: 'Stock items',
  units: 'Units',
  voucher_types: 'Voucher types',
};

function ExportDetail({ e }: { e: ExportRecord }): ReactNode {
  const s = e.summary;
  const missing = new Set(
    Object.entries(s.masters_missing ?? {}).flatMap(([k, names]) => names.map((n) => `${k}\u0000${n}`)),
  );
  const missingCount = missing.size;
  return (
    <div className="export-detail">
      {e.file_kind === 'xlsx' ? (
        <p className="small">
          One Excel file for TallyPrime: {formatCount(s.workbooks[0]?.vouchers ?? 0)} voucher(s) in{' '}
          {formatCount(s.workbooks[0]?.rows ?? 0)} row(s). In TallyPrime: Import → Transactions (Vouchers), choose the
          file, mapping template Default.
        </p>
      ) : s.workbooks.length ? (
        <>
          <h3>Workbooks in this package</h3>
          <ul className="compact-list small">
            {s.workbooks.map((w) => (
              <li key={w.name}>
                <span className="mono">{w.name}</span> — {formatCount(w.vouchers)} voucher(s), {formatCount(w.rows)} row(s)
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {Object.keys(s.masters ?? {}).length ? (
        <>
          <h3>Masters that must already exist in Tally</h3>
          {missingCount > 0 ? (
            <Notice kind="warning">
              {formatCount(missingCount)} of these are not in the TallyPrime masters read on{' '}
              {formatDateTime(s.masters_checked_at)} (marked below). Create them in the client’s TallyPrime company,
              or correct the company’s ledger settings and export again, before importing.
            </Notice>
          ) : s.masters_missing ? (
            <p className="small muted">
              All of them are in the TallyPrime masters read on {formatDateTime(s.masters_checked_at)}.
            </p>
          ) : (
            <p className="small muted">
              Create any missing ones in the client’s TallyPrime company before importing. Read the company’s Tally
              masters (Companies → Edit) to have this checked for you.
            </p>
          )}
          <div className="grid-3">
            {Object.entries(s.masters).map(([k, names]) => (
              <div key={k}>
                <strong className="small">
                  {MASTER_LABEL[k] ?? k} ({names.length})
                </strong>
                <ul className="compact-list small mono">
                  {names.map((n) =>
                    missing.has(`${k}\u0000${n}`) ? (
                      <li key={n} className="master-missing">
                        {n} <span className="badge fs-uncertain">not in Tally</span>
                      </li>
                    ) : (
                      <li key={n}>{n}</li>
                    ),
                  )}
                </ul>
              </div>
            ))}
          </div>
        </>
      ) : null}
      {s.excluded.length ? (
        <>
          <h3>Not exported ({s.excluded.length})</h3>
          <p className="small muted">These approved documents stayed approved; fix them and export again.</p>
          <table className="table">
            <thead>
              <tr>
                <th>Document</th>
                <th>Reasons</th>
              </tr>
            </thead>
            <tbody>
              {s.excluded.map((x) => (
                <tr key={x.document_id}>
                  <td>{x.name}</td>
                  <td className="small">{x.reasons.join('; ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
      {s.warnings.length ? (
        <>
          <h3>Warnings ({s.warnings.length})</h3>
          <ul className="compact-list small">
            {s.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </>
      ) : null}
      <div className="small muted mono">SHA-256 {e.sha256}</div>
    </div>
  );
}

export function ExportsScreen(): ReactNode {
  const { companyId, company, can, readOnly, notify } = useSession();
  const list = useLoad(
    () => (companyId ? get<ExportRecord[]>(`/api/companies/${companyId}/exports`) : Promise.resolve([])),
    [companyId],
  );
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ExportRecord | null>(null);
  const canExport = can('export') && !readOnly;

  const create = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault();
    if (!companyId) return;
    const df = from.trim() ? parseUserDate(from) : null;
    const dt = to.trim() ? parseUserDate(to) : null;
    if ((from.trim() && !df) || (to.trim() && !dt)) {
      setError('Enter dates as DD-MM-YYYY.');
      return;
    }
    if (df && dt && df > dt) {
      setError('The "from" date is after the "to" date.');
      return;
    }
    setBusy('create');
    setError(null);
    try {
      const e = await post<ExportRecord>(`/api/companies/${companyId}/exports`, { date_from: df, date_to: dt });
      notify(
        e.exported
          ? `Excel file ready: ${e.exported} invoice(s)${e.excluded ? `, ${e.excluded} not exported (see Details)` : ''}. Download it below.`
          : `Nothing could be exported: ${e.excluded} invoice(s) need attention (see Details).`,
        e.exported ? 'success' : 'error',
      );
      setOpen(e.id);
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const download = async (e: ExportRecord): Promise<void> => {
    setBusy(`dl:${e.id}`);
    setError(null);
    try {
      const r = unwrap(await window.ip.saveExport(e.id, e.sha256));
      if (!r.cancelled) notify(`Saved to ${r.path}`, 'success');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (reason: string): Promise<void> => {
    if (!deleting) return;
    if (reason.length < 3) {
      setError('Give a reason of at least 3 characters.');
      return;
    }
    setError(null);
    try {
      await del(`/api/exports/${deleting.id}`, { reason });
      notify('Export deleted from this server.', 'success');
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDeleting(null);
    }
  };

  if (!companyId) {
    return (
      <div>
        <PageHeader title="Tally exports" />
        <Empty>Add or choose a company first.</Empty>
      </div>
    );
  }

  return (
    <div>
      <PageHeader title="Tally exports" sub={company?.name} />
      <Notice kind="warning">
        Each export is one Excel file in TallyPrime’s own import layout, checked against the template rules before it
        is released, but <strong>the import into Tally itself is not verified automatically</strong>. Make sure every
        master listed under Details exists in the client’s company, then import and check Tally’s import log and the
        voucher count.
      </Notice>
      {canExport ? (
        <form className="card row gap end wrap" onSubmit={(e) => void create(e)} aria-label="New export">
          <DateField label="Invoice date from" value={from} onChange={setFrom} />
          <DateField label="to" value={to} onChange={setTo} />
          <Button type="submit" variant="primary" busy={busy === 'create'}>
            Export approved invoices
          </Button>
          <span className="small muted">Leave the dates empty to export everything approved and not yet exported.</span>
        </form>
      ) : null}
      <ErrorBox message={error} />
      {deleting ? (
        <PromptDialog title="Delete export" label="Reason (kept in the audit log)" confirmLabel="Delete" danger
          requireText onClose={() => setDeleting(null)} onSubmit={remove}>
          <p className="small">
            Removes this server's copy of the export. Its documents stay marked as exported, and copies already
            downloaded or imported into Tally are not affected.
          </p>
        </PromptDialog>
      ) : null}
      {list.loading && !list.data ? <Loading /> : null}
      <ErrorBox message={list.error} onRetry={() => void list.reload()} />
      <h2 className="section-title">Downloads</h2>
      <p className="small muted">Every export stays here and can be downloaded again at any time.</p>
      {list.data && list.data.length === 0 ? <Empty>No exports yet.</Empty> : null}
      {list.data && list.data.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              <th>Created</th>
              <th className="right">Exported</th>
              <th className="right">Not exported</th>
              <th>File</th>
              <th>Tally import</th>
              <th className="right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((e) => (
              <Fragment key={e.id}>
                <tr>
                  <td>{formatDateTime(e.created_at)}</td>
                  <td className="right num">{formatCount(e.exported)}</td>
                  <td className="right num">{e.excluded ? <strong>{formatCount(e.excluded)}</strong> : '0'}</td>
                  <td>{e.file_kind === 'xlsx' ? 'Excel' : `Zip (${e.summary.workbooks.length} workbooks)`}</td>
                  <td>
                    <span className="badge fs-uncertain">{e.summary.tally_import_verified ? 'Verified' : 'Not verified'}</span>
                  </td>
                  <td className="right nowrap">
                    <Button small onClick={() => setOpen(open === e.id ? null : e.id)} aria-expanded={open === e.id}>
                      {open === e.id ? 'Hide details' : 'Details'}
                    </Button>
                    {can('export') && e.exported > 0 ? (
                      <Button small variant="primary" busy={busy === `dl:${e.id}`} onClick={() => void download(e)}>
                        {e.file_kind === 'xlsx' ? 'Download Excel…' : 'Download…'}
                      </Button>
                    ) : null}
                    {can('manage_settings') ? (
                      <Button small variant="danger" onClick={() => setDeleting(e)}>
                        Delete…
                      </Button>
                    ) : null}
                  </td>
                </tr>
                {open === e.id ? (
                  <tr className="detail-row">
                    <td colSpan={6}>
                      <ExportDetail e={e} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
