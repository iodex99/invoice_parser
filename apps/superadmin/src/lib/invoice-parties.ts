/**
 * Supplier and buyer details on Off Manual's tax invoices. They are copied onto the invoice row when it is
 * issued, so an issued invoice does not change when the firm edits its address or the configuration changes.
 */
import type { AppConfig } from "./config";

export interface InvoicePartySnapshot {
  customerName: string;
  customerGstin: string | null;
  customerAddress: string | null;
  supplierName: string;
  supplierGstin: string | null;
  supplierAddress: string | null;
}

/** The parties as they are now, for a new invoice row. */
export function invoicePartySnapshot(
  firm: { name: string; gstin: string | null; billingAddress: string | null },
  cfg: Pick<AppConfig, "supplierName" | "supplierGstin" | "supplierAddress">,
): InvoicePartySnapshot {
  return {
    customerName: firm.name,
    customerGstin: firm.gstin,
    customerAddress: firm.billingAddress,
    supplierName: cfg.supplierName,
    supplierGstin: cfg.supplierGstin,
    supplierAddress: cfg.supplierAddress,
  };
}

export interface InvoiceSupplierView {
  name: string;
  gstin: string | null;
  address: string | null;
  /** True when the invoice predates the supplier snapshot and the current configuration is shown instead. */
  fromCurrentConfig: boolean;
}

/** The supplier block for an invoice: what was stored at issue time, else (older invoices) the current configuration. */
export function invoiceSupplier(
  inv: { supplierName: string | null; supplierGstin: string | null; supplierAddress: string | null },
  cfg: Pick<AppConfig, "supplierName" | "supplierGstin" | "supplierAddress">,
): InvoiceSupplierView {
  if (inv.supplierName !== null) {
    return { name: inv.supplierName, gstin: inv.supplierGstin, address: inv.supplierAddress, fromCurrentConfig: false };
  }
  return { name: cfg.supplierName, gstin: cfg.supplierGstin, address: cfg.supplierAddress, fromCurrentConfig: true };
}
