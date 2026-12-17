/**
 * Every API call the screens make must be on the main process's route allowlist: a call missing from it is
 * refused at run time, and the screen quietly shows nothing. This reads the renderer's source for calls through
 * get/post/patch/del/api with a literal path and checks each against the allowlist.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isAllowedRoute } from './allowlist';

const RENDERER = fileURLToPath(new URL('../renderer/src', import.meta.url));
const ID = '0123456789abcdef0123456789abcdef';
const METHOD: Record<string, string> = { get: 'GET', post: 'POST', patch: 'PATCH', del: 'DELETE' };

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

/** The words a variable can be, from its declared type in the same file (`action: 'pause' | 'resume'`). */
function wordsOf(text: string, name: string): string[] | null {
  const m = new RegExp(`\\b${name}\\s*:\\s*((?:'[^']+'\\s*\\|?\\s*)+)`).exec(text);
  return m ? [...m[1]!.matchAll(/'([^']+)'/g)].map((w) => w[1]!) : null;
}

function callsIn(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const short = /\b(get|post|patch|del)(?:<[^(]*>)?\(\s*(['`])(\/api\/[^'`]*)\2/g;
  const long = /\bapi(?:<[^(]*>)?\(\s*'(GET|POST|PATCH|DELETE)',\s*(['`])(\/api\/[^'`]*)\2/g;
  for (const m of text.matchAll(short)) out.push([METHOD[m[1]!]!, m[3]!]);
  for (const m of text.matchAll(long)) out.push([m[1]!, m[3]!]);
  return out.flatMap(([method, raw]) => {
    let paths = [raw.split('?')[0]!];
    // a variable typed as a set of words is each of them; any other value (an id) is one path segment
    for (const t of raw.matchAll(/\$\{([A-Za-z_]\w*)\}/g)) {
      const words = wordsOf(text, t[1]!);
      if (words) paths = paths.flatMap((p) => words.map((w) => p.replace(t[0], w)));
    }
    return paths.map((p): [string, string] => [method, p.replace(/\$\{[^}]*\}/g, ID)]);
  });
}

describe('API calls made by the screens', () => {
  const calls = sources(RENDERER).flatMap((f) => callsIn(readFileSync(f, 'utf8')).map(([m, p]) => ({ f, m, p })));

  it('finds the calls it checks', () => {
    expect(calls.length).toBeGreaterThan(50);
    expect(calls.some((c) => c.m === 'GET' && c.p === '/api/capture/network')).toBe(true);
  });

  it('are all on the allowlist', () => {
    const refused = calls.filter((c) => !isAllowedRoute(c.m, c.p)).map((c) => `${c.m} ${c.p}  (${c.f})`);
    expect(refused).toEqual([]);
  });
});
