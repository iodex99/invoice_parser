import { gcm } from '@noble/ciphers/aes.js';
import { describe, expect, it } from 'vitest';

import { b64urlDecode, keyFromFragment, seal } from '../src/envelope';
import { targetSize } from '../src/photo';
import { bulkSummary, choiceText, fitPages, sendLabel, summarise, takeLabel, timeLeft } from '../src/text';

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string): Uint8Array => new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));

// The same vector is opened by tests/integration/test_phone_capture.py: both sides must agree byte for byte.
const KEY = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
const NONCE = fromHex('a0a1a2a3a4a5a6a7a8a9aaab');
const VECTOR =
  'a0a1a2a3a4a5a6a7a8a9aaabe6187c3c3ee963dc160ce8bd2540e2ae11cb3c32efb6406f70b82cdbabace6137c6a53230f5f23f6';

describe('envelope', () => {
  it('reads the key from the address fragment', () => {
    const k = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
    expect(keyFromFragment(`#k=${k}`)).toEqual(KEY);
    expect(keyFromFragment('#k=short')).toBeNull();
    expect(keyFromFragment('')).toBeNull();
    expect(keyFromFragment(`#x=${k}`)).toBeNull();
    expect(b64urlDecode('not base64!')).toBeNull();
  });

  it('seals header and payload with the sequence number in the authenticated data', () => {
    const body = seal(KEY, 7, { action: 'page' }, new Uint8Array([1, 2, 3]), NONCE);
    expect(hex(body)).toBe(VECTOR);
    const plain = gcm(KEY, NONCE, new TextEncoder().encode('ip-capture-v1|7')).decrypt(body.slice(12));
    const len = new DataView(plain.buffer, plain.byteOffset).getUint32(0, false);
    expect(new TextDecoder().decode(plain.slice(4, 4 + len))).toBe('{"action":"page"}');
    expect(Array.from(plain.slice(4 + len))).toEqual([1, 2, 3]);
  });

  it('cannot be opened under another sequence number', () => {
    const body = seal(KEY, 7, { action: 'page' }, new Uint8Array([1]), NONCE);
    expect(() => gcm(KEY, NONCE, new TextEncoder().encode('ip-capture-v1|8')).decrypt(body.slice(12))).toThrow();
  });

  it('refuses a key or nonce of the wrong size', () => {
    expect(() => seal(KEY.slice(1), 1, {}, new Uint8Array(0), NONCE)).toThrow();
    expect(() => seal(KEY, 1, {}, new Uint8Array(0), NONCE.slice(1))).toThrow();
  });
});

describe('photo size', () => {
  it('keeps a 12 MP photo whole and scales larger ones down', () => {
    expect(targetSize(4032, 3024)).toEqual({ width: 4032, height: 3024 });
    expect(targetSize(8160, 6120)).toEqual({ width: 4096, height: 3072 });
    expect(targetSize(3000, 9000)).toEqual({ width: 1365, height: 4096 });
  });
});

describe('wording', () => {
  it('labels buttons and time', () => {
    expect(takeLabel(0)).toBe('Take photo of page 1');
    expect(takeLabel(2)).toBe('Add page 3');
    expect(sendLabel(1)).toBe('Send invoice (1 page)');
    expect(sendLabel(3)).toBe('Send invoice (3 pages)');
    expect(timeLeft(605)).toBe('Ends in 10:05');
    expect(timeLeft(-3)).toBe('Ends in 0:00');
  });

  it('summarises a page', () => {
    const base = { busy: false, error: null, serverId: 'p1', problems: [] };
    expect(summarise({ ...base, busy: true }).tone).toBe('busy');
    expect(summarise({ ...base, serverId: null }).label).toBe('Not sent');
    expect(summarise({ ...base, problems: [{ code: 'blurry', severity: 'retake' }] }).label).toBe('Retake advised');
    expect(summarise({ ...base, problems: [{ code: 'glare', severity: 'warning' }] }).label).toBe('Usable');
    expect(summarise(base).label).toBe('Good');
  });
});

describe('several photos chosen at once', () => {
  it('keeps only as many pages as an invoice can hold', () => {
    expect(fitPages(4, 0, 10)).toEqual({ take: 4, dropped: 0 });
    expect(fitPages(6, 7, 10)).toEqual({ take: 3, dropped: 3 });
    expect(fitPages(2, 10, 10)).toEqual({ take: 0, dropped: 2 });
  });

  it('asks whether they are pages or separate invoices', () => {
    expect(choiceText(5)).toBe('You chose 5 photos. Are they the pages of one invoice, or 5 separate invoices?');
  });

  it('sums up what was sent, what failed and what to check', () => {
    expect(bulkSummary({ sent: 6, failed: 0, notTried: 0, hardToRead: 0 })).toBe('6 invoices sent.');
    expect(bulkSummary({ sent: 1, failed: 0, notTried: 0, hardToRead: 1 })).toBe(
      '1 invoice sent. 1 photo looks hard to read; check it on the computer.',
    );
    expect(bulkSummary({ sent: 3, failed: 2, notTried: 4, hardToRead: 2 })).toBe(
      '3 invoices sent. 2 photos look hard to read; check them on the computer. 2 could not be sent; choose them ' +
        'again. 4 not sent: this code takes no more. Make a new one for the rest.',
    );
    expect(bulkSummary({ sent: 0, failed: 1, notTried: 0, hardToRead: 0 })).toBe(
      'No invoice was sent. 1 could not be sent; choose it again.',
    );
  });
});
