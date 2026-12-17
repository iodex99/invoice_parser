/**
 * *Install update*: the steps as the server's update task reports them, then a restart into the new version.
 * The installer stops the server's services while it works, so unanswered checks are expected and not errors.
 */
import type { UpdateApplyResult, UpdatesInfo } from '@invoice-parser/shared-types';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { get } from '../api';
import { elapsedText, INSTALL_STEPS, installProgress } from '../lib/updates';
import { Button, Modal } from './ui';

const CHECK_EVERY_MS = 3000;
const RESTART_AFTER_MS = 1500;
/** Past this, say where to look; the dialog keeps checking. */
const SLOW_AFTER_MS = 30 * 60_000;

export function UpdateProgress({
  version,
  before,
  onReport,
  onClose,
}: {
  version: string;
  /** The task's report as it was when the install was asked for: an earlier attempt's result is not this one's. */
  before: string;
  onReport: (info: UpdatesInfo) => void;
  onClose: () => void;
}): ReactNode {
  const [apply, setApply] = useState<UpdateApplyResult | null>(null);
  const [answered, setAnswered] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [restartError, setRestartError] = useState<string | null>(null);
  const started = useRef(Date.now());
  const onReportRef = useRef(onReport);
  onReportRef.current = onReport;

  const progress = installProgress(version, apply, answered);
  const done = progress.phase !== 'working';

  useEffect(() => {
    if (done) return undefined;
    let live = true;
    const check = (): void => {
      get<UpdatesInfo>('/api/updates').then(
        (info) => {
          if (!live) return;
          setAnswered(true);
          onReportRef.current(info);
          const fresh = info.apply && JSON.stringify(info.apply) !== before ? info.apply : null;
          setApply(fresh);
        },
        () => live && setAnswered(false),
      );
    };
    check();
    const t = window.setInterval(check, CHECK_EVERY_MS);
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      live = false;
      window.clearInterval(t);
      window.clearInterval(clock);
    };
  }, [done, before]);

  // installed: restart into the new version (installed next to this one; see main/relaunch.ts)
  useEffect(() => {
    if (progress.phase !== 'installed') return undefined;
    const t = window.setTimeout(() => {
      void window.ip.restartUpdated(version).then((r) => {
        if (!r.ok) setRestartError(r.error.message);
      });
    }, RESTART_AFTER_MS);
    return () => window.clearTimeout(t);
  }, [progress.phase, version]);

  const elapsed = now - started.current;
  const pct = progress.phase === 'installed' ? 100 : Math.round(((progress.step + 0.5) / INSTALL_STEPS.length) * 100);
  const canClose = progress.phase === 'failed' || !!restartError;
  return (
    <Modal title={`Updating to version ${version}`} onClose={onClose} closable={canClose}>
      <div className="upd-progress">
        <div
          className={`upd-bar${progress.phase === 'working' ? ' upd-bar-working' : ''}${progress.phase === 'failed' ? ' upd-bar-failed' : ''}`}
          role="progressbar"
          aria-label="Update progress"
          aria-valuemin={1}
          aria-valuemax={INSTALL_STEPS.length}
          aria-valuenow={progress.step + 1}
          aria-valuetext={`Step ${progress.step + 1} of ${INSTALL_STEPS.length}: ${INSTALL_STEPS[progress.step]}`}
        >
          <div className="upd-bar-fill" style={{ width: `${pct}%` }} />
        </div>
        <ol className="upd-steps">
          {INSTALL_STEPS.map((label, i) => {
            const state =
              i < progress.step || progress.phase === 'installed'
                ? 'done'
                : i === progress.step
                  ? progress.phase === 'failed'
                    ? 'failed'
                    : 'current'
                  : 'todo';
            return (
              <li key={label} className={`upd-step upd-step-${state}`} aria-current={state === 'current' ? 'step' : undefined}>
                <span className="upd-dot" aria-hidden="true">
                  {state === 'done' ? '✓' : state === 'failed' ? '!' : i + 1}
                </span>
                {label}
              </li>
            );
          })}
        </ol>
        <p className={progress.phase === 'failed' ? 'hint-error' : undefined} role="status" aria-live="polite">
          {restartError ? `Version ${version} is installed.` : progress.text}
        </p>
        {restartError ? (
          <p className="hint-error" role="alert">
            {restartError}
          </p>
        ) : null}
        {progress.phase === 'working' ? (
          <p className="small muted">
            Elapsed {elapsedText(elapsed)}. Leave this window open; the app restarts by itself when the update is
            installed, and asks you to sign in again.
            {elapsed > SLOW_AFTER_MS
              ? ' This is taking longer than usual. On the server, logs\\apply-update.log in C:\\ProgramData\\InvoiceParser says what it is doing.'
              : ''}
          </p>
        ) : null}
        {canClose ? (
          <div className="row gap">
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
