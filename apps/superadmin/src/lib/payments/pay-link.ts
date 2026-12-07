/** What the public /pay/<token> page shows for a payment's status. */
export type PayLinkView = "pay" | "processing" | "paid";

export function payLinkView(status: "created" | "authorized" | "captured" | "failed"): PayLinkView {
  switch (status) {
    case "captured":
      return "paid";
    // Checkout succeeded and /api/pay/verify recorded it; the captured webhook has not arrived yet. Offering the
    // checkout again here would invite a second payment for the same order.
    case "authorized":
      return "processing";
    case "created":
    case "failed":
      return "pay";
  }
}
