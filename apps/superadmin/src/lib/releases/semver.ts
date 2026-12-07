import { SEMVER_RE } from "../schemas";

interface Parsed {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

function parse(v: string): Parsed {
  if (!SEMVER_RE.test(v)) throw new Error(`invalid semver ${v}`);
  const [core = "", ...rest] = v.split("+")[0]!.split("-");
  const [major, minor, patch] = core.split(".").map(Number) as [number, number, number];
  const preText = rest.join("-");
  return { major, minor, patch, pre: preText ? preText.split(".") : [] };
}

/** Semantic-version precedence (build metadata ignored). Returns <0, 0 or >0. */
export function compareSemver(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  for (const k of ["major", "minor", "patch"] as const) {
    if (x[k] !== y[k]) return x[k] - y[k];
  }
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      if (Number(p) !== Number(q)) return Number(p) - Number(q);
    } else if (pn !== qn) {
      return pn ? -1 : 1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}
