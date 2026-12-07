import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from './api-client';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ApiClient session expiry', () => {
  it('a 401 for a request sent with an old token does not sign out the new session', async () => {
    const expired: string[] = [];
    const api = new ApiClient('http://127.0.0.1:8765', 'desktop/test', (r) => expired.push(r));
    let releaseOld!: (r: Response) => void;
    const sent: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const auth = (init.headers as Record<string, string>).Authorization ?? '';
        sent.push(`${new URL(url).pathname} ${auth}`);
        if (url.endsWith('/api/auth/login')) {
          const n = sent.filter((s) => s.startsWith('/api/auth/login')).length;
          return json(200, { mfa_required: false, token: `t${n}`, user: { id: 'u1' } });
        }
        if (auth === 'Bearer t1') return new Promise<Response>((resolve) => (releaseOld = resolve));
        return json(200, { ok: true });
      }),
    );
    expect((await api.login('a', 'b')).ok).toBe(true);
    const old = api.json('GET', '/api/dashboard'); // sent with t1, answered late
    await vi.waitFor(() => expect(sent.some((s) => s === '/api/dashboard Bearer t1')).toBe(true));
    expect((await api.login('a', 'b')).ok).toBe(true); // signed in again: t2
    releaseOld(json(401, { detail: { code: 'not_authenticated', message: 'Sign in again.' } }));
    expect((await old).ok).toBe(false);
    expect(api.signedIn).toBe(true);
    expect(expired).toEqual([]);
    expect((await api.json('GET', '/api/health')).ok).toBe(true);
    expect(sent[sent.length - 1]).toBe('/api/health Bearer t2');
  });

  it('a 401 for the current token still ends the session once', async () => {
    const expired: string[] = [];
    const api = new ApiClient('http://127.0.0.1:8765', 'desktop/test', (r) => expired.push(r));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/auth/login')
          ? json(200, { mfa_required: false, token: 't1', user: { id: 'u1' } })
          : json(401, { detail: { code: 'session_expired', message: 'Sign in again.' } }),
      ),
    );
    await api.login('a', 'b');
    await Promise.all([api.json('GET', '/api/dashboard'), api.json('GET', '/api/license')]);
    expect(api.signedIn).toBe(false);
    expect(expired).toEqual(['session_expired']);
  });
});
