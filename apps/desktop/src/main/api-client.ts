/**
 * The only HTTP client in the app. Runs in the main process and keeps the session token in memory; the token is
 * never written to disk and never returned to the renderer.
 */
import type { ApiErrorDetail, User } from '@invoice-parser/shared-types';
import type { HttpMethod } from '../shared/allowlist';
import { stripSecrets } from '../shared/allowlist';
import type { LoginResult, Result } from '../shared/ipc';

export interface CallOptions {
  body?: unknown;
  query?: [string, string][];
  auth?: boolean;
  timeoutMs?: number;
}

export function errorDetail(status: number, payload: unknown): ApiErrorDetail {
  if (payload && typeof payload === 'object' && 'detail' in payload) {
    const d = (payload as { detail: unknown }).detail;
    if (d && typeof d === 'object' && 'code' in d && 'message' in d) {
      const det = d as ApiErrorDetail;
      return { ...det, code: String(det.code), message: String(det.message) };
    }
    if (typeof d === 'string') return { code: `http_${status}`, message: d };
  }
  return { code: `http_${status}`, message: `The server answered with status ${status}.` };
}

export function failure(status: number, code: string, message: string): { ok: false; status: number; error: ApiErrorDetail } {
  return { ok: false, status, error: { code, message } };
}

export class ApiClient {
  private token: string | null = null;
  private mfaToken: string | null = null;

  constructor(
    readonly base: string,
    private readonly clientName: string,
    private readonly onExpired: (reason: string) => void,
  ) {}

  get signedIn(): boolean {
    return this.token !== null;
  }

  private headers(token: string | null, extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { 'X-Client-Name': this.clientName, Accept: 'application/json', ...extra };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  url(path: string, query?: [string, string][]): string {
    const u = new URL(path, this.base);
    for (const [k, v] of query ?? []) u.searchParams.append(k, v);
    if (u.origin !== this.base) throw new Error('refusing a request to another origin');
    return u.toString();
  }

  /** Raw fetch with auth, timeout and error mapping; the caller reads the body. */
  async raw(
    method: HttpMethod,
    path: string,
    opts: CallOptions & { rawBody?: FormData } = {},
  ): Promise<{ ok: true; res: Response } | { ok: false; status: number; error: ApiErrorDetail }> {
    const auth = opts.auth ?? true;
    const hasJson = opts.body !== undefined && opts.rawBody === undefined;
    // the session this request belongs to: a late 401 for an older session must not end a newer one
    const sentToken = auth ? this.token : null;
    let res: Response;
    try {
      res = await fetch(this.url(path, opts.query), {
        method,
        headers: this.headers(sentToken, hasJson ? { 'Content-Type': 'application/json' } : undefined),
        body: opts.rawBody ?? (hasJson ? JSON.stringify(opts.body) : undefined),
        redirect: 'error',
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        return failure(0, 'timeout', 'The server took too long to answer. Try again.');
      }
      return failure(
        0,
        'unreachable',
        'Cannot reach the Invoice Parser service on this server. Ask your administrator to check that it is running.',
      );
    }
    if (res.ok) return { ok: true, res };
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      /* not JSON */
    }
    const error = errorDetail(res.status, payload);
    if (res.status === 401 && sentToken !== null && this.token === sentToken) {
      this.token = null;
      this.onExpired(error.code);
    }
    return { ok: false, status: res.status, error };
  }

  async json<T>(method: HttpMethod, path: string, opts: CallOptions = {}): Promise<Result<T>> {
    const r = await this.raw(method, path, opts);
    if (!r.ok) return r;
    if (r.res.status === 204) return { ok: true, status: 204, data: null as T };
    try {
      const data = (await r.res.json()) as T;
      return { ok: true, status: r.res.status, data: stripSecrets(data) };
    } catch {
      return failure(r.res.status, 'bad_response', 'The server sent an unreadable answer.');
    }
  }

  // ------------------------------------------------------------------------------ session lifecycle
  async setup(username: string, displayName: string, password: string): Promise<Result<User>> {
    const r = await this.raw('POST', '/api/setup', {
      auth: false,
      body: { username, display_name: displayName, password },
    });
    if (!r.ok) return r;
    const data = (await r.res.json()) as { token: string; user: User };
    this.token = data.token;
    this.mfaToken = null;
    return { ok: true, status: r.res.status, data: data.user };
  }

  async login(username: string, password: string): Promise<Result<LoginResult>> {
    this.token = null;
    this.mfaToken = null;
    const r = await this.raw('POST', '/api/auth/login', { auth: false, body: { username, password } });
    if (!r.ok) return r;
    const data = (await r.res.json()) as
      | { mfa_required: true; mfa_token: string }
      | { mfa_required: false; token: string; user: User };
    if (data.mfa_required) {
      this.mfaToken = data.mfa_token;
      return { ok: true, status: r.res.status, data: { mfaRequired: true } };
    }
    this.token = data.token;
    return { ok: true, status: r.res.status, data: { mfaRequired: false, user: data.user } };
  }

  async loginMfa(code: string): Promise<Result<User>> {
    if (!this.mfaToken) return failure(401, 'mfa_expired', 'Sign in again.');
    const r = await this.raw('POST', '/api/auth/mfa', { auth: false, body: { mfa_token: this.mfaToken, code } });
    if (!r.ok) {
      if (r.error.code === 'mfa_expired') this.mfaToken = null;
      return r;
    }
    const data = (await r.res.json()) as { token: string; user: User };
    this.token = data.token;
    this.mfaToken = null;
    return { ok: true, status: r.res.status, data: data.user };
  }

  async logout(): Promise<Result<null>> {
    this.mfaToken = null;
    if (!this.token) return { ok: true, status: 204, data: null };
    const r = await this.raw('POST', '/api/auth/logout', { timeoutMs: 5_000 });
    this.token = null;
    return r.ok ? { ok: true, status: 204, data: null } : { ok: true, status: r.status, data: null };
  }

  /** Forget the session locally (window closed, app quitting). */
  clear(): void {
    this.token = null;
    this.mfaToken = null;
  }
}
