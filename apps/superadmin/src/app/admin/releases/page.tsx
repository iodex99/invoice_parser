import { requireAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { ist } from "@/lib/format";
import { createRelease, rollbackRelease } from "../actions";

export default async function ReleasesPage() {
  const admin = await requireAdmin("firms:read");
  const releases = await prisma.release.findMany({ orderBy: { releasedAt: "desc" }, take: 100 });
  const hosts = getAppConfig().releaseArtifactHosts;
  return (
    <>
      <h1>Releases</h1>
      <table>
        <thead>
          <tr>
            <th>Channel</th>
            <th>Version</th>
            <th>Min supported</th>
            <th>Released</th>
            <th>Status</th>
            <th>Notes</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {releases.map((r) => (
            <tr key={r.id}>
              <td>{r.channel}</td>
              <td>{r.version}</td>
              <td>{r.minSupportedVersion}</td>
              <td>{ist(r.releasedAt)}</td>
              <td>{r.rolledBack ? <span className="badge bad">rolled back {ist(r.rolledBackAt)}</span> : <span className="badge ok">live</span>}</td>
              <td>{r.notes}</td>
              <td>
                {!r.rolledBack && can(admin.role, "releases:write") ? (
                  <form action={rollbackRelease} className="inline">
                    <input type="hidden" name="releaseId" value={r.id} />
                    <button type="submit" className="danger">
                      Mark rolled back
                    </button>
                  </form>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {can(admin.role, "releases:write") ? (
        <>
          <h2>Publish a release</h2>
          <div className="card">
            <form action={createRelease} className="stack">
              <label>
                Version (semver)
                <input name="version" required placeholder="0.2.0" />
              </label>
              <label>
                Channel
                <select name="channel" defaultValue="stable">
                  <option value="stable">stable</option>
                  <option value="beta">beta</option>
                </select>
              </label>
              <label>
                Minimum supported version
                <input name="minSupportedVersion" required placeholder="0.1.0" />
              </label>
              <label>
                Notes (plain text)
                <textarea name="notes" maxLength={2000} />
              </label>
              <label>
                Artifacts JSON: [{"{"}&quot;name&quot;, &quot;url&quot;, &quot;sha256&quot;, &quot;size&quot;{"}"}]
                <textarea name="artifacts" required />
              </label>
              <div className="muted">Allowed artifact hosts (RELEASE_ARTIFACT_HOSTS): {hosts.length ? hosts.join(", ") : "none configured"}</div>
              <button type="submit">Publish (signed manifest is served immediately)</button>
            </form>
          </div>
        </>
      ) : null}
    </>
  );
}
