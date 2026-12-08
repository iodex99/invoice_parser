/**
 * "Photograph with phone": shows a one-time QR code for the phone, and the invoices as they arrive.
 *
 * Closing this window closes the code, so no code is left working on a screen nobody is watching.
 */
import type { DocumentStatus } from '@invoice-parser/shared-types';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { errorMessage, get, post } from '../api';
import { useInterval } from '../hooks';
import {
  countdown,
  endedReason,
  phoneStatus,
  type CaptureConfig,
  type CaptureSessionView,
} from '../lib/capture';
import { Button, DOC_STATUS_LABEL, ErrorBox, Loading, Modal, Notice } from './ui';

export function PhoneCaptureDialog({
  companyId,
  batchId,
  onClose,
  onOpenBatch,
}: {
  companyId: string;
  batchId: string | null;
  onClose: () => void;
  onOpenBatch: (batchId: string) => void;
}): ReactNode {
  const [config, setConfig] = useState<CaptureConfig | null>(null);
  const [session, setSession] = useState<CaptureSessionView | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const live = useRef<string | null>(null);

  const start = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const s = await post<CaptureSessionView>('/api/capture-sessions', { company_id: companyId, batch_id: batchId });
      // The address holds the code's secrets: keep only the picture of it, and only while the code is open.
      const { url: _url, qr: picture, ...view } = s;
      live.current = s.id;
      setQr(picture ?? null);
      setSession(view);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const c = await get<CaptureConfig>('/api/capture/config');
        if (cancelled) return;
        setConfig(c);
        if (c.enabled) await start();
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
      if (live.current) void post(`/api/capture-sessions/${live.current}/close`).catch(() => undefined);
    };
  }, []);

  const open = session?.status === 'open';
  useInterval(() => setNow(Date.now()), open ? 1000 : null);
  useInterval(
    () => {
      if (!session) return;
      void get<CaptureSessionView>(`/api/capture-sessions/${session.id}`)
        .then((s) => {
          setSession(s);
          if (s.status !== 'open') {
            live.current = null;
            setQr(null);
          }
        })
        .catch(() => undefined);
    },
    open ? 2000 : null,
  );

  const closeCode = async (): Promise<void> => {
    if (!session) return;
    setBusy(true);
    try {
      const s = await post<CaptureSessionView>(`/api/capture-sessions/${session.id}/close`);
      live.current = null;
      setQr(null);
      setSession(s);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const status = session ? phoneStatus(session) : null;
  const received = session?.invoices ?? [];

  return (
    <Modal
      title="Photograph invoices with a phone"
      onClose={onClose}
      wide
      footer={
        <>
          {session ? (
            <Button variant="ghost" onClick={() => onOpenBatch(session.batch_id)}>
              Open the batch
            </Button>
          ) : null}
          {open ? (
            <Button busy={busy} onClick={() => void closeCode()}>
              Close the code
            </Button>
          ) : config?.enabled ? (
            <Button busy={busy} onClick={() => void start()}>
              Make a new code
            </Button>
          ) : null}
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <ErrorBox message={error} />
      {!config && !error ? <Loading /> : null}
      {config && !config.enabled ? (
        <Notice kind="warning">
          <strong>Phone capture is not set up on this server.</strong>{' '}
          {config.problem ?? 'An administrator turns it on by giving the server’s office-network address.'} See
          Help → Phone capture.
        </Notice>
      ) : null}
      {session ? (
        <div className="capture-grid">
          <div className="capture-code">
            {open && qr?.startsWith('data:image/png;base64,') ? (
              <img className="capture-qr" src={qr} alt="QR code for the phone" width={260} height={260} />
            ) : (
              <div className="capture-qr capture-qr-ended" role="img" aria-label="No active code">
                <span>{open ? 'Code ready' : 'Code ended'}</span>
              </div>
            )}
            {open ? <div className="capture-timer">{countdown(session.ends_at, now)}</div> : null}
            {open ? (
              <p className="small muted capture-caption">
                Works for one phone. Stops after {config?.idle_minutes ?? 10} minutes unused, or when this window
                closes.
              </p>
            ) : (
              <p className="small muted capture-caption">{endedReason(session)}</p>
            )}
          </div>
          <div className="capture-side">
            {status ? <div className={`capture-status capture-status-${status.tone}`}>{status.text}</div> : null}
            <ol className="capture-steps">
              <li>Connect the phone to the office Wi-Fi.</li>
              <li>Point the phone camera at the code and open the link.</li>
              <li>Photograph each page of an invoice, then tap <strong>Send invoice</strong>. Repeat for the next.</li>
            </ol>
            {session.pending_problems.length ? (
              <Notice kind="warning">Some photos on the phone may need retaking; the phone shows which.</Notice>
            ) : null}
            <h3 className="capture-h">
              Received <span className="muted">({received.length})</span>
            </h3>
            {received.length === 0 ? (
              <p className="small muted">Invoices sent from the phone appear here and are read straight away.</p>
            ) : (
              <ul className="capture-list">
                {received.map((d) => (
                  <li key={d.id}>
                    <span className="capture-name">{d.name}</span>
                    <span className="small muted">{DOC_STATUS_LABEL[d.status as DocumentStatus] ?? d.status}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="small muted capture-note">
              Photos travel only over the office network to this server, encrypted by the phone. Nothing goes to the
              internet.
            </p>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
