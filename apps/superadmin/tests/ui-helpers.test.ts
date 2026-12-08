/** Small display helpers: IST date-times, plan picker defaults, labels, invoice party snapshots. */
import { describe, expect, it } from "vitest";
import { ist } from "@/lib/format";
import { invoicePartySnapshot, invoiceSupplier } from "@/lib/invoice-parties";
import { paymentStatusBadge, purposeLabel, severityTone } from "@/lib/labels";
import { clampSeats, defaultStartSelection, sortPlansForPicker } from "@/lib/plan-picker";

describe("ist()", () => {
  it("formats as DD-MM-YYYY HH:mm in Asia/Kolkata, 24-hour", () => {
    expect(ist(new Date("2026-12-06T05:30:00Z"))).toBe("06-12-2026 11:00");
    expect(ist(new Date("2026-12-07T13:42:00Z"))).toBe("07-12-2026 19:12");
    // 18:30 UTC is midnight of the next IST calendar day
    expect(ist(new Date("2026-03-31T18:30:00Z"))).toBe("01-04-2026 00:00");
    expect(ist(null)).toBe("-");
  });
});

const plan = (code: string, minSeats: number, maxSeats: number | null, monthly: number) => ({
  id: code,
  code,
  minSeats,
  maxSeats,
  perSeatMonthlyPaise: BigInt(monthly),
  perSeatAnnualPaise: BigInt(monthly * 10),
});

describe("start-subscription plan defaults", () => {
  const plans = [plan("enterprise", 10, null, 119_900), plan("professional", 2, 15, 79_900), plan("starter", 1, 3, 49_900)];

  it("preselects the smallest plan at its minimum seats, never an invalid combination", () => {
    expect(sortPlansForPicker(plans).map((p) => p.code)).toEqual(["starter", "professional", "enterprise"]);
    const d = defaultStartSelection(plans);
    expect(d?.plan.code).toBe("starter");
    expect(d?.seats).toBe(1);
    expect(defaultStartSelection([plan("enterprise", 10, null, 1)])).toMatchObject({ seats: 10 });
    expect(defaultStartSelection([])).toBeNull();
  });

  it("keeps the seat count inside the plan's limits when the plan changes", () => {
    expect(clampSeats(1, plans[0]!)).toBe(10);
    expect(clampSeats(20, plans[1]!)).toBe(15);
    expect(clampSeats(5, plans[1]!)).toBe(5);
    expect(clampSeats(Number.NaN, plans[2]!)).toBe(1);
  });
});

describe("labels", () => {
  it("names purposes and styles statuses", () => {
    expect(purposeLabel("seat_increase")).toBe("Seat increase");
    expect(purposeLabel("plan_change")).toBe("Plan change");
    expect(purposeLabel("renewal")).toBe("Renewal");
    expect(paymentStatusBadge("captured")).toEqual({ label: "captured", tone: "ok" });
    expect(paymentStatusBadge("failed").tone).toBe("bad");
    expect(severityTone("critical")).toBe("bad");
    expect(severityTone("warning")).toBe("warn");
  });
});

describe("invoice parties", () => {
  const cfg = { supplierName: "Off Manual (TEST)", supplierGstin: "27AAAAA0000A1Z5", supplierAddress: "1 Test Road, Mumbai" };

  it("snapshots buyer and supplier details at issue", () => {
    expect(invoicePartySnapshot({ name: "Firm (TEST)", gstin: null, billingAddress: "2 Test Lane, Pune" }, cfg)).toEqual({
      customerName: "Firm (TEST)",
      customerGstin: null,
      customerAddress: "2 Test Lane, Pune",
      supplierName: "Off Manual (TEST)",
      supplierGstin: "27AAAAA0000A1Z5",
      supplierAddress: "1 Test Road, Mumbai",
    });
  });

  it("shows stored supplier details, falling back to the configuration only for invoices issued before they were stored", () => {
    const stored = invoiceSupplier({ supplierName: "Old Name", supplierGstin: null, supplierAddress: "Old address" }, cfg);
    expect(stored).toEqual({ name: "Old Name", gstin: null, address: "Old address", fromCurrentConfig: false });
    expect(invoiceSupplier({ supplierName: null, supplierGstin: null, supplierAddress: null }, cfg)).toEqual({
      name: cfg.supplierName,
      gstin: cfg.supplierGstin,
      address: cfg.supplierAddress,
      fromCurrentConfig: true,
    });
  });
});
