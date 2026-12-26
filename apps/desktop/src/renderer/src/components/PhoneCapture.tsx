/**
 * "Photograph with phone": shows a one-time QR code for the phone, and the invoices as they arrive.
 *
 * The person first chooses how long the code works and, with two-step sign-in on, enters a fresh code from their
 * authenticator: the QR code is a way into the server, so it is shown only to them. Closing this window closes the
 * code, so no code is left working on a screen nobody is watching.
 */
import type { DocumentStatus } from '@invoice-parser/shared-types';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { errorMessage, get, post } from '../api';
import { useInterval } from '../hooks';
import {
  countdown,
  endedReason,
  minutesLabel,
  phoneStatus,
  wifiStep,
  type CaptureConfig,
  type CaptureNetwork,
  type CaptureSessionView,
} from '../lib/capture';
import { Button, DOC_STATUS_LABEL, ErrorBox, Loading, Modal, Notice, SelectField, TextField } from './ui';

export function PhoneCaptureDialog({
  companyId,
  batchId,
  batchName,
  onClose,
  onOpenBatch,
}: {
  companyId: string;
  batchId: string | null;
  /** The name for a new upload; without one the server names it. */
  batchName?: string;
  onClose: () => void;
  onOpenBatch: (batchId: string) => void;
}): ReactNode {
  const [config, setConfig] = useState<CaptureConfig | null>(null);
  const [network, setNetwork] = useState<CaptureNetwork | null>(null);
  const [session, setSession] = useState<CaptureSessionView | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [preparing, setPreparing] = useState(true);
  const [minutes, setMinutes] = useState('15');
  const [code, setCode] = useState('');
  const live = useRef<string | null>(null);

  const start = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = await post<CaptureSessionView>('/api/capture-sessions', {
        company_id: companyId,
        // a new code after one ended keeps adding to the same upload
        batch_id: batchId ?? session?.batch_id ?? null,
        ...(!batchId && !session && batchName ? { batch_name: batchName } : {}),
        minutes: Number(minutes),
        ...(config?.code_required ? { code: code.replace(/\s/g, '') } : {}),
      });
      // The address holds the code's secrets: keep only the picture of it, and only while the code is open.
      const { url: _url, qr: picture, ...view } = s;
      live.current = s.id;
      setQr(picture ?? null);
      setSession(view);
      setPreparing(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCode('');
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
        setMinutes(String(c.default_minutes));
        // which Wi-Fi the phone should join; asked on its own so a slow answer never holds up the dialog
        if (c.enabled) {
          void get<CaptureNetwork>('/api/capture/network')
            .then((n) => {
              if (!cancelled) setNetwork(n);
            })
            .catch(() => undefined);
        }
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
  const wifi = wifiStep(network);
  const received = session?.invoices ?? [];

  return (
    <Modal
      title="Use a phone as the scanner"
      onClose={onClose}
      wide
      footer={
        <>
          {session ? (
            <Button variant="ghost" onClick={() => onOpenBatch(session.batch_id)}>
              See the invoices
            </Button>
          ) : null}
          {open ? (
            <Button busy={busy} onClick={() => void closeCode()}>
              Stop the code
            </Button>
          ) : config?.enabled && !preparing ? (
            <Button onClick={() => setPreparing(true)}>Make a new code</Button>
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
          Help.
        </Notice>
      ) : null}
      {config?.enabled && preparing ? (
        <form className="stack capture-prepare" onSubmit={(e) => void start(e)}>
          <p>
            A phone on the office Wi-Fi scans a QR code and sends photos straight to this server. No app is needed.
          </p>
          <SelectField
            label="Keep the code working for"
            value={minutes}
            onChange={setMinutes}
            options={config.minute_choices.map((m) => ({ value: String(m), label: minutesLabel(m) }))}
          />
          {config.code_required ? (
            <TextField
              label="Code from your authenticator app"
              value={code}
              onChange={setCode}
              required
              autoFocus
              maxLength={10}
              autoComplete="one-time-code"
              hint="Two-step sign-in is on for your account, so the QR code is shown only after a fresh code."
            />
          ) : null}
          <div className="row gap">
            <Button type="submit" variant="primary" busy={busy}>
              Show QR code
            </Button>
          </div>
        </form>
      ) : null}
      {session && !preparing ? (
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
                For one phone, until the time runs out or you close this window.
              </p>
            ) : (
              <p className="small muted capture-caption">{endedReason(session)}</p>
            )}
          </div>
          <div className="capture-side">
            {status ? <div className={`capture-status capture-status-${status.tone}`}>{status.text}</div> : null}
            <ol className="capture-steps">
              <li>
                {wifi.before}
                {wifi.name ? <strong className="capture-wifi">{wifi.name}</strong> : null}
                {wifi.after}
              </li>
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
              Photos go only to this server, over the office network. Nothing goes to the internet.
            </p>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
