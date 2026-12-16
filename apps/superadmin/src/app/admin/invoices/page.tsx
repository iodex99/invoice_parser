import Link from "next/link";
import { requirePageAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { EXPORT_FORMATS, EXPORT_PERIODS, exportProblemText } from "@/lib/invoice-export";
import { dbDateDisplay } from "@/lib/ist";
import { INVOICE_SORTS, INVOICE_TAXES, invoiceOrderBy, invoiceWhere, isInvoiceFiltered, param, parseInvoiceFilter, type Params } from "@/lib/list-filters";
import { Apply, Choice, DateRange, Search, Shown } from "../list-tools";

const CAP = 300;

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<Params> }) {
  await requirePageAdmin("payments:read");
  const sp = await searchParams;
  const f = parseInvoiceFilter(sp);
  const problem = exportProblemText(param(sp, "xerr"), param(sp, "xfrom"), param(sp, "xto"));
  const filtered = isInvoiceFiltered(f);
  const [invoices, years, total] = await Promise.all([
    prisma.invoice.findMany({ where: invoiceWhere(f), orderBy: invoiceOrderBy(f), take: CAP }),
    prisma.invoice.groupBy({ by: ["fy"], orderBy: { fy: "desc" } }),
    prisma.invoice.count(),
  ]);
  return (
    <>
      <h1>Invoices</h1>
      <section className="card no-print" id="export">
        <h2 style={{ marginTop: 0 }}>Download for your accountant</h2>
        <p className="muted">
          Every tax invoice of a period: one PDF each, with a GST register and the period&apos;s totals (CSV files that open in Excel). Quarters
          and financial years follow the Indian financial year (April to March). For any other period, fill in From and To: dates you fill in
          are used instead of the period (a blank From means from the first invoice, a blank To up to today).
        </p>
        {problem ? (
          <p className="error" role="alert">
            {problem}
          </p>
        ) : null}
        <form className="row" method="get" action="/admin/invoices/export">
          <Choice name="period" label="Period" value="last_month" options={EXPORT_PERIODS} />
          <DateRange from="" to="" />
          <Choice name="format" label="Download" value="zip" options={EXPORT_FORMATS} />
          <button type="submit">Download</button>
        </form>
      </section>
      <form className="row list-tools" method="get">
        <Search value={f.q} placeholder="Number, customer or GSTIN" />
        <Choice name="fy" label="Financial year" value={f.fy} options={[{ value: "", label: "Any year" }, ...years.map((y) => ({ value: y.fy, label: y.fy }))]} />
        <DateRange from={f.from} to={f.to} />
        <Choice name="tax" label="Tax" value={f.tax} options={INVOICE_TAXES} />
        <Choice name="sort" label="Sort" value={f.sort} options={INVOICE_SORTS} />
        <Apply />
      </form>
      <Shown shown={invoices.length} total={total} cap={CAP} filtered={filtered} clearHref="/admin/invoices" />
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Number</th>
              <th>Date</th>
              <th>Customer</th>
              <th className="num">Taxable</th>
              <th className="num">CGST</th>
              <th className="num">SGST</th>
              <th className="num">IGST</th>
              <th className="num">Total</th>
              <th className="no-print">PDF</th>
            </tr>
          </thead>
          <tbody>
            {invoices.length === 0 ? (
              <tr>
                <td colSpan={9} className="empty">
                  {filtered ? "No invoice matches these filters." : "No invoices yet. A tax invoice is issued when a Razorpay payment is captured."}
                </td>
              </tr>
            ) : null}
            {invoices.map((i) => (
              <tr key={i.id}>
                <td className="nowrap">
                  <Link href={`/admin/invoices/${i.id}`}>{i.number}</Link>
                </td>
                <td className="nowrap">{dbDateDisplay(i.issueDate)}</td>
                <td>{i.customerName}</td>
                <td className="num">{inr(i.taxablePaise)}</td>
                <td className="num">{inr(i.cgstPaise)}</td>
                <td className="num">{inr(i.sgstPaise)}</td>
                <td className="num">{inr(i.igstPaise)}</td>
                <td className="num">{inr(i.totalPaise)}</td>
                <td className="no-print">
                  <a href={`/admin/invoices/${i.id}/pdf`} download>
                    PDF
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
