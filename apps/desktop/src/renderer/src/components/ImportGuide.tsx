/**
 * "Now import it into TallyPrime": opens by itself after an export is downloaded, and from any export's row.
 * A checklist made from the export (the company, missing masters, the menu, the voucher count), ticks kept on this
 * computer, and what to do when Tally reports a problem. It never says the import worked: Tally's own count does.
 */
import type { CompanyMasters, ExportRecord, MasterKind } from '@invoice-parser/shared-types';
import { useState, type ReactNode } from 'react';
import { errorMessage, get, post, unwrap } from '../api';
import { useLoad } from '../hooks';
import { formatCount, formatDateTime } from '../lib/format';
import {
  expectedVouchers,
  IMPORT_PROBLEMS,
  importSteps,
  missingMastersText,
} from '../lib/importGuide';
import { MASTER_KINDS, whereKnown } from '../lib/masters';
import { useSession } from '../state/session';
import { Icon } from './Icon';
import { Button, Modal, Notice } from './ui';

// ---------------------------------------------------------------- remembered on this computer only
const DOWNLOADED_KEY = 'ip.exports.downloaded';
const TICKS_KEY = (id: string): string => `ip.exports.ticks.${id}`;

function readList(key: string): string[] {
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function downloadedExports(): Set<string> {
  return new Set(readList(DOWNLOADED_KEY));
}

export function markDownloaded(id: string): void {
  const ids = [...readList(DOWNLOADED_KEY).filter((x) => x !== id), id].slice(-200);
  window.localStorage.setItem(DOWNLOADED_KEY, JSON.stringify(ids));
}

export function readTicks(exportId: string): Set<string> {
  return new Set(readList(TICKS_KEY(exportId)));
}

export function saveTicks(exportId: string, ticks: ReadonlySet<string>): void {
  window.localStorage.setItem(TICKS_KEY(exportId), JSON.stringify([...ticks]));
}

export function ImportGuide({
  e,
  companyName,
  savedPath,
  savedMasters,
  onClose,
  onDownload,
}: {
  e: ExportRecord;
  companyName: string;
  /** Where the file was just saved, when it was saved in this window. */
  savedPath?: string;
  /** The masters file, saved in the same folder. */
  savedMasters?: string;
  onClose: () => void;
  /** Offered when the file has not been saved here yet. */
  onDownload?: () => void;
}): ReactNode {
  const { notify, can, readOnly } = useSession();
  const steps = importSteps(e, companyName);
  const missing = Object.entries(e.summary.masters_missing ?? {}).flatMap(([kind, names]) =>
    MASTER_KINDS.some((k) => k.value === kind) ? names.map((name) => ({ kind: kind as MasterKind, name })) : [],
  );
  // which of the names this export asked for are noted as created in Tally since (here or in the company form)
  const known = useLoad(
    () => (missing.length ? get<CompanyMasters>(`/api/companies/${e.company_id}/masters`) : Promise.resolve(null)),
    [e.company_id, e.id],
  );
  const noted = (kind: string, name: string): boolean =>
    !!known.data && whereKnown(kind as MasterKind, name, known.data.names, known.data.added) !== null;
  const allNoted = missing.length > 0 && missing.every((m) => noted(m.kind, m.name));
  const [noting, setNoting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mastersPath, setMastersPath] = useState<string | null>(savedMasters ?? null);
  const canNote = can('manage_companies') && !readOnly;
  const [ticks, setTicks] = useState(() => readTicks(e.id));
  const vouchers = expectedVouchers(e);
  const done = steps.filter((s) => ticks.has(s.key)).length;

  const toggle = (key: string): void => {
    const next = new Set(ticks);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setTicks(next);
    saveTicks(e.id, next);
  };

  const copy = async (text: string, what: string): Promise<void> => {
    try {
      unwrap(await window.ip.copyText(text));
      notify(`${what} copied.`, 'success');
    } catch (err) {
      notify(errorMessage(err), 'error');
    }
  };

  /** The person says the missing masters now exist in Tally: later exports of this company stop asking for them. */
  const noteCreated = async (): Promise<void> => {
    setNoting(true);
    try {
      const r = await post<{ added: number; skipped: number }>(`/api/companies/${e.company_id}/masters`, {
        masters: missing,
      });
      await known.reload();
      if (!ticks.has('masters')) toggle('masters');
      notify(
        r.added
          ? `Noted ${formatCount(r.added)} name(s) as created in ${companyName}’s Tally. Later exports will not ask for them.`
          : 'These names were already noted.',
        'success',
      );
    } catch (err) {
      notify(errorMessage(err), 'error');
    } finally {
      setNoting(false);
    }
  };

  const saveMasters = async (): Promise<void> => {
    const sha = e.summary.masters_file?.sha256;
    if (!sha) return;
    setSaving(true);
    try {
      const r = unwrap(await window.ip.saveExport(e.id, sha, 'masters'));
      if (!r.cancelled && r.path) setMastersPath(r.path);
    } catch (err) {
      notify(errorMessage(err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const showInFolder = async (path: string): Promise<void> => {
    try {
      unwrap(await window.ip.showSavedFile(path));
    } catch (err) {
      notify(errorMessage(err), 'error');
    }
  };

  return (
    <Modal
      wide
      title={savedPath ? 'Saved. Now import it into TallyPrime' : 'Import into TallyPrime'}
      onClose={onClose}
      footer={
        <>
          <span className="small muted ig-progress">
            {done === steps.length ? 'All steps ticked' : `${done} of ${steps.length} steps ticked`}
          </span>
          <Button variant="primary" onClick={onClose}>
            {done === steps.length ? 'Done' : 'Close'}
          </Button>
        </>
      }
    >
      {savedPath ? (
        <div className="ig-file">
          <Icon name="file" size={22} />
          <div className="ig-file-text">
            <div className="small muted">{savedMasters ? 'Two files are saved in this folder: masters and vouchers' : 'The Excel file is saved here'}</div>
            <div className="mono ig-path" title={savedPath}>
              {savedPath}
            </div>
          </div>
          <Button small onClick={() => void showInFolder(savedPath)}>
            <Icon name="folder" size={14} /> Show in folder
          </Button>
          <Button small variant="ghost" onClick={() => void copy(savedPath, 'File path')}>
            <Icon name="copy" size={14} /> Copy path
          </Button>
        </div>
      ) : onDownload ? (
        <div className="ig-file">
          <Icon name="download" size={22} />
          <div className="ig-file-text">
            <div className="small">
              Exported {formatDateTime(e.created_at)}: {formatCount(e.exported)} invoice(s).
            </div>
          </div>
          <Button small variant="primary" onClick={onDownload}>
            Download…
          </Button>
        </div>
      ) : null}

      <div className="ig-expect" role="note">
        <span className="ig-expect-n">{formatCount(vouchers)}</span>
        <span>
          voucher{vouchers === 1 ? '' : 's'} should be imported into <strong>{companyName}</strong>. Compare this with
          the number Tally shows when it finishes.
        </span>
      </div>

      <ol className="ig-steps">
        {steps.map((s, i) => {
          const on = ticks.has(s.key);
          return (
            <li key={s.key} className={on ? 'ig-step ig-done' : 'ig-step'}>
              <label className="ig-tick">
                <input type="checkbox" checked={on} onChange={() => toggle(s.key)} aria-label={`Done: ${s.title}`} />
                <span className="ig-num" aria-hidden>
                  {on ? <Icon name="check" size={14} strokeWidth={2.5} /> : i + 1}
                </span>
              </label>
              <div className="ig-body">
                <div className="ig-title">{s.title}</div>
                <div className="small muted">{s.detail}</div>
                {s.mastersFile ? (
                  <div className="row gap wrap ig-mfile">
                    {can('export') ? (
                      <Button small variant={mastersPath ? 'ghost' : 'primary'} busy={saving} onClick={() => void saveMasters()}>
                        <Icon name="download" size={14} /> {mastersPath ? 'Download again…' : 'Download masters file…'}
                      </Button>
                    ) : null}
                    {mastersPath ? (
                      <Button small onClick={() => void showInFolder(mastersPath)}>
                        <Icon name="folder" size={14} /> Show in folder
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {s.groups?.length ? (
                  <div className="ig-masters">
                    {s.groups.map((g) => (
                      <div key={g.label}>
                        <strong className="small">
                          {g.label} ({g.names.length})
                        </strong>
                        <ul className="compact-list small mono">
                          {g.names.map((x) => (
                            <li key={x}>
                              {x}
                              {noted(g.kind, x) ? (
                                <span className="muted ig-noted"> · noted as created</span>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                    <div className="row gap wrap">
                      {s.mastersFile ? null : (
                        <Button small variant="ghost" onClick={() => void copy(missingMastersText(e), 'The list')}>
                          <Icon name="copy" size={14} /> Copy the list
                        </Button>
                      )}
                      {s.key === 'masters' && canNote && missing.length ? (
                        allNoted ? (
                          <span className="small muted">
                            <Icon name="check" size={14} /> Noted for {companyName}: later exports will not ask for these.
                          </span>
                        ) : (
                          <Button small busy={noting} onClick={() => void noteCreated()}>
                            <Icon name="check" size={14} /> {s.mastersFile ? 'They are in Tally now' : 'I’ve created these in Tally'}
                          </Button>
                        )
                      ) : null}
                    </div>
                    {s.key === 'masters' && canNote && missing.length && !allNoted ? (
                      <div className="hint">
                        Once they are in Tally, click this so later exports stop asking. The app does not check Tally:
                        it takes your word for it.
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {e.excluded ? (
        <Notice kind="warning">
          {formatCount(e.excluded)} approved invoice(s) could not be written and are not in this file. They stay
          approved: fix them and export again, or enter them in Tally by hand (Details lists them).
        </Notice>
      ) : null}

      <details className="lm-fold ig-problems">
        <summary>
          <span className="lm-fold-title">If Tally reports a problem</span>
        </summary>
        <dl className="lm-fold-body ig-problem-list">
          {IMPORT_PROBLEMS.map((p) => (
            <div key={p.problem}>
              <dt>{p.problem}</dt>
              <dd className="small">{p.fix}</dd>
            </div>
          ))}
        </dl>
      </details>
      <p className="small muted">
        The import into Tally is not checked by this app. Your ticks are kept on this computer only.
      </p>
    </Modal>
  );
}
