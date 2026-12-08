import Link from "next/link";
import { requirePageAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { inr, ist } from "@/lib/format";
import { paymentStatusBadge, purposeLabel } from "@/lib/labels";

export default async function PaymentsPage() {
  await requirePageAdmin("payments:read");
  const [payments, events] = await Promise.all([
    prisma.payment.findMany({ orderBy: { createdAt: "desc" }, take: 200, include: { firm: true, invoice: true } }),
    prisma.webhookEvent.findMany({ orderBy: { receivedAt: "desc" }, take: 50 }),
  ]);
  return (
    <>
      <h1>Payments</h1>
      <p className="muted">Only Razorpay ids, amounts and status are stored. Card, UPI and bank details never reach this system.</p>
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
                  No payments yet. Orders are created from a firm&apos;s page.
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
                  No webhook events received yet.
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
