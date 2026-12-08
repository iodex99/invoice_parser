import { requirePageAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { ist } from "@/lib/format";
import { releaseStatuses } from "@/lib/releases/manifest";
import { createRelease, rollbackRelease } from "../actions";

export default async function ReleasesPage() {
  const admin = await requirePageAdmin("firms:read");
  const releases = await prisma.release.findMany({ orderBy: { releasedAt: "desc" }, take: 100 });
  const statuses = releaseStatuses(releases);
  const hosts = getAppConfig().releaseArtifactHosts;
  return (
    <>
      <h1>Releases</h1>
      <p className="muted">
        On each channel the highest version that is not rolled back is <strong>live</strong>: it is what the update
        manifest serves. Older releases are superseded.
      </p>
      <div className="table-wrap">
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
            {releases.length === 0 ? (
              <tr>
                <td colSpan={7} className="empty">
                  No releases published yet.
                </td>
              </tr>
            ) : null}
            {releases.map((r) => {
              const status = statuses.get(r);
              return (
                <tr key={r.id}>
                  <td>{r.channel}</td>
                  <td className="mono">{r.version}</td>
                  <td className="mono">{r.minSupportedVersion}</td>
                  <td className="nowrap">{ist(r.releasedAt)}</td>
                  <td className="nowrap">
                    {status === "rolled_back" ? (
                      <>
                        <span className="badge bad">rolled back</span>
                        <div className="muted">{ist(r.rolledBackAt)}</div>
                      </>
                    ) : status === "live" ? (
                      <span className="badge ok">live</span>
                    ) : (
                      <span className="badge">superseded</span>
                    )}
                  </td>
                  <td>{r.notes}</td>
                  <td className="actions">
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
              );
            })}
          </tbody>
        </table>
      </div>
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
