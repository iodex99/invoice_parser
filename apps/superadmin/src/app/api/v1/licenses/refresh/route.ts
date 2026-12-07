import { rateLimited } from "@/lib/api-guard";
import { apiError, json, parseJsonBody } from "@/lib/http";
import { licensingDeps } from "@/lib/licensing/deps";
import { refreshLicense } from "@/lib/licensing/service";
import { limiters } from "@/lib/rate-limit";
import { refreshRequestSchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const limited = rateLimited(req, limiters.refresh);
  if (limited) return limited;
  const parsed = await parseJsonBody(req, refreshRequestSchema);
  if (!parsed.ok) return parsed.response;
  let deps;
  try {
    deps = licensingDeps();
  } catch {
    return apiError(503, "unavailable", "Licensing is not configured");
  }
  const result = await refreshLicense(parsed.data, deps);
  return json(result.body, result.status);
}
