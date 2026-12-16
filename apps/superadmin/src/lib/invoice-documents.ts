/** Tax invoice rows as PDF input and as GST register rows (server only). */
import { toIstDate, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import type { Invoice, Payment } from "@prisma/client";
import type { AppConfig } from "./config";
import type { RegisterInvoice } from "./invoice-export";
import { invoiceSupplier } from "./invoice-parties";
import { renderInvoicePdf, invoicePdfFileName, type InvoicePdfInput } from "./invoice-pdf";
import { dbDateDisplay, dbDateToIst, istDateDisplay } from "./ist";

export type InvoiceWithPayment = Invoice & { payment: Pick<Payment, "razorpayPaymentId" | "capturedAt"> | null };

/** The payment fields an invoice document shows. */
export const INVOICE_PAYMENT_SELECT = { select: { razorpayPaymentId: true, capturedAt: true } } as const;

type SupplierConfig = Pick<AppConfig, "supplierName" | "supplierGstin" | "supplierAddress">;

export function invoicePdfInput(inv: InvoiceWithPayment, cfg: SupplierConfig): InvoicePdfInput {
  const s = invoiceSupplier(inv, cfg);
  return {
    number: inv.number,
    fy: inv.fy,
    issueDate: dbDateDisplay(inv.issueDate),
    supplier: { name: s.name, gstin: s.gstin, address: s.address },
    supplierStateCode: inv.supplierStateCode,
    customer: { name: inv.customerName, gstin: inv.customerGstin, address: inv.customerAddress },
    customerStateCode: inv.customerStateCode,
    breakdown: inv.breakdown as unknown as InvoiceBreakdown,
    taxablePaise: inv.taxablePaise,
    cgstPaise: inv.cgstPaise,
    sgstPaise: inv.sgstPaise,
    igstPaise: inv.igstPaise,
    totalPaise: inv.totalPaise,
    payment: inv.payment
      ? { razorpayPaymentId: inv.payment.razorpayPaymentId, paidOn: inv.payment.capturedAt ? istDateDisplay(toIstDate(inv.payment.capturedAt)) : null }
      : null,
  };
}

export function registerRow(inv: InvoiceWithPayment): RegisterInvoice {
  return {
    number: inv.number,
    fy: inv.fy,
    issueDate: dbDateToIst(inv.issueDate),
    customerName: inv.customerName,
    customerGstin: inv.customerGstin,
    customerStateCode: inv.customerStateCode,
    supplierStateCode: inv.supplierStateCode,
    breakdown: inv.breakdown as unknown as InvoiceBreakdown,
    taxablePaise: inv.taxablePaise,
    cgstPaise: inv.cgstPaise,
    sgstPaise: inv.sgstPaise,
    igstPaise: inv.igstPaise,
    totalPaise: inv.totalPaise,
    razorpayPaymentId: inv.payment?.razorpayPaymentId ?? null,
    paidOn: inv.payment?.capturedAt ? toIstDate(inv.payment.capturedAt) : null,
  };
}

export async function invoicePdf(inv: InvoiceWithPayment, cfg: SupplierConfig): Promise<{ name: string; bytes: Uint8Array }> {
  return { name: invoicePdfFileName(inv.number), bytes: await renderInvoicePdf(invoicePdfInput(inv, cfg)) };
}

/** A download response: never cached, never shown inline (no viewer runs our bytes in our origin). */
export function fileResponse(bytes: Uint8Array, name: string, type: string): Response {
  return new Response(bytes as unknown as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": type,
      "Content-Disposition": `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, "-")}"`,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
