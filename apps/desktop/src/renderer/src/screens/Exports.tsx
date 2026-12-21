import type { DocumentList, ExportChoices, ExportPlan, ExportRecord } from '@invoice-parser/shared-types';
import { Fragment, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { del, errorMessage, get, post, unwrap } from '../api';
import { DateField } from '../components/DateField';
import { ExportChoicesDialog } from '../components/ExportChoicesDialog';
import { Icon } from '../components/Icon';
import { downloadedExports, ImportGuide, markDownloaded } from '../components/ImportGuide';
import { Button, Empty, ErrorBox, IconButton, Loading, PageHeader, PromptDialog, SortHeading } from '../components/ui';
import { useLoad } from '../hooks';
import { formatCount, formatDateTime, parseUserDate } from '../lib/format';
import {
  CREATED_FILTERS,
  DEFAULT_EXPORT_FILTER,
  EXPORT_CHIPS,
  EXPORT_SORTS,
  exportCounts,
  exportSortFrom,
  exportSortValue,
  filterExports,
  isExportFiltered,
  toggleExportSort,
  type CreatedFilter,
  type ExportFilter,
  type ExportSortColumn,
} from '../lib/exportList';
import {
  DEFAULT_MASTER_FILTER,
  filterLeftOut,
  filterMasters,
  isMasterFiltered,
  LEFT_OUT_ORDERS,
  NAME_ORDERS,
  type LeftOutOrder,
  type MasterFilter,
  type NameOrder,
} from '../lib/exportDetail';
import { chosenSummary } from '../lib/exportChoices';
import { masterLabel, orderedKinds, readiness, readinessHeadline, type CheckState } from '../lib/exportReadiness';
import { expectedVouchers, exportStage, type ExportStage } from '../lib/importGuide';
import { ariaSort } from '../lib/userList';
import { useSession } from '../state/session';

const MARK: Record<CheckState, string> = { ok: '\u2713', act: '!', info: 'i' };
/** The service lists a company's most recent exports, at most this many. */
const LIST_LIMIT = 200;

/** Search, when it was made and sort, with chips that count within the other filters. */
function ExportFilters({
  filter,
  onChange,
  exports,
  downloaded,
  shown,
}: {
  filter: ExportFilter;
  onChange: (f: ExportFilter) => void;
  exports: ExportRecord[];
  downloaded: ReadonlySet<string>;
  shown: number;
}): ReactNode {
  const counts = exportCounts(exports, filter, downloaded);
  const set = (part: Partial<ExportFilter>): void => onChange({ ...filter, ...part });
  const current = exportSortValue(filter.sort);
  return (
    <>
      <div className="queue-tools user-tools">
        <div className="search">
          <label htmlFor="export-search" className="sr-only">
            Search exports
          </label>
          <input
            id="export-search"
            className="input"
            type="search"
            placeholder="Search a file left out, or a ledger or party in the export"
            value={filter.q}
            maxLength={100}
            onChange={(e) => set({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') set({ q: '' });
            }}
          />
        </div>
        <label className="sort">
          <span className="muted small">Created</span>
          <select className="input" value={filter.created} onChange={(e) => set({ created: e.target.value as CreatedFilter })}>
            {CREATED_FILTERS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="sort">
          <span className="muted small">Sort</span>
          <select className="input" value={current} onChange={(e) => set({ sort: exportSortFrom(e.target.value) })}>
            {EXPORT_SORTS.find((o) => o.value === current) ? null : <option value={current}>Column order</option>}
            {EXPORT_SORTS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="chips user-chips" role="group" aria-label="Filter exports">
        {EXPORT_CHIPS.map((c) => {
          const on = filter.chip === c.value;
          return (
            <button
              key={c.value}
              type="button"
              className={`chip${on ? ' chip-on' : ''}`}
              aria-pressed={on}
              title={c.title}
              onClick={() => set({ chip: c.value })}
            >
              {c.label}
              <span className="chip-n">{counts[c.value]}</span>
            </button>
          );
        })}
        {isExportFiltered(filter) ? (
          <span className="user-shown muted small" role="status">
            Showing {shown} of {exports.length}
            {' · '}
            <button type="button" className="link" onClick={() => onChange({ ...DEFAULT_EXPORT_FILTER, sort: filter.sort })}>
              Clear filters
            </button>
          </span>
        ) : null}
      </div>
    </>
  );
}

function MasterLists({ s }: { s: ExportRecord['summary'] }): ReactNode {
  const masters = s.masters ?? {};
  const missing = s.masters_missing ?? {};
  const [f, setF] = useState<MasterFilter>(DEFAULT_MASTER_FILTER);
  const set = (part: Partial<MasterFilter>): void => setF((x) => ({ ...x, ...part }));
  const kinds = orderedKinds(masters);
  const total = kinds.reduce((n, k) => n + (masters[k]?.length ?? 0), 0);
  const missingTotal = Object.values(missing).reduce((n, v) => n + v.length, 0);
  // the "create first" list keeps Tally's creation order of kinds; search and kind narrow it too
  const toCreate = filterMasters(missing, {}, { ...f, missingOnly: false });
  const every = filterMasters(masters, missing, f);
  const shown = every.reduce((n, [, v]) => n + v.length, 0);
  const filtered = isMasterFiltered(f);
  if (!total) return null;
  return (
    <>
      {total > 1 ? (
        <div className="row gap wrap review-filters">
          <input
            className="input field-find"
            type="search"
            placeholder="Find a master, e.g. courier"
            aria-label="Find a master"
            value={f.q}
            maxLength={80}
            onChange={(e) => set({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') set({ q: '' });
            }}
          />
          {kinds.length > 1 ? (
            <label className="sort small">
              <span className="muted">Kind</span>
              <select className="input" value={f.kind} onChange={(e) => set({ kind: e.target.value })}>
                <option value="">Every kind</option>
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {masterLabel(k)} ({masters[k]?.length ?? 0})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {missingTotal ? (
            <label className="check small">
              <input type="checkbox" checked={f.missingOnly} onChange={(e) => set({ missingOnly: e.target.checked })} /> Only
              those not in Tally ({missingTotal})
            </label>
          ) : null}
          <label className="sort small">
            <span className="muted">Order</span>
            <select className="input" value={f.order} onChange={(e) => set({ order: e.target.value as NameOrder })}>
              {NAME_ORDERS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          {filtered ? (
            <span className="small muted" role="status">
              Showing {formatCount(shown)} of {formatCount(total)}
              {' · '}
              <button type="button" className="link" onClick={() => setF({ ...DEFAULT_MASTER_FILTER, order: f.order })}>
                Clear filters
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
      {missingTotal ? (
        <div className="missing-masters">
          <h3>Create these in TallyPrime first</h3>
          <p className="small muted">
            Not in the masters read on {formatDateTime(s.masters_checked_at)}. Create them in this order (Gateway of
            Tally → Create), or correct the company’s ledger settings and export again.
          </p>
          {!toCreate.length ? (
            <p className="small">
              None of the {formatCount(missingTotal)} to create matches these filters.{' '}
              <button type="button" className="link" onClick={() => setF({ ...DEFAULT_MASTER_FILTER, order: f.order })}>
                Clear filters
              </button>
            </p>
          ) : null}
          <div className="grid-3">
            {toCreate.map(([k, names]) => (
              <div key={k}>
                <strong className="small">
                  {masterLabel(k)} ({names.length})
                </strong>
                <ul className="compact-list small mono">
                  {names.map((n) => (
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
      {/* opened while filtering, so what was found is in view */}
      <details key={filtered ? 'found' : 'all'} className="lm-fold" open={filtered || undefined}>
        <summary>
          <span className="lm-fold-title">
            Every master the file uses ({filtered ? `${formatCount(shown)} of ${formatCount(total)}` : formatCount(total)})
          </span>
        </summary>
        <div className="lm-fold-body grid-3">
          {every.length === 0 ? <p className="small muted">No master matches these filters.</p> : null}
          {every.map(([k, names]) => (
            <div key={k}>
              <strong className="small">
                {masterLabel(k)} ({names.length})
              </strong>
              <ul className="compact-list small mono">
                {names.map((n) => (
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

function LeftOutList({ list }: { list: ExportRecord['summary']['excluded'] }): ReactNode {
  const [q, setQ] = useState('');
  const [order, setOrder] = useState<LeftOutOrder>('listed');
  const shown = filterLeftOut(list, q, order);
  return (
    <>
      <h3>Left out of the file ({list.length})</h3>
      {list.length > 1 ? (
        <div className="row gap wrap review-filters">
          <input
            className="input field-find"
            type="search"
            placeholder="Find a file or reason"
            aria-label="Find a file left out"
            value={q}
            maxLength={80}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQ('');
            }}
          />
          <label className="sort small">
            <span className="muted">Order</span>
            <select className="input" value={order} onChange={(e) => setOrder(e.target.value as LeftOutOrder)}>
              {LEFT_OUT_ORDERS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          {q.trim() ? (
            <span className="small muted" role="status">
              Showing {shown.length} of {list.length}
              {' · '}
              <button type="button" className="link" onClick={() => setQ('')}>
                Clear
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
      {shown.length ? (
        <table className="table">
          <thead>
            <tr>
              <th>Document</th>
              <th>Reasons</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((x) => (
              <tr key={x.document_id}>
                <td>{x.name}</td>
                <td className="small">{x.reasons.join('; ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="small muted">No file left out matches.</p>
      )}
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
      {s.choices ? (
        <p className="small xc-chosen">
          <strong>Entered as:</strong> {chosenSummary(s.choices)}
        </p>
      ) : null}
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
      {s.excluded.length ? <LeftOutList list={s.excluded} /> : null}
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
  // the questions asked before the file is made, for the dates chosen
  const [asking, setAsking] = useState<{ plan: ExportPlan; df: string | null; dt: string | null } | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const canExport = can('export') && !readOnly;
  const [filter, setFilter] = useState<ExportFilter>(DEFAULT_EXPORT_FILTER);
  const shown = useMemo(() => filterExports(list.data ?? [], filter, downloaded), [list.data, filter, downloaded]);
  const sortBy = (by: ExportSortColumn): void => setFilter((f) => ({ ...f, sort: toggleExportSort(f.sort, by) }));
  const heading = (label: string, by: ExportSortColumn, className?: string): ReactNode => (
    <SortHeading label={label} className={className} state={ariaSort(filter.sort, by)} onSort={() => sortBy(by)} />
  );
  // another company has other exports, so its filters start again
  useEffect(() => setFilter(DEFAULT_EXPORT_FILTER), [companyId]);
  const waiting = approved.data?.total ?? 0;
  const latest = list.data?.[0] ?? null;
  const latestMasters = !!latest?.summary.masters_file?.sha256;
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
      const q: Record<string, string> = {};
      if (df) q.date_from = df;
      if (dt) q.date_to = dt;
      const plan = await get<ExportPlan>(`/api/companies/${companyId}/exports/plan`, q);
      if (!plan.count) setError('No approved invoices in these dates.');
      else {
        setAskError(null);
        setAsking({ plan, df, dt });
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const make = async (choices: ExportChoices): Promise<void> => {
    if (!companyId || !asking) return;
    setBusy('make');
    setAskError(null);
    try {
      const e = await post<ExportRecord>(`/api/companies/${companyId}/exports`, {
        date_from: asking.df,
        date_to: asking.dt,
        choices,
      });
      setAsking(null);
      notify(
        e.exported
          ? `Excel file ready: ${e.exported} invoice(s)${e.excluded ? `, ${e.excluded} not exported (see Details)` : ''}. Now download it.`
          : `Nothing could be exported: ${e.excluded} invoice(s) need attention (see Details).`,
        e.exported ? 'success' : 'error',
      );
      if (!e.exported) setOpen(e.id);
      await Promise.all([list.reload(), approved.reload()]);
    } catch (err) {
      setAskError(errorMessage(err));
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

  const downloadMasters = async (e: ExportRecord): Promise<void> => {
    const sha = e.summary.masters_file?.sha256;
    if (!sha) return;
    setBusy(`ms:${e.id}`);
    setError(null);
    try {
      const r = unwrap(await window.ip.saveExport(e.id, sha, 'masters'));
      if (!r.cancelled) notify('Masters file saved. Import it into Tally before the vouchers.', 'success');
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
                {latestMasters ? ' Two files: the names Tally does not have yet, and the vouchers.' : ''}
                {downloaded.has(latest.id) ? ' Downloaded on this computer.' : ''}
              </p>
              {can('export') ? (
                <div className="row gap wrap">
                  {latestMasters ? (
                    <Button busy={busy === `ms:${latest.id}`} onClick={() => void downloadMasters(latest)}>
                      <Icon name="download" size={15} /> New masters…
                    </Button>
                  ) : null}
                  <Button
                    variant={stage === 'download' ? 'primary' : 'secondary'}
                    busy={busy === `dl:${latest.id}`}
                    onClick={() => void download(latest)}
                  >
                    <Icon name="download" size={15} />{' '}
                    {latestMasters ? 'Vouchers…' : latest.file_kind === 'xlsx' ? 'Download Excel…' : 'Download…'}
                  </Button>
                </div>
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
            Open the client’s company and press Alt+O: {latestMasters ? 'Masters first, then Transactions' : 'Transactions'}.
            Check that Tally’s count matches: <strong>the import is not checked automatically</strong>.
          </p>
          {latest ? (
            <Button variant={stage === 'import' ? 'primary' : 'secondary'} onClick={() => setGuide({ e: latest })}>
              Show me the steps
            </Button>
          ) : null}
        </li>
      </ol>
      <ErrorBox message={error} />
      {asking ? (
        <ExportChoicesDialog
          plan={asking.plan}
          companyName={companyName}
          busy={busy === 'make'}
          error={askError}
          onCancel={() => setAsking(null)}
          onExport={(c) => void make(c)}
        />
      ) : null}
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
        <ExportFilters
          filter={filter}
          onChange={setFilter}
          exports={list.data}
          downloaded={downloaded}
          shown={shown.length}
        />
      ) : null}
      {list.data && list.data.length >= LIST_LIMIT ? (
        <p className="small muted">The {formatCount(LIST_LIMIT)} most recent exports are listed.</p>
      ) : null}
      {list.data && list.data.length > 0 && shown.length === 0 ? (
        <Empty>
          No export matches these filters.{' '}
          <button type="button" className="link" onClick={() => setFilter({ ...DEFAULT_EXPORT_FILTER, sort: filter.sort })}>
            Clear filters
          </button>
        </Empty>
      ) : null}
      {shown.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              {heading('Created', 'created')}
              {heading('Exported', 'exported', 'right')}
              {heading('Not exported', 'excluded', 'right')}
              <th>File</th>
              <th>Before importing</th>
              <th className="right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((e) => (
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
                        <IconButton icon="trash" danger label="Delete this export" onClick={() => setDeleting(e)} />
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
