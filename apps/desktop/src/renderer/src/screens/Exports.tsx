import type { DocumentList, ExportChoices, ExportPlan, ExportRecord } from '@invoice-parser/shared-types';
import { Fragment, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { del, errorMessage, get, post, unwrap } from '../api';
import { DateField } from '../components/DateField';
import { ExportChoicesDialog } from '../components/ExportChoicesDialog';
import { Icon } from '../components/Icon';
import { downloadedExports, ImportGuide, markDownloaded } from '../components/ImportGuide';
import { ListTools, PickFilter, PickSort } from '../components/ListTools';
import { MenuButton } from '../components/Menu';
import { Button, Empty, ErrorBox, Loading, Notice, PageHeader, PromptDialog, rowOpens, SortHeading } from '../components/ui';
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
import { expectedVouchers } from '../lib/importGuide';
import { countOn, SHORT_LIST } from '../lib/listTools';
import { stage } from '../lib/stages';
import { ariaSort } from '../lib/userList';
import { useSession } from '../state/session';

const MARK: Record<CheckState, string> = { ok: '\u2713', act: '!', info: 'i' };
/** The service lists a company's most recent exports, at most this many. */
const LIST_LIMIT = 200;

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
      {total > SHORT_LIST || filtered ? (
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
      {list.length > SHORT_LIST ? (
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
              <th>Invoice</th>
              <th>Why</th>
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
      {e.exported ? (
        <Button small onClick={onGuide}>
          Show the import steps
        </Button>
      ) : null}
      <details className="read-info small muted">
        <summary>About the file</summary>
        {e.file_kind === 'xlsx' ? 'Excel' : `Zip with ${s.workbooks.length} workbooks`} · {formatCount(expectedVouchers(e))}{' '}
        voucher(s), {formatCount(s.workbooks.reduce((t, w) => t + w.rows, 0))} row(s)
        <div className="mono">SHA-256 {e.sha256}</div>
      </details>
    </div>
  );
}

export function ExportsScreen(): ReactNode {
  const { companyId, company, can, notify, navigate } = useSession();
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
  const [guide, setGuide] = useState<{ e: ExportRecord; path?: string; mastersPath?: string } | null>(null);
  const [someDates, setSomeDates] = useState(false);
  // the questions asked before the file is made, for the dates chosen
  const [asking, setAsking] = useState<{ plan: ExportPlan; df: string | null; dt: string | null } | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  // also when the licence has lapsed: what is approved can always be taken to Tally
  const canExport = can('export');
  const [filter, setFilter] = useState<ExportFilter>(DEFAULT_EXPORT_FILTER);
  const shown = useMemo(() => filterExports(list.data ?? [], filter, downloaded), [list.data, filter, downloaded]);
  const set = (part: Partial<ExportFilter>): void => setFilter((f) => ({ ...f, ...part }));
  const clear = (): void => setFilter((f) => ({ ...DEFAULT_EXPORT_FILTER, sort: f.sort }));
  const counts = exportCounts(list.data ?? [], filter, downloaded);
  const heading = (label: string, by: ExportSortColumn, className?: string): ReactNode => (
    <SortHeading
      label={label}
      className={className}
      state={ariaSort(filter.sort, by)}
      onSort={() => setFilter((f) => ({ ...f, sort: toggleExportSort(f.sort, by) }))}
    />
  );
  // another company has other exports, so its filters start again
  useEffect(() => setFilter(DEFAULT_EXPORT_FILTER), [companyId]);
  const waiting = approved.data?.total ?? 0;
  const latest = list.data?.[0] ?? null;
  /** Made, but not saved on this computer yet (the person closed the save window). */
  const unsaved = latest && latest.exported > 0 && can('export') && !downloaded.has(latest.id) ? latest : null;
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
      if (!plan.count) setError(df || dt ? 'No approved invoices in these dates.' : 'No approved invoices are waiting.');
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
      await Promise.all([list.reload(), approved.reload()]);
      if (e.exported) {
        const left = e.excluded ? ` ${formatCount(e.excluded)} left out: open the export to see why.` : '';
        notify(`Excel file made with ${formatCount(e.exported)} invoice(s).${left}`, e.excluded ? 'info' : 'success');
        // making the file and saving it are one step for the person
        await download(e);
      } else {
        notify(`Nothing could be exported: ${formatCount(e.excluded)} invoice(s) need attention.`, 'error');
        setOpen(e.id);
      }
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
      const r = unwrap(await window.ip.saveExport(e.id, e.sha256, 'vouchers', e.summary.masters_file?.sha256 ?? undefined));
      if (!r.cancelled) {
        markDownloaded(e.id);
        setDownloaded(downloadedExports());
        setGuide({ e, path: r.path, mastersPath: r.mastersPath });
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
        <PageHeader title="Export to Tally" />
        <Empty>Choose a company at the top first.</Empty>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Export to Tally"
        sub={company?.name}
        actions={
          <Button
            variant="ghost"
            onClick={() => (latest ? setGuide({ e: latest }) : navigate({ name: 'help', guide: 'export' }))}
            title="Step by step, for the person at TallyPrime"
          >
            <Icon name="help" size={15} /> How to import
          </Button>
        }
      />
      <section className="card xp" aria-label="New export">
        {waiting ? (
          <>
            <div className="xp-text">
              <div className="xp-title">
                <strong className="xp-n">{formatCount(waiting)}</strong> approved {waiting === 1 ? 'invoice' : 'invoices'} to export
              </div>
              <div className="small muted">
                You get an Excel file for TallyPrime, and the steps to import it.
              </div>
            </div>
            {canExport ? (
              <form className="xp-form" onSubmit={(e) => void create(e)}>
                {someDates ? (
                  <div className="xp-dates">
                    <DateField label="Invoice date from" value={from} onChange={setFrom} />
                    <DateField label="to" value={to} onChange={setTo} />
                    <button
                      type="button"
                      className="link small"
                      onClick={() => {
                        setSomeDates(false);
                        setFrom('');
                        setTo('');
                      }}
                    >
                      All dates
                    </button>
                  </div>
                ) : (
                  <button type="button" className="link small" onClick={() => setSomeDates(true)}>
                    Only some dates
                  </button>
                )}
                <Button type="submit" variant="primary" className="btn-lg" busy={busy === 'create'} disabled={!!busy}>
                  <Icon name="export" size={16} /> Make the Excel file…
                </Button>
              </form>
            ) : null}
          </>
        ) : (
          <div className="xp-text">
            <div className="xp-title">No approved invoices are waiting</div>
            <div className="small muted">
              Approve invoices first, then export them here.{' '}
              <button type="button" className="link" onClick={() => navigate({ name: 'queue', status: stage('check').statuses })}>
                Go to Invoices
              </button>
            </div>
          </div>
        )}
      </section>
      {unsaved && !busy ? (
        <Notice>
          The last file ({formatDateTime(unsaved.created_at)}, {formatCount(unsaved.exported)} invoice(s)) has not been
          downloaded on this computer.{' '}
          <Button small variant={waiting ? 'secondary' : 'primary'} onClick={() => void download(unsaved)}>
            Download…
          </Button>
        </Notice>
      ) : null}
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
          savedMasters={guide.mastersPath}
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
            Removes this server's copy of the export. Its invoices stay marked as exported, and copies already
            downloaded or imported into Tally are not affected.
          </p>
        </PromptDialog>
      ) : null}
      {list.loading && !list.data ? <Loading /> : null}
      <ErrorBox message={list.error} onRetry={() => void list.reload()} />
      {list.data?.length ? (
        <>
          <h2 className="list-title">Earlier exports</h2>
          <ListTools
            search={{
              label: 'Search exports',
              placeholder: 'Party, ledger or file',
              value: filter.q,
              onChange: (q) => set({ q }),
            }}
            tabs={{
              label: 'Show',
              value: filter.chip,
              options: EXPORT_CHIPS.map((c) => ({ ...c, n: counts[c.value] })),
              onChange: (chip) => set({ chip }),
            }}
            filters={
              <>
                <PickFilter label="Made" value={filter.created} options={CREATED_FILTERS} onChange={(created) => set({ created })} />
                <PickSort value={exportSortValue(filter.sort)} options={EXPORT_SORTS} onChange={(v) => set({ sort: exportSortFrom(v) })} />
              </>
            }
            on={countOn(filter.created !== 'any')}
            total={list.data.length}
            shown={shown.length}
            filtered={isExportFiltered(filter)}
            onClear={clear}
          />
          {list.data.length >= LIST_LIMIT ? (
            <p className="small muted">The {formatCount(LIST_LIMIT)} most recent exports are listed.</p>
          ) : null}
          {shown.length === 0 ? <Empty>No export matches.</Empty> : null}
        </>
      ) : null}
      {shown.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              {heading('Made', 'created')}
              {heading('Invoices', 'exported', 'right')}
              {heading('Left out', 'excluded', 'right')}
              <th>Before importing</th>
              <th>
                <span className="sr-only">Download</span>
              </th>
              <th className="col-more">
                <span className="sr-only">More</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((e) => {
              const isOpen = open === e.id;
              const flip = (): void => setOpen(isOpen ? null : e.id);
              return (
              <Fragment key={e.id}>
                <tr {...rowOpens(flip)}>
                  <td className="nowrap">
                    <button type="button" className="link row-name row-fold" aria-expanded={isOpen} onClick={flip}>
                      <Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={15} />
                      {formatDateTime(e.created_at)}
                    </button>
                  </td>
                  <td className="right num">{formatCount(e.exported)}</td>
                  <td className="right num">{e.excluded ? <strong>{formatCount(e.excluded)}</strong> : '0'}</td>
                  <td>
                    <ReadyBadge e={e} />
                  </td>
                  <td className="right nowrap">
                    {can('export') && e.exported > 0 ? (
                      <Button small busy={busy === `dl:${e.id}`} disabled={!!busy} onClick={() => void download(e)}
                        title={downloaded.has(e.id) ? 'Downloaded on this computer before' : 'Not downloaded on this computer yet'}>
                        <Icon name="download" size={14} /> Download…
                      </Button>
                    ) : null}
                  </td>
                  <td className="col-more">
                    <MenuButton
                      label={`More for the export of ${formatDateTime(e.created_at)}`}
                      items={[
                        e.exported > 0 && { label: 'How to import it', icon: 'help', onSelect: () => setGuide({ e }) },
                        can('manage_settings') && {
                          label: 'Delete…',
                          icon: 'trash',
                          danger: true,
                          onSelect: () => setDeleting(e),
                        },
                      ]}
                    />
                  </td>
                </tr>
                {isOpen ? (
                  <tr className="detail-row">
                    <td colSpan={6}>
                      <ExportDetail e={e} onGuide={() => setGuide({ e })} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
