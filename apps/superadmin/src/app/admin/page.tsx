import Link from "next/link";
import type { ReactNode } from "react";
import { requirePageAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { loadAttention, QUIET_AFTER_DAYS, RENEWAL_WINDOW_DAYS } from "@/lib/attention";
import { ist } from "@/lib/format";
import { severityTone } from "@/lib/labels";
import { createNotification } from "./actions";

function Stat({ icon, label, children }: { icon: string; label: string; children: ReactNode }) {
  return (
    <div className="card stat">
      <span className="stat-ico" aria-hidden="true">
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={icon} />
        </svg>
      </span>
      <div>
        <div className="stat-n">{children}</div>
        <div className="stat-l">{label}</div>
      </div>
    </div>
  );
}

export default async function Dashboard() {
  await requirePageAdmin("firms:read");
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
        <Stat icon="M3 21h18M5 21V7l7-4 7 4v14M9 9h1M14 9h1M9 13h1M14 13h1M10 21v-4h4v4" label="Firms">
          <Link href="/admin/firms">{firms}</Link>
        </Stat>
        <Stat icon="M20 6 9 17l-5-5" label="Active subscriptions">
          {activeSubs}
        </Stat>
        <Stat icon="M4 5h16v10H4zM8 19h8M12 15v4" label="Bound installations">
          {installations}
        </Stat>
        <Stat icon="M4 7h16v12H4zM4 11h16M8 15h3" label="Open orders">
          {pendingPayments}
        </Stat>
      </div>
      <h2>Needs attention</h2>
      {attention.length === 0 ? (
        <div className="card muted">
          Nothing needs attention: no renewals due in the next {RENEWAL_WINDOW_DAYS} days, no overdue or suspended
          subscriptions, and every installation checked in within {QUIET_AFTER_DAYS} days.
        </div>
      ) : (
        <div className="table-wrap compact">
        <table className="attention">
          <tbody>
            {attention.map((a, i) => (
              <tr key={`${a.firmId}-${i}`}>
                <td className="sev">
                  <span className={`badge ${a.severity === "critical" ? "bad" : a.severity === "warning" ? "warn" : ""}`}>
                    {a.severity === "critical" ? "urgent" : a.severity === "warning" ? "check" : "upcoming"}
                  </span>
                </td>
                <td className="firm">
                  <Link href={`/admin/firms/${a.firmId}`}>{a.firmName}</Link>
                </td>
                <td>{a.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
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
      <div className="table-wrap compact">
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Severity</th>
              <th>Title</th>
            </tr>
          </thead>
          <tbody>
            {notifications.length === 0 ? (
              <tr>
                <td colSpan={3} className="empty">
                  No notifications to all firms yet.
                </td>
              </tr>
            ) : null}
            {notifications.map((n) => (
              <tr key={n.id}>
                <td className="nowrap">{ist(n.createdAt)}</td>
                <td>
                  <span className={`badge ${severityTone(n.severity)}`}>{n.severity}</span>
                </td>
                <td>{n.title}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
