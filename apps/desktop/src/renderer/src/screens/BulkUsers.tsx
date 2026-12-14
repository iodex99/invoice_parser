import type { CreatedUser, ImportedPerson } from '@invoice-parser/shared-types';
import { useState, type ReactNode } from 'react';
import { errorMessage, post, unwrap } from '../api';
import { Icon } from '../components/Icon';
import { Button, ErrorBox, Notice } from '../components/ui';
import type { Named } from '../lib/access';
import {
  DEFAULT_ROW_FILTER,
  filterRows,
  isRowFiltered,
  ROW_ORDERS,
  ROW_STATES,
  rowCounts,
  type RowFilter,
  type RowOrder,
} from '../lib/bulkPreview';
import {
  TEMPLATE_COLUMNS,
  handoutText,
  personCompanies,
  roleText,
  summarise,
  summaryText,
  toBulk,
} from '../lib/userImport';
import { useSession } from '../state/session';

type Stage =
  | { name: 'start' }
  | { name: 'preview'; file: string; people: ImportedPerson[] }
  | { name: 'done'; created: CreatedUser[] };

/** Add many people at once: download the template, fill it in, check every row on screen, then create them all. */
export function BulkUsers({
  companies,
  onCreated,
  onClose,
}: {
  companies: Named[];
  onCreated: () => void;
  onClose: () => void;
}): ReactNode {
  const { notify } = useSession();
  const [stage, setStage] = useState<Stage>({ name: 'start' });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (what: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const template = (kind: 'xlsx' | 'csv'): Promise<void> =>
    run(kind, async () => {
      const r = unwrap(await window.ip.saveUsersTemplate(kind));
      if (!r.cancelled) notify(`Template saved${r.path ? ` to ${r.path}` : ''}. Fill it in, then choose it here.`, 'success');
    });
  const choose = (): Promise<void> =>
    run('choose', async () => {
      const r = unwrap(await window.ip.chooseUsersFile());
      if (!r.cancelled) setStage({ name: 'preview', file: r.name, people: r.people });
    });
  const create = (people: ImportedPerson[]): Promise<void> =>
    run('create', async () => {
      const body = toBulk(people);
      if (!body) return;
      const r = await post<{ users: CreatedUser[] }>('/api/users/bulk', { users: body });
      setStage({ name: 'done', created: r.users });
      onCreated();
    });
  const copy = (created: CreatedUser[]): Promise<void> =>
    run('copy', async () => {
      unwrap(await window.ip.copyText(handoutText(created)));
      notify('Copied. Paste it into Excel or a note to hand out the passwords.', 'success');
    });

  return (
    <section className="card bulk-users" aria-label="Add several users">
      <div className="bulk-head">
        <h2>Add several users at once</h2>
        <Button small onClick={onClose}>
          Close
        </Button>
      </div>

      {stage.name === 'start' ? (
        <ol className="bulk-steps">
          <li>
            <span className="bulk-num">1</span>
            <div>
              <strong>Download the template</strong>
              <p className="small muted">
                The Excel one lists your companies to copy names from, and its Read me sheet explains every column.
              </p>
              <div className="row-actions">
                <Button small variant="primary" busy={busy === 'xlsx'} onClick={() => void template('xlsx')}>
                  <Icon name="download" size={15} /> Excel template
                </Button>
                <Button small busy={busy === 'csv'} onClick={() => void template('csv')}>
                  CSV template
                </Button>
              </div>
            </div>
          </li>
          <li>
            <span className="bulk-num">2</span>
            <div>
              <strong>Fill in one person per row</strong>
              <table className="table bulk-cols">
                <tbody>
                  {TEMPLATE_COLUMNS.map((c) => (
                    <tr key={c.name}>
                      <td className="nowrap">{c.name}</td>
                      <td className="muted">{c.what}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="small muted">Up to 200 people per file. Everyone changes their password at first sign-in.</p>
            </div>
          </li>
          <li>
            <span className="bulk-num">3</span>
            <div>
              <strong>Choose the filled file</strong>
              <p className="small muted">You see every row and anything to fix before anyone is created.</p>
              <Button small variant="primary" busy={busy === 'choose'} onClick={() => void choose()}>
                Choose file…
              </Button>
            </div>
          </li>
        </ol>
      ) : null}

      {stage.name === 'preview' ? (
        <Preview
          file={stage.file}
          people={stage.people}
          companies={companies}
          busy={busy}
          onChoose={() => void choose()}
          onCreate={() => void create(stage.people)}
        />
      ) : null}

      {stage.name === 'done' ? (
        <div className="bulk-done">
          <Notice kind="success">
            <strong>
              {stage.created.length} {stage.created.length === 1 ? 'user' : 'users'} created.
            </strong>{' '}
            Give each person their username and temporary password in person. They must change it at first sign-in.
            These passwords are shown only now.
          </Notice>
          <table className="table">
            <thead>
              <tr>
                <th>Full name</th>
                <th>Username</th>
                <th>Temporary password</th>
              </tr>
            </thead>
            <tbody>
              {stage.created.map((u) => (
                <tr key={u.id}>
                  <td>{u.display_name}</td>
                  <td className="mono">{u.username}</td>
                  <td className="mono">
                    {u.temporary_password}
                    {u.password_made_here ? null : <span className="muted small"> (from the file)</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row-actions">
            <Button variant="primary" busy={busy === 'copy'} onClick={() => void copy(stage.created)}>
              <Icon name="copy" size={15} /> Copy all
            </Button>
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : null}
      <ErrorBox message={error} />
    </section>
  );
}

function Preview({
  file,
  people,
  companies,
  busy,
  onChoose,
  onCreate,
}: {
  file: string;
  people: ImportedPerson[];
  companies: Named[];
  busy: string | null;
  onChoose: () => void;
  onCreate: () => void;
}): ReactNode {
  const s = summarise(people);
  const ready = toBulk(people) !== null;
  const [f, setF] = useState<RowFilter>(DEFAULT_ROW_FILTER);
  const set = (part: Partial<RowFilter>): void => setF((x) => ({ ...x, ...part }));
  const counts = rowCounts(people, f.q);
  const shown = filterRows(people, f);
  return (
    <div className="bulk-preview">
      <p>
        <span className="mono small">{file}</span> · <strong>{summaryText(s)}</strong>
      </p>
      {ready ? null : (
        <Notice kind="warning">
          Fix the rows marked below in the file, save it, and choose it again. Nobody is created until every row is
          ready.
        </Notice>
      )}
      {people.length > 1 ? (
        <>
          <div className="queue-tools user-tools">
            <div className="search">
              <label htmlFor="bulk-search" className="sr-only">
                Search the rows
              </label>
              <input
                id="bulk-search"
                className="input"
                type="search"
                placeholder="Search name, username or problem"
                value={f.q}
                maxLength={80}
                onChange={(e) => set({ q: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') set({ q: '' });
                }}
              />
            </div>
            <label className="sort">
              <span className="muted small">Sort</span>
              <select className="input" value={f.order} onChange={(e) => set({ order: e.target.value as RowOrder })}>
                {ROW_ORDERS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="chips user-chips" role="group" aria-label="Rows to show">
            {ROW_STATES.map((c) => {
              const on = f.state === c.value;
              return (
                <button key={c.value} type="button" className={`chip${on ? ' chip-on' : ''}`} aria-pressed={on}
                  onClick={() => set({ state: c.value })}>
                  {c.label}
                  <span className="chip-n">{counts[c.value]}</span>
                </button>
              );
            })}
            {isRowFiltered(f) ? (
              <span className="user-shown muted small" role="status">
                Showing {shown.length} of {people.length}
                {' · '}
                <button type="button" className="link" onClick={() => setF({ ...DEFAULT_ROW_FILTER, order: f.order })}>
                  Clear filters
                </button>
              </span>
            ) : null}
          </div>
        </>
      ) : null}
      {people.length > 0 && shown.length === 0 ? <p className="small muted">No row matches these filters.</p> : null}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="right">Row</th>
              <th>Username</th>
              <th>Full name</th>
              <th>Role</th>
              <th>Companies</th>
              <th>Two-step</th>
              <th>Password</th>
              <th>Check</th>
            </tr>
          </thead>
          <tbody>
            {shown.map(({ p, i }) => (
              <tr key={`${p.row ?? i}-${p.username}`} className={p.problems.length ? 'bulk-bad' : undefined}>
                <td className="right muted">{p.row ?? i + 1}</td>
                <td className="mono">{p.username || '—'}</td>
                <td>{p.display_name || '—'}</td>
                <td>{roleText(p.role)}</td>
                <td className="access-cell">{personCompanies(p, companies)}</td>
                <td>{p.totp_required ? 'Required' : 'Optional'}</td>
                <td className="muted">{p.password ? 'From the file' : 'Made by the app'}</td>
                <td>
                  {p.problems.length ? (
                    <ul className="bulk-problems">
                      {p.problems.map((m) => (
                        <li key={m}>{m}</li>
                      ))}
                    </ul>
                  ) : (
                    <span className="bulk-ok">
                      <Icon name="check" size={15} /> Ready
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row-actions">
        {ready ? (
          <Button variant="primary" busy={busy === 'create'} onClick={onCreate}>
            Create {s.total} {s.total === 1 ? 'user' : 'users'}
          </Button>
        ) : null}
        <Button busy={busy === 'choose'} onClick={onChoose}>
          {ready ? 'Choose another file…' : 'Choose the file again…'}
        </Button>
      </div>
    </div>
  );
}
