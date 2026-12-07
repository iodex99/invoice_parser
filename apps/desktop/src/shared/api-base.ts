/**
 * The API base URL. Configurable only through the IP_API_URL environment variable and only to a loopback
 * address: the desktop client runs on the firm server (over RDP) next to the local service and must never be
 * pointed at another machine.
 */
export const DEFAULT_API_URL = 'http://127.0.0.1:8765';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class ApiBaseError extends Error {}

/** Returns the normalised origin (scheme://host:port) or throws ApiBaseError. */
export function resolveApiBase(raw: string | undefined): string {
  const value = (raw ?? '').trim() || DEFAULT_API_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ApiBaseError(`IP_API_URL is not a valid URL: ${value}`);
  }
  if (url.protocol !== 'http:') {
    throw new ApiBaseError('IP_API_URL must use http:// on the loopback interface.');
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new ApiBaseError(`IP_API_URL must point to this computer (127.0.0.1), not ${url.hostname}.`);
  }
  if (url.username || url.password) {
    throw new ApiBaseError('IP_API_URL must not contain credentials.');
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new ApiBaseError('IP_API_URL must be an origin only, e.g. http://127.0.0.1:8765');
  }
  return url.origin;
}
