import Link from "next/link";
import { requireAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { loadAttention, QUIET_AFTER_DAYS, RENEWAL_WINDOW_DAYS } from "@/lib/attention";
import { ist } from "@/lib/format";
import { createNotification } from "./actions";

export default async function Dashboard() {
  await requireAdmin("firms:read");
  const [firms, activeSubs, installations, pendingPayments, notifications, attention] = await Promise.all([
    prisma.firm.count(),
    prisma.subscription.count({ where: { status: "active" } }),
    prisma.installation.count({ where: { licenseKeyId: { not: null } } }),
    prisma.payment.count({ where: { status: { in: ["created", "authorized"] } } }),
    prisma.notification.findMany({ where: { firmId: null }, orderBy: { createdAt: "desc" }, take: 10 }),
    loadAttention(prisma, new Date()),
  ]);
  return (
    <>
      <h1>Dashboard</h1>
      <div className="grid">
        <div className="card">
          <div className="muted">Firms</div>
          <div style={{ fontSize: 24 }}>
            <Link href="/admin/firms">{firms}</Link>
          </div>
        </div>
        <div className="card">
          <div className="muted">Active subscriptions</div>
          <div style={{ fontSize: 24 }}>{activeSubs}</div>
        </div>
        <div className="card">
          <div className="muted">Bound installations</div>
          <div style={{ fontSize: 24 }}>{installations}</div>
        </div>
        <div className="card">
          <div className="muted">Open orders</div>
          <div style={{ fontSize: 24 }}>{pendingPayments}</div>
        </div>
      </div>
      <h2>Needs attention</h2>
      {attention.length === 0 ? (
        <div className="card muted">
          Nothing needs attention: no renewals due in the next {RENEWAL_WINDOW_DAYS} days, no overdue or suspended
          subscriptions, and every installation checked in within {QUIET_AFTER_DAYS} days.
        </div>
      ) : (
        <table>
          <tbody>
            {attention.map((a, i) => (
              <tr key={`${a.firmId}-${i}`}>
                <td style={{ width: 90 }}>
                  <span className={`badge ${a.severity === "critical" ? "bad" : a.severity === "warning" ? "warn" : ""}`}>
                    {a.severity === "critical" ? "urgent" : a.severity === "warning" ? "check" : "upcoming"}
                  </span>
                </td>
                <td style={{ width: 260 }}>
                  <Link href={`/admin/firms/${a.firmId}`}>{a.firmName}</Link>
                </td>
                <td>{a.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>Notifications to all firms</h2>
      <div className="card">
        <form action={createNotification} className="stack">
          <input type="hidden" name="firmId" value="" />
          <label>
            Title
            <input name="title" required maxLength={120} />
          </label>
          <label>
            Message
            <textarea name="body" required maxLength={2000} />
          </label>
          <label>
            Severity
            <select name="severity" defaultValue="info">
              <option value="info">info</option>
              <option value="warning">warning</option>
              <option value="critical">critical</option>
            </select>
          </label>
          <button type="submit">Post to all firms</button>
        </form>
      </div>
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Severity</th>
            <th>Title</th>
          </tr>
        </thead>
        <tbody>
          {notifications.map((n) => (
            <tr key={n.id}>
              <td>{ist(n.createdAt)}</td>
              <td>{n.severity}</td>
              <td>{n.title}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
