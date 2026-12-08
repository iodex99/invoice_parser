/** Human labels and badge styles for enum values shown in the admin UI and on the pay page. */

export type PaymentPurpose = "renewal" | "seat_increase" | "plan_change";
export type PaymentStatus = "created" | "authorized" | "captured" | "failed";
export type Severity = "info" | "warning" | "critical";

/** CSS modifier for .badge: "" is the neutral accent style. */
export type BadgeTone = "" | "ok" | "warn" | "bad";

export function purposeLabel(p: PaymentPurpose): string {
  switch (p) {
    case "renewal":
      return "Renewal";
    case "seat_increase":
      return "Seat increase";
    case "plan_change":
      return "Plan change";
  }
}

export function paymentStatusBadge(s: PaymentStatus): { label: string; tone: BadgeTone } {
  switch (s) {
    case "created":
      return { label: "awaiting payment", tone: "" };
    case "authorized":
      return { label: "authorized", tone: "warn" };
    case "captured":
      return { label: "captured", tone: "ok" };
    case "failed":
      return { label: "failed", tone: "bad" };
  }
}

export function severityTone(s: Severity): BadgeTone {
  return s === "critical" ? "bad" : s === "warning" ? "warn" : "";
}
