/**
 * "Set aside": keep an invoice but never export it. One window for the three reasons, so a person does not have to
 * know beforehand which of three buttons is the right one.
 */
import type { DuplicateCandidate } from '@invoice-parser/shared-types';
import { useId, useState, type ReactNode } from 'react';
import { formatConfidence } from '../lib/format';
import { Button, ErrorBox, Modal } from './ui';

export type AsideChoice = 'duplicate' | 'exclude' | 'reject';

const CHOICES: { value: AsideChoice; label: string; hint: string }[] = [
  { value: 'duplicate', label: 'It is a duplicate', hint: 'The same invoice is here already.' },
  { value: 'exclude', label: 'It is not an invoice', hint: 'A quotation, a statement, a cancelled bill or another paper.' },
  { value: 'reject', label: 'Reject it', hint: 'An invoice that should not be booked.' },
];

export function SetAsideDialog({
  first,
  dupes,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  first: AsideChoice;
  dupes: DuplicateCandidate[];
  busy: boolean;
  error: string | null;
  /** With the invoice it duplicates, or the reason (may be empty). */
  onSubmit: (choice: AsideChoice, detail: string) => void;
  onClose: () => void;
}): ReactNode {
  const id = useId();
  const [choice, setChoice] = useState<AsideChoice>(first === 'duplicate' && !dupes.length ? 'exclude' : first);
  const [original, setOriginal] = useState(dupes[0]?.document_id ?? '');
  const [reason, setReason] = useState('');
  const send = (): void => {
    if (busy) return;
    if (choice === 'duplicate') onSubmit(choice, original);
    else onSubmit(choice, reason.trim() || (choice === 'exclude' ? 'Not an accounting voucher.' : ''));
  };
  return (
    <Modal
      title="Set this invoice aside"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={choice === 'duplicate' && !original} onClick={send}>
            Set aside
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <p className="small muted">It is kept, but never exported. You can reopen it later.</p>
        <div className="aside-choices" role="radiogroup" aria-label="Why">
          {CHOICES.map((c) => {
            const off = c.value === 'duplicate' && !dupes.length;
            return (
              <label key={c.value} className={`aside-choice${choice === c.value ? ' on' : ''}${off ? ' off' : ''}`}>
                <input type="radio" name={id} checked={choice === c.value} disabled={off} onChange={() => setChoice(c.value)} />
                <span>
                  <strong>{c.label}</strong>
                  <span className="small muted">{off ? 'No invoice here looks like this one.' : c.hint}</span>
                </span>
              </label>
            );
          })}
        </div>
        {choice === 'duplicate' ? (
          dupes.length > 1 ? (
            <div className="form-row">
              <label className="label" htmlFor={`${id}-of`}>
                Duplicate of
              </label>
              <select id={`${id}-of`} className="input" value={original} onChange={(e) => setOriginal(e.target.value)}>
                {dupes.map((d) => (
                  <option key={d.document_id} value={d.document_id}>
                    {d.detail} ({d.kind.replace(/_/g, ' ')}, {formatConfidence(d.score)} alike)
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <p className="small">Duplicate of: {dupes[0]?.detail}</p>
          )
        ) : (
          <div className="form-row">
            <label className="label" htmlFor={`${id}-why`}>
              Reason (optional, kept in the audit log)
            </label>
            <input
              id={`${id}-why`}
              className="input"
              value={reason}
              maxLength={500}
              autoComplete="off"
              placeholder={choice === 'exclude' ? 'Not an accounting voucher.' : ''}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        )}
      </form>
      <ErrorBox message={error} />
    </Modal>
  );
}
