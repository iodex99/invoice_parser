/**
 * Which API calls the renderer may ask the main process to make, and validation of every IPC argument.
 *
 * Endpoints that return or accept a session secret (setup, login, MFA) and binary endpoints (page images, export
 * downloads, original files) are NOT reachable through the generic request channel; they have dedicated IPC
 * handlers so the token never reaches the renderer.
 */

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

const ID = '[A-Za-z0-9_-]{1,64}';

interface Rule {
  method: HttpMethod;
  pattern: RegExp;
}

function rule(method: HttpMethod, path: string): Rule {
  return { method, pattern: new RegExp(`^${path.replaceAll('{id}', ID)}$`) };
}

export const ROUTES: readonly Rule[] = [
  rule('GET', '/api/health'),
  // own account
  rule('GET', '/api/auth/me'),
  rule('POST', '/api/auth/change-password'),
  rule('POST', '/api/auth/totp/setup'),
  rule('POST', '/api/auth/totp/enable'),
  rule('POST', '/api/auth/totp/disable'),
  // users
  rule('GET', '/api/users'),
  rule('POST', '/api/users'),
  rule('POST', '/api/users/bulk'),
  rule('PATCH', '/api/users/{id}'),
  rule('DELETE', '/api/users/{id}'),
  rule('POST', '/api/users/{id}/reset-password'),
  rule('POST', '/api/users/{id}/reset-totp'),
  // companies, batches, exports
  rule('GET', '/api/companies'),
  rule('POST', '/api/companies'),
  rule('GET', '/api/companies/{id}'),
  rule('PATCH', '/api/companies/{id}'),
  rule('DELETE', '/api/companies/{id}'),
  rule('GET', '/api/companies/{id}/batches'),
  rule('POST', '/api/companies/{id}/batches'),
  rule('GET', '/api/companies/{id}/exports'),
  rule('POST', '/api/companies/{id}/exports'),
  rule('GET', '/api/companies/{id}/exports/plan'), // what to ask before an export
  rule('DELETE', '/api/exports/{id}'),
  // the client's Tally master names, and masters noted as created in Tally after its file was read
  rule('GET', '/api/companies/{id}/masters'),
  rule('POST', '/api/companies/{id}/masters'),
  rule('GET', '/api/companies/{id}/memory'),
  rule('POST', '/api/companies/{id}/memory/follow'),
  rule('GET', '/api/companies/{id}/rules'),
  rule('POST', '/api/rules/{id}/deactivate'),
  rule('GET', '/api/batches/{id}'),
  rule('PATCH', '/api/batches/{id}'),
  rule('DELETE', '/api/batches/{id}'),
  rule('POST', '/api/batches/{id}/(pause|resume|cancel)'),
  // phone capture (the session's address and QR picture are shown, never stored by the client)
  rule('GET', '/api/capture/config'),
  rule('GET', '/api/capture/network'), // the Wi-Fi name the phone should join
  rule('POST', '/api/capture-sessions'),
  rule('GET', '/api/capture-sessions/{id}'),
  rule('POST', '/api/capture-sessions/{id}/close'),
  // documents
  rule('GET', '/api/documents'),
  rule('POST', '/api/documents/bulk-approve'),
  // the next invoice in a list that nobody else has open, taken in the same step
  rule('POST', '/api/documents/claim-next'),
  rule('GET', '/api/documents/{id}'),
  rule('PATCH', '/api/documents/{id}'),
  rule('DELETE', '/api/documents/{id}'),
  // how the bill will be entered in Tally, and the reviewer's choices about it
  rule('GET', '/api/documents/{id}/booking'),
  rule('PATCH', '/api/documents/{id}/booking'),
  rule('POST', '/api/documents/{id}/lock'),
  rule('DELETE', '/api/documents/{id}/lock'),
  rule('POST', '/api/documents/{id}/(approve|reject|exclude|mark-duplicate|reopen|retry|split|join)'),
  // administration
  rule('GET', '/api/dashboard'),
  rule('GET', '/api/audit'),
  rule('GET', '/api/audit/verify'),
  rule('GET', '/api/audit/people'),
  rule('GET', '/api/backups'),
  rule('POST', '/api/backups'),
  rule('GET', '/api/privacy'),
  // licence and updates (the server's agent downloads and verifies updates; a Firm Admin can ask the server's update
  // task to install the verified one; this app never downloads or runs an installer)
  rule('GET', '/api/license'),
  rule('GET', '/api/license/seats'),
  rule('POST', '/api/license/(activate|import|refresh)'),
  rule('GET', '/api/updates'),
  rule('POST', '/api/updates/(check|install)'),
];

const METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PATCH', 'DELETE']);
const QUERY_KEY = /^[a-z_]{1,32}$/;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_QUERY_VALUE = 200;

export type QueryValue = string | number | boolean;
export type Query = Record<string, QueryValue | QueryValue[]>;

export interface ValidRequest {
  method: HttpMethod;
  path: string;
  query: [string, string][];
  body: unknown;
}

export class IpcValidationError extends Error {}

export function isAllowedRoute(method: string, path: string): method is HttpMethod {
  if (!METHODS.has(method)) return false;
  if (typeof path !== 'string' || path.length > 200) return false;
  return ROUTES.some((r) => r.method === method && r.pattern.test(path));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

/** JSON-safe: plain objects, arrays, strings, finite numbers, booleans and null only (depth limited). */
export function isJsonValue(v: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => isJsonValue(x, depth + 1));
  if (isPlainObject(v)) {
    return Object.entries(v).every(
      ([k, x]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && isJsonValue(x, depth + 1),
    );
  }
  return false;
}

function queryValue(v: unknown): string {
  if (typeof v === 'string' && v.length <= MAX_QUERY_VALUE) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  throw new IpcValidationError('invalid query value');
}

/** Validates the generic request channel's arguments as received from the renderer (untrusted). */
export function validateRequest(method: unknown, path: unknown, body: unknown, query: unknown): ValidRequest {
  if (typeof method !== 'string' || typeof path !== 'string') throw new IpcValidationError('invalid request');
  if (path.includes('?') || path.includes('#') || path.includes('..') || path.includes('\\')) {
    throw new IpcValidationError('invalid path');
  }
  if (!isAllowedRoute(method, path)) throw new IpcValidationError(`${method} ${path} is not allowed`);
  const pairs: [string, string][] = [];
  if (query !== undefined && query !== null) {
    if (!isPlainObject(query)) throw new IpcValidationError('invalid query');
    const entries = Object.entries(query);
    if (entries.length > 20) throw new IpcValidationError('too many query parameters');
    for (const [k, v] of entries) {
      if (!QUERY_KEY.test(k)) throw new IpcValidationError('invalid query key');
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) {
        if (v.length > 20) throw new IpcValidationError('too many query values');
        for (const x of v) pairs.push([k, queryValue(x)]);
      } else {
        pairs.push([k, queryValue(v)]);
      }
    }
  }
  if (body !== undefined && body !== null) {
    if (method === 'GET' || method === 'DELETE') throw new IpcValidationError('unexpected body');
    if (!isPlainObject(body) || !isJsonValue(body)) throw new IpcValidationError('invalid body');
    if (JSON.stringify(body).length > MAX_BODY_BYTES) throw new IpcValidationError('body too large');
  }
  return { method, path, query: pairs, body: body ?? undefined };
}

const DOC_ID = new RegExp(`^${ID}$`);

export function validateId(v: unknown): string {
  if (typeof v !== 'string' || !DOC_ID.test(v)) throw new IpcValidationError('invalid id');
  return v;
}

/** An upload's id, or the company and name of one to make. */
export function validateUploadTarget(v: unknown): string | { companyId: string; name: string } {
  if (!isPlainObject(v)) return validateId(v);
  const name = validateString(v.name, 256, 1).trim();
  if (!name) throw new IpcValidationError('invalid text');
  return { companyId: validateId(v.companyId), name };
}

export function validateInt(v: unknown, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new IpcValidationError('invalid number');
  }
  return v;
}

export function validateString(v: unknown, maxLength: number, minLength = 0): string {
  if (typeof v !== 'string' || v.length > maxLength || v.length < minLength) {
    throw new IpcValidationError('invalid text');
  }
  return v;
}

export function validateSha256(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) throw new IpcValidationError('invalid checksum');
  return v;
}

/**
 * Paths of files the user dropped onto the window. The preload derives them from real dropped File objects (a
 * File made up by page script has no path), and the main process still re-checks each one (regular file, allowed
 * extension) before reading it. Here: shape only.
 */
export function validateDroppedPaths(v: unknown, max: number): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > max) throw new IpcValidationError('invalid file list');
  return v.map((p) => {
    if (typeof p !== 'string' || p.length < 3 || p.length > 1024 || p.includes('\0')) {
      throw new IpcValidationError('invalid file path');
    }
    // absolute only: C:\..., \\server\share\... or /...
    if (!/^([A-Za-z]:[\\/]|\\\\[^\\]|\/)/.test(p)) throw new IpcValidationError('invalid file path');
    return p;
  });
}

/** Response keys that carry session secrets; stripped from anything returned to the renderer. */
export const SECRET_KEYS: ReadonlySet<string> = new Set(['token', 'mfa_token']);

export function stripSecrets<T>(data: T): T {
  if (!isPlainObject(data)) return data;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!SECRET_KEYS.has(k)) out[k] = v;
  }
  return out as T;
}

/**
 * Requests the renderer may make (main process `webRequest` filter): its own files, data: and blob: URLs, devtools,
 * and in development the electron-vite dev server. Nothing else, so no document data can leave through the page.
 * A file: URL with a host is a network share (SMB) on Windows and is refused; malformed URLs are refused, never
 * thrown (an exception would leave the request hanging instead of cancelled).
 */
export function isAllowedRendererRequest(url: string, devUrl: string | null): boolean {
  if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('devtools://')) return true;
  let u: URL;
  let path: string;
  try {
    u = new URL(url);
    path = decodeURIComponent(u.pathname);
  } catch {
    return false;
  }
  if (devUrl) {
    const dev = new URL(devUrl);
    return (u.protocol === 'http:' || u.protocol === 'ws:') && u.host === dev.host;
  }
  return u.protocol === 'file:' && u.host === '' && path.includes('/renderer/');
}
