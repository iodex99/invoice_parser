import Link from "next/link";
import { requirePageAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { inr, ist } from "@/lib/format";
import { paymentStatusBadge, purposeLabel } from "@/lib/labels";
import {
  EVENT_SORTS,
  PAYMENT_INVOICED,
  PAYMENT_PURPOSES,
  PAYMENT_SORTS,
  PAYMENT_STATUSES,
  eventOrderBy,
  eventWhere,
  hrefKeeping,
  isEventFiltered,
  isPaymentFiltered,
  parseEventFilter,
  parsePaymentFilter,
  paymentOrderBy,
  paymentWhere,
  type Params,
} from "@/lib/list-filters";
import { Apply, Choice, DateRange, Keep, Search, Shown } from "../list-tools";

const CAP = 200;
const EVENT_CAP = 50;
const PAYMENT_KEYS = ["q", "status", "purpose", "invoiced", "from", "to", "sort"] as const;
const EVENT_KEYS = ["eq", "etype", "eout", "esort"] as const;

export default async function PaymentsPage({ searchParams }: { searchParams: Promise<Params> }) {
  await requirePageAdmin("payments:read");
  const sp = await searchParams;
  const f = parsePaymentFilter(sp);
  const [types, outcomes, total, eventTotal] = await Promise.all([
    prisma.webhookEvent.groupBy({ by: ["eventType"], orderBy: { eventType: "asc" } }),
    prisma.webhookEvent.groupBy({ by: ["outcome"], orderBy: { outcome: "asc" } }),
    prisma.payment.count(),
    prisma.webhookEvent.count(),
  ]);
  const outcomeValues = outcomes.flatMap((o) => (o.outcome === null ? [] : [o.outcome]));
  const e = parseEventFilter(
    sp,
    types.map((t) => t.eventType),
    outcomeValues,
  );
  const [payments, events] = await Promise.all([
    prisma.payment.findMany({ where: paymentWhere(f), orderBy: paymentOrderBy(f), take: CAP, include: { firm: true, invoice: true } }),
    prisma.webhookEvent.findMany({ where: eventWhere(e), orderBy: eventOrderBy(e), take: EVENT_CAP }),
  ]);
  const filtered = isPaymentFiltered(f);
  const eventsFiltered = isEventFiltered(e);
  const clear = (keep: readonly string[]) => hrefKeeping("/admin/payments", sp, keep);
  return (
    <>
      <h1>Payments</h1>
      <p className="muted">Only Razorpay ids, amounts and status are stored. Card, UPI and bank details never reach this system.</p>
      <form className="row list-tools" method="get">
        <Search value={f.q} placeholder="Firm, order or payment id, invoice number" />
        <Choice name="status" label="Status" value={f.status} options={PAYMENT_STATUSES} />
        <Choice name="purpose" label="Purpose" value={f.purpose} options={PAYMENT_PURPOSES} />
        <Choice name="invoiced" label="Invoice" value={f.invoiced} options={PAYMENT_INVOICED} />
        <DateRange from={f.from} to={f.to} />
        <Choice name="sort" label="Sort" value={f.sort} options={PAYMENT_SORTS} />
        <Keep sp={sp} keys={EVENT_KEYS} />
        <Apply />
      </form>
      <Shown shown={payments.length} total={total} cap={CAP} filtered={filtered} clearHref={clear(EVENT_KEYS)} />
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Created</th>
              <th>Firm</th>
              <th>Purpose</th>
              <th className="num">Amount</th>
              <th>Status</th>
              <th>Order</th>
              <th>Payment</th>
              <th>Invoice</th>
            </tr>
          </thead>
          <tbody>
            {payments.length === 0 ? (
              <tr>
                <td colSpan={8} className="empty">
                  {filtered ? "No payment matches these filters." : "No payments yet. Orders are created from a firm's page."}
                </td>
              </tr>
            ) : null}
            {payments.map((p) => {
              const st = paymentStatusBadge(p.status);
              return (
                <tr key={p.id}>
                  <td className="nowrap">{ist(p.createdAt)}</td>
                  <td>
                    <Link href={`/admin/firms/${p.firmId}`}>{p.firm.name}</Link>
                  </td>
                  <td className="nowrap">{purposeLabel(p.purpose)}</td>
                  <td className="num">{inr(p.amountPaise)}</td>
                  <td>
                    <span className={`badge ${st.tone}`}>{st.label}</span>
                    {p.failureCode ? <div className="muted mono">{p.failureCode}</div> : null}
                  </td>
                  <td>
                    <code>{p.razorpayOrderId}</code>
                  </td>
                  <td>
                    <code>{p.razorpayPaymentId ?? "-"}</code>
                  </td>
                  <td className="nowrap">{p.invoice ? <Link href={`/admin/invoices/${p.invoice.id}`}>{p.invoice.number}</Link> : "-"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <h2>Recent webhook events</h2>
      <form className="row list-tools" method="get">
        <Search name="eq" value={e.q} placeholder="Event id or payload sha256" />
        <Choice name="etype" label="Type" value={e.type} options={[{ value: "", label: "Any type" }, ...types.map((t) => ({ value: t.eventType, label: t.eventType }))]} />
        <Choice
          name="eout"
          label="Outcome"
          value={e.outcome}
          options={[{ value: "", label: "Any outcome" }, ...outcomeValues.map((o) => ({ value: o, label: o })), ...(outcomes.some((o) => o.outcome === null) ? [{ value: "-", label: "None recorded" }] : [])]}
        />
        <Choice name="esort" label="Sort" value={e.sort} options={EVENT_SORTS} />
        <Keep sp={sp} keys={PAYMENT_KEYS} />
        <Apply />
      </form>
      <Shown shown={events.length} total={eventTotal} cap={EVENT_CAP} filtered={eventsFiltered} clearHref={clear(PAYMENT_KEYS)} />
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Received</th>
              <th>Event id</th>
              <th>Type</th>
              <th>Outcome</th>
              <th>Payload sha256</th>
            </tr>
          </thead>
          <tbody>
            {events.length === 0 ? (
              <tr>
                <td colSpan={5} className="empty">
                  {eventsFiltered ? "No webhook event matches these filters." : "No webhook events received yet."}
                </td>
              </tr>
            ) : null}
            {events.map((e) => (
              <tr key={e.id}>
                <td className="nowrap">{ist(e.receivedAt)}</td>
                <td>
                  <code>{e.eventId}</code>
                </td>
                <td className="nowrap">{e.eventType}</td>
                <td className="nowrap">{e.outcome ?? "-"}</td>
                <td>
                  <code>{e.payloadSha256.slice(0, 16)}...</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
