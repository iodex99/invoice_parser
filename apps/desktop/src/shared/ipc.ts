/** The typed bridge between renderer and main. The renderer only ever sees `window.ip` (see preload). */
import type { ApiErrorDetail, ImportedPerson, TallyMastersSuggestion, User } from '@invoice-parser/shared-types';
import type { HttpMethod, Query } from './allowlist';

export const CH = {
  request: 'ip:request',
  health: 'ip:health',
  setup: 'ip:setup',
  login: 'ip:login',
  loginMfa: 'ip:login-mfa',
  logout: 'ip:logout',
  pageImage: 'ip:page-image',
  upload: 'ip:upload',
  uploadPaths: 'ip:upload-paths',
  saveExport: 'ip:save-export',
  showSavedFile: 'ip:show-saved-file',
  copyText: 'ip:copy-text',
  readTallyMasters: 'ip:read-tally-masters',
  saveUsersTemplate: 'ip:save-users-template',
  readUsersFile: 'ip:read-users-file',
  appInfo: 'ip:app-info',
  restartUpdated: 'ip:restart-updated',
  // main -> renderer events
  sessionExpired: 'ip:session-expired',
  uploadProgress: 'ip:upload-progress',
} as const;

/** Results never throw across IPC; failures carry the API's error detail. */
export type Result<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: ApiErrorDetail };

export type LoginResult = { mfaRequired: true } | { mfaRequired: false; user: User };

export interface UploadProgress {
  batchId: string;
  sent: number;
  total: number;
}

/** Where files go: an upload already there, or a new one, made only once there are files to put in it. */
export type UploadTarget = string | { companyId: string; name: string };

export interface UploadOutcome {
  cancelled: boolean;
  /** The upload the files went into. */
  batch?: { id: string; name: string };
  accepted: number;
  rejected: { name: string; reason: string }[];
  failed: { name: string; reason: string }[];
}

export interface SaveOutcome {
  cancelled: boolean;
  path?: string;
  /** The masters file, saved in the same folder when it was asked for too. */
  mastersPath?: string;
}

export type ExportPart = 'vouchers' | 'masters';

export type TallyMastersOutcome = { cancelled: true } | { cancelled: false; suggestion: TallyMastersSuggestion };

export type UsersFileOutcome = { cancelled: true } | { cancelled: false; name: string; people: ImportedPerson[] };

export interface AppInfo {
  version: string;
  apiBase: string;
  packaged: boolean;
}

export interface IpBridge {
  request<T = unknown>(method: HttpMethod, path: string, body?: unknown, query?: Query): Promise<Result<T>>;
  health(): Promise<Result<unknown>>;
  setup(username: string, displayName: string, password: string): Promise<Result<User>>;
  login(username: string, password: string): Promise<Result<LoginResult>>;
  loginMfa(code: string): Promise<Result<User>>;
  logout(): Promise<Result<null>>;
  pageImage(docId: string, page: number, dpi: number): Promise<Result<string>>;
  chooseAndUploadFiles(target: UploadTarget): Promise<Result<UploadOutcome>>;
  /** Upload files dropped onto the window (the preload resolves them to paths; the renderer never sees paths). */
  uploadDroppedFiles(target: UploadTarget, files: File[]): Promise<Result<UploadOutcome>>;
  /**
   * Save an export's vouchers workbook, or (`masters`) the masters to import before it. With `mastersSha256`, the
   * masters file is saved next to the vouchers, so one question about where to save covers both.
   */
  saveExport(
    exportId: string,
    sha256?: string,
    part?: ExportPart,
    mastersSha256?: string,
  ): Promise<Result<SaveOutcome>>;
  /** Show a file this window saved (an export) in Explorer or Finder. Any other path is refused. */
  showSavedFile(path: string): Promise<Result<null>>;
  /** Put plain text on the clipboard (the window has no clipboard permission of its own). */
  copyText(text: string): Promise<Result<null>>;
  /**
   * Choose TallyPrime exports (JSON), masters and transactions; the service on this server reads them and suggests
   * the details. Transactions alone need the masters read before: for `companyId`, or in the reading `previous`.
   */
  chooseTallyMasters(companyId?: string, previous?: string): Promise<Result<TallyMastersOutcome>>;
  /** Save the Users template (Excel or CSV) where the Firm Admin chooses. */
  saveUsersTemplate(kind: 'xlsx' | 'csv'): Promise<Result<SaveOutcome>>;
  /** Choose a filled-in Users template; the service reads and checks it. Nobody is created. */
  chooseUsersFile(): Promise<Result<UsersFileOutcome>>;
  appInfo(): Promise<AppInfo>;
  /**
   * After the server installed version `version`: sign out and start that version of the app (installed next to
   * this one), closing this one. Fails, and leaves the app open, when that version is not on this computer.
   */
  restartUpdated(version: string): Promise<Result<null>>;
  onSessionExpired(cb: (reason: string) => void): () => void;
  onUploadProgress(cb: (p: UploadProgress) => void): () => void;
}
