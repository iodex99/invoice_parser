import { assertInt, assertPaise, MoneyError, rational, roundPaise, sumPaise, type Paise } from "./money.ts";

/** Standard GST rate for software licensing services: 18% = 1800 basis points. */
export const DEFAULT_GST_RATE_BP = 1800;

/** SAC 997331: licensing services for the right to use computer software. */
export const DEFAULT_SAC = "997331";

export const GST_STATE_CODES: Readonly<Record<string, string>> = {
  "01": "Jammu and Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "11": "Sikkim",
  "12": "Arunachal Pradesh",
  "13": "Nagaland",
  "14": "Manipur",
  "15": "Mizoram",
  "16": "Tripura",
  "17": "Meghalaya",
  "18": "Assam",
  "19": "West Bengal",
  "20": "Jharkhand",
  "21": "Odisha",
  "22": "Chhattisgarh",
  "23": "Madhya Pradesh",
  "24": "Gujarat",
  "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra",
  "29": "Karnataka",
  "30": "Goa",
  "31": "Lakshadweep",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "34": "Puducherry",
  "35": "Andaman and Nicobar Islands",
  "36": "Telangana",
  "37": "Andhra Pradesh",
  "38": "Ladakh",
  "97": "Other Territory",
  "96": "Other Country",
};

export function isValidStateCode(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(GST_STATE_CODES, code);
}

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** Validates a GSTIN's shape, state code and check digit. */
export function isValidGstin(gstin: string): boolean {
  if (!GSTIN_SHAPE.test(gstin)) return false;
  if (!isValidStateCode(gstin.slice(0, 2))) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const value = GSTIN_CHARS.indexOf(gstin.charAt(i));
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  const check = (36 - (sum % 36)) % 36;
  return gstin.charAt(14) === GSTIN_CHARS.charAt(check);
}

export function stateCodeFromGstin(gstin: string): string {
  if (!isValidGstin(gstin)) throw new MoneyError("invalid GSTIN");
  return gstin.slice(0, 2);
}

export interface InvoiceLineInput {
  description: string;
  sac?: string;
  /** Taxable value of the line in paise. Negative for credits/adjustments. */
  taxablePaise: Paise;
}

export interface InvoiceLine {
  description: string;
  sac: string;
  taxablePaise: Paise;
  cgstPaise: Paise;
  sgstPaise: Paise;
  igstPaise: Paise;
  totalPaise: Paise;
}

export type SupplyType = "intra_state" | "inter_state";

export interface InvoiceBreakdown {
  supplyType: SupplyType;
  supplierStateCode: string;
  customerStateCode: string;
  rateBasisPoints: number;
  lines: InvoiceLine[];
  taxablePaise: Paise;
  cgstPaise: Paise;
  sgstPaise: Paise;
  igstPaise: Paise;
  totalTaxPaise: Paise;
  totalPaise: Paise;
}

export interface GstOptions {
  /** Off Manual's own GST state code (configurable). */
  supplierStateCode: string;
  /** Place of supply: the customer's state code. */
  customerStateCode: string;
  rateBasisPoints?: number;
}

function taxOn(amount: Paise, basisPoints: number): Paise {
  return roundPaise(rational(BigInt(amount) * BigInt(basisPoints), 10_000n), "tax");
}

/**
 * Builds a GST invoice breakdown. Tax is computed per line and rounded half-up to the paise.
 * Intra-state supply (supplier state = customer state): CGST + SGST at half the rate each.
 * Inter-state supply: IGST at the full rate. Totals are sums of the rounded line values, and
 * `total = taxable + cgst + sgst + igst` holds for every line and for the invoice.
 */
export function computeGstInvoice(lines: readonly InvoiceLineInput[], opts: GstOptions): InvoiceBreakdown {
  const rate = opts.rateBasisPoints ?? DEFAULT_GST_RATE_BP;
  assertInt(rate, "rateBasisPoints", { min: 0, max: 10_000 });
  if (rate % 2 !== 0) throw new MoneyError("GST rate in basis points must be even so it splits into CGST/SGST");
  if (!isValidStateCode(opts.supplierStateCode)) throw new MoneyError(`invalid supplier state code ${opts.supplierStateCode}`);
  if (!isValidStateCode(opts.customerStateCode)) throw new MoneyError(`invalid customer state code ${opts.customerStateCode}`);
  if (lines.length === 0) throw new MoneyError("an invoice needs at least one line");

  const supplyType: SupplyType = opts.supplierStateCode === opts.customerStateCode ? "intra_state" : "inter_state";
  const half = rate / 2;
  const out: InvoiceLine[] = lines.map((l, i) => {
    assertPaise(l.taxablePaise, `lines[${i}].taxablePaise`);
    if (!l.description.trim()) throw new MoneyError(`lines[${i}].description is required`);
    const cgst = supplyType === "intra_state" ? taxOn(l.taxablePaise, half) : 0;
    const sgst = supplyType === "intra_state" ? taxOn(l.taxablePaise, half) : 0;
    const igst = supplyType === "inter_state" ? taxOn(l.taxablePaise, rate) : 0;
    return {
      description: l.description,
      sac: l.sac ?? DEFAULT_SAC,
      taxablePaise: l.taxablePaise,
      cgstPaise: cgst,
      sgstPaise: sgst,
      igstPaise: igst,
      totalPaise: sumPaise([l.taxablePaise, cgst, sgst, igst]),
    };
  });

  const taxable = sumPaise(out.map((l) => l.taxablePaise));
  if (taxable < 0) throw new MoneyError("invoice taxable value is negative; issue a credit note instead");
  const cgst = sumPaise(out.map((l) => l.cgstPaise));
  const sgst = sumPaise(out.map((l) => l.sgstPaise));
  const igst = sumPaise(out.map((l) => l.igstPaise));
  const breakdown: InvoiceBreakdown = {
    supplyType,
    supplierStateCode: opts.supplierStateCode,
    customerStateCode: opts.customerStateCode,
    rateBasisPoints: rate,
    lines: out,
    taxablePaise: taxable,
    cgstPaise: cgst,
    sgstPaise: sgst,
    igstPaise: igst,
    totalTaxPaise: sumPaise([cgst, sgst, igst]),
    totalPaise: sumPaise(out.map((l) => l.totalPaise)),
  };
  assertInvoiceInvariants(breakdown);
  return breakdown;
}

/** Throws if any arithmetic invariant of the breakdown does not hold. */
export function assertInvoiceInvariants(b: InvoiceBreakdown): void {
  const fail = (msg: string): never => {
    throw new MoneyError(`invoice invariant violated: ${msg}`);
  };
  for (const [i, l] of b.lines.entries()) {
    if (l.totalPaise !== l.taxablePaise + l.cgstPaise + l.sgstPaise + l.igstPaise) fail(`line ${i} total`);
    if (b.supplyType === "intra_state" && l.igstPaise !== 0) fail(`line ${i} has IGST on intra-state supply`);
    if (b.supplyType === "inter_state" && (l.cgstPaise !== 0 || l.sgstPaise !== 0)) fail(`line ${i} has CGST/SGST on inter-state supply`);
  }
  const sum = (f: (l: InvoiceLine) => number) => b.lines.reduce((a, l) => a + f(l), 0);
  if (b.taxablePaise !== sum((l) => l.taxablePaise)) fail("taxable");
  if (b.cgstPaise !== sum((l) => l.cgstPaise)) fail("cgst");
  if (b.sgstPaise !== sum((l) => l.sgstPaise)) fail("sgst");
  if (b.igstPaise !== sum((l) => l.igstPaise)) fail("igst");
  if (b.totalTaxPaise !== b.cgstPaise + b.sgstPaise + b.igstPaise) fail("total tax");
  if (b.totalPaise !== b.taxablePaise + b.totalTaxPaise) fail("total = taxable + taxes");
  for (const v of [b.taxablePaise, b.cgstPaise, b.sgstPaise, b.igstPaise, b.totalTaxPaise, b.totalPaise]) {
    if (!Number.isSafeInteger(v)) fail("non-integer amount");
  }
}
