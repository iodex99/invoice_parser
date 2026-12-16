import { describe, expect, it } from "vitest";
import { attentionItems } from "@/lib/attention";

const NOW = new Date("2026-12-07T06:00:00Z"); // 07-12-2026 IST
const d = (s: string): Date => new Date(`${s}T00:00:00.000Z`); // @db.Date as Prisma returns it

describe("dashboard attention list", () => {
  it("flags suspended, lapsed, overdue, due-soon and quiet installations, most urgent first", () => {
    const items = attentionItems(
      [
        { firmId: "a", firmName: "Alpha", status: "active", currentPeriodEnd: d("2026-12-15") },
        { firmId: "b", firmName: "Beta", status: "active", currentPeriodEnd: d("2026-12-07") },
        { firmId: "c", firmName: "Gamma", status: "suspended", currentPeriodEnd: d("2027-01-01") },
        { firmId: "e", firmName: "Delta", status: "past_due", currentPeriodEnd: d("2026-12-30") },
        { firmId: "f", firmName: "Far", status: "active", currentPeriodEnd: d("2027-03-01") },
        { firmId: "g", firmName: "Gone", status: "cancelled", currentPeriodEnd: d("2026-11-01") },
        { firmId: "h", firmName: "Lapsed", status: "active", currentPeriodEnd: d("2026-12-02") },
      ],
      [
        { firmId: "a", firmName: "Alpha", lastSeenAt: new Date("2026-10-20T10:00:00Z"), appVersion: "0.1.0" },
        { firmId: "f", firmName: "Far", lastSeenAt: new Date("2026-12-06T10:00:00Z"), appVersion: "0.1.0" },
      ],
      NOW,
    );
    expect(items.map((i) => [i.firmName, i.severity])).toEqual([
      ["Beta", "critical"],
      ["Gamma", "critical"],
      ["Lapsed", "critical"],
      ["Alpha", "warning"],
      ["Delta", "warning"],
      ["Alpha", "info"],
    ]);
    expect(items[0]!.text).toContain("ended today");
    expect(items[2]!.text).toContain("5 days ago");
    expect(items[3]!.text).toContain("not seen for 48 days");
    expect(items[5]!.text).toBe("Renewal due in 8 days (15-12-2026).");
    expect(items.map((i) => [i.kind, i.date])).toEqual([
      ["ended", "2026-12-07"],
      ["suspended", "2027-01-01"],
      ["ended", "2026-12-02"],
      ["quiet", "2026-10-20"],
      ["overdue", "2026-12-30"],
      ["renewal", "2026-12-15"],
    ]);
  });

  it("is empty when everything is in order", () => {
    expect(attentionItems([{ firmId: "f", firmName: "Far", status: "active", currentPeriodEnd: d("2027-03-01") }], [], NOW)).toEqual([]);
  });

  it("notes a subscription waiting for its first payment, and a licence without an end date only when suspended", () => {
    const items = attentionItems(
      [
        { firmId: "p", firmName: "Pending", status: "pending", currentPeriodEnd: null, currentPeriodStart: d("2026-12-01") },
        { firmId: "o", firmName: "Owned", status: "active", currentPeriodEnd: null },
        { firmId: "s", firmName: "Stopped", status: "suspended", currentPeriodEnd: null },
      ],
      [],
      NOW,
    );
    expect(items.map((i) => [i.firmName, i.severity, i.kind])).toEqual([
      ["Stopped", "critical", "suspended"],
      ["Pending", "info", "pending"],
    ]);
    expect(items[1]!.text).toBe("Waiting for the first payment: the licence does not work yet.");
  });
});
