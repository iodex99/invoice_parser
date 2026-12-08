import { notFound } from "next/navigation";
import { GST_STATE_CODES, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { requirePageAdmin } from "@/lib/auth/session";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { invoiceSupplier } from "@/lib/invoice-parties";
import { dbDateDisplay } from "@/lib/ist";

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAdmin("payments:read");
  const { id } = await params;
  // Buyer and supplier details come from the invoice row (stored at issue), never live from the firm.
  const inv = await prisma.invoice.findUnique({ where: { id }, include: { payment: true } });
  if (!inv) notFound();
  const supplier = invoiceSupplier(inv, getAppConfig());
  const b = inv.breakdown as unknown as InvoiceBreakdown;
  return (
    <div className="card">
      <h1>
        Tax invoice <span className="nowrap">{inv.number}</span>
      </h1>
      <div className="grid">
        <div>
          <strong>{supplier.name}</strong>
          <div>GSTIN: {supplier.gstin ?? "(not configured)"}</div>
          {supplier.address ? <div style={{ whiteSpace: "pre-line" }}>{supplier.address}</div> : null}
          <div>
            State: {inv.supplierStateCode} {GST_STATE_CODES[inv.supplierStateCode]}
          </div>
          {supplier.fromCurrentConfig ? <div className="muted">Issued before supplier details were stored: shown from the current configuration.</div> : null}
        </div>
        <div>
          <strong>Bill to: {inv.customerName}</strong>
          <div>GSTIN: {inv.customerGstin ?? "unregistered"}</div>
          {inv.customerAddress ? <div style={{ whiteSpace: "pre-line" }}>{inv.customerAddress}</div> : null}
          <div>
            Place of supply: {inv.customerStateCode} {GST_STATE_CODES[inv.customerStateCode]}
          </div>
        </div>
        <div>
          <div>Date: {dbDateDisplay(inv.issueDate)}</div>
          <div>FY: {inv.fy}</div>
          <div>
            Razorpay payment: <code>{inv.payment?.razorpayPaymentId ?? "-"}</code>
          </div>
        </div>
      </div>
      <div className="table-wrap" style={{ marginTop: 16 }}>
        <table>
          <thead>
            <tr>
              <th>Description</th>
              <th>SAC</th>
              <th className="num">Taxable</th>
              <th className="num">CGST</th>
              <th className="num">SGST</th>
              <th className="num">IGST</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {b.lines.map((l, i) => (
              <tr key={i}>
                <td>{l.description}</td>
                <td>{l.sac}</td>
                <td className="num">{inr(l.taxablePaise)}</td>
                <td className="num">{inr(l.cgstPaise)}</td>
                <td className="num">{inr(l.sgstPaise)}</td>
                <td className="num">{inr(l.igstPaise)}</td>
                <td className="num">{inr(l.totalPaise)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={2}>
                Total
              </th>
              <td className="num">{inr(inv.taxablePaise)}</td>
              <td className="num">{inr(inv.cgstPaise)}</td>
              <td className="num">{inr(inv.sgstPaise)}</td>
              <td className="num">{inr(inv.igstPaise)}</td>
              <td className="num">{inr(inv.totalPaise)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="muted">
        GST at {b.rateBasisPoints / 100}%: {b.supplyType === "intra_state" ? "CGST + SGST (intra-state)" : "IGST (inter-state)"}.
      </p>
    </div>
  );
}
