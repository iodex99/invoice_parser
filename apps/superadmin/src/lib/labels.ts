/** Human labels and badge styles for enum values shown in the admin UI and on the pay page. */

export type PaymentPurpose = "purchase" | "renewal" | "seat_increase" | "plan_change" | "updates_renewal" | "setup_fee";
export type PaymentStatus = "created" | "authorized" | "captured" | "failed";
export type Severity = "info" | "warning" | "critical";

/** CSS modifier for .badge: "" is the neutral accent style. */
export type BadgeTone = "" | "ok" | "warn" | "bad";

export function purposeLabel(p: PaymentPurpose): string {
  switch (p) {
    case "purchase":
      return "First payment";
    case "updates_renewal":
      return "Updates renewal";
    case "setup_fee":
      return "Setup fee";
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

export type PlanKind = "recurring" | "one_time" | "free";

export function planKindLabel(k: PlanKind): string {
  return k === "recurring" ? "Recurring" : k === "one_time" ? "One-time" : "Free";
}

export function subscriptionStatusLabel(s: "pending" | "active" | "past_due" | "suspended" | "cancelled"): { label: string; tone: BadgeTone } {
  switch (s) {
    case "pending":
      return { label: "waiting for first payment", tone: "warn" };
    case "active":
      return { label: "active", tone: "ok" };
    case "past_due":
      return { label: "past due", tone: "warn" };
    case "suspended":
      return { label: "suspended", tone: "bad" };
    case "cancelled":
      return { label: "cancelled", tone: "bad" };
  }
}

export function severityTone(s: Severity): BadgeTone {
  return s === "critical" ? "bad" : s === "warning" ? "warn" : "";
}
