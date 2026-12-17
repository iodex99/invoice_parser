/**
 * Restarting into a newly installed version.
 *
 * The server installer puts each version of the app in a folder of its own, <install dir>\app-<version>, because
 * Windows does not let a running program's files be replaced (installer/windows/InvoiceParser.nsi). After an
 * update the running app is still the old one; it restarts from the new version's folder, next to its own.
 */
import { basename, dirname, join } from 'node:path';

/** Release versions as the installer stamps them (the same rule as the update task's). */
const VERSION = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.+-]{1,64})?$/;

export function isReleaseVersion(v: unknown): v is string {
  return typeof v === 'string' && VERSION.test(v) && !v.includes('..');
}

/**
 * Where version `version` of this app is installed, given this app's own executable path, or null when this app
 * does not run from a versioned folder (a development build) or the version is not a release version.
 */
export function updatedAppPath(execPath: string, version: unknown): string | null {
  if (!isReleaseVersion(version)) return null;
  const ownDir = dirname(execPath);
  if (!/^app-/i.test(basename(ownDir))) return null;
  return join(dirname(ownDir), `app-${version}`, basename(execPath));
}
