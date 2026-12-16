/**
 * Off Manual's GST tax invoices as PDF files, drawn on this server (pdf-lib, no outside service).
 *
 * The PDF shows what the invoice row stored when it was issued: the parties, the place of supply and the per-line
 * GST of the order's breakdown. Nothing is recomputed. Amounts are integer paise throughout.
 */
import { GST_STATE_CODES, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { INVOICE_LOGO_PNG_BASE64, INVOICE_LOGO_SIZE } from "./invoice-logo";

export interface InvoicePdfInput {
  number: string;
  fy: string;
  /** DD-MM-YYYY (IST). */
  issueDate: string;
  supplier: { name: string; gstin: string | null; address: string | null };
  supplierStateCode: string;
  customer: { name: string; gstin: string | null; address: string | null };
  customerStateCode: string;
  breakdown: InvoiceBreakdown;
  taxablePaise: bigint;
  cgstPaise: bigint;
  sgstPaise: bigint;
  igstPaise: bigint;
  totalPaise: bigint;
  /** The Razorpay payment the invoice was issued for, when known. */
  payment: { razorpayPaymentId: string | null; paidOn: string | null } | null;
}

// ---- text helpers -------------------------------------------------------------------------------

/** Indian digit grouping of a paise amount without a currency sign, e.g. 12345678n -> "1,23,456.78". */
export function rupees(paise: bigint): string {
  const neg = paise < 0n;
  const a = neg ? -paise : paise;
  const whole = (a / 100n).toString();
  const frac = (a % 100n).toString().padStart(2, "0");
  let grouped = whole;
  if (whole.length > 3) {
    let rest = whole.slice(0, -3);
    const parts: string[] = [];
    while (rest.length > 2) {
      parts.unshift(rest.slice(-2));
      rest = rest.slice(0, -2);
    }
    if (rest) parts.unshift(rest);
    grouped = `${parts.join(",")},${whole.slice(-3)}`;
  }
  return `${neg ? "-" : ""}${grouped}.${frac}`;
}

/** A GST rate in basis points as a percent without floating point, e.g. 1800 -> "18", 1250 -> "12.5", 900 -> "9". */
export function ratePercent(bp: number): string {
  const whole = Math.floor(bp / 100);
  const frac = String(bp % 100).padStart(2, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

const ONES = [
  "",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
  "Thirteen",
  "Fourteen",
  "Fifteen",
  "Sixteen",
  "Seventeen",
  "Eighteen",
  "Nineteen",
];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function upTo99(n: number): string {
  if (n < 20) return ONES[n]!;
  return [TENS[Math.floor(n / 10)]!, ONES[n % 10]!].filter(Boolean).join(" ");
}

function upTo999(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? `${ONES[h]} Hundred` : "", r ? upTo99(r) : ""].filter(Boolean).join(" ");
}

/** Whole rupees in words in the Indian system (thousand, lakh, crore), e.g. 1234567n -> "Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven". */
export function indianWords(n: bigint): string {
  if (n < 0n) throw new Error("indianWords takes a non-negative amount");
  if (n === 0n) return "Zero";
  const crore = n / 10_000_000n;
  let rest = Number(n % 10_000_000n);
  const parts: string[] = [];
  if (crore > 0n) parts.push(`${indianWords(crore)} Crore`);
  const lakh = Math.floor(rest / 100_000);
  rest %= 100_000;
  const thousand = Math.floor(rest / 1000);
  rest %= 1000;
  if (lakh) parts.push(`${upTo99(lakh)} Lakh`);
  if (thousand) parts.push(`${upTo99(thousand)} Thousand`);
  if (rest) parts.push(upTo999(rest));
  return parts.join(" ");
}

/** An invoice total in words, e.g. 4425000n -> "Indian Rupees Forty Four Thousand Two Hundred Fifty Only". */
export function amountInWords(paise: bigint): string {
  const neg = paise < 0n;
  const a = neg ? -paise : paise;
  const r = a / 100n;
  const p = Number(a % 100n);
  return `${neg ? "Minus " : ""}Indian Rupees ${indianWords(r)}${p ? ` and ${upTo99(p)} Paise` : ""} Only`;
}

/**
 * Text the PDF's standard fonts can draw (WinAnsi). Accents are dropped (e.g. "é" -> "e"), typographic quotes and
 * dashes become plain ones, and anything else that cannot be drawn becomes "?", so a name never breaks the PDF.
 */
export function pdfSafe(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/₹/g, "Rs.")
    .replace(/[\t\r]/g, " ")
    .replace(/[^\n\x20-\x7e\xa0-\xff]/g, "?");
}

function stateLabel(code: string): string {
  return `${GST_STATE_CODES[code] ?? "Unknown state"} (${code})`;
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of pdfSafe(text).split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) {
        line = next;
        continue;
      }
      if (line) out.push(line);
      // A single word longer than the column is cut where it fits.
      let w = word;
      while (font.widthOfTextAtSize(w, size) > width) {
        let i = w.length - 1;
        while (i > 1 && font.widthOfTextAtSize(w.slice(0, i), size) > width) i--;
        out.push(w.slice(0, i));
        w = w.slice(i);
      }
      line = w;
    }
    out.push(line);
  }
  return out;
}

// ---- layout -------------------------------------------------------------------------------------

const A4: [number, number] = [595.28, 841.89];
const M = 40;
const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.38, 0.38, 0.42);
const RULE = rgb(0.75, 0.75, 0.78);
const SHADE = rgb(0.94, 0.94, 0.96);

// Off Manual's logo (brand/off-manual-logo-dark.png), embedded once per PDF.
const LOGO_WIDTH = 180;

async function drawLogo(doc: PDFDocument, page: PDFPage, x: number, top: number): Promise<number> {
  const png = await doc.embedPng(Buffer.from(INVOICE_LOGO_PNG_BASE64, "base64"));
  const height = (LOGO_WIDTH * INVOICE_LOGO_SIZE.height) / INVOICE_LOGO_SIZE.width;
  page.drawImage(png, { x, y: top - height, width: LOGO_WIDTH, height });
  return height;
}

interface Col {
  title: string;
  width: number;
  align: "left" | "right";
}

class Writer {
  page!: PDFPage;
  y = 0;
  pageNo = 0;
  constructor(
    readonly doc: PDFDocument,
    readonly font: PDFFont,
    readonly bold: PDFFont,
    readonly footer: string,
  ) {
    this.newPage();
  }
  newPage(): void {
    this.page = this.doc.addPage(A4);
    this.pageNo++;
    this.y = A4[1] - M;
    this.page.drawText(this.footer, { x: M, y: 22, size: 7.5, font: this.font, color: MUTED });
  }
  /** Starts a new page when fewer than `h` points are left above the bottom margin. */
  need(h: number): boolean {
    if (this.y - h >= M + 20) return false;
    this.newPage();
    return true;
  }
  text(s: string, x: number, size = 9, opts: { font?: PDFFont; color?: ReturnType<typeof rgb>; right?: number } = {}): void {
    const f = opts.font ?? this.font;
    const t = pdfSafe(s);
    const dx = opts.right !== undefined ? opts.right - f.widthOfTextAtSize(t, size) : 0;
    this.page.drawText(t, { x: x + dx, y: this.y, size, font: f, color: opts.color ?? INK });
  }
  rule(y = this.y, x1 = M, x2 = A4[0] - M): void {
    this.page.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness: 0.6, color: RULE });
  }
}

/** Draws the invoice as an A4 PDF. Several pages only when the lines do not fit on one. */
export async function renderInvoicePdf(inv: InvoicePdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const title = `Tax invoice ${inv.number}`;
  doc.setTitle(pdfSafe(title));
  doc.setAuthor(pdfSafe(inv.supplier.name));
  doc.setSubject(pdfSafe(`${title} to ${inv.customer.name}`));
  doc.setCreator("Off Manual control plane");
  doc.setProducer("Off Manual control plane");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w = new Writer(doc, font, bold, `${inv.number}  |  This is a computer-generated invoice.`);
  const right = A4[0] - M;
  const width = right - M;
  const b = inv.breakdown;
  const intra = b.supplyType === "intra_state";

  // Logo, then the supplier (left); title (right).
  const top = w.y;
  w.y -= 6;
  w.text("TAX INVOICE", M, 15, { font: bold, right: width });
  w.y -= 13;
  w.text("Original for recipient", M, 8, { color: MUTED, right: width });
  const logoHeight = await drawLogo(doc, w.page, M, top);
  w.y = top - logoHeight - 26;
  for (const l of wrap(inv.supplier.name, bold, 10.5, width * 0.6)) {
    w.text(l, M, 10.5, { font: bold });
    w.y -= 14;
  }
  for (const l of inv.supplier.address ? wrap(inv.supplier.address, font, 9, width * 0.6) : []) {
    w.text(l, M, 9);
    w.y -= 12;
  }
  w.text(`GSTIN: ${inv.supplier.gstin ?? "(not configured)"}`, M, 9, { font: bold });
  w.y -= 12;
  w.text(`State: ${stateLabel(inv.supplierStateCode)}`, M, 9);
  w.y -= 14;
  w.rule();
  w.y -= 16;

  // Invoice details (left) and bill to (right).
  const half = width / 2 - 10;
  const blockTop = w.y;
  const details: [string, string][] = [
    ["Invoice number", inv.number],
    ["Invoice date", inv.issueDate],
    ["Financial year", inv.fy],
    ["Place of supply", stateLabel(inv.customerStateCode)],
    ["Supply", intra ? "Intra-state (CGST + SGST)" : "Inter-state (IGST)"],
    ["Reverse charge", "No"],
  ];
  for (const [k, v] of details) {
    w.text(k, M, 8.5, { color: MUTED });
    w.text(v, M + 92, 9, { font: k === "Invoice number" ? bold : font });
    w.y -= 13;
  }
  const leftEnd = w.y;
  w.y = blockTop;
  const bx = M + width / 2 + 10;
  w.text("BILL TO", bx, 8, { color: MUTED, font: bold });
  w.y -= 13;
  for (const l of wrap(inv.customer.name, bold, 10, half)) {
    w.text(l, bx, 10, { font: bold });
    w.y -= 13;
  }
  for (const l of inv.customer.address ? wrap(inv.customer.address, font, 9, half) : []) {
    w.text(l, bx, 9);
    w.y -= 12;
  }
  w.text(`GSTIN: ${inv.customer.gstin ?? "Unregistered"}`, bx, 9, { font: bold });
  w.y -= 12;
  w.text(`State: ${stateLabel(inv.customerStateCode)}`, bx, 9);
  w.y -= 12;
  w.y = Math.min(w.y, leftEnd) - 10;

  // Lines.
  const half_rate = ratePercent(b.rateBasisPoints / 2);
  const cols: Col[] = intra
    ? [
        { title: "#", width: 18, align: "left" },
        { title: "Description of service", width: 0, align: "left" },
        { title: "SAC", width: 42, align: "left" },
        { title: "Taxable value", width: 72, align: "right" },
        { title: `CGST ${half_rate}%`, width: 62, align: "right" },
        { title: `SGST ${half_rate}%`, width: 62, align: "right" },
        { title: "Total", width: 74, align: "right" },
      ]
    : [
        { title: "#", width: 18, align: "left" },
        { title: "Description of service", width: 0, align: "left" },
        { title: "SAC", width: 42, align: "left" },
        { title: "Taxable value", width: 78, align: "right" },
        { title: `IGST ${ratePercent(b.rateBasisPoints)}%`, width: 78, align: "right" },
        { title: "Total", width: 80, align: "right" },
      ];
  cols[1]!.width = width - cols.reduce((s, c) => s + c.width, 0);
  const xs: number[] = [];
  cols.reduce((x, c) => (xs.push(x), x + c.width), M);
  const pad = 4;
  const header = () => {
    w.page.drawRectangle({ x: M, y: w.y - 5, width, height: 17, color: SHADE });
    cols.forEach((c, i) => {
      if (c.align === "right") w.text(c.title, xs[i]!, 8, { font: bold, right: c.width - pad });
      else w.text(c.title, xs[i]! + pad, 8, { font: bold });
    });
    w.y -= 18;
  };
  w.text("Amounts in Indian Rupees (INR)", M, 7.5, { color: MUTED, right: width });
  w.y -= 17;
  header();
  b.lines.forEach((line, n) => {
    const desc = wrap(line.description, font, 8.5, cols[1]!.width - 2 * pad);
    const h = desc.length * 11 + 6;
    if (w.need(h)) header();
    const cells = intra
      ? [String(n + 1), "", line.sac, rupees(BigInt(line.taxablePaise)), rupees(BigInt(line.cgstPaise)), rupees(BigInt(line.sgstPaise)), rupees(BigInt(line.totalPaise))]
      : [String(n + 1), "", line.sac, rupees(BigInt(line.taxablePaise)), rupees(BigInt(line.igstPaise)), rupees(BigInt(line.totalPaise))];
    const rowTop = w.y;
    cells.forEach((v, i) => {
      if (i === 1) return;
      const c = cols[i]!;
      if (c.align === "right") w.text(v, xs[i]!, 8.5, { right: c.width - pad });
      else w.text(v, xs[i]! + pad, 8.5);
    });
    for (const l of desc) {
      w.text(l, xs[1]! + pad, 8.5);
      w.y -= 11;
    }
    // A rule 6 pt under the row's last line, and the next row 12 pt under the rule.
    const ruleY = Math.min(w.y, rowTop - 11) + 5;
    w.rule(ruleY);
    w.y = ruleY - 12;
  });

  // Totals.
  const totals: [string, bigint, boolean][] = [
    ["Taxable value", inv.taxablePaise, false],
    ...(intra
      ? ([
          [`CGST @ ${half_rate}%`, inv.cgstPaise, false],
          [`SGST @ ${half_rate}%`, inv.sgstPaise, false],
        ] as [string, bigint, boolean][])
      : ([[`IGST @ ${ratePercent(b.rateBasisPoints)}%`, inv.igstPaise, false]] as [string, bigint, boolean][])),
    ["Total tax", inv.cgstPaise + inv.sgstPaise + inv.igstPaise, false],
    ["Invoice total", inv.totalPaise, true],
  ];
  w.need(totals.length * 14 + 70);
  w.y -= 8;
  for (const [k, v, strong] of totals) {
    if (strong) {
      w.page.drawRectangle({ x: right - 210, y: w.y - 5, width: 210, height: 17, color: SHADE });
    }
    w.text(k, right - 205, strong ? 10 : 9, { font: strong ? bold : font });
    w.text(`Rs. ${rupees(v)}`, M, strong ? 10 : 9, { font: strong ? bold : font, right: width - 4 });
    w.y -= strong ? 18 : 14;
  }
  w.y -= 4;
  w.text("Amount in words", M, 8, { color: MUTED });
  w.y -= 12;
  for (const l of wrap(amountInWords(inv.totalPaise), bold, 9, width)) {
    w.text(l, M, 9, { font: bold });
    w.y -= 12;
  }

  // Payment and signature.
  w.need(90);
  w.y -= 10;
  if (inv.payment) {
    const how = `Paid in full through Razorpay${inv.payment.paidOn ? ` on ${inv.payment.paidOn}` : ""}.`;
    w.text(how, M, 9);
    w.y -= 12;
    if (inv.payment.razorpayPaymentId) {
      w.text(`Razorpay payment ID: ${inv.payment.razorpayPaymentId}`, M, 9, { color: MUTED });
      w.y -= 12;
    }
  }
  w.y -= 18;
  w.text(`For ${inv.supplier.name}`, M, 9, { font: bold, right: width });
  w.y -= 40;
  w.text("Authorised signatory", M, 9, { color: MUTED, right: width });

  if (w.pageNo > 1) {
    const pages = doc.getPages();
    pages.forEach((p, i) => p.drawText(`Page ${i + 1} of ${pages.length}`, { x: right - 60, y: 22, size: 7.5, font, color: MUTED }));
  }
  return doc.save({ useObjectStreams: false });
}

/** A file name for an invoice PDF: the number with characters that are unsafe in file names replaced. */
export function invoicePdfFileName(number: string): string {
  return `Tax-invoice-${number.replace(/[^A-Za-z0-9._-]+/g, "-")}.pdf`;
}
