/**
 * "In Tally": how the invoice being reviewed will be entered, ledger by ledger, as the export would write it. A name
 * the client's Tally does not have can be matched here, and the answer is remembered for the company.
 */
import type { Booking, BookingChange, CompanyMasters, MasterKind } from '@invoice-parser/shared-types';
import { useId, useState, type ReactNode } from 'react';
import { errorMessage, get, patch } from '../api';
import { useLoad } from '../hooks';
import { bookingSide, expenseLine, newNames, shownProblems } from '../lib/booking';
import { formatIndian } from '../lib/format';
import { historyLine, itemOffers } from '../lib/memory';
import { Button, ErrorBox, Notice } from './ui';

/** Pick a name Tally has: the likely ones as buttons, any other from a list as it is typed. */
function NamePicker({
  label,
  similar,
  names,
  busy,
  say = (s) => `It is “${s}”`,
  onPick,
}: {
  label: string;
  similar: string[];
  /** What the button of a likely name says. */
  say?: (name: string) => string;
  names: string[];
  busy: boolean;
  onPick: (name: string) => void;
}): ReactNode {
  const id = useId();
  const [typed, setTyped] = useState('');
  return (
    <div className="bk-pick">
      {similar.map((s) => (
        <Button key={s} small disabled={busy} onClick={() => onPick(s)}>
          {say(s)}
        </Button>
      ))}
      <input
        className="input"
        list={`${id}-names`}
        aria-label={label}
        placeholder={similar.length ? 'Or type another name' : 'Type to find it in Tally'}
        value={typed}
        maxLength={256}
        onChange={(e) => setTyped(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && typed.trim()) onPick(typed.trim());
          e.stopPropagation(); // the review screen's one-letter shortcuts
        }}
      />
      <datalist id={`${id}-names`}>
        {names.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      {typed.trim() ? (
        <Button small variant="primary" disabled={busy} onClick={() => onPick(typed.trim())}>
          Use
        </Button>
      ) : null}
    </div>
  );
}

const MAX_ITEMS = 5;
/** Whether the ledger lines were left open: the next invoice shows them the same way. */
let wasOpen = true;

const IN_TALLY = {
  same: 'This bill is already in Tally',
  other_total: 'Tally has this bill number with another total',
  no_number: 'This bill may be in Tally already',
} as const;

export function BookingPanel({
  docId,
  version,
  companyId,
  editable,
  decided,
  said,
  flush,
  currentVersion,
  onChanged,
}: {
  docId: string;
  /** Read again whenever the document changes. */
  version: number;
  companyId: string;
  editable: boolean;
  /** Approved, exported or otherwise decided: a match in Tally is then information, not a warning. */
  decided: boolean;
  /** What the screen already tells the person, so it is not said twice. */
  said: readonly string[];
  /** Saves edits still waiting, so the change here is made to the latest version. */
  flush: () => Promise<boolean>;
  currentVersion: () => number;
  onChanged: () => void;
}): ReactNode {
  const id = useId();
  const view = useLoad(() => get<Booking>(`/api/documents/${docId}/booking`), [docId, version]);
  const [names, setNames] = useState<CompanyMasters | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [everyBill, setEveryBill] = useState(true);
  const [allItems, setAllItems] = useState(false);
  const [open, setOpen] = useState(wasOpen);
  const b = view.data;
  const asks = editable && !!b?.checked;
  const wanting = asks && (choosing || b.party?.known === false || b.items.some((i) => i.known === false));
  useLoad(
    async () => {
      if (!names) setNames(await get<CompanyMasters>(`/api/companies/${companyId}/masters`));
      return null;
    },
    [companyId],
    wanting && !names,
  );
  if (view.error) return <ErrorBox message={view.error} onRetry={() => void view.reload()} />;
  if (!b) return null;

  const known = (kind: MasterKind): string[] => [
    ...(names?.names[kind] ?? []),
    ...(names?.added ?? []).filter((m) => m.kind === kind).map((m) => m.name),
  ];

  const change = async (body: BookingChange): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      if (!(await flush())) throw new Error('Fix the highlighted values first.');
      const next = await patch<Booking>(`/api/documents/${docId}/booking`, { ...body, version: currentVersion() });
      view.setData(next);
      setChoosing(false);
      if (next.version !== currentVersion()) onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const problems = shownProblems(b, said);
  const missing = newNames(b);
  const unknownItems = b.items.filter((i) => i.known === false);
  const party = b.party?.ledger ?? '';
  const expense = bookingSide(b) === 'purchase' && b.entries.length ? expenseLine(b) : null;
  const attention = !decided && (!!b.in_tally || problems.some((p) => p.severity === 'error'));
  // the ledger lines are there to look up, unless something here waits for an answer
  const needs = attention || problems.length > 0 || (asks && (b.party?.known === false || unknownItems.length > 0));
  return (
    <section className={`panel${attention ? ' panel-attn' : ''}`} aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>In Tally{b.voucher_type ? `: ${b.voucher_type}` : ''}</h2>
      {b.in_tally ? (
        <Notice kind={decided ? 'info' : 'warning'}>
          <strong>{IN_TALLY[b.in_tally.match]}</strong>:{' '}
          {b.in_tally.party}
          {b.in_tally.number ? `, no. ${b.in_tally.number}` : ''}, {b.in_tally.date}, ₹{formatIndian(b.in_tally.amount)}.
          {decided ? '' : ' If it is the same bill, set this one aside.'}
        </Notice>
      ) : null}
      {problems.length ? (
        <ul className="compact-list small attn-text">
          {problems.map((p) => (
            <li key={`${p.code}${p.message}`}>{p.message}</li>
          ))}
        </ul>
      ) : null}
      {b.entries.length ? (
        <details className="bk-entries" open={needs || open} onToggle={(e) => !needs && setOpen((wasOpen = e.currentTarget.open))}>
        <summary className="small">
          {b.entries.length} ledger {b.entries.length === 1 ? 'line' : 'lines'}
          {party ? `, ${party}` : ''}
        </summary>
        <table className="bk-table small">
          <thead>
            <tr>
              <th scope="col">Ledger</th>
              <th scope="col" className="num">
                Debit
              </th>
              <th scope="col" className="num">
                Credit
              </th>
            </tr>
          </thead>
          <tbody>
            {b.entries.map((e, i) => (
              <tr key={i}>
                <td>
                  {e.ledger} {e.known === false ? <span className="lm-chip lm-chip-warn">not in Tally</span> : null}
                </td>
                <td className="num">{e.dr_cr === 'Dr' ? formatIndian(e.amount) : ''}</td>
                <td className="num">{e.dr_cr === 'Cr' ? formatIndian(e.amount) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </details>
      ) : null}

      {asks && b.party?.known === false ? (
        <div className="bk-ask">
          <div className="small">
            <strong>{party}</strong> is not a ledger in Tally. Is it there under another name?
          </div>
          <NamePicker
            label="The party’s ledger in Tally"
            similar={b.party.similar}
            names={known('Ledger')}
            busy={busy}
            onPick={(name) => void change({ party_ledger: name })}
          />
        </div>
      ) : null}

      {b.history ? (
        <details className="small bk-past">
          <summary>{historyLine(b.history, bookingSide(b))}</summary>
          <ul className="compact-list">
            {b.history.last.map((x, i) => (
              <li key={i}>
                {x.date}
                {x.number ? `, no. ${x.number}` : ''}, ₹{formatIndian(x.amount)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {expense ? (
        <div className="bk-line small">
          <span>{expense}</span>
          {asks && !choosing ? (
            <button type="button" className="link" onClick={() => setChoosing(true)}>
              Change
            </button>
          ) : null}
        </div>
      ) : null}
      {asks && choosing ? (
        <div className="bk-ask">
          <NamePicker
            label="Ledger for this bill"
            similar={(b.history?.ledgers ?? []).map((x) => x.ledger).filter((x) => x !== '*').slice(0, 3)}
            say={(s) => s}
            names={known('Ledger')}
            busy={busy}
            onPick={(name) => void change({ ledger: name, for_supplier: everyBill })}
          />
          <label className="check small">
            <input type="checkbox" checked={everyBill} onChange={(e) => setEveryBill(e.target.checked)} /> For every bill
            from {party}
          </label>
          <div className="row gap wrap">
            <Button small disabled={busy} onClick={() => void change({ ledger: '*', for_supplier: everyBill })}>
              Purchase ledger (goods)
            </Button>
            {b.bill_ledger || b.supplier_ledger ? (
              <Button
                small
                variant="ghost"
                disabled={busy}
                onClick={() => void change({ ledger: '', for_supplier: !b.bill_ledger })}
              >
                Undo the earlier choice
              </Button>
            ) : null}
            <Button small variant="ghost" onClick={() => setChoosing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {asks && unknownItems.length ? (
        <div className="bk-ask">
          <div className="small">
            {unknownItems.length === 1 ? 'One item is' : `${unknownItems.length} items are`} not in Tally under the name on
            the invoice.
          </div>
          {(allItems ? unknownItems : unknownItems.slice(0, MAX_ITEMS)).map((i) => (
            <div key={i.description} className="bk-item">
              <div className="small mono">{i.description}</div>
              <NamePicker
                label={`Stock item for ${i.description}`}
                similar={itemOffers(i.similar, b.history)}
                names={known('Stock item')}
                busy={busy}
                onPick={(name) => void change({ stock_items: { [i.description]: name } })}
              />
            </div>
          ))}
          {!allItems && unknownItems.length > MAX_ITEMS ? (
            <button type="button" className="link small" onClick={() => setAllItems(true)}>
              Show {unknownItems.length - MAX_ITEMS} more
            </button>
          ) : null}
        </div>
      ) : null}

      {missing ? <div className="small muted">{missing}</div> : null}
      {!b.checked ? (
        <div className="small muted">
          Names are not checked: this company’s Tally files have not been added (Companies, Tally files).
        </div>
      ) : null}
      <ErrorBox message={error} />
    </section>
  );
}
