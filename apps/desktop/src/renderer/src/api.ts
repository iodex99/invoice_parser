/** Renderer-side API helpers. Everything goes through window.ip (main process); there is no fetch here. */
import type { ApiErrorDetail } from '@invoice-parser/shared-types';
import type { HttpMethod, Query } from '../../shared/allowlist';
import type { Result } from '../../shared/ipc';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly detail: ApiErrorDetail,
  ) {
    super(detail.message);
  }
  get code(): string {
    return this.detail.code;
  }
}

type ErrorListener = (e: ApiError) => void;
const listeners = new Set<ErrorListener>();

/** App-wide reactions (forced password change, read-only licence) subscribe here. */
export function onApiError(l: ErrorListener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function unwrap<T>(r: Result<T>): T {
  if (r.ok) return r.data;
  const err = new ApiError(r.status, r.error);
  for (const l of listeners) l(err);
  throw err;
}

export async function api<T>(method: HttpMethod, path: string, body?: unknown, query?: Query): Promise<T> {
  return unwrap(await window.ip.request<T>(method, path, body, query));
}

export const get = <T>(path: string, query?: Query): Promise<T> => api<T>('GET', path, undefined, query);
export const post = <T>(path: string, body?: unknown): Promise<T> => api<T>('POST', path, body ?? {});
export const patch = <T>(path: string, body: unknown): Promise<T> => api<T>('PATCH', path, body);
export const del = <T>(path: string, query?: Query): Promise<T> => api<T>('DELETE', path, undefined, query);

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    const extra = e.detail.errors;
    if (Array.isArray(extra) && extra.length) {
      const parts = extra.map((x) =>
        typeof x === 'string'
          ? x
          : x && typeof x === 'object' && 'msg' in x
            ? `${Array.isArray((x as { loc?: unknown }).loc) ? ((x as { loc: unknown[] }).loc.slice(1).join('.') || 'value') + ': ' : ''}${String((x as { msg: unknown }).msg)}`
            : JSON.stringify(x),
      );
      return `${e.message} ${parts.join('; ')}`;
    }
    return e.message;
  }
  if (e instanceof Error) return e.message;
  return String(e);
}
