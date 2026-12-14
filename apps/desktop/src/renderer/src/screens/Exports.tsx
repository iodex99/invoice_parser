import type { DocumentList, ExportRecord } from '@invoice-parser/shared-types';
import { Fragment, useState, type FormEvent, type ReactNode } from 'react';
import { del, errorMessage, get, post, unwrap } from '../api';
import { DateField } from '../components/DateField';
import { Icon } from '../components/Icon';
import { downloadedExports, ImportGuide, markDownloaded } from '../components/ImportGuide';
import { Button, Empty, ErrorBox, Loading, PageHeader, PromptDialog } from '../components/ui';
import { useLoad } from '../hooks';
import { formatCount, formatDateTime, parseUserDate } from '../lib/format';
import { masterLabel, orderedKinds, readiness, readinessHeadline, type CheckState } from '../lib/exportReadiness';
import { expectedVouchers, exportStage, type ExportStage } from '../lib/importGuide';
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

function ExportDetail({ e, onGuide }: { e: ExportRecord; onGuide: () => void }): ReactNode {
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
      <div className="row gap wrap">
        <Button small variant="primary" onClick={onGuide}>
          Show the import steps
        </Button>
        <span className="small muted">
          {formatCount(expectedVouchers(e))} voucher(s) in the file ({formatCount(s.workbooks.reduce((t, w) => t + w.rows, 0))}{' '}
          row(s)).
        </span>
      </div>
      <div className="small muted mono">SHA-256 {e.sha256}</div>
    </div>
  );
}

const STAGES: { key: ExportStage; title: string }[] = [
  { key: 'make', title: 'Make the Excel file' },
  { key: 'download', title: 'Download it' },
  { key: 'import', title: 'Import into TallyPrime' },
];

export function ExportsScreen(): ReactNode {
  const { companyId, company, can, readOnly, notify, navigate } = useSession();
  const list = useLoad(
    () => (companyId ? get<ExportRecord[]>(`/api/companies/${companyId}/exports`) : Promise.resolve([])),
    [companyId],
  );
  const approved = useLoad(
    () =>
      companyId
        ? get<DocumentList>('/api/documents', { company_id: companyId, status: ['approved'], limit: 1 })
        : Promise.resolve(null),
    [companyId],
  );
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ExportRecord | null>(null);
  const [downloaded, setDownloaded] = useState(downloadedExports);
  const [guide, setGuide] = useState<{ e: ExportRecord; path?: string } | null>(null);
  const canExport = can('export') && !readOnly;
  const waiting = approved.data?.total ?? 0;
  const latest = list.data?.[0] ?? null;
  const stage = exportStage(waiting, latest, downloaded);
  const companyName = company?.name ?? 'the client’s company';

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
          ? `Excel file ready: ${e.exported} invoice(s)${e.excluded ? `, ${e.excluded} not exported (see Details)` : ''}. Now download it.`
          : `Nothing could be exported: ${e.excluded} invoice(s) need attention (see Details).`,
        e.exported ? 'success' : 'error',
      );
      if (!e.exported) setOpen(e.id);
      await Promise.all([list.reload(), approved.reload()]);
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
      if (!r.cancelled) {
        markDownloaded(e.id);
        setDownloaded(downloadedExports());
        setGuide({ e, path: r.path });
      }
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

  const at = STAGES.findIndex((x) => x.key === stage);
  const stageClass = (k: ExportStage, i: number): string =>
    `xf-step${k === stage ? ' xf-now' : ''}${i < at ? ' xf-past' : ''}`;

  return (
    <div>
      <PageHeader
        title="Tally exports"
        sub={company?.name}
        actions={
          <Button
            onClick={() => (latest ? setGuide({ e: latest }) : navigate({ name: 'help', guide: 'export' }))}
            title="Step by step, for the person at TallyPrime"
          >
            <Icon name="help" size={15} /> How to import into Tally
          </Button>
        }
      />
      <ol className="xf" aria-label="From approved invoices to TallyPrime">
        <li className={stageClass('make', 0)}>
          <div className="xf-head">
            <span className="xf-num">1</span>
            <strong>{STAGES[0]!.title}</strong>
          </div>
          <p className="small">
            {waiting ? (
              <>
                <strong>{formatCount(waiting)}</strong> approved invoice(s) not yet exported.
              </>
            ) : (
              <>
                No approved invoices waiting.{' '}
                <button type="button" className="link" onClick={() => navigate({ name: 'queue', status: ['needs_review', 'blocked'] })}>
                  Review and approve invoices
                </button>
              </>
            )}
          </p>
          {canExport ? (
            <form className="xf-form" onSubmit={(e) => void create(e)} aria-label="New export">
              <details className="xf-dates">
                <summary className="small">Only some dates?</summary>
                <div className="row gap end wrap">
                  <DateField label="Invoice date from" value={from} onChange={setFrom} />
                  <DateField label="to" value={to} onChange={setTo} />
                </div>
              </details>
              <Button type="submit" variant={stage === 'make' ? 'primary' : 'secondary'} busy={busy === 'create'} disabled={!waiting}>
                Export approved invoices
              </Button>
            </form>
          ) : null}
        </li>
        <li className={stageClass('download', 1)}>
          <div className="xf-head">
            <span className="xf-num">2</span>
            <strong>{STAGES[1]!.title}</strong>
          </div>
          {latest && latest.exported > 0 ? (
            <>
              <p className="small">
                Latest file: {formatDateTime(latest.created_at)}, {formatCount(latest.exported)} invoice(s).
                {downloaded.has(latest.id) ? ' Downloaded on this computer.' : ''}
              </p>
              {can('export') ? (
                <Button variant={stage === 'download' ? 'primary' : 'secondary'} busy={busy === `dl:${latest.id}`}
                  onClick={() => void download(latest)}>
                  <Icon name="download" size={15} /> {latest.file_kind === 'xlsx' ? 'Download Excel…' : 'Download…'}
                </Button>
              ) : null}
            </>
          ) : (
            <p className="small muted">The file appears here once it is made.</p>
          )}
        </li>
        <li className={stageClass('import', 2)}>
          <div className="xf-head">
            <span className="xf-num">3</span>
            <strong>{STAGES[2]!.title}</strong>
          </div>
          <p className="small">
            Open the client’s company, create any missing masters, then Import → Transactions. Check that Tally’s count
            matches: <strong>the import is not checked automatically</strong>.
          </p>
          {latest ? (
            <Button variant={stage === 'import' ? 'primary' : 'secondary'} onClick={() => setGuide({ e: latest })}>
              Show me the steps
            </Button>
          ) : null}
        </li>
      </ol>
      <ErrorBox message={error} />
      {guide ? (
        <ImportGuide
          e={guide.e}
          companyName={companyName}
          savedPath={guide.path}
          onClose={() => setGuide(null)}
          onDownload={
            !guide.path && can('export') && guide.e.exported > 0
              ? () => {
                  const e = guide.e;
                  setGuide(null);
                  void download(e);
                }
              : undefined
          }
        />
      ) : null}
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
      <h2 className="section-title">All exports</h2>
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
                  <td>
                    {formatDateTime(e.created_at)}
                    {downloaded.has(e.id) ? <div className="small muted">Downloaded here</div> : null}
                  </td>
                  <td className="right num">{formatCount(e.exported)}</td>
                  <td className="right num">{e.excluded ? <strong>{formatCount(e.excluded)}</strong> : '0'}</td>
                  <td>{e.file_kind === 'xlsx' ? 'Excel' : `Zip (${e.summary.workbooks.length} workbooks)`}</td>
                  <td>
                    <ReadyBadge e={e} />
                  </td>
                  <td className="right nowrap">
                    <span className="row-actions">
                      <Button small onClick={() => setOpen(open === e.id ? null : e.id)} aria-expanded={open === e.id}>
                        {open === e.id ? 'Hide details' : 'Details'}
                      </Button>
                      {can('export') && e.exported > 0 ? (
                        <Button small variant="primary" busy={busy === `dl:${e.id}`} onClick={() => void download(e)}>
                          {e.file_kind === 'xlsx' ? 'Download Excel…' : 'Download…'}
                        </Button>
                      ) : null}
                      {e.exported > 0 ? (
                        <Button small variant="ghost" onClick={() => setGuide({ e })}>
                          How to import
                        </Button>
                      ) : null}
                      {can('manage_settings') ? (
                        <Button small variant="ghost" className="btn-danger-text" onClick={() => setDeleting(e)}>
                          Delete…
                        </Button>
                      ) : null}
                    </span>
                  </td>
                </tr>
                {open === e.id ? (
                  <tr className="detail-row">
                    <td colSpan={6}>
                      <ExportDetail e={e} onGuide={() => setGuide({ e })} />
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
