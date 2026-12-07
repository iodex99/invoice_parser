import { describe, expect, it } from "vitest";
import { hmacSha256Hex } from "@/lib/payments/razorpay-signature";
import { handleRazorpayWebhook, type PaymentRecord, type WebhookRepo, type WebhookTx } from "@/lib/payments/webhook";

const SECRET = "whsec_test_placeholder";

interface State {
  events: Map<string, { outcome: string | null }>;
  payments: Map<string, PaymentRecord & { razorpayPaymentId: string | null; failureCode: string | null }>;
  fulfilled: string[];
}

/** Fake repo with real transaction semantics: state is copied, and only committed if fn succeeds. */
class FakeRepo implements WebhookRepo {
  state: State = { events: new Map(), payments: new Map(), fulfilled: [] };
  failFulfil = false;

  async transaction<T>(fn: (tx: WebhookTx) => Promise<T>): Promise<T> {
    const draft: State = {
      events: new Map([...this.state.events].map(([k, v]) => [k, { ...v }])),
      payments: new Map([...this.state.payments].map(([k, v]) => [k, { ...v }])),
      fulfilled: [...this.state.fulfilled],
    };
    const tx: WebhookTx = {
      async insertEvent(e) {
        if (draft.events.has(e.eventId)) return "duplicate";
        draft.events.set(e.eventId, { outcome: null });
        return "inserted";
      },
      async markEventProcessed(eventId, outcome) {
        draft.events.get(eventId)!.outcome = outcome;
      },
      async findPaymentByOrderId(orderId) {
        return [...draft.payments.values()].find((p) => p.razorpayOrderId === orderId) ?? null;
      },
      async markPaymentCaptured(id, rpid) {
        const p = draft.payments.get(id)!;
        if (p.status === "captured") return false;
        p.status = "captured";
        p.razorpayPaymentId = rpid;
        return true;
      },
      async markPaymentFailed(id, rpid, code) {
        const p = draft.payments.get(id)!;
        if (p.status === "captured") return;
        p.status = "failed";
        p.razorpayPaymentId = rpid;
        p.failureCode = code;
      },
      fulfil: async (id) => {
        if (this.failFulfil) throw new Error("db down");
        draft.fulfilled.push(id);
      },
    };
    const result = await fn(tx);
    this.state = draft; // commit
    return result;
  }
}

function newRepo(): FakeRepo {
  const repo = new FakeRepo();
  repo.state.payments.set("p1", { id: "p1", firmId: "f1", status: "created", amountPaise: 35_364, currency: "INR", razorpayOrderId: "order_O1", razorpayPaymentId: null, failureCode: null });
  return repo;
}

function event(type: string, extra: Record<string, unknown> = {}) {
  const payload = {
    entity: "event",
    event: type,
    payload: {
      payment: { entity: { id: "pay_P1", order_id: "order_O1", amount: 35_364, currency: "INR", status: type === "payment.failed" ? "failed" : "captured", method: "upi", vpa: "never-stored@upi", ...extra } },
      ...(type === "order.paid" ? { order: { entity: { id: "order_O1", amount_paid: 35_364, currency: "INR" } } } : {}),
    },
  };
  return Buffer.from(JSON.stringify(payload), "utf8");
}

async function deliver(repo: FakeRepo, raw: Buffer, eventId: string, secret = SECRET) {
  return handleRazorpayWebhook({ rawBody: raw, signature: hmacSha256Hex(secret, raw), eventId }, { repo, webhookSecret: SECRET, now: () => new Date("2026-05-01T10:00:00Z") });
}

describe("Razorpay webhook handling", () => {
  it("captures and fulfils once", async () => {
    const repo = newRepo();
    const r = await deliver(repo, event("payment.captured"), "evt_1");
    expect(r).toEqual({ status: 200, body: { status: "processed", outcome: "captured" } });
    expect(repo.state.payments.get("p1")).toMatchObject({ status: "captured", razorpayPaymentId: "pay_P1" });
    expect(repo.state.fulfilled).toEqual(["p1"]);
  });

  it("skips a duplicate delivery of the same event id", async () => {
    const repo = newRepo();
    await deliver(repo, event("payment.captured"), "evt_1");
    const again = await deliver(repo, event("payment.captured"), "evt_1");
    expect(again).toEqual({ status: 200, body: { status: "duplicate" } });
    expect(repo.state.fulfilled).toEqual(["p1"]);
  });

  it("does not fulfil twice when payment.captured and order.paid both arrive", async () => {
    const repo = newRepo();
    await deliver(repo, event("payment.captured"), "evt_1");
    const r = await deliver(repo, event("order.paid"), "evt_2");
    expect(r.body.outcome).toBe("already_captured");
    expect(repo.state.fulfilled).toEqual(["p1"]);
  });

  it("rolls back the event row when processing fails so the retry is processed", async () => {
    const repo = newRepo();
    repo.failFulfil = true;
    await expect(deliver(repo, event("payment.captured"), "evt_1")).rejects.toThrow("db down");
    expect(repo.state.events.size).toBe(0);
    expect(repo.state.payments.get("p1")?.status).toBe("created");
    repo.failFulfil = false;
    const retry = await deliver(repo, event("payment.captured"), "evt_1");
    expect(retry.body.outcome).toBe("captured");
    expect(repo.state.fulfilled).toEqual(["p1"]);
  });

  it("marks failures but never downgrades a captured payment", async () => {
    const repo = newRepo();
    const failed = await deliver(repo, event("payment.failed", { error_code: "BAD_REQUEST_ERROR" }), "evt_f");
    expect(failed.body.outcome).toBe("failed");
    expect(repo.state.payments.get("p1")).toMatchObject({ status: "failed", failureCode: "BAD_REQUEST_ERROR" });
    await deliver(repo, event("payment.captured"), "evt_c");
    const late = await deliver(repo, event("payment.failed"), "evt_f2");
    expect(late.body.outcome).toBe("already_captured");
    expect(repo.state.payments.get("p1")?.status).toBe("captured");
  });

  it("refuses amount mismatches and unknown orders without fulfilling", async () => {
    const repo = newRepo();
    expect((await deliver(repo, event("payment.captured", { amount: 1 }), "evt_a")).body.outcome).toBe("amount_mismatch");
    expect((await deliver(repo, event("payment.captured", { order_id: "order_ZZ" }), "evt_b")).body.outcome).toBe("unknown_order");
    expect(repo.state.fulfilled).toEqual([]);
  });

  it("acknowledges and ignores other events", async () => {
    const repo = newRepo();
    expect((await deliver(repo, event("refund.created"), "evt_r")).body.outcome).toBe("ignored");
  });

  it("acknowledges signed events it does not handle even when their payload has another shape", async () => {
    // A 400 makes Razorpay retry for a day and then disable the webhook, which would also stop payment.captured.
    const repo = newRepo();
    const raw = Buffer.from(JSON.stringify({ entity: "event", event: "payment.dispute.created", payload: { payment: { entity: { id: "pay_P1", amount: "35364" } }, dispute: { entity: { id: "disp_1" } } } }));
    expect(await deliver(repo, raw, "evt_d")).toEqual({ status: 200, body: { status: "processed", outcome: "ignored" } });
    const noPayload = Buffer.from(JSON.stringify({ entity: "event", event: "account.updated", payload: null }));
    expect((await deliver(repo, noPayload, "evt_n")).body.outcome).toBe("ignored");
    expect(repo.state.payments.get("p1")?.status).toBe("created");
  });

  it("still refuses a malformed payload on an event it acts on, and non-JSON bodies", async () => {
    const repo = newRepo();
    const raw = Buffer.from(JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_P1", amount: "35364" } } } }));
    expect((await deliver(repo, raw, "evt_m")).body.status).toBe("malformed_payload");
    expect((await deliver(repo, Buffer.from("{not json"), "evt_j")).body.status).toBe("malformed_payload");
    expect((await deliver(repo, Buffer.from([0xff, 0xfe]), "evt_u")).body.status).toBe("malformed_payload");
    expect(repo.state.events.size).toBe(0);
  });

  it("rejects bad signatures and missing event ids before touching the repo", async () => {
    const repo = newRepo();
    expect((await deliver(repo, event("payment.captured"), "evt_1", "wrong_secret")).status).toBe(400);
    const raw = event("payment.captured");
    const noId = await handleRazorpayWebhook({ rawBody: raw, signature: hmacSha256Hex(SECRET, raw), eventId: null }, { repo, webhookSecret: SECRET, now: () => new Date() });
    expect(noId.status).toBe(400);
    expect(repo.state.events.size).toBe(0);
    expect(repo.state.fulfilled).toEqual([]);
  });
});
