/**
 * "What the app knows" about a company: how it books, how many bills in the client's Tally show it, and what was
 * chosen here on purpose. A choice can be given back to Tally.
 */
import type { CompanyMemory as Memory, MemorySupplier } from '@invoice-parser/shared-types';
import { useId, useState, type ReactNode } from 'react';
import { errorMessage, get, post } from '../api';
import { useLoad } from '../hooks';
import { formatDate } from '../lib/format';
import { coverageAdvice, coverageLine, evidence, filterSuppliers, ledgerName, seenText, toLookAt } from '../lib/memory';
import { Button, ErrorBox, Loading, Notice } from './ui';

const SHOWN = 10;

export function CompanyMemory({
  companyId,
  version,
  editable,
  unsaved,
  onChanged,
}: {
  companyId: string;
  version: number;
  editable: boolean;
  /** The form above has changes that are not saved: they come first. */
  unsaved: boolean;
  onChanged: () => void;
}): ReactNode {
  const id = useId();
  const mem = useLoad(() => get<Memory>(`/api/companies/${companyId}/memory`), [companyId, version]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [all, setAll] = useState(false);
  const m = mem.data;

  const follow = async (key: string, name: string | null): Promise<void> => {
    if (!m) return;
    setBusy(true);
    setError(null);
    try {
      mem.setData(
        await post<Memory>(`/api/companies/${companyId}/memory/follow`, { version: m.version, key, ...(name ? { name } : {}) }),
      );
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const followButton = (key: string, name: string | null, what: string): ReactNode =>
    editable ? (
      <Button small disabled={busy || unsaved} aria-label={`Follow Tally: ${what}`} onClick={() => void follow(key, name)}>
        Follow Tally
      </Button>
    ) : null;

  if (mem.error) return <ErrorBox message={mem.error} onRetry={() => void mem.reload()} />;
  if (!m) return <Loading />;
  const advice = coverageAdvice(m);
  const look = toLookAt(m.suppliers);
  const found = filterSuppliers([...look, ...m.suppliers.filter((s) => !s.can_follow)], query);
  const shown = all || query ? found : found.slice(0, SHOWN);
  const differs = look.length + m.habits.filter((h) => h.can_follow).length;
  return (
    <section className="card cm" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>What the app knows</h2>
      <p className="muted">
        {coverageLine(m)} {m.bills.counted ? 'The latest year of them says how this company books.' : ''}
      </p>
      {advice.length ? (
        <Notice kind="info">
          {advice.map((a) => (
            <div key={a}>{a}</div>
          ))}
        </Notice>
      ) : null}
      {m.gone.length ? (
        <Notice kind="warning">
          <div>No longer in Tally, but still used here. Choose others in the ledger settings. Bills not approved yet that would use them are held for review.</div>
          <ul className="compact-list">
            {m.gone.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {differs && editable && unsaved ? <p className="small muted">Save or cancel your changes above to use Follow Tally.</p> : null}
      <ErrorBox message={error} />

      {m.habits.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Used here</th>
                <th scope="col">Bills in Tally</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {m.habits.map((h) => (
                <tr key={`${h.key}:${h.name ?? ''}`}>
                  <td>
                    <span className="cm-setting">{h.setting}</span>
                    {h.chosen_on ? <div className="small muted">Chosen here on {formatDate(h.chosen_on)}</div> : null}
                  </td>
                  <td>
                    {evidence(h)}
                    {h.agrees === false && h.tally ? <div className="small attn-text">They show {h.tally}</div> : null}
                    {h.changed ? <div className="small muted">{h.changed}</div> : null}
                  </td>
                  <td className="cm-act">{h.can_follow ? followButton(h.key, h.name, h.tally ?? h.setting) : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {m.suppliers.length ? (
        <>
          <div className="row between wrap gap">
            <h3>Suppliers</h3>
            {m.suppliers.length > SHOWN ? (
              <input
                className="input cm-find"
                type="search"
                aria-label="Find a supplier or ledger"
                placeholder="Find a supplier or ledger"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            ) : null}
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Supplier</th>
                  <th scope="col">Bills go to</th>
                  <th scope="col">Bills in Tally</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((s: MemorySupplier) => (
                  <tr key={s.party}>
                    <td>
                      {s.party}
                      {s.last ? <div className="small muted">Last bill {formatDate(s.last)}</div> : null}
                    </td>
                    <td>
                      {ledgerName(s.ledger)}
                      {s.chosen_on ? <div className="small muted">Chosen here on {formatDate(s.chosen_on)}</div> : null}
                    </td>
                    <td>
                      <span className={s.can_follow ? 'attn-text' : undefined}>{seenText(s)}</span>
                      {s.changed ? <div className="small muted">{s.changed}</div> : null}
                    </td>
                    <td className="cm-act">
                      {s.can_follow ? followButton('purchase_ledger_by_party', s.party, s.party) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!found.length ? <p className="small muted">No supplier or ledger by that name.</p> : null}
          {!all && !query && found.length > SHOWN ? (
            <button type="button" className="link small" onClick={() => setAll(true)}>
              Show all {found.length}
            </button>
          ) : null}
          {m.suppliers_total > m.suppliers.length ? (
            <p className="small muted">
              The {m.suppliers.length} suppliers with the most bills are listed, of {m.suppliers_total}.
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
