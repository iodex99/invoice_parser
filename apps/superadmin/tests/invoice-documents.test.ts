/** Tax invoice PDFs, the accountant's period download (register, summary, ZIP) and their helpers. */
import { computeGstInvoice, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { strFromU8, unzipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import {
  exportPeriod,
  exportProblemText,
  exportSpan,
  exportZip,
  plainRupees,
  registerCsv,
  summaryCsv,
  type RegisterInvoice,
} from "@/lib/invoice-export";
import { amountInWords, indianWords, invoicePdfFileName, pdfSafe, ratePercent, renderInvoicePdf, rupees, type InvoicePdfInput } from "@/lib/invoice-pdf";

function breakdown(customerStateCode: string, lines = [{ description: "Invoice Parser Professional, 3 seats, 1 year", taxablePaise: 2_400_000 }]): InvoiceBreakdown {
  return computeGstInvoice(lines, { supplierStateCode: "27", customerStateCode });
}

function pdfInput(b: InvoiceBreakdown, over: Partial<InvoicePdfInput> = {}): InvoicePdfInput {
  return {
    number: "OM/2026-27/0007",
    fy: "2026-27",
    issueDate: "16-12-2026",
    supplier: { name: "Off Manual", gstin: "27AAPFU0939F1ZV", address: "1 Example Road\nPune 411001" },
    supplierStateCode: "27",
    customer: { name: "Sharma & Associates", gstin: "29AAGCB7383J1Z4", address: "2 Test Street, Bengaluru" },
    customerStateCode: b.customerStateCode,
    breakdown: b,
    taxablePaise: BigInt(b.taxablePaise),
    cgstPaise: BigInt(b.cgstPaise),
    sgstPaise: BigInt(b.sgstPaise),
    igstPaise: BigInt(b.igstPaise),
    totalPaise: BigInt(b.totalPaise),
    payment: { razorpayPaymentId: "pay_TEST123", paidOn: "16-12-2026" },
    ...over,
  };
}

describe("amounts and text on the PDF", () => {
  it("groups rupees the Indian way, without floating point", () => {
    expect(rupees(0n)).toBe("0.00");
    expect(rupees(5n)).toBe("0.05");
    expect(rupees(99_999n)).toBe("999.99");
    expect(rupees(12_345_678n)).toBe("1,23,456.78");
    expect(rupees(123_456_789_012n)).toBe("1,23,45,67,890.12");
    expect(rupees(-150_000n)).toBe("-1,500.00");
  });

  it("writes the total in words in lakh and crore", () => {
    expect(indianWords(0n)).toBe("Zero");
    expect(indianWords(19n)).toBe("Nineteen");
    expect(indianWords(105n)).toBe("One Hundred Five");
    expect(indianWords(44_250n)).toBe("Forty Four Thousand Two Hundred Fifty");
    expect(indianWords(1_234_567n)).toBe("Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven");
    expect(indianWords(1_000_000_000n)).toBe("One Hundred Crore");
    expect(amountInWords(4_425_000n)).toBe("Indian Rupees Forty Four Thousand Two Hundred Fifty Only");
    expect(amountInWords(100_050n)).toBe("Indian Rupees One Thousand and Fifty Paise Only");
  });

  it("shows GST rates from basis points", () => {
    expect(ratePercent(1800)).toBe("18");
    expect(ratePercent(900)).toBe("9");
    expect(ratePercent(1250)).toBe("12.5");
    expect(ratePercent(625)).toBe("6.25");
  });

  it("keeps any name drawable by the PDF fonts", () => {
    expect(pdfSafe("Café “Ledger” – ₹ fees")).toBe('Cafe "Ledger" - Rs. fees');
    expect(pdfSafe("शर्मा & Co")).toMatch(/^\?+ & Co$/);
    expect(invoicePdfFileName("OM/2026-27/0007")).toBe("Tax-invoice-OM-2026-27-0007.pdf");
  });
});

describe("tax invoice PDF", () => {
  it("draws an inter-state invoice (IGST) as a one-page A4 PDF", async () => {
    const bytes = await renderInvoicePdf(pdfInput(breakdown("29")));
    expect(strFromU8(bytes.slice(0, 5))).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getTitle()).toBe("Tax invoice OM/2026-27/0007");
    const [w, h] = [doc.getPage(0).getWidth(), doc.getPage(0).getHeight()];
    expect([Math.round(w), Math.round(h)]).toEqual([595, 842]);
  });

  it("draws an intra-state invoice (CGST + SGST), an unregistered buyer, a missing supplier GSTIN and non-Latin text", async () => {
    const b = breakdown("27");
    const bytes = await renderInvoicePdf(
      pdfInput(b, { customer: { name: "शर्मा Associates", gstin: null, address: null }, supplier: { name: "Off Manual", gstin: null, address: null }, payment: null }),
    );
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  });

  it("continues on more pages when the lines do not fit, and numbers them", async () => {
    const lines = Array.from({ length: 70 }, (_, i) => ({ description: `Line ${i + 1}: a long description that wraps onto a second line of the table on the invoice`, taxablePaise: 10_000 }));
    const bytes = await renderInvoicePdf(pdfInput(breakdown("27", lines)));
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(1);
  });
});

function row(n: number, over: Partial<RegisterInvoice> = {}): RegisterInvoice {
  const b = breakdown(over.customerStateCode ?? "29");
  return {
    number: `OM/2026-27/${String(n).padStart(4, "0")}`,
    fy: "2026-27",
    issueDate: "2026-12-16",
    customerName: "Sharma & Associates",
    customerGstin: "29AAGCB7383J1Z4",
    customerStateCode: "29",
    supplierStateCode: "27",
    breakdown: b,
    taxablePaise: BigInt(b.taxablePaise),
    cgstPaise: BigInt(b.cgstPaise),
    sgstPaise: BigInt(b.sgstPaise),
    igstPaise: BigInt(b.igstPaise),
    totalPaise: BigInt(b.totalPaise),
    razorpayPaymentId: "pay_TEST123",
    paidOn: "2026-12-16",
    ...over,
  };
}

describe("download periods (Indian financial year)", () => {
  it.each([
    ["last_month", "2026-12-16", "2026-11-01", "2026-11-30"],
    ["last_month", "2027-01-05", "2026-12-01", "2026-12-31"],
    ["this_month", "2028-02-10", "2028-02-01", "2028-02-29"],
    ["this_quarter", "2026-12-16", "2026-10-01", "2026-12-31"],
    ["last_quarter", "2026-12-16", "2026-07-01", "2026-09-30"],
    ["last_quarter", "2027-02-01", "2026-10-01", "2026-12-31"],
    ["this_fy", "2027-03-31", "2026-04-01", "2027-03-31"],
    ["this_fy", "2027-04-01", "2027-04-01", "2028-03-31"],
    ["last_fy", "2026-12-16", "2025-04-01", "2026-03-31"],
  ] as const)("%s on %s is %s to %s", (period, today, from, to) => {
    expect(exportSpan(period, today)).toEqual({ from, to });
  });

  it("uses typed dates instead of the chosen period, and offers every invoice", () => {
    expect(exportPeriod("last_fy", "2026-05-01", null)).toBe("custom");
    expect(exportPeriod("last_fy", "", "")).toBe("last_fy");
    expect(exportPeriod("nonsense", null, null)).toBe("last_month");
    expect(exportSpan("all", "2026-12-16")).toEqual({ from: "2000-01-01", to: "2026-12-16" });
  });

  it("takes any dates, blank meaning from the start or up to today", () => {
    expect(exportSpan("custom", "2026-12-16", "2026-05-03", "2026-08-20")).toEqual({ from: "2026-05-03", to: "2026-08-20" });
    expect(exportSpan("custom", "2026-12-16", "", "")).toEqual({ from: "2000-01-01", to: "2026-12-16" });
    expect(exportSpan("custom", "2026-12-16", "2026-09-01", "2026-08-01")).toEqual({ error: "order" });
    expect(exportSpan("custom", "2026-12-16", "2026-02-30", "")).toEqual({ error: "dates" });
  });

  it("words only known problems (a link cannot put other text on the page)", () => {
    expect(exportProblemText("empty", "2026-11-01", "2026-11-30")).toBe("No tax invoice was issued from 01-11-2026 to 30-11-2026.");
    expect(exportProblemText("too_many", "x", "y")).toMatch(/^More than 5000 invoices: choose a shorter period/);
    expect(exportProblemText("<script>", "", "")).toBeNull();
    expect(exportProblemText("", "", "")).toBeNull();
  });
});

describe("GST register and summary", () => {
  it("has one row per invoice with plain rupee amounts and Indian dates", () => {
    const csv = registerCsv([row(1), row(2, { customerGstin: null, customerName: "Walk-in", customerStateCode: "27", ...(() => {
      const b = breakdown("27");
      return { breakdown: b, cgstPaise: BigInt(b.cgstPaise), sgstPaise: BigInt(b.sgstPaise), igstPaise: 0n, taxablePaise: BigInt(b.taxablePaise), totalPaise: BigInt(b.totalPaise) };
    })() })]);
    expect(csv.startsWith("﻿Invoice number,Invoice date,")).toBe(true);
    const lines = csv.trimEnd().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(
      "OM/2026-27/0001,16-12-2026,2026-27,Sharma & Associates,29AAGCB7383J1Z4,B2B,29-Karnataka,Inter-state,N,997331,18.00,24000.00,0.00,0.00,4320.00,4320.00,28320.00,pay_TEST123,16-12-2026",
    );
    expect(lines[2]).toContain(",,B2C,27-Maharashtra,Intra-state,N,997331,18.00,24000.00,2160.00,2160.00,0.00,4320.00,28320.00,");
  });

  it("quotes commas and neutralises spreadsheet formulas in names", () => {
    const csv = registerCsv([row(1, { customerName: '=HYPERLINK("x"), Co' })]);
    expect(csv).toContain(`"'=HYPERLINK(""x""), Co"`);
    expect(plainRupees(-5n)).toBe("-0.05");
  });

  it("totals the period, split B2B / B2C and intra / inter-state", () => {
    const csv = summaryCsv({ from: "2026-12-01", to: "2026-12-31" }, [row(1), row(2, { customerGstin: null })]);
    expect(csv).toContain("Period,01-12-2026 to 31-12-2026");
    expect(csv).toContain("All invoices,2,48000.00,0.00,0.00,8640.00,56640.00");
    expect(csv).toContain("B2B (customer GSTIN),1,24000.00");
    expect(csv).toContain("B2C (unregistered),1,24000.00");
    expect(csv).toContain("First invoice,OM/2026-27/0001");
    expect(csv).toContain("Last invoice,OM/2026-27/0002");
  });

  it("packs the register, the summary and every PDF in one ZIP", async () => {
    const span = { from: "2026-12-01", to: "2026-12-31" };
    const pdf = await renderInvoicePdf(pdfInput(breakdown("29")));
    const zip = exportZip(span, [row(1)], [{ name: "Tax-invoice-OM-2026-27-0001.pdf", bytes: pdf }]);
    const files = unzipSync(zip);
    const base = "Off-Manual-invoices-01-12-2026-to-31-12-2026";
    expect(Object.keys(files).sort()).toEqual([`${base}/GST-register.csv`, `${base}/Summary.csv`, `${base}/pdf/Tax-invoice-OM-2026-27-0001.pdf`]);
    expect(files[`${base}/pdf/Tax-invoice-OM-2026-27-0001.pdf`]).toEqual(pdf);
    expect(strFromU8(files[`${base}/GST-register.csv`]!)).toContain("OM/2026-27/0001");
  });
});

describe("supplier GSTIN setting", async () => {
  const { loadAppConfig } = await import("@/lib/config");
  it("accepts a valid GSTIN of the supplier's state, in any case", () => {
    expect(loadAppConfig({ SUPPLIER_STATE_CODE: "27", SUPPLIER_GSTIN: "27aakfo5187a1z6" }).supplierGstin).toBe("27AAKFO5187A1Z6");
    expect(loadAppConfig({ SUPPLIER_STATE_CODE: "27" }).supplierGstin).toBeNull();
  });
  it("refuses a mistyped GSTIN, or one from another state", () => {
    expect(() => loadAppConfig({ SUPPLIER_STATE_CODE: "27", SUPPLIER_GSTIN: "27AAKFO5187A1Z7" })).toThrow(/not a valid GSTIN/);
    expect(() => loadAppConfig({ SUPPLIER_STATE_CODE: "29", SUPPLIER_GSTIN: "27AAKFO5187A1Z6" })).toThrow(/state 27/);
  });
});
