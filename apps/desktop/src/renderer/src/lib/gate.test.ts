import { describe, expect, it } from 'vitest';
import { createGate } from './gate';

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createGate (one submit at a time)', () => {
  it('ignores a second call while the first is still running', async () => {
    const gate = createGate();
    const d = deferred();
    let calls = 0;
    const first = gate.run(() => {
      calls++;
      return d.promise;
    });
    const second = gate.run(async () => {
      calls++;
    });
    expect(gate.busy).toBe(true);
    expect(await second).toBe(false);
    d.resolve();
    expect(await first).toBe(true);
    expect(calls).toBe(1);
    expect(gate.busy).toBe(false);
    expect(await gate.run(async () => undefined)).toBe(true);
  });

  it('opens again after a failure and passes the error on', async () => {
    const gate = createGate();
    await expect(gate.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(gate.busy).toBe(false);
    expect(await gate.run(async () => undefined)).toBe(true);
  });
});
