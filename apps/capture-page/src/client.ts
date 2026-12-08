/** Talks to the firm's server: one request at a time, each with the next sequence number. */
import { type Header, randomNonce, seal } from './envelope';

export interface Problem {
  code: string;
  severity: 'retake' | 'warning';
  message?: string;
}

export interface SessionState {
  status: 'open' | 'closed' | 'expired' | 'locked';
  seconds_left: number | null;
  last_seq: number;
  invoices_sent: number;
  pending: { id: string; problems: Problem[] }[];
  max_pages: number;
  max_invoices: number;
  idle_minutes: number;
}

export class CaptureFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const OFFLINE = 'The phone cannot reach the office server. Check that it is on the office Wi-Fi.';

async function readError(resp: Response): Promise<CaptureFailure> {
  try {
    const body = (await resp.json()) as { detail?: { code?: string; message?: string } };
    return new CaptureFailure(
      body.detail?.code ?? 'error',
      body.detail?.message ?? 'Something went wrong.',
      resp.status,
    );
  } catch {
    return new CaptureFailure('error', 'Something went wrong.', resp.status);
  }
}

export class CaptureClient {
  private seq = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly token: string,
    private readonly key: Uint8Array,
  ) {}

  async state(): Promise<SessionState> {
    let resp: Response;
    try {
      resp = await fetch(`/c/${this.token}/state`, { cache: 'no-store', credentials: 'omit' });
    } catch {
      throw new CaptureFailure('offline', OFFLINE, 0);
    }
    if (!resp.ok) throw await readError(resp);
    const st = (await resp.json()) as SessionState;
    this.seq = Math.max(this.seq, st.last_seq);
    return st;
  }

  /** Requests are queued: the server accepts only increasing sequence numbers, so they must not overtake. */
  op<T>(header: Header, payload: Uint8Array = new Uint8Array(0)): Promise<T> {
    const run = async (): Promise<T> => {
      this.seq += 1;
      const body = seal(this.key, this.seq, header, payload, randomNonce());
      let resp: Response;
      try {
        resp = await fetch(`/c/${this.token}/op`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'X-Capture-Seq': String(this.seq) },
          body,
          cache: 'no-store',
          credentials: 'omit',
        });
      } catch {
        throw new CaptureFailure('offline', OFFLINE, 0);
      }
      if (!resp.ok) throw await readError(resp);
      return (await resp.json()) as T;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}
