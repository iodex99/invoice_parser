/** A progress bar over named steps: where the user is, what is done, and what still needs a look. */
import type { ReactNode } from 'react';
import { Icon } from './Icon';

export interface StepperStep<K extends string> {
  key: K;
  label: string;
  state: 'done' | 'todo' | 'check' | 'optional';
  summary: string;
}

const STATE_TEXT = { done: 'done', todo: 'not started', check: 'to look at', optional: 'optional' } as const;

export function Stepper<K extends string>({
  steps,
  current,
  done,
  onSelect,
  locked,
  seen,
}: {
  steps: StepperStep<K>[];
  current: K;
  /** Steps counted complete, for the bar. */
  done: number;
  onSelect: (k: K) => void;
  /** Steps cannot be left (e.g. a field with an error), with the reason. */
  locked?: string | null;
  /** Steps the user has opened; a done step shows its tick only once seen (default: all). */
  seen?: ReadonlySet<K>;
}): ReactNode {
  const index = steps.findIndex((s) => s.key === current);
  const counted = steps.length - 1; // the last step (review) is where the bar ends, not a step to complete
  const pct = Math.round((Math.min(done, counted) / counted) * 100);
  return (
    <nav className="stepper" aria-label="Steps">
      <div className="stepper-head">
        <span className="small">
          Step {index + 1} of {steps.length}: <strong>{steps[index]?.label}</strong>
        </span>
        <span className="small muted">{pct}% complete</span>
      </div>
      <div
        className="stepper-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label="Company setup complete"
      >
        <span style={{ width: `${pct}%` }} />
      </div>
      <ol className="stepper-steps">
        {steps.map((s, i) => {
          const here = s.key === current;
          const tick = s.state === 'done' && !here && (!seen || seen.has(s.key));
          return (
            <li key={s.key} className={`stepper-step st-${tick || s.state !== 'done' ? s.state : 'todo'}${here ? ' st-current' : ''}`}>
              <button
                type="button"
                aria-current={here ? 'step' : undefined}
                disabled={!here && !!locked}
                title={!here && locked ? locked : undefined}
                onClick={() => onSelect(s.key)}
              >
                <span className="stepper-mark" aria-hidden>
                  {tick ? <Icon name="check" size={13} strokeWidth={2.6} /> : i + 1}
                </span>
                <span className="stepper-text">
                  <span className="stepper-label">{s.label}</span>
                  <span className="stepper-summary">{s.summary}</span>
                </span>
                <span className="sr-only">({STATE_TEXT[s.state]})</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
