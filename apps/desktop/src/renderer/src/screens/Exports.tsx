import type { ExportRecord } from '@invoice-parser/shared-types';
import { Fragment, useState, type FormEvent, type ReactNode } from 'react';
import { del, errorMessage, get, post, unwrap } from '../api';
import { DateField } from '../components/DateField';
import { Button, Empty, ErrorBox, Loading, Notice, PageHeader, PromptDialog } from '../components/ui';
import { useLoad } from '../hooks';
import { formatCount, formatDateTime, parseUserDate } from '../lib/format';
import { masterLabel, orderedKinds, readiness, readinessHeadline, type CheckState } from '../lib/exportReadiness';
import { useSession } from '../state/session';

const MARK: Record<CheckState, string> = { ok: '\u2713', act: '!', info: 'i' };

function MasterLists({ s }: { s: ExportRecord['summary'] }): ReactNode {
  const masters = s.masters ?? {};
  const missing = s.masters_missing ?? {};
  const kinds = orderedKinds(masters);
  const total = kinds.reduce((n, k) => n + (masters[k]?.length ?? 0), 0);
  const missingKinds = orderedKinds(missing).filter((k) => missing[k]?.length);
  if (!total) return null;
  return (
    <>
      {missingKinds.length ? (
        <div className="missing-masters">
          <h3>Create these in TallyPrime first</h3>
          <p className="small muted">
            Not in the masters read on {formatDateTime(s.masters_checked_at)}. Create them in this order (Gateway of
            Tally → Create), or correct the company’s ledger settings and export again.
          </p>
          <div className="grid-3">
            {missingKinds.map((k) => (
              <div key={k}>
                <strong className="small">
                  {masterLabel(k)} ({missing[k]?.length ?? 0})
                </strong>
                <ul className="compact-list small mono">
                  {(missing[k] ?? []).map((n) => (
                    <li key={n} className="master-missing">
                      {n}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      <details className="lm-fold">
        <summary>
          <span className="lm-fold-title">Every master the file uses ({formatCount(total)})</span>
        </summary>
        <div className="lm-fold-body grid-3">
          {kinds.map((k) => (
            <div key={k}>
              <strong className="small">
                {masterLabel(k)} ({masters[k]?.length ?? 0})
              </strong>
              <ul className="compact-list small mono">
                {(masters[k] ?? []).map((n) => (
                  <li key={n} className={missing[k]?.includes(n) ? 'master-missing' : undefined}>
                    {n}
                    {missing[k]?.includes(n) ? <span className="badge fs-uncertain">not in Tally</span> : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </details>
    </>
  );
}

function ReadyBadge({ e }: { e: ExportRecord }): ReactNode {
  const head = readinessHeadline(readiness(e.summary));
  return <span className={`rd-badge rd-${head.state}`}>{head.text}</span>;
}

function ExportDetail({ e }: { e: ExportRecord }): ReactNode {
  const s = e.summary;
  const checks = readiness(s);
  const head = readinessHeadline(checks);
  return (
    <div className="export-detail">
      <div className={`readiness rd-${head.state}`}>
        <strong>{head.text}</strong>
        <ul className="readiness-list">
          {checks.map((c) => (
            <li key={c.key} className={`rd-${c.state}`}>
              <span className="review-mark" aria-hidden="true">
                {MARK[c.state]}
              </span>
              <span>
                <strong>{c.label}:</strong> {c.detail}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <MasterLists s={s} />
      {s.excluded.length ? (
        <>
          <h3>Left out of the file ({s.excluded.length})</h3>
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
      <h3>Import into TallyPrime</h3>
      {e.file_kind === 'xlsx' ? (
        <ol className="import-steps small">
          <li>Download the Excel file and copy it to the computer running TallyPrime.</li>
          <li>Open the client’s company, and create any masters listed above as missing.</li>
          <li>
            Gateway of Tally → Import → Transactions (Vouchers). Choose the file; mapping template{' '}
            <strong>Default</strong>.
          </li>
          <li>
            Check Tally’s import log: it should say {formatCount(s.workbooks[0]?.vouchers ?? 0)} voucher(s) imported
            ({formatCount(s.workbooks[0]?.rows ?? 0)} row(s) in the file). The import is not verified automatically.
          </li>
        </ol>
      ) : s.workbooks.length ? (
        <>
          <p className="small">Import each workbook in this package the same way (Import → Transactions):</p>
          <ul className="compact-list small">
            {s.workbooks.map((w) => (
              <li key={w.name}>
                <span className="mono">{w.name}</span> — {formatCount(w.vouchers)} voucher(s), {formatCount(w.rows)} row(s)
              </li>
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
              <th>Before importing</th>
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
                    <ReadyBadge e={e} />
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
