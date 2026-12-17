/**
 * The client's Tally masters in the company form: find a name, and add the ledgers (or items, units, voucher types,
 * godowns) created in Tally after the file was read, so a new ledger or two does not need a new file.
 *
 * The list is part of the company form and is saved with it. A party ledger added with its GSTIN is also linked to
 * that GSTIN (the parent does that, in the ledger names), so its invoices go to it.
 */
import type { AddedMaster, LedgerGroup, MasterKind } from '@invoice-parser/shared-types';
import { useId, useState, type ReactNode } from 'react';
import { formatDateTime } from '../lib/format';
import {
  addMaster,
  findMasters,
  isParty,
  kindLabel,
  LEDGER_GROUPS,
  MASTER_KINDS,
  nowInFile,
  replaceMaster,
  type FileNames,
} from '../lib/masters';
import { Button } from './ui';

export function TallyMastersPanel({
  file,
  hasFile,
  added,
  editable,
  onAdd,
  onEdit,
  onRemove,
}: {
  /** The names read from the Tally file (saved, or just read and not yet saved). */
  file: FileNames;
  hasFile: boolean;
  added: AddedMaster[];
  editable: boolean;
  /** Returns an error to show, or null when the entry was added. */
  onAdd: (entry: AddedMaster, list: AddedMaster[]) => string | null;
  /** Replaces ``old`` with ``entry`` (``list`` is the whole new list); returns an error to show, or null. */
  onEdit: (old: AddedMaster, entry: AddedMaster, list: AddedMaster[]) => string | null;
  onRemove: (entry: AddedMaster) => void;
}): ReactNode {
  const id = useId();
  const [editing, setEditing] = useState<AddedMaster | null>(null);
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<MasterKind>('Ledger');
  const [name, setName] = useState('');
  const [under, setUnder] = useState<LedgerGroup>('Sundry Creditors');
  const [gstin, setGstin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const found = findMasters(q, file, added);
  const leaving = new Set(nowInFile(added, file));
  const party = kind === 'Ledger' && isParty(under);

  const add = (): void => {
    setDone(null);
    const r = addMaster(added, { kind, name, under: kind === 'Ledger' ? under : null, gstin: party ? gstin : null }, file);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    const problem = onAdd(r.entry, r.list);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setDone(`“${r.entry.name}” added. Save the company to keep it.`);
    setName('');
    setGstin('');
  };

  return (
    <div className="stack tally-masters">
      <div className="row gap wrap">
        <input
          className="input field-find"
          type="search"
          placeholder={hasFile ? 'Is it in Tally? Find a ledger, item or unit' : 'Find a name added by hand'}
          aria-label="Find a master name"
          value={q}
          maxLength={80}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQ('');
          }}
        />
      </div>
      {q.trim() ? (
        found.found.length ? (
          <ul className="compact-list small tm-found" aria-label="Names found">
            {found.found.map((m) => (
              <li key={`${m.kind}:${m.name}`}>
                <span className="mono">{m.name}</span>{' '}
                <span className="muted">
                  · {kindLabel(m.kind)} · {m.from === 'file' ? 'Tally file' : 'added by hand'}
                </span>
              </li>
            ))}
            {found.more ? <li className="muted">and {found.more} more: type more of the name.</li> : null}
          </ul>
        ) : (
          <p className="small muted">
            Not found{hasFile ? ' in the Tally file or the names added by hand' : ''}.{' '}
            {editable ? (
              <button
                type="button"
                className="link"
                onClick={() => {
                  setName(q.trim());
                  setQ('');
                  document.getElementById(`${id}-name`)?.focus();
                }}
              >
                Add “{q.trim()}” as created in Tally
              </button>
            ) : null}
          </p>
        )
      ) : null}

      {editable ? (
        <div className="tm-add">
          <div className="small">
            <strong>Created something in Tally after the file was read?</strong>{' '}
            <span className="muted">Add it here; there is no need to export the file again for a ledger or two.</span>
          </div>
          <div className="row gap wrap tm-add-row">
            <label className="sort small">
              <span className="muted">Kind</span>
              <select className="input" value={kind} onChange={(e) => setKind(e.target.value as MasterKind)}>
                {MASTER_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>
            <input
              id={`${id}-name`}
              className="input tm-name"
              placeholder="Name exactly as in Tally"
              aria-label="Name exactly as in Tally"
              value={name}
              maxLength={256}
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  add();
                }
              }}
            />
            {kind === 'Ledger' ? (
              <label className="sort small">
                <span className="muted">Under</span>
                <select className="input" value={under} onChange={(e) => setUnder(e.target.value as LedgerGroup)}>
                  {LEDGER_GROUPS.map((g) => (
                    <option key={g.value} value={g.value}>
                      {g.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {party ? (
              <input
                className="input tm-gstin mono"
                placeholder="GSTIN (optional)"
                aria-label="The party's GSTIN (optional)"
                value={gstin}
                maxLength={20}
                onChange={(e) => setGstin(e.target.value.toUpperCase())}
              />
            ) : null}
            <Button onClick={add} disabled={!name.trim()}>
              Add
            </Button>
          </div>
          {party ? (
            <div className="hint">
              With the GSTIN, this party’s invoices go to this ledger even when the name on the invoice is different.
            </div>
          ) : null}
          {error ? (
            <div className="hint hint-error" role="alert">
              {error}
            </div>
          ) : done ? (
            <div className="hint" role="status">
              {done}
            </div>
          ) : null}
        </div>
      ) : null}

      {added.length ? (
        <div className="table-wrap">
          <table className="table tm-table">
            <caption className="sr-only">Masters added by hand</caption>
            <thead>
              <tr>
                <th>Added by hand</th>
                <th>Kind</th>
                <th>GSTIN</th>
                <th>Added</th>
                {editable ? <th aria-label="Edit or remove" /> : null}
              </tr>
            </thead>
            <tbody>
              {added.map((m) =>
                editing === m ? (
                  <EditRow
                    key={`${m.kind}:${m.name}`}
                    entry={m}
                    onCancel={() => setEditing(null)}
                    onSave={(input) => {
                      const r = replaceMaster(added, m, input, file);
                      if (!r.ok) return r.error;
                      const problem = onEdit(m, r.entry, r.list);
                      if (!problem) {
                        setEditing(null);
                        setError(null);
                        setDone(`“${r.entry.name}” changed. Save the company to keep it.`);
                      }
                      return problem;
                    }}
                  />
                ) : (
                <tr key={`${m.kind}:${m.name}`}>
                  <td>
                    <span className="mono">{m.name}</span>
                    {leaving.has(m) ? (
                      <div className="small muted">Now in the Tally file: it leaves this list when you save.</div>
                    ) : null}
                  </td>
                  <td className="small">
                    {m.kind === 'Ledger' && m.under
                      ? (LEDGER_GROUPS.find((g) => g.value === m.under)?.label ?? m.under)
                      : kindLabel(m.kind)}
                  </td>
                  <td className="small mono">{m.gstin ?? ''}</td>
                  <td className="small muted">{m.added_at ? formatDateTime(m.added_at) : 'Not saved yet'}</td>
                  {editable ? (
                    <td className="tm-actions">
                      <Button small variant="ghost" onClick={() => setEditing(m)} aria-label={`Edit ${m.name}`}>
                        Edit
                      </Button>
                      <Button small variant="ghost" onClick={() => onRemove(m)} aria-label={`Remove ${m.name}`}>
                        Remove
                      </Button>
                    </td>
                  ) : null}
                </tr>
                ),
              )}
            </tbody>
          </table>
        </div>
      ) : null}
      {added.length && !hasFile ? (
        <p className="small muted">
          Exports are checked against the client’s Tally only when its file has been read. Until then these names are
          kept for reference.
        </p>
      ) : null}
    </div>
  );
}

/** One hand-added entry being changed, in place in the table: its kind, name, group and GSTIN. */
function EditRow({
  entry,
  onSave,
  onCancel,
}: {
  entry: AddedMaster;
  /** Returns an error to show, or null when the change was taken. */
  onSave: (input: { kind: MasterKind; name: string; under: LedgerGroup | null; gstin: string | null }) => string | null;
  onCancel: () => void;
}): ReactNode {
  const [kind, setKind] = useState<MasterKind>(entry.kind);
  const [name, setName] = useState(entry.name);
  const [under, setUnder] = useState<LedgerGroup | ''>(entry.under ?? '');
  const [gstin, setGstin] = useState(entry.gstin ?? '');
  const [error, setError] = useState<string | null>(null);
  const party = kind === 'Ledger' && isParty(under || null);
  const save = (): void =>
    setError(
      onSave({
        kind,
        name,
        under: kind === 'Ledger' ? under || null : null,
        gstin: party ? gstin : null,
      }),
    );
  return (
    <tr className="tm-editing">
      <td colSpan={5}>
        <div
          className="row gap wrap tm-add-row"
          onKeyDown={(e) => {
            if (e.key === 'Escape') onCancel();
            if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
              e.preventDefault();
              save();
            }
          }}
        >
          <label className="sort small">
            <span className="muted">Kind</span>
            <select className="input" value={kind} onChange={(e) => setKind(e.target.value as MasterKind)}>
              {MASTER_KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
          <input
            className="input tm-name"
            aria-label="Name exactly as in Tally"
            value={name}
            maxLength={256}
            spellCheck={false}
            autoFocus
            onChange={(e) => setName(e.target.value)}
          />
          {kind === 'Ledger' ? (
            <label className="sort small">
              <span className="muted">Under</span>
              <select className="input" value={under} onChange={(e) => setUnder(e.target.value as LedgerGroup | '')}>
                <option value="">Not said</option>
                {LEDGER_GROUPS.map((g) => (
                  <option key={g.value} value={g.value}>
                    {g.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {party ? (
            <input
              className="input tm-gstin mono"
              placeholder="GSTIN (optional)"
              aria-label="The party's GSTIN (optional)"
              value={gstin}
              maxLength={20}
              onChange={(e) => setGstin(e.target.value.toUpperCase())}
            />
          ) : null}
          <Button variant="primary" onClick={save} disabled={!name.trim()}>
            Done
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
        {error ? (
          <div className="hint hint-error" role="alert">
            {error}
          </div>
        ) : (
          <div className="hint">Change it to match Tally exactly. The change is kept when you save the company.</div>
        )}
      </td>
    </tr>
  );
}
