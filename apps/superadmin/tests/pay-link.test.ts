import { describe, expect, it } from "vitest";
import { payLinkView } from "@/lib/payments/pay-link";

describe("pay link page state", () => {
  it("offers checkout only while no payment has gone through", () => {
    expect(payLinkView("created")).toBe("pay");
    expect(payLinkView("failed")).toBe("pay");
  });

  it("does not offer a second payment once one is authorized and awaiting capture", () => {
    // Reloading /pay/<token> after paying must not invite the customer to pay the same order again.
    expect(payLinkView("authorized")).toBe("processing");
  });

  it("shows a captured order as paid", () => {
    expect(payLinkView("captured")).toBe("paid");
  });
});
