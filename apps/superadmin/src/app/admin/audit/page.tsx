import { requireAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { ist } from "@/lib/format";

export default async function AuditPage() {
  await requireAdmin("audit:read");
  const logs = await prisma.adminAuditLog.findMany({ orderBy: { at: "desc" }, take: 500, include: { adminUser: { select: { email: true } } } });
  return (
    <>
      <h1>Audit log</h1>
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Admin</th>
            <th>Action</th>
            <th>Target</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          {logs.map((l) => (
            <tr key={l.id}>
              <td>{ist(l.at)}</td>
              <td>{l.adminUser?.email ?? "-"}</td>
              <td>{l.action}</td>
              <td>{l.targetType ? `${l.targetType}:${l.targetId ?? ""}` : "-"}</td>
              <td>
                <code>{l.details ? JSON.stringify(l.details) : ""}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
