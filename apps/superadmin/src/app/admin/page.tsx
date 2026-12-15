import Link from "next/link";
import type { ReactNode } from "react";
import { requirePageAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { loadAttention, QUIET_AFTER_DAYS, RENEWAL_WINDOW_DAYS } from "@/lib/attention";
import { ist } from "@/lib/format";
import { severityTone } from "@/lib/labels";
import {
  ATTENTION_KINDS,
  ATTENTION_PARAMS,
  ATTENTION_SEVERITIES,
  ATTENTION_SORTS,
  NOTE_PARAMS,
  NOTE_SEVERITIES,
  NOTE_SORTS,
  NOTE_STATES,
  attentionCounts,
  filterAttention,
  hrefKeeping,
  isAttentionFiltered,
  isNoteFiltered,
  noteOrderBy,
  noteWhere,
  parseAttentionFilter,
  parseNoteFilter,
  type Params,
} from "@/lib/list-filters";
import { createNotification } from "./actions";
import { Apply, Choice, Keep, Search, Shown } from "./list-tools";

const NOTE_CAP = 50;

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

export default async function Dashboard({ searchParams }: { searchParams: Promise<Params> }) {
  await requirePageAdmin("firms:read");
  const sp = await searchParams;
  const now = new Date();
  const af = parseAttentionFilter(sp);
  const nf = parseNoteFilter(sp);
  const [firms, activeSubs, installations, pendingPayments, notifications, noteTotal, attention] = await Promise.all([
    prisma.firm.count(),
    prisma.subscription.count({ where: { status: "active" } }),
    prisma.installation.count({ where: { licenseKeyId: { not: null } } }),
    prisma.payment.count({ where: { status: { in: ["created", "authorized"] } } }),
    prisma.notification.findMany({ where: { AND: [{ firmId: null }, noteWhere(nf, now)] }, orderBy: noteOrderBy(nf), take: NOTE_CAP }),
    prisma.notification.count({ where: { firmId: null } }),
    loadAttention(prisma, now),
  ]);
  const shownAttention = filterAttention(attention, af);
  const kindCounts = attentionCounts(attention);
  const clear = (keep: readonly string[], anchor: string) => `${hrefKeeping("/admin", sp, keep)}#${anchor}`;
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
      <h2 id="attention">Needs attention</h2>
      {attention.length > 1 ? (
        <>
          <form className="row list-tools" method="get" action="/admin#attention">
            <Search name="aq" value={af.q} placeholder="Firm or text" />
            <Choice name="asev" label="Severity" value={af.severity} options={ATTENTION_SEVERITIES} />
            <Choice
              name="akind"
              label="Reason"
              value={af.kind}
              options={ATTENTION_KINDS.filter((k) => k.value === "" || k.value === af.kind || kindCounts[k.value]).map((k) => ({
                value: k.value,
                label: `${k.label} (${kindCounts[k.value] ?? 0})`,
              }))}
            />
            <Choice name="asort" label="Sort" value={af.sort} options={ATTENTION_SORTS} />
            <Keep sp={sp} keys={NOTE_PARAMS} />
            <Apply />
          </form>
          <Shown shown={shownAttention.length} total={attention.length} filtered={isAttentionFiltered(af)} clearHref={clear(NOTE_PARAMS, "attention")} />
        </>
      ) : null}
      {attention.length === 0 ? (
        <div className="card muted">
          Nothing needs attention: no renewals due in the next {RENEWAL_WINDOW_DAYS} days, no overdue or suspended
          subscriptions, and every installation checked in within {QUIET_AFTER_DAYS} days.
        </div>
      ) : (
        <div className="table-wrap compact">
        <table className="attention">
          <tbody>
            {shownAttention.length === 0 ? (
              <tr>
                <td colSpan={3} className="empty">
                  Nothing that needs attention matches these filters.
                </td>
              </tr>
            ) : null}
            {shownAttention.map((a, i) => (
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
      <h2 id="notifications">Notifications to all firms</h2>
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
      {noteTotal > 1 || isNoteFiltered(nf) ? (
        <>
          <form className="row list-tools" method="get" action="/admin#notifications" style={{ marginTop: 12 }}>
            <Search name="nq" value={nf.q} placeholder="Title or message" />
            <Choice name="nsev" label="Severity" value={nf.severity} options={NOTE_SEVERITIES} />
            <Choice name="nstate" label="Showing" value={nf.state} options={NOTE_STATES} />
            <Choice name="nsort" label="Sort" value={nf.sort} options={NOTE_SORTS} />
            <Keep sp={sp} keys={ATTENTION_PARAMS} />
            <Apply />
          </form>
          <Shown shown={notifications.length} total={noteTotal} cap={NOTE_CAP} filtered={isNoteFiltered(nf)} clearHref={clear(ATTENTION_PARAMS, "notifications")} />
        </>
      ) : null}
      <div className="table-wrap compact">
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Severity</th>
              <th>Title</th>
              <th>Shows until</th>
            </tr>
          </thead>
          <tbody>
            {notifications.length === 0 ? (
              <tr>
                <td colSpan={4} className="empty">
                  {noteTotal ? "No notification matches these filters." : "No notifications to all firms yet."}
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
                <td className="nowrap">
                  {n.expiresAt === null ? (
                    <span className="muted">no end</span>
                  ) : n.expiresAt <= now ? (
                    <>
                      {ist(n.expiresAt)} <span className="badge">expired</span>
                    </>
                  ) : (
                    ist(n.expiresAt)
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
