import { notFound } from "next/navigation";
import { GST_STATE_CODES, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { requirePageAdmin } from "@/lib/auth/session";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { invoiceSupplier } from "@/lib/invoice-parties";
import { dbDateDisplay } from "@/lib/ist";
import type { Params } from "@/lib/list-filters";
import { LineItems } from "../../line-items";

export default async function InvoicePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  await requirePageAdmin("payments:read");
  const { id } = await params;
  const sp = await searchParams;
  // Buyer and supplier details come from the invoice row (stored at issue), never live from the firm.
  const inv = await prisma.invoice.findUnique({ where: { id }, include: { payment: true } });
  if (!inv) notFound();
  const supplier = invoiceSupplier(inv, getAppConfig());
  const b = inv.breakdown as unknown as InvoiceBreakdown;
  const page = `/admin/invoices/${inv.id}`;
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <h1>
          Tax invoice <span className="nowrap">{inv.number}</span>
        </h1>
        <a className="button no-print" href={`/admin/invoices/${inv.id}/pdf`} download>
          Download PDF
        </a>
      </div>
      {supplier.gstin ? null : (
        <p className="notice no-print">Off Manual&apos;s GSTIN is not configured (SUPPLIER_GSTIN): a tax invoice must show it.</p>
      )}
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
      <div style={{ marginTop: 4 }}>
        {/* Printing always gives the whole invoice in its own order. */}
        <LineItems lines={b.lines} total={inv} allName="Invoice total" sp={sp} prefix="l" page={page} anchor="lines" keep={[]} printWhole />
      </div>
      <p className="muted">
        GST at {b.rateBasisPoints / 100}%: {b.supplyType === "intra_state" ? "CGST + SGST (intra-state)" : "IGST (inter-state)"}.
      </p>
    </div>
  );
}
