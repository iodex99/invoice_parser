/** The app's screens and what each is opened with. */
export type Route =
  | { name: 'dashboard' }
  | { name: 'companies'; edit?: string }
  | { name: 'batches' }
  | { name: 'queue'; status?: string[]; batchId?: string; q?: string; sort?: string }
  | { name: 'review'; docId: string; queue: string[] }
  | { name: 'exports' }
  | { name: 'users' }
  | { name: 'account' }
  | { name: 'audit' }
  | { name: 'backups' }
  | { name: 'license' }
  | { name: 'privacy' }
  | { name: 'help'; guide?: string };
