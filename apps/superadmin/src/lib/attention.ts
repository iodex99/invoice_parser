import { addDays, daysBetween, toIstDate, type IstDate } from "@invoice-parser/billing-engine";
import type { PrismaClient } from "@prisma/client";
import { dbDateToIst, istDateDisplay } from "./ist";

/** What an operator should look at today: renewals due, lapsed or suspended firms, installations gone quiet. */
export type AttentionKind = "suspended" | "ended" | "overdue" | "renewal" | "pending" | "quiet";

export interface AttentionItem {
  firmId: string;
  firmName: string;
  severity: "critical" | "warning" | "info";
  kind: AttentionKind;
  /**
   * The date the item is about: the end of the paid term (today for a suspended licence without one), the day a
   * subscription waiting for its first payment was started, or the day the installation was last seen.
   */
  date: IstDate;
  text: string;
}

export interface SubRow {
  firmId: string;
  firmName: string;
  status: "pending" | "active" | "past_due" | "suspended" | "cancelled";
  /** @db.Date, exclusive end of the paid term (IST date); null: no end date. */
  currentPeriodEnd: Date | null;
  /** @db.Date, start of the term; used for a subscription waiting for its first payment. */
  currentPeriodStart?: Date;
}

export interface InstallRow {
  firmId: string;
  firmName: string;
  lastSeenAt: Date;
  appVersion: string;
}

export const RENEWAL_WINDOW_DAYS = 14;
export const QUIET_AFTER_DAYS = 30;

const RANK = { critical: 0, warning: 1, info: 2 } as const;

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;

export function attentionItems(subs: SubRow[], installs: InstallRow[], now: Date): AttentionItem[] {
  const today: IstDate = toIstDate(now);
  const out: AttentionItem[] = [];
  for (const s of subs) {
    if (s.status === "cancelled") continue;
    if (s.status === "pending") {
      const started = s.currentPeriodStart ? dbDateToIst(s.currentPeriodStart) : today;
      out.push({ firmId: s.firmId, firmName: s.firmName, severity: "info", kind: "pending", date: started, text: "Waiting for the first payment: the licence does not work yet." });
      continue;
    }
    if (s.currentPeriodEnd === null) {
      // No end date: nothing to renew; only a suspension needs attention.
      if (s.status === "suspended") {
        out.push({ firmId: s.firmId, firmName: s.firmName, severity: "critical", kind: "suspended", date: today, text: "Subscription suspended: the app is read-only." });
      }
      continue;
    }
    const end = dbDateToIst(s.currentPeriodEnd);
    const left = daysBetween(today, end);
    const shown = istDateDisplay(end);
    if (s.status === "suspended") {
      out.push({ firmId: s.firmId, firmName: s.firmName, severity: "critical", kind: "suspended", date: end, text: "Subscription suspended: the app is read-only." });
    } else if (left <= 0) {
      out.push({
        firmId: s.firmId,
        firmName: s.firmName,
        severity: "critical",
        kind: "ended",
        date: end,
        text: `Term ended ${left === 0 ? "today" : `${plural(-left, "day")} ago`} (${shown}); the app is in grace or read-only.`,
      });
    } else if (s.status === "past_due") {
      out.push({ firmId: s.firmId, firmName: s.firmName, severity: "warning", kind: "overdue", date: end, text: `Payment overdue; term ends ${shown}.` });
    } else if (end <= addDays(today, RENEWAL_WINDOW_DAYS)) {
      out.push({ firmId: s.firmId, firmName: s.firmName, severity: "info", kind: "renewal", date: end, text: `Renewal due in ${plural(left, "day")} (${shown}).` });
    }
  }
  for (const i of installs) {
    const seen = toIstDate(i.lastSeenAt);
    const quiet = daysBetween(seen, today);
    if (quiet >= QUIET_AFTER_DAYS) {
      out.push({
        firmId: i.firmId,
        firmName: i.firmName,
        severity: "warning",
        kind: "quiet",
        date: seen,
        text: `Installation not seen for ${plural(quiet, "day")} (version ${i.appVersion}). Licence refresh may be blocked.`,
      });
    }
  }
  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.firmName.localeCompare(b.firmName));
}

/** Fetch the candidates (bounded) and classify them. */
export async function loadAttention(db: PrismaClient, now: Date): Promise<AttentionItem[]> {
  const soon = new Date(now.getTime() + (RENEWAL_WINDOW_DAYS + 1) * 86_400_000);
  const quiet = new Date(now.getTime() - QUIET_AFTER_DAYS * 86_400_000);
  const [subs, installs] = await Promise.all([
    db.subscription.findMany({
      where: { OR: [{ status: { in: ["pending", "past_due", "suspended"] } }, { status: "active", currentPeriodEnd: { lt: soon } }] },
      include: { firm: { select: { name: true } } },
      take: 500,
    }),
    db.installation.findMany({
      where: { licenseKeyId: { not: null }, lastSeenAt: { lt: quiet } },
      include: { licenseKey: { include: { firm: { select: { id: true, name: true } } } } },
      take: 500,
    }),
  ]);
  return attentionItems(
    subs.map((s) => ({ firmId: s.firmId, firmName: s.firm.name, status: s.status, currentPeriodEnd: s.currentPeriodEnd, currentPeriodStart: s.currentPeriodStart })),
    installs.flatMap((i) =>
      i.licenseKey
        ? [{ firmId: i.licenseKey.firm.id, firmName: i.licenseKey.firm.name, lastSeenAt: i.lastSeenAt, appVersion: i.appVersion }]
        : [],
    ),
    now,
  );
}
