import { requirePageAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { ist } from "@/lib/format";
import { AUDIT_SORTS, auditOrderBy, auditWhere, isAuditFiltered, parseAuditFilter, type Params } from "@/lib/list-filters";
import { Apply, Choice, DateRange, Search, Shown } from "../list-tools";

const CAP = 500;

const DETAILS_MAX = 400;

/** Compact JSON for the details column; very long details are cut, with the full text in the tooltip. */
function detailsText(details: unknown): { shown: string; full: string } {
  if (details === null || details === undefined) return { shown: "", full: "" };
  const full = JSON.stringify(details, null, 1).replace(/\n\s*/g, " ");
  return { shown: full.length > DETAILS_MAX ? `${full.slice(0, DETAILS_MAX)}...` : full, full };
}

export default async function AuditPage({ searchParams }: { searchParams: Promise<Params> }) {
  await requirePageAdmin("audit:read");
  const sp = await searchParams;
  const [admins, actions, total] = await Promise.all([
    prisma.adminUser.findMany({ orderBy: { email: "asc" }, select: { id: true, email: true } }),
    prisma.adminAuditLog.groupBy({ by: ["action"], orderBy: { action: "asc" } }),
    prisma.adminAuditLog.count(),
  ]);
  const f = parseAuditFilter(
    sp,
    admins.map((a) => a.id),
    actions.map((a) => a.action),
  );
  const filtered = isAuditFiltered(f);
  const logs = await prisma.adminAuditLog.findMany({
    where: auditWhere(f),
    orderBy: auditOrderBy(f),
    take: CAP,
    include: { adminUser: { select: { email: true } } },
  });
  return (
    <>
      <h1>Audit log</h1>
      <form className="row list-tools" method="get">
        <Search value={f.q} placeholder="Action, target or admin email" />
        <Choice
          name="admin"
          label="Admin"
          value={f.admin}
          options={[{ value: "", label: "Anyone" }, ...admins.map((a) => ({ value: a.id, label: a.email })), { value: "system", label: "System (no admin)" }]}
        />
        <Choice name="action" label="Action" value={f.action} options={[{ value: "", label: "Any action" }, ...actions.map((a) => ({ value: a.action, label: a.action }))]} />
        <DateRange from={f.from} to={f.to} />
        <Choice name="sort" label="Sort" value={f.sort} options={AUDIT_SORTS} />
        <Apply />
      </form>
      <Shown shown={logs.length} total={total} cap={CAP} filtered={filtered} clearHref="/admin/audit" />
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
                  {filtered ? "No audit record matches these filters." : "No audit records yet."}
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
