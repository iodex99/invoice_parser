/**
 * Files dropped anywhere on the window, on their way to the Upload screen. Offered only once that screen is opening:
 * someone who chose to stay on a form with unsaved changes drops them again later.
 */
let waiting: File[] | null = null;
const listeners = new Set<() => void>();

export function offerFiles(files: File[]): void {
  waiting = files.length ? files : null;
  for (const l of listeners) l();
}

export function takeFiles(): File[] | null {
  const f = waiting;
  waiting = null;
  return f;
}

export function onFilesOffered(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
