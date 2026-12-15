import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { loadRazorpayConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { purposeLabel } from "@/lib/labels";
import { sha256Hex } from "@/lib/license-key";
import { LINE_KINDS, LINE_SORTS, filterInvoiceLines, isLineFiltered, lineSubtotal, parseLineFilter, type Params } from "@/lib/list-filters";
import { payLinkView } from "@/lib/payments/pay-link";
import { Apply, Choice, Search, Shown } from "../../admin/list-tools";
import { CheckoutButton } from "./checkout-button";

export const dynamic = "force-dynamic";

/** Public checkout page for one Razorpay order, reached via the unguessable link created by an admin. */
export default async function PayPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<Params> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) notFound();
  const payment = await prisma.payment.findUnique({ where: { payTokenHash: sha256Hex(token) }, include: { firm: true } });
  if (!payment) notFound();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const rzp = loadRazorpayConfig();
  const view = payLinkView(payment.status);
  // The GST breakdown and line descriptions (plan, seats, term) computed when the order was created.
  const b = payment.breakdown as unknown as InvoiceBreakdown;
  // Filtering only changes which lines are listed: the tax and the total payable always cover the whole order.
  const lf = parseLineFilter(await searchParams, []);
  const filtered = isLineFiltered(lf);
  const shown = filterInvoiceLines(b.lines, lf);
  const many = b.lines.length > 1;
  const page = `/pay/${token}`;
  return (
    <main style={{ maxWidth: 520 }}>
      <h1>Invoice Parser by Off Manual</h1>
      {rzp.mode === "test" ? <div className="notice">Razorpay TEST MODE: no real money is charged.</div> : null}
      <div className="card">
        <div>
          <strong>{payment.firm.name}</strong>
        </div>
        <div>Purpose: {purposeLabel(payment.purpose)}</div>
        {many ? (
          <div id="lines" style={{ marginTop: 10 }}>
            <form className="row list-tools" method="get" action={`${page}#lines`}>
              <Search name="lq" value={lf.q} label="Find a line" />
              <Choice name="lkind" label="Lines" value={lf.kind} options={LINE_KINDS} />
              <Choice name="lsort" label="Sort" value={lf.sort} options={LINE_SORTS} />
              <Apply />
            </form>
            <Shown shown={shown.length} total={b.lines.length} filtered={filtered} clearHref={`${page}#lines`} />
          </div>
        ) : null}
        <div className="table-wrap compact">
          <table>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td colSpan={2} className="empty">
                    No line matches these filters.
                  </td>
                </tr>
              ) : null}
              {shown.map(({ line: l, n }) => (
                <tr key={n}>
                  <td>
                    {many ? <span className="muted">{n}. </span> : null}
                    {l.description}
                  </td>
                  <td className="num">{inr(l.taxablePaise)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              {filtered ? (
                <tr>
                  <th scope="row">
                    Lines shown ({shown.length} of {b.lines.length})
                  </th>
                  <td className="num">{inr(lineSubtotal(shown.map((r) => r.line)).taxablePaise)}</td>
                </tr>
              ) : null}
              <tr>
                <th scope="row">{filtered ? "Taxable value, all lines" : "Taxable value"}</th>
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
