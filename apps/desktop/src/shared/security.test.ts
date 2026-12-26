import { describe, expect, it } from 'vitest';
import {
  isAllowedRendererRequest,
  isAllowedRoute,
  isJsonValue,
  IpcValidationError,
  stripSecrets,
  validateDroppedPaths,
  validateId,
  validateInt,
  validateRequest,
  validateSha256,
  validateUploadTarget,
} from './allowlist';
import { ApiBaseError, DEFAULT_API_URL, resolveApiBase } from './api-base';
import { filenameFromDisposition, freeName } from './filename';

const ID = '0123456789abcdef0123456789abcdef';

describe('API base URL', () => {
  it('defaults to the loopback service', () => {
    expect(resolveApiBase(undefined)).toBe(DEFAULT_API_URL);
    expect(resolveApiBase('  ')).toBe(DEFAULT_API_URL);
  });
  it.each(['http://127.0.0.1:9000', 'http://localhost:8765/', 'http://[::1]:8765'])('accepts %s', (u) =>
    expect(() => resolveApiBase(u)).not.toThrow(),
  );
  it.each([
    'https://127.0.0.1:8765',
    'http://10.0.0.5:8765',
    'http://example.com',
    'http://127.0.0.1.example.com:8765',
    'http://user:pw@127.0.0.1:8765',
    'http://127.0.0.1:8765/api',
    'http://127.0.0.1:8765/?x=1',
    'file:///c:/x',
    'not a url',
  ])('refuses %s', (u) => expect(() => resolveApiBase(u)).toThrow(ApiBaseError));
});

describe('route allowlist', () => {
  it.each([
    ['GET', '/api/health'],
    ['GET', '/api/documents'],
    ['PATCH', `/api/documents/${ID}`],
    ['POST', `/api/documents/${ID}/approve`],
    ['DELETE', `/api/documents/${ID}/lock`],
    ['POST', '/api/documents/claim-next'],
    ['POST', `/api/batches/${ID}/pause`],
    ['PATCH', `/api/batches/${ID}`],
    ['DELETE', `/api/batches/${ID}`],
    ['DELETE', `/api/companies/${ID}`],
    ['POST', '/api/license/import'],
    ['GET', '/api/license/seats'],
    ['POST', '/api/updates/install'],
    ['GET', `/api/companies/${ID}/exports`],
    ['DELETE', `/api/documents/${ID}`],
    ['DELETE', `/api/exports/${ID}`],
    ['DELETE', `/api/users/${ID}`],
    ['POST', '/api/users/bulk'],
    ['GET', '/api/audit/people'],
    ['GET', `/api/companies/${ID}/masters`],
    ['POST', `/api/companies/${ID}/masters`],
    ['GET', `/api/companies/${ID}/memory`],
    ['POST', `/api/companies/${ID}/memory/follow`],
    ['GET', `/api/companies/${ID}/rules`],
    ['POST', `/api/rules/${ID}/deactivate`],
  ])('allows %s %s', (m, p) => expect(isAllowedRoute(m, p)).toBe(true));

  it.each([
    // session secrets and binaries go through dedicated handlers only
    ['POST', '/api/auth/login'],
    ['POST', '/api/auth/mfa'],
    ['POST', '/api/setup'],
    ['GET', `/api/exports/${ID}/download`],
    ['GET', `/api/documents/${ID}/pages/0`],
    ['GET', `/api/documents/${ID}/file`],
    ['POST', '/api/tally-masters'],
    ['POST', '/api/users/import'],
    ['GET', '/api/users/import-template'],
    // wrong method / unknown / traversal
    ['PUT', `/api/companies/${ID}`],
    ['DELETE', `/api/companies/${ID}/exports`],
    ['DELETE', `/api/users/${ID}/totp`],
    ['GET', '/api/documents/../auth/login'],
    ['GET', '/api/documents/a/b'],
    ['TRACE', '/api/health'],
    ['GET', 'http://evil.example/api/health'],
    ['GET', '/api/health/'],
    ['POST', `/api/documents/${ID}/delete`],
    ['GET', '/api/updates/install'],
    ['POST', '/api/updates/apply'],
  ])('refuses %s %s', (m, p) => expect(isAllowedRoute(m, p)).toBe(false));
});

describe('request validation', () => {
  it('builds query pairs from primitives and arrays', () => {
    const v = validateRequest('GET', '/api/documents', undefined, {
      status: ['needs_review', 'blocked'],
      limit: 100,
      company_id: ID,
      batch_id: '',
    });
    expect(v.query).toEqual([
      ['status', 'needs_review'],
      ['status', 'blocked'],
      ['limit', '100'],
      ['company_id', ID],
    ]);
  });
  it('rejects bad input shapes', () => {
    const bad: [unknown, unknown, unknown, unknown][] = [
      ['GET', '/api/documents?status=x', undefined, undefined],
      ['GET', '/api/documents', { a: 1 }, undefined],
      ['POST', '/api/companies', [1, 2], undefined],
      ['POST', '/api/companies', { a: () => 1 }, undefined],
      ['POST', '/api/companies', { a: Number.NaN }, undefined],
      ['GET', '/api/documents', undefined, { 'Bad-Key': 'x' }],
      ['GET', '/api/documents', undefined, { status: { nested: true } }],
      ['GET', '/api/documents', undefined, { status: 'x'.repeat(201) }],
      [1, '/api/health', undefined, undefined],
      ['GET', 42, undefined, undefined],
    ];
    for (const [m, p, b, q] of bad) expect(() => validateRequest(m, p, b, q)).toThrow(IpcValidationError);
  });
  it('rejects oversized bodies', () => {
    expect(() => validateRequest('POST', '/api/license/import', { token: 'x'.repeat(300_000) }, undefined)).toThrow(
      IpcValidationError,
    );
  });
  it('accepts a normal edit', () => {
    const body = { version: 3, changes: { 'items.0.quantity': '2', 'supplier.address_lines': ['a'] }, category: null };
    expect(validateRequest('PATCH', `/api/documents/${ID}`, body, undefined).body).toEqual(body);
  });
  it('json value check refuses prototype keys and deep nesting', () => {
    expect(isJsonValue(JSON.parse('{"__proto__": {"x": 1}}'))).toBe(false);
    let deep: unknown = 1;
    for (let i = 0; i < 20; i++) deep = [deep];
    expect(isJsonValue(deep)).toBe(false);
    expect(isJsonValue(new Date())).toBe(false);
  });
});

describe('argument validators', () => {
  it('ids', () => {
    expect(validateId(ID)).toBe(ID);
    for (const bad of ['', '../x', 'a/b', 'x'.repeat(65), 5, null]) expect(() => validateId(bad)).toThrow();
  });
  it('integers', () => {
    expect(validateInt(110, 50, 200)).toBe(110);
    for (const bad of [49, 201, 1.5, '110', Number.NaN]) expect(() => validateInt(bad, 50, 200)).toThrow();
  });
  it('checksums', () => {
    expect(validateSha256(undefined)).toBeNull();
    expect(validateSha256('a'.repeat(64))).toBe('a'.repeat(64));
    expect(() => validateSha256('A'.repeat(64))).toThrow();
    expect(() => validateSha256('abc')).toThrow();
  });
  it('dropped file paths: absolute, bounded, no NUL', () => {
    const ok = ['C:\\Users\\a\\inv.pdf', 'd:/scans/x.png', '\\\\server\\share\\b.pdf', '/home/u/c.jpg'];
    expect(validateDroppedPaths(ok, 10)).toEqual(ok);
    for (const bad of [[], 'C:\\a.pdf', [5], ['inv.pdf'], ['..\\x.pdf'], ['C:\\a\0.pdf'], ['\\\\'], ['x'.repeat(2000)]]) {
      expect(() => validateDroppedPaths(bad, 10)).toThrow(IpcValidationError);
    }
    expect(() => validateDroppedPaths(['C:\\a.pdf', 'C:\\b.pdf'], 1)).toThrow();
  });
  it('where files go: an upload, or a company and a name for a new one', () => {
    expect(validateUploadTarget(ID)).toBe(ID);
    expect(validateUploadTarget({ companyId: ID, name: ' April bills ' })).toEqual({ companyId: ID, name: 'April bills' });
    for (const bad of [null, '../x', {}, { companyId: 'a/b', name: 'a' }, { companyId: ID, name: '  ' }, { companyId: ID, name: 'x'.repeat(300) }]) {
      expect(() => validateUploadTarget(bad)).toThrow(IpcValidationError);
    }
  });
  it('strips session secrets from responses', () => {
    expect(stripSecrets({ token: 't', mfa_token: 'm', user: { id: '1' } })).toEqual({ user: { id: '1' } });
    expect(stripSecrets([1, 2])).toEqual([1, 2]);
  });
});

describe('export file names', () => {
  it('never replaces a file nobody was asked about', async () => {
    const there = new Set(['Masters.xlsx', 'Masters (2).xlsx']);
    const taken = async (n: string): Promise<boolean> => there.has(n);
    expect(await freeName('Masters.xlsx', taken)).toBe('Masters (3).xlsx');
    expect(await freeName('Other.xlsx', taken)).toBe('Other.xlsx');
    await expect(freeName('x.xlsx', async () => true)).rejects.toThrow();
  });
  it('uses the server name when safe', () => {
    expect(filenameFromDisposition('attachment; filename="Tally_Acme_20240401_1200.zip"', 'x.zip')).toBe(
      'Tally_Acme_20240401_1200.zip',
    );
    expect(filenameFromDisposition("attachment; filename*=utf-8''Tally%20A.zip", 'x.zip')).toBe('Tally A.zip');
  });
  it('neutralises paths and odd names', () => {
    expect(filenameFromDisposition('attachment; filename="..\\..\\evil.zip"', 'x.zip')).toBe('evil.zip');
    expect(filenameFromDisposition('attachment; filename="a:b?.exe"', 'x.zip')).toBe('a_b_.exe.zip');
    expect(filenameFromDisposition(null, 'fallback.zip')).toBe('fallback.zip');
    // exports are now one Excel workbook
    expect(filenameFromDisposition('attachment; filename="Tally_Acme_01-04-2026_1200.xlsx"', 'x.xlsx')).toBe(
      'Tally_Acme_01-04-2026_1200.xlsx',
    );
    expect(filenameFromDisposition('attachment; filename="Tally.XLSX"', 'x.xlsx')).toBe('Tally.xlsx');
    expect(filenameFromDisposition('attachment; filename="run.exe"', 'x.xlsx')).toBe('run.exe.xlsx');
    expect(filenameFromDisposition(null, 'fallback.xlsx')).toBe('fallback.xlsx');
    expect(filenameFromDisposition('attachment; filename=".zip"', 'fallback.zip')).toBe('fallback.zip');
    const long = filenameFromDisposition(`attachment; filename="${'a'.repeat(300)}.zip"`, 'x.zip');
    expect(long.length).toBeLessThanOrEqual(120);
    expect(long.endsWith('.zip')).toBe(true);
  });
});

describe('renderer request filter', () => {
  const page = 'file:///C:/Program%20Files/Invoice%20Parser/resources/app.asar/dist/renderer/index.html';
  it.each([
    page,
    'file:///C:/Program%20Files/Invoice%20Parser/resources/app.asar/dist/renderer/assets/index-abc.js',
    'data:image/png;base64,AAAA',
    'blob:file:///6f1c',
    'devtools://devtools/bundled/inspector.html',
  ])('allows %s', (u) => expect(isAllowedRendererRequest(u, null)).toBe(true));
  it.each([
    'http://127.0.0.1:8765/api/health',
    'https://example.com/x.png',
    'ws://127.0.0.1:8765',
    // a file URL with a host is a network share (SMB) on Windows: never from the renderer
    'file://attacker.example/share/renderer/x.png',
    'file://192.168.1.10/renderer/index.html',
    'file:///C:/Users/a/secret.pdf',
    // malformed escapes must fail closed, not throw inside the request handler
    'file:///C:/x/renderer/%E0%A4%A.png',
    'not a url',
  ])('blocks %s', (u) => expect(isAllowedRendererRequest(u, null)).toBe(false));
  it('in development allows only the dev server origin', () => {
    const dev = 'http://localhost:5173';
    expect(isAllowedRendererRequest('http://localhost:5173/src/main.tsx', dev)).toBe(true);
    expect(isAllowedRendererRequest('ws://localhost:5173/', dev)).toBe(true);
    expect(isAllowedRendererRequest('ws://localhost:5173', dev)).toBe(true);
    expect(isAllowedRendererRequest('http://localhost:51730/x', dev)).toBe(false);
    expect(isAllowedRendererRequest('ws://localhost:51730/', dev)).toBe(false);
    expect(isAllowedRendererRequest(page, dev)).toBe(false);
  });
});
