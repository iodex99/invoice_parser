/**
 * The encrypted envelope every phone request travels in. It must match local_api/capture.py (seal/open_envelope).
 *
 *   body = nonce (12 bytes) || AES-256-GCM(key, nonce, aad = "ip-capture-v1|<seq>")(
 *            header length (4 bytes, big-endian) || header JSON (UTF-8) || payload)
 *
 * The key comes from the page address's fragment (#k=...), which the browser never sends to the server. Web
 * Crypto is not available on a plain-HTTP office address, so AES-GCM comes from @noble/ciphers (audited, MIT).
 */
import { gcm } from '@noble/ciphers/aes.js';

export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
const AAD_PREFIX = 'ip-capture-v1|';

export type Header = Record<string, unknown>;

export function b64urlDecode(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    return null;
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** The session key from the address fragment ("#k=<base64url>"), or null when it is missing or malformed. */
export function keyFromFragment(hash: string): Uint8Array | null {
  const m = /^#k=([A-Za-z0-9_-]{43})$/.exec(hash);
  if (!m || m[1] === undefined) return null;
  const key = b64urlDecode(m[1]);
  return key !== null && key.length === KEY_BYTES ? key : null;
}

export function seal(
  key: Uint8Array,
  seq: number,
  header: Header,
  payload: Uint8Array,
  nonce: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (key.length !== KEY_BYTES) throw new Error('bad key');
  if (nonce.length !== NONCE_BYTES) throw new Error('bad nonce');
  const enc = new TextEncoder();
  const head = enc.encode(JSON.stringify(header));
  const plain = new Uint8Array(4 + head.length + payload.length);
  new DataView(plain.buffer).setUint32(0, head.length, false);
  plain.set(head, 4);
  plain.set(payload, 4 + head.length);
  const sealed = gcm(key, nonce, enc.encode(`${AAD_PREFIX}${seq}`)).encrypt(plain);
  const out = new Uint8Array(NONCE_BYTES + sealed.length);
  out.set(nonce, 0);
  out.set(sealed, NONCE_BYTES);
  return out;
}

export function randomNonce(): Uint8Array {
  const n = new Uint8Array(NONCE_BYTES);
  crypto.getRandomValues(n); // available on plain-HTTP pages, unlike crypto.subtle
  return n;
}
