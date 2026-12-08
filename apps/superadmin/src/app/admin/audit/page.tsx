import { requirePageAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { ist } from "@/lib/format";

const DETAILS_MAX = 400;

/** Compact JSON for the details column; very long details are cut, with the full text in the tooltip. */
function detailsText(details: unknown): { shown: string; full: string } {
  if (details === null || details === undefined) return { shown: "", full: "" };
  const full = JSON.stringify(details, null, 1).replace(/\n\s*/g, " ");
  return { shown: full.length > DETAILS_MAX ? `${full.slice(0, DETAILS_MAX)}...` : full, full };
}

export default async function AuditPage() {
  await requirePageAdmin("audit:read");
  const logs = await prisma.adminAuditLog.findMany({ orderBy: { at: "desc" }, take: 500, include: { adminUser: { select: { email: true } } } });
  return (
    <>
      <h1>Audit log</h1>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>When (IST)</th>
              <th>Admin</th>
              <th>Action</th>
              <th>Target</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {logs.length === 0 ? (
              <tr>
                <td colSpan={5} className="empty">
                  No audit records yet.
                </td>
              </tr>
            ) : null}
            {logs.map((l) => {
              const d = detailsText(l.details);
              return (
                <tr key={l.id}>
                  <td className="nowrap">{ist(l.at)}</td>
                  <td>{l.adminUser?.email ?? <span className="muted">system</span>}</td>
                  <td className="nowrap">{l.action}</td>
                  <td className="target">{l.targetType ? `${l.targetType}:${l.targetId ?? ""}` : "-"}</td>
                  <td className="details" title={d.full !== d.shown ? d.full : undefined}>
                    <code>{d.shown}</code>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
