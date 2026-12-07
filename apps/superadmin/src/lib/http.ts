import type { z } from "zod";

export interface ApiError {
  error: string;
  message?: string;
}

const NO_STORE = { "Cache-Control": "no-store" };

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...NO_STORE, ...headers },
  });
}

export function apiError(status: number, error: string, message?: string, headers: Record<string, string> = {}): Response {
  const body: ApiError = message ? { error, message } : { error };
  return json(body, status, headers);
}

export const MAX_JSON_BODY_BYTES = 4096;

/** Reads the raw body with a size cap. Returns null if it is too large. */
export async function readBodyBytes(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return null;
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export type ParseResult<T> = { ok: true; data: T } | { ok: false; response: Response };

/** Parses a JSON request body against a strict zod schema; any problem is a 400. */
export async function parseJsonBody<S extends z.ZodTypeAny>(req: Request, schema: S, maxBytes = MAX_JSON_BODY_BYTES): Promise<ParseResult<z.infer<S>>> {
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(type)) {
    return { ok: false, response: apiError(400, "bad_request", "Content-Type must be application/json") };
  }
  const bytes = await readBodyBytes(req, maxBytes);
  if (bytes === null) return { ok: false, response: apiError(413, "payload_too_large") };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, response: apiError(400, "bad_request", "body is not valid JSON") };
  }
  return parseValue(value, schema);
}

export function parseValue<S extends z.ZodTypeAny>(value: unknown, schema: S): ParseResult<z.infer<S>> {
  const result = schema.safeParse(value);
  if (!result.success) {
    // Report field paths and issue codes only; never echo submitted values.
    const message = result.error.issues
      .slice(0, 5)
      .map((i) => (i.code === "unrecognized_keys" ? `unknown field(s): ${i.keys.join(", ")}` : `${i.path.join(".") || "body"}: ${i.message}`))
      .join("; ");
    return { ok: false, response: apiError(400, "bad_request", message) };
  }
  return { ok: true, data: result.data };
}
