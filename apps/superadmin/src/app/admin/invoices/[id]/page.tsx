import { notFound } from "next/navigation";
import { GST_STATE_CODES, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { requireAdmin } from "@/lib/auth/session";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { dbDateDisplay } from "@/lib/ist";

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdmin("payments:read");
  const { id } = await params;
  const inv = await prisma.invoice.findUnique({ where: { id }, include: { firm: true, payment: true } });
  if (!inv) notFound();
  const cfg = getAppConfig();
  const b = inv.breakdown as unknown as InvoiceBreakdown;
  return (
    <div className="card">
      <h1>Tax invoice {inv.number}</h1>
      <div className="grid">
        <div>
          <strong>{cfg.supplierName}</strong>
          <div>GSTIN: {cfg.supplierGstin ?? "(not configured)"}</div>
          <div>
            State: {inv.supplierStateCode} {GST_STATE_CODES[inv.supplierStateCode]}
          </div>
        </div>
        <div>
          <strong>Bill to: {inv.customerName}</strong>
          <div>GSTIN: {inv.customerGstin ?? "unregistered"}</div>
          <div>{inv.firm.billingAddress}</div>
          <div>
            Place of supply: {inv.customerStateCode} {GST_STATE_CODES[inv.customerStateCode]}
          </div>
        </div>
        <div>
          <div>Date: {dbDateDisplay(inv.issueDate)}</div>
          <div>FY: {inv.fy}</div>
          <div>Razorpay payment: {inv.payment?.razorpayPaymentId ?? "-"}</div>
        </div>
      </div>
      <table style={{ marginTop: 16 }}>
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
          <tr>
            <th colSpan={2}>Total</th>
            <th className="num">{inr(inv.taxablePaise)}</th>
            <th className="num">{inr(inv.cgstPaise)}</th>
            <th className="num">{inr(inv.sgstPaise)}</th>
            <th className="num">{inr(inv.igstPaise)}</th>
            <th className="num">{inr(inv.totalPaise)}</th>
          </tr>
        </tbody>
      </table>
      <p className="muted">
        GST at {b.rateBasisPoints / 100}%: {b.supplyType === "intra_state" ? "CGST + SGST (intra-state)" : "IGST (inter-state)"}.
      </p>
    </div>
  );
}
