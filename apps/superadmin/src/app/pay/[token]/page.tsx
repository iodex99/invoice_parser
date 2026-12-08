import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { loadRazorpayConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { purposeLabel } from "@/lib/labels";
import { sha256Hex } from "@/lib/license-key";
import { payLinkView } from "@/lib/payments/pay-link";
import { CheckoutButton } from "./checkout-button";

export const dynamic = "force-dynamic";

/** Public checkout page for one Razorpay order, reached via the unguessable link created by an admin. */
export default async function PayPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) notFound();
  const payment = await prisma.payment.findUnique({ where: { payTokenHash: sha256Hex(token) }, include: { firm: true } });
  if (!payment) notFound();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const rzp = loadRazorpayConfig();
  const view = payLinkView(payment.status);
  // The GST breakdown and line descriptions (plan, seats, term) computed when the order was created.
  const b = payment.breakdown as unknown as InvoiceBreakdown;
  return (
    <main style={{ maxWidth: 520 }}>
      <h1>Invoice Parser by Off Manual</h1>
      {rzp.mode === "test" ? <div className="notice">Razorpay TEST MODE: no real money is charged.</div> : null}
      <div className="card">
        <div>
          <strong>{payment.firm.name}</strong>
        </div>
        <div>Purpose: {purposeLabel(payment.purpose)}</div>
        <div className="table-wrap compact">
          <table>
            <tbody>
              {b.lines.map((l, i) => (
                <tr key={i}>
                  <td>{l.description}</td>
                  <td className="num">{inr(l.taxablePaise)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Taxable value</th>
                <td className="num">{inr(b.taxablePaise)}</td>
              </tr>
              {b.supplyType === "intra_state" ? (
                <>
                  <tr>
                    <th scope="row">CGST ({b.rateBasisPoints / 200}%)</th>
                    <td className="num">{inr(b.cgstPaise)}</td>
                  </tr>
                  <tr>
                    <th scope="row">SGST ({b.rateBasisPoints / 200}%)</th>
                    <td className="num">{inr(b.sgstPaise)}</td>
                  </tr>
                </>
              ) : (
                <tr>
                  <th scope="row">IGST ({b.rateBasisPoints / 100}%)</th>
                  <td className="num">{inr(b.igstPaise)}</td>
                </tr>
              )}
              <tr>
                <th scope="row">Total payable</th>
                <td className="num">{inr(payment.amountPaise)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        {view === "paid" ? (
          <div className="notice">This order has been paid. Thank you.</div>
        ) : view === "processing" ? (
          <div className="notice">Payment received and being confirmed. Your licence updates within a day (or at the next refresh).</div>
        ) : (
          <CheckoutButton
            nonce={nonce}
            keyId={rzp.keyId}
            orderId={payment.razorpayOrderId}
            amountPaise={Number(payment.amountPaise)}
            firmName={payment.firm.name}
            payToken={token}
          />
        )}
      </div>
    </main>
  );
}
