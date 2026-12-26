/** IPC handlers. Every argument from the renderer is treated as untrusted and validated here. */
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import type { Batch, ImportedPerson, TallyMastersSuggestion, UploadResult } from '@invoice-parser/shared-types';
import {
  IpcValidationError,
  validateDroppedPaths,
  validateId,
  validateInt,
  validateRequest,
  validateSha256,
  validateString,
  validateUploadTarget,
} from '../shared/allowlist';
import {
  CH,
  type AppInfo,
  type Result,
  type SaveOutcome,
  type ExportPart,
  type TallyMastersOutcome,
  type UploadOutcome,
  type UploadTarget,
  type UsersFileOutcome,
} from '../shared/ipc';
import { filenameFromDisposition, freeName } from '../shared/filename';
import { ApiClient, failure } from './api-client';
import { isReleaseVersion, updatedAppPath } from './relaunch';

const UPLOAD_EXTENSIONS = ['pdf', 'png', 'jpg', 'jpeg', 'tif', 'tiff', 'bmp', 'webp'];
const MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
};
const MAX_FILES = 1000;
const FILES_PER_REQUEST = 10;
const MAX_PAGE_IMAGE_BYTES = 40 * 1024 * 1024;
const MAX_EXPORT_BYTES = 1024 * 1024 * 1024;
const MAX_TALLY_BYTES = 512 * 1024 * 1024; // a year of vouchers is large: about 30 KB each in the file
const MAX_TALLY_FILES = 10;
const MAX_USERS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_USERS_TEMPLATE_BYTES = 10 * 1024 * 1024;

export interface IpcContext {
  api: ApiClient;
  getWindow: () => BrowserWindow | null;
  isTrustedUrl: (url: string) => boolean;
}

/** Only the app's own page in the main window may call in; anything else (a stray frame, devtools) is refused. */
function trusted(ctx: IpcContext, e: IpcMainInvokeEvent): boolean {
  const win = ctx.getWindow();
  const frameUrl = e.senderFrame?.url ?? '';
  return !!win && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame && ctx.isTrustedUrl(frameUrl);
}

type Handler = (e: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>;

function handle(ctx: IpcContext, channel: string, fn: Handler): void {
  ipcMain.handle(channel, async (e, ...args: unknown[]) => {
    if (!trusted(ctx, e)) return failure(0, 'forbidden_sender', 'Request refused.');
    try {
      return await fn(e, ...args);
    } catch (err) {
      if (err instanceof IpcValidationError) return failure(0, 'invalid_ipc', err.message);
      console.error(`[ipc] ${channel} failed:`, err instanceof Error ? err.message : err);
      return failure(0, 'client_error', 'Something went wrong in the app. Try again.');
    }
  });
}

async function upload(ctx: IpcContext, target: UploadTarget): Promise<Result<UploadOutcome>> {
  const win = ctx.getWindow();
  if (!win) return failure(0, 'no_window', 'No window.');
  const pick = await dialog.showOpenDialog(win, {
    title: 'Choose invoices to upload',
    properties: ['openFile', 'multiSelections', 'dontAddToRecent'],
    filters: [{ name: 'Invoices (PDF or image)', extensions: UPLOAD_EXTENSIONS }],
  });
  if (pick.canceled || pick.filePaths.length === 0) {
    return { ok: true, status: 200, data: { cancelled: true, accepted: 0, rejected: [], failed: [] } };
  }
  return sendFiles(ctx, win, target, pick.filePaths);
}

async function sendFiles(
  ctx: IpcContext,
  win: BrowserWindow,
  target: UploadTarget,
  filePaths: string[],
): Promise<Result<UploadOutcome>> {
  const outcome: UploadOutcome = { cancelled: false, accepted: 0, rejected: [], failed: [] };
  const paths: string[] = [];
  for (const p of filePaths) {
    if (paths.length >= MAX_FILES) {
      outcome.failed.push({ name: basename(p), reason: `Only ${MAX_FILES} files can be added at a time.` });
    } else if (!UPLOAD_EXTENSIONS.includes(extname(p).slice(1).toLowerCase())) {
      outcome.failed.push({ name: basename(p), reason: 'Not a PDF or image file.' });
    } else {
      paths.push(p);
    }
  }
  if (paths.length === 0) return { ok: true, status: 200, data: outcome };
  // a new upload is made only now that it has files, so changing one's mind leaves no empty one behind
  let batchId: string;
  if (typeof target === 'string') batchId = target;
  else {
    const made = await ctx.api.json<Batch>('POST', `/api/companies/${target.companyId}/batches`, { body: { name: target.name } });
    if (!made.ok) return made;
    batchId = made.data.id;
    outcome.batch = { id: made.data.id, name: made.data.name };
  }
  const total = paths.length;
  let sent = 0;
  const progress = (): void => win.webContents.send(CH.uploadProgress, { batchId, sent, total });
  progress();
  for (let i = 0; i < paths.length; i += FILES_PER_REQUEST) {
    const group = paths.slice(i, i + FILES_PER_REQUEST);
    const form = new FormData();
    for (const p of group) {
      const ext = extname(p).toLowerCase();
      const info = await stat(p).catch(() => null);
      if (!info?.isFile()) {
        outcome.failed.push({ name: basename(p), reason: info ? 'Not a file.' : 'File not found.' });
        continue;
      }
      // file-backed blob: read lazily while streaming, not loaded into memory up front
      form.append('files', await openAsBlob(p, { type: MIME[ext] ?? 'application/octet-stream' }), basename(p));
    }
    if (![...form.keys()].length) continue;
    const r = await ctx.api.raw('POST', `/api/batches/${batchId}/files`, { rawBody: form, timeoutMs: 15 * 60_000 });
    if (!r.ok) {
      if (outcome.accepted === 0 && outcome.rejected.length === 0) return r;
      for (const p of paths.slice(i)) outcome.failed.push({ name: basename(p), reason: r.error.message });
      break;
    }
    const data = (await r.res.json()) as UploadResult;
    outcome.accepted += data.accepted.length;
    outcome.rejected.push(...data.rejected);
    sent += group.length;
    progress();
  }
  return { ok: true, status: 200, data: outcome };
}

/** Files this app saved in this run; only these may be shown in Explorer (the renderer cannot name others). */
const savedFiles = new Set<string>();

async function fetchExport(
  ctx: IpcContext,
  exportId: string,
  sha256: string | null,
  part: ExportPart,
): Promise<{ ok: true; buf: Buffer; name: string } | Extract<Result<never>, { ok: false }>> {
  const r = await ctx.api.raw('GET', `/api/exports/${exportId}/download`, {
    query: [['part', part]],
    timeoutMs: 10 * 60_000,
  });
  if (!r.ok) return r;
  const len = Number(r.res.headers.get('content-length') ?? '0');
  if (len > MAX_EXPORT_BYTES) return failure(0, 'too_large', 'The export is too large to download.');
  const buf = Buffer.from(await r.res.arrayBuffer());
  if (sha256) {
    const got = createHash('sha256').update(buf).digest('hex');
    if (got !== sha256) {
      return failure(0, 'checksum_mismatch', 'The downloaded file does not match the export checksum. Try again.');
    }
  }
  const name = filenameFromDisposition(r.res.headers.get('content-disposition'), `Tally_export_${exportId.slice(0, 8)}.xlsx`);
  return { ok: true, buf, name };
}

async function saveExport(
  ctx: IpcContext,
  exportId: string,
  sha256: string | null,
  part: ExportPart,
  mastersSha256: string | null,
): Promise<Result<SaveOutcome>> {
  const win = ctx.getWindow();
  if (!win) return failure(0, 'no_window', 'No window.');
  // both files are fetched and checked before the person is asked where to save them
  const file = await fetchExport(ctx, exportId, sha256, part);
  if (!file.ok) return file;
  const masters = mastersSha256 && part === 'vouchers' ? await fetchExport(ctx, exportId, mastersSha256, 'masters') : null;
  if (masters && !masters.ok) return masters;
  const excel = file.name.toLowerCase().endsWith('.xlsx');
  const choice = await dialog.showSaveDialog(win, {
    title: masters
      ? 'Save the vouchers file (the masters file is saved next to it)'
      : part === 'masters'
        ? 'Save the masters file'
        : excel
          ? 'Save the Excel file for Tally'
          : 'Save Tally import package',
    defaultPath: join(app.getPath('downloads'), file.name),
    filters: [excel ? { name: 'Excel workbook', extensions: ['xlsx'] } : { name: 'Zip package', extensions: ['zip'] }],
    properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
  });
  if (choice.canceled || !choice.filePath) return { ok: true, status: 200, data: { cancelled: true } };
  await writeFile(choice.filePath, file.buf);
  savedFiles.add(choice.filePath);
  if (!masters) return { ok: true, status: 200, data: { cancelled: false, path: choice.filePath } };
  // nobody was asked about replacing this one, so it never does: "… (2).xlsx" when the name is taken
  const folder = dirname(choice.filePath);
  const name = await freeName(masters.name, (n) =>
    stat(join(folder, n)).then(
      () => true,
      () => false,
    ),
  );
  const mastersPath = join(folder, name);
  try {
    await writeFile(mastersPath, masters.buf, { flag: 'wx' });
  } catch {
    return failure(
      0,
      'masters_not_saved',
      `The vouchers file was saved as ${choice.filePath}, but the masters file could not be saved next to it. Open How to import it, in the ⋯ menu of this export, and click Download masters file.`,
    );
  }
  savedFiles.add(mastersPath);
  return { ok: true, status: 200, data: { cancelled: false, path: choice.filePath, mastersPath } };
}

/**
 * Send TallyPrime exports to the service on the firm's server, which reads them. Nothing goes elsewhere.
 * Masters (All Masters, or its parts) and transactions of one company, together or one after the other.
 */
async function readTallyMasters(
  ctx: IpcContext,
  companyId: string | null,
  previous: string | null,
): Promise<Result<TallyMastersOutcome>> {
  const win = ctx.getWindow();
  if (!win) return failure(0, 'no_window', 'No window.');
  const pick = await dialog.showOpenDialog(win, {
    title: 'Choose the files exported from TallyPrime (masters and transactions)',
    properties: ['openFile', 'multiSelections', 'dontAddToRecent'],
    filters: [{ name: 'TallyPrime export (JSON)', extensions: ['json'] }],
  });
  if (pick.canceled || pick.filePaths.length === 0) return { ok: true, status: 200, data: { cancelled: true } };
  if (pick.filePaths.length > MAX_TALLY_FILES) {
    return failure(0, 'too_many_files', `Choose at most ${MAX_TALLY_FILES} files at a time.`);
  }
  const form = new FormData();
  if (companyId) form.append('company_id', companyId);
  if (previous) form.append('previous', previous);
  let total = 0;
  for (const p of pick.filePaths) {
    const info = await stat(p).catch(() => null);
    if (!info?.isFile()) return failure(0, 'not_found', `File not found: ${basename(p)}`);
    total += info.size;
    if (total > MAX_TALLY_BYTES) return failure(0, 'too_large', 'These files are larger than 512 MB in all. Export a shorter period.');
    form.append('files', await openAsBlob(p, { type: 'application/json' }), basename(p));
  }
  const r = await ctx.api.raw('POST', '/api/tally-masters', { rawBody: form, timeoutMs: 15 * 60_000 });
  if (!r.ok) return r;
  const suggestion = (await r.res.json()) as TallyMastersSuggestion;
  return { ok: true, status: 200, data: { cancelled: false, suggestion } };
}

/** Save the Users template (Excel or CSV) made by the service, where the Firm Admin chooses. */
async function saveUsersTemplate(ctx: IpcContext, kind: 'xlsx' | 'csv'): Promise<Result<SaveOutcome>> {
  const win = ctx.getWindow();
  if (!win) return failure(0, 'no_window', 'No window.');
  const r = await ctx.api.raw('GET', '/api/users/import-template', { query: [['format', kind]], timeoutMs: 60_000 });
  if (!r.ok) return r;
  const buf = Buffer.from(await r.res.arrayBuffer());
  if (buf.length > MAX_USERS_TEMPLATE_BYTES) return failure(0, 'too_large', 'The template is too large.');
  const choice = await dialog.showSaveDialog(win, {
    title: 'Save the Users template',
    defaultPath: join(app.getPath('downloads'), `Users_template.${kind}`),
    filters: [kind === 'xlsx' ? { name: 'Excel workbook', extensions: ['xlsx'] } : { name: 'CSV', extensions: ['csv'] }],
    properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
  });
  if (choice.canceled || !choice.filePath) return { ok: true, status: 200, data: { cancelled: true } };
  await writeFile(choice.filePath, buf);
  savedFiles.add(choice.filePath);
  return { ok: true, status: 200, data: { cancelled: false, path: choice.filePath } };
}

/** Send a filled-in Users template to the service on the firm's server, which reads and checks it. */
async function readUsersFile(ctx: IpcContext): Promise<Result<UsersFileOutcome>> {
  const win = ctx.getWindow();
  if (!win) return failure(0, 'no_window', 'No window.');
  const pick = await dialog.showOpenDialog(win, {
    title: 'Choose the filled-in Users file',
    properties: ['openFile', 'dontAddToRecent'],
    filters: [{ name: 'Excel workbook or CSV', extensions: ['xlsx', 'csv'] }],
  });
  const path = pick.filePaths[0];
  if (pick.canceled || !path) return { ok: true, status: 200, data: { cancelled: true } };
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return failure(0, 'not_found', `File not found: ${basename(path)}`);
  if (info.size > MAX_USERS_FILE_BYTES) {
    return failure(0, 'too_large', 'The file is larger than 2 MB. Keep only the Users sheet and try again.');
  }
  const form = new FormData();
  form.append('file', await openAsBlob(path, { type: 'application/octet-stream' }), basename(path));
  const r = await ctx.api.raw('POST', '/api/users/import', { rawBody: form, timeoutMs: 120_000 });
  if (!r.ok) return r;
  const data = (await r.res.json()) as { people: ImportedPerson[] };
  return { ok: true, status: 200, data: { cancelled: false, name: basename(path), people: data.people } };
}

async function pageImage(ctx: IpcContext, docId: string, page: number, dpi: number): Promise<Result<string>> {
  const r = await ctx.api.raw('GET', `/api/documents/${docId}/pages/${page}`, {
    query: [['dpi', String(dpi)]],
    timeoutMs: 120_000,
  });
  if (!r.ok) return r;
  const type = (r.res.headers.get('content-type') ?? '').split(';')[0]?.trim();
  if (type !== 'image/png') return failure(r.res.status, 'bad_response', 'The page image could not be read.');
  const buf = Buffer.from(await r.res.arrayBuffer());
  if (buf.length > MAX_PAGE_IMAGE_BYTES) return failure(0, 'too_large', 'The page image is too large.');
  return { ok: true, status: 200, data: `data:image/png;base64,${buf.toString('base64')}` };
}

export function registerIpc(ctx: IpcContext): void {
  const { api } = ctx;

  handle(ctx, CH.request, async (_e, method, path, body, query) => {
    const v = validateRequest(method, path, body, query);
    const slow = v.method === 'POST' && /\/(exports|backups|license\/|updates\/check|users\/bulk)/.test(v.path);
    return api.json(v.method, v.path, { body: v.body, query: v.query, timeoutMs: slow ? 10 * 60_000 : 60_000 });
  });

  handle(ctx, CH.health, async () => api.json('GET', '/api/health', { auth: false, timeoutMs: 10_000 }));

  handle(ctx, CH.setup, async (_e, username, displayName, password) =>
    api.setup(validateString(username, 64, 1), validateString(displayName, 128, 1), validateString(password, 256, 1)),
  );

  handle(ctx, CH.login, async (_e, username, password) =>
    api.login(validateString(username, 64, 1), validateString(password, 256, 1)),
  );

  handle(ctx, CH.loginMfa, async (_e, code) => api.loginMfa(validateString(code, 32, 1)));

  handle(ctx, CH.logout, async () => api.logout());

  handle(ctx, CH.pageImage, async (_e, docId, page, dpi) =>
    pageImage(ctx, validateId(docId), validateInt(page, 0, 10_000), validateInt(dpi, 50, 200)),
  );

  handle(ctx, CH.upload, async (_e, target) => upload(ctx, validateUploadTarget(target)));

  handle(ctx, CH.uploadPaths, async (_e, target, paths) => {
    const win = ctx.getWindow();
    if (!win) return failure(0, 'no_window', 'No window.');
    return sendFiles(ctx, win, validateUploadTarget(target), validateDroppedPaths(paths, 5 * MAX_FILES));
  });

  handle(ctx, CH.saveExport, async (_e, exportId, sha256, part, mastersSha256) =>
    saveExport(
      ctx,
      validateId(exportId),
      validateSha256(sha256),
      part === 'masters' ? 'masters' : 'vouchers',
      validateSha256(mastersSha256),
    ),
  );

  handle(ctx, CH.showSavedFile, async (_e, path) => {
    const p = validateString(path, 4096, 1);
    if (!savedFiles.has(p)) return failure(0, 'not_saved_here', 'That file was not saved by this window.');
    shell.showItemInFolder(p);
    return { ok: true, status: 200, data: null };
  });

  handle(ctx, CH.copyText, async (_e, text) => {
    clipboard.writeText(validateString(text, 20_000, 1));
    return { ok: true, status: 200, data: null };
  });

  handle(ctx, CH.readTallyMasters, async (_e, companyId, previous) =>
    readTallyMasters(ctx, companyId == null ? null : validateId(companyId), previous == null ? null : validateId(previous)),
  );

  handle(ctx, CH.saveUsersTemplate, async (_e, kind) => {
    if (kind !== 'xlsx' && kind !== 'csv') throw new IpcValidationError('Unknown template type.');
    return saveUsersTemplate(ctx, kind);
  });

  handle(ctx, CH.readUsersFile, async () => readUsersFile(ctx));

  handle(ctx, CH.restartUpdated, async (_e, version): Promise<Result<null>> => {
    if (!isReleaseVersion(version)) throw new IpcValidationError('Invalid version.');
    const target = app.isPackaged ? updatedAppPath(process.execPath, version) : null;
    const found = target ? await stat(target).then((s) => s.isFile(), () => false) : false;
    if (!target || !found) {
      return failure(
        0,
        'restart_unavailable',
        `Version ${version} of the app is not on this computer yet. Close Invoice Parser and open it again from the Start menu.`,
      );
    }
    await ctx.api.logout().catch(() => undefined);
    app.relaunch({ execPath: target, args: [] });
    // after this reply reaches the window
    setTimeout(() => app.quit(), 200);
    return { ok: true, status: 200, data: null };
  });

  handle(ctx, CH.appInfo, async (): Promise<AppInfo> => ({
    version: app.getVersion(),
    apiBase: api.base,
    packaged: app.isPackaged,
  }));
}
