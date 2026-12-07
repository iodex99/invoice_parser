import { z } from "zod";

/** Picks the named fields from a FormData (ignoring Next's internal $ACTION_ fields). */
export function formFields(fd: FormData, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = fd.get(n);
    if (typeof v === "string") out[n] = v.trim();
  }
  return out;
}

const RUPEES_RE = /^(\d{1,13})(?:\.(\d{1,2}))?$/;

/** Parses "999", "999.5" or "999.50" rupees into integer paise without floating point. */
export function parseRupeesToPaise(text: string): number {
  const m = RUPEES_RE.exec(text.replace(/,/g, "").trim());
  if (!m) throw new Error(`"${text}" is not a rupee amount like 999 or 999.50`);
  const paise = BigInt(m[1]!) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"));
  if (paise > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("amount too large");
  return Number(paise);
}

export const rupeesField = z.string().transform((s, ctx) => {
  try {
    return parseRupeesToPaise(s);
  } catch (e) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
    return z.NEVER;
  }
});

export const optionalRupeesField = z
  .string()
  .optional()
  .transform((s, ctx) => {
    if (s === undefined || s === "") return null;
    try {
      return parseRupeesToPaise(s);
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      return z.NEVER;
    }
  });

/**
 * A whole number typed as plain digits. Not z.coerce: Number() turns "" and " " into 0 and accepts "1e3",
 * "0x1F", "+5" and "15.0", so a blank field silently became 0.
 */
export const intField = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d{1,15}$/, "must be a whole number")
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));

export function zodMessage(e: z.ZodError): string {
  return e.issues.map((i) => `${i.path.join(".") || "form"}: ${i.message}`).join("; ");
}
