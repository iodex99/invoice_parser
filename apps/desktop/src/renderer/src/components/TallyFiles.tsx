/**
 * The company form's Tally step: the two files TallyPrime exports (masters and transactions), the few questions they
 * leave open, and how the company books, in plain words to agree with or correct.
 */
import type { TallyMastersInfo, TallyMastersSuggestion } from '@invoice-parser/shared-types';
import { useId, type ReactNode } from 'react';
import { formatDateTime } from '../lib/format';
import { answer, askable, chosenOption, habits, mastersLine, transactionsLine, unanswered } from '../lib/tally';
import { Icon } from './Icon';
import { Button, Notice } from './ui';

function FileRow({ done, name, text }: { done: boolean; name: string; text: string }): ReactNode {
  return (
    <li className={done ? 'tf-row tf-done' : 'tf-row'}>
      <span className="tf-mark" aria-hidden>
        {done ? <Icon name="check" size={14} strokeWidth={2.5} /> : null}
      </span>
      <div>
        <strong>{name}</strong>
        <span className="sr-only">{done ? ' (read)' : ' (not read yet)'}</span>
        <div className="small muted">{text}</div>
      </div>
    </li>
  );
}

export function TallyFiles({
  saved,
  read,
  gstinsAdded,
  mapping,
  editable,
  busy,
  onChoose,
  onAnswer,
}: {
  /** What was read before and saved with the company. */
  saved: TallyMastersInfo | null;
  /** What was read just now and is not saved yet. */
  read: TallyMastersSuggestion | null;
  /** GSTINs the files added to those typed. */
  gstinsAdded: string[];
  mapping: Record<string, unknown>;
  editable: boolean;
  busy: boolean;
  onChoose: () => void;
  /** A question was answered: the settings with the answer in them. */
  onAnswer: (questionId: string, mapping: Record<string, unknown>) => void;
}): ReactNode {
  const id = useId();
  // transactions read on their own bring no counts of masters: those saved (or read a moment ago) still stand
  const counts = read?.counts.ledgers ? read.counts : saved?.counts;
  const hasMasters = !!read || !!saved;
  const tx = read?.transactions ?? saved?.transactions ?? null;
  const questions = askable(read?.questions ?? [], mapping);
  const open = unanswered(questions, mapping);
  const how = hasMasters ? habits(mapping) : [];
  return (
    <div className="stack">
      <ul className="tf-files">
        <FileRow
          done={hasMasters}
          name="Masters"
          text={
            hasMasters
              ? `${counts ? mastersLine(counts) : 'Read'}${!read && saved?.imported_at ? ` · read ${formatDateTime(saved.imported_at)}` : ''}`
              : 'Which ledgers, parties, items and units the client has.'
          }
        />
        <FileRow
          done={!!tx}
          name="Transactions"
          text={
            tx
              ? `${transactionsLine(tx)}${!read?.transactions ? ` · read ${formatDateTime(tx.read_at)}` : ''}`
              : 'How the client books: which ledger each supplier’s bills go to, and which bills are in Tally already.'
          }
        />
      </ul>
      {editable ? (
        <div className="row gap wrap">
          <Button variant={hasMasters && tx ? 'secondary' : 'primary'} busy={busy} onClick={onChoose}>
            {hasMasters && tx ? 'Read newer files…' : 'Choose Tally files…'}
          </Button>
          <span className="small muted">
            {busy
              ? 'Reading the files…'
              : !hasMasters
                ? 'Select both files together.'
                : !tx
                  ? saved && !read && !saved.can_add_transactions
                    ? 'Select the masters and transactions files together.'
                    : 'Now add the transactions file.'
                  : ''}
          </span>
        </div>
      ) : null}
      {editable ? (
        <details className="lm-fold" open={!hasMasters || undefined}>
          <summary>
            <span className="lm-fold-title">How to export them from TallyPrime</span>
          </summary>
          <ol className="lm-fold-body tf-how small">
            <li>
              Open the client’s company. Press <kbd>Alt</kbd>+<kbd>E</kbd> and choose <strong>Masters</strong>, then{' '}
              <strong>All Masters</strong>.
            </li>
            <li>
              Press <kbd>C</kbd> (Configure), set File Format to <strong>JSON</strong>, and export.
            </li>
            <li>
              Press <kbd>Alt</kbd>+<kbd>E</kbd> again and choose <strong>Transactions</strong>: JSON, all vouchers, with
              this financial year (or the last few months) as the period.
            </li>
            <li>
              Come back here, click Choose Tally files… and select both. The files stay on this server.
            </li>
          </ol>
        </details>
      ) : null}

      {gstinsAdded.length ? <Notice kind="success">GSTIN {gstinsAdded.join(', ')} added from the file.</Notice> : null}

      {questions.length ? (
        <section className="tf-questions" aria-labelledby={`${id}-q`}>
          <h3 id={`${id}-q`} className="tm-title">
            {questions.length === 1 ? 'One question' : `${questions.length} questions`}
          </h3>
          <p className="small muted">
            {tx
              ? `The files do not settle ${questions.length === 1 ? 'this' : 'these'}.`
              : 'The transactions file usually answers this for you.'}
            {open ? '' : ' The likely answer is chosen; change it if it is wrong.'}
          </p>
          {questions.map((q) => {
            const at = chosenOption(q, mapping);
            return (
              <fieldset key={q.id} className="tf-q">
                <legend>{q.text}</legend>
                {q.help ? <div className="hint">{q.help}</div> : null}
                <div className="tf-options">
                  {q.options.map((o, i) => (
                    <label key={o.label} className={at === i ? 'tf-option tf-on' : 'tf-option'}>
                      <input
                        type="radio"
                        name={`${id}-${q.id}`}
                        checked={at === i}
                        onChange={() => onAnswer(q.id, answer(q, i, mapping))}
                      />
                      <span>
                        {o.label}
                        {o.detail ? <span className="tf-detail">{o.detail}</span> : null}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            );
          })}
        </section>
      ) : null}

      {how.length ? (
        <section aria-labelledby={`${id}-h`}>
          <h3 id={`${id}-h`} className="tm-title">
            How this company books
          </h3>
          <dl className="tf-habits">
            {how.map((h) => (
              <div key={h.key}>
                <dt>{h.label}</dt>
                <dd>
                  {h.pairs ? (
                    <details>
                      <summary>{h.text}</summary>
                      <ul className="compact-list small">
                        {h.pairs.map(([party, ledger]) => (
                          <li key={party}>
                            {party} → {ledger}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : (
                    h.text
                  )}
                </dd>
              </div>
            ))}
            {tx?.bills ? (
              <div>
                <dt>In Tally</dt>
                <dd>
                  {tx.bills} bill{tx.bills === 1 ? '' : 's'} noted, to warn when one comes in again
                </dd>
              </div>
            ) : null}
          </dl>
          <p className="small muted">Something wrong? Change it on the next step.</p>
        </section>
      ) : null}

      {read?.notes.length ? (
        <details className="lm-fold" open={!!saved || undefined}>
          <summary>
            <span className="lm-fold-title">Worth a look</span>
            <span className="lm-chip">{read.notes.length}</span>
          </summary>
          <ul className="lm-fold-body compact-list small">
            {read.notes.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {!hasMasters ? (
        <p className="small muted">No files? Click Skip. Standard names are used, and you can add the files any time.</p>
      ) : null}
    </div>
  );
}
