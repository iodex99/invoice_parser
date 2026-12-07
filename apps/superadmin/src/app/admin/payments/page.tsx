import Link from "next/link";
import { requireAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { inr, ist } from "@/lib/format";

export default async function PaymentsPage() {
  await requireAdmin("payments:read");
  const [payments, events] = await Promise.all([
    prisma.payment.findMany({ orderBy: { createdAt: "desc" }, take: 200, include: { firm: true, invoice: true } }),
    prisma.webhookEvent.findMany({ orderBy: { receivedAt: "desc" }, take: 50 }),
  ]);
  return (
    <>
      <h1>Payments</h1>
      <p className="muted">Only Razorpay ids, amounts and status are stored. Card, UPI and bank details never reach this system.</p>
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
          {payments.map((p) => (
            <tr key={p.id}>
              <td>{ist(p.createdAt)}</td>
              <td>
                <Link href={`/admin/firms/${p.firmId}`}>{p.firm.name}</Link>
              </td>
              <td>{p.purpose}</td>
              <td className="num">{inr(p.amountPaise)}</td>
              <td>
                {p.status}
                {p.failureCode ? ` (${p.failureCode})` : ""}
              </td>
              <td>
                <code>{p.razorpayOrderId}</code>
              </td>
              <td>
                <code>{p.razorpayPaymentId ?? "-"}</code>
              </td>
              <td>{p.invoice ? <Link href={`/admin/invoices/${p.invoice.id}`}>{p.invoice.number}</Link> : "-"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>Recent webhook events</h2>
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
          {events.map((e) => (
            <tr key={e.id}>
              <td>{ist(e.receivedAt)}</td>
              <td>
                <code>{e.eventId}</code>
              </td>
              <td>{e.eventType}</td>
              <td>{e.outcome ?? "-"}</td>
              <td>
                <code>{e.payloadSha256.slice(0, 16)}...</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
