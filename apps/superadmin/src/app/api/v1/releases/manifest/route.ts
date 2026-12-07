import { rateLimited } from "@/lib/api-guard";
import { getSigningKey } from "@/lib/config";
import { prisma } from "@/lib/db";
import { apiError, json, parseValue } from "@/lib/http";
import { limiters } from "@/lib/rate-limit";
import { buildManifestPayload, signManifest, type ReleaseRecord } from "@/lib/releases/manifest";
import { artifactSchema, manifestQuerySchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const limited = rateLimited(req, limiters.manifest);
  if (limited) return limited;
  const url = new URL(req.url);
  const query: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    if (k in query) return apiError(400, "bad_request", `duplicate parameter ${k}`);
    query[k] = v;
  }
  const parsed = parseValue(query, manifestQuerySchema);
  if (!parsed.ok) return parsed.response;
  // `current` is validated but deliberately not stored or logged.

  let key;
  try {
    key = getSigningKey();
  } catch {
    return apiError(503, "unavailable", "Release signing is not configured");
  }
  const rows = await prisma.release.findMany({ where: { channel: parsed.data.channel } });
  const releases: ReleaseRecord[] = rows.map((r) => ({
    version: r.version,
    channel: r.channel,
    releasedAt: r.releasedAt,
    minSupportedVersion: r.minSupportedVersion,
    artifacts: artifactSchema.array().parse(r.artifacts),
    notes: r.notes,
    rolledBack: r.rolledBack,
  }));
  const payload = buildManifestPayload(releases, parsed.data.channel, key.keyId);
  if (!payload) return apiError(404, "no_release", "No release on this channel");
  return json({ manifest: signManifest(payload, key.privateKey) });
}
