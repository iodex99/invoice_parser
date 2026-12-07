/**
 * Opt-in integration test of the main-process API client against a real local-api instance.
 * Run with a throwaway server:  IP_IT_URL=http://127.0.0.1:8799 pnpm test
 * Skipped when IP_IT_URL is not set (CI and normal unit runs).
 */
import { describe, expect, it } from 'vitest';
import { resolveApiBase } from '../shared/api-base';
import { ApiClient } from './api-client';

const url = process.env.IP_IT_URL;

describe.skipIf(!url)('ApiClient against a live local-api', () => {
  const expired: string[] = [];
  const api = new ApiClient(resolveApiBase(url), 'desktop/test', (r) => expired.push(r));
  const username = 'itadmin';
  const password = 'Integration-Test-Pw-2024';

  it('signs in (setting up the first admin if needed) without exposing the token', async () => {
    const h = await api.json<{ setup_required: boolean; license?: { state: string } }>('GET', '/api/health', {
      auth: false,
    });
    expect(h.ok).toBe(true);
    if (!h.ok) return;
    const r = h.data.setup_required
      ? await api.setup(username, 'IT Admin', password)
      : await api.login(username, password);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/token/i);
    expect(api.signedIn).toBe(true);
  });

  it('makes authenticated calls and maps API errors', async () => {
    const me = await api.json<{ username: string }>('GET', '/api/auth/me');
    expect(me.ok && me.data.username).toBe(username);
    const missing = await api.json('GET', '/api/documents/00000000000000000000000000000000');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.status).toBe(404);
      expect(missing.error.code).toBe('not_found');
    }
    const priv = await api.json<{ telemetry: string }>('GET', '/api/privacy');
    expect(priv.ok).toBe(true);
  });

  it('a bad second-factor or password is an error, not an exception', async () => {
    const other = new ApiClient(resolveApiBase(url), 'desktop/test', () => undefined);
    const r = await other.login(username, 'definitely-wrong-password');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(401);
    const m = await other.loginMfa('123456');
    expect(m.ok).toBe(false);
  });

  it('after the server session ends, the next call reports expiry once', async () => {
    const out = await api.logout();
    expect(out.ok).toBe(true);
    expect(api.signedIn).toBe(false);
    // sign in again, then end the session on the server while the client still holds the token
    const again = await api.login(username, password);
    expect(again.ok).toBe(true);
    await api.raw('POST', '/api/auth/logout');
    const after = await api.json('GET', '/api/auth/me');
    expect(after.ok).toBe(false);
    expect(expired).toEqual(['not_authenticated']);
    expect(api.signedIn).toBe(false);
  });

  it('reports an unreachable service clearly', async () => {
    const dead = new ApiClient('http://127.0.0.1:1', 'desktop/test', () => undefined);
    const r = await dead.json('GET', '/api/health', { auth: false, timeoutMs: 3000 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(['unreachable', 'timeout']).toContain(r.error.code);
  });
});
