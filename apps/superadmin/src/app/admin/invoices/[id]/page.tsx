import { notFound } from "next/navigation";
import { GST_STATE_CODES, type InvoiceBreakdown, type InvoiceLine } from "@invoice-parser/billing-engine";
import { requirePageAdmin } from "@/lib/auth/session";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { invoiceSupplier } from "@/lib/invoice-parties";
import { dbDateDisplay } from "@/lib/ist";
import { LINE_KINDS, LINE_SORTS, filterInvoiceLines, isLineFiltered, lineSubtotal, parseLineFilter, type Params } from "@/lib/list-filters";
import { Apply, Choice, Search, Shown } from "../../list-tools";

type Row = { line: InvoiceLine; n: number };
type Totals = { taxablePaise: bigint | number; cgstPaise: bigint | number; sgstPaise: bigint | number; igstPaise: bigint | number; totalPaise: bigint | number };

function LinesTable({ rows, sub, total, count, id, className }: { rows: Row[]; sub: Totals | null; total: Totals; count: number; id?: string; className?: string }) {
  return (
    <div className={`table-wrap ${className ?? ""}`.trim()} id={id} style={{ marginTop: 16 }}>
      <table>
        <thead>
          <tr>
            <th className="num">#</th>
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
          {rows.length === 0 ? (
            <tr>
              <td colSpan={8} className="empty">
                No line matches these filters.
              </td>
            </tr>
          ) : null}
          {rows.map(({ line: l, n }) => (
            <tr key={n}>
              <td className="num muted">{n}</td>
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
          {sub ? (
            <tr>
              <th scope="row" colSpan={3}>
                Lines shown ({rows.length} of {count})
              </th>
              <td className="num">{inr(sub.taxablePaise)}</td>
              <td className="num">{inr(sub.cgstPaise)}</td>
              <td className="num">{inr(sub.sgstPaise)}</td>
              <td className="num">{inr(sub.igstPaise)}</td>
              <td className="num">{inr(sub.totalPaise)}</td>
            </tr>
          ) : null}
          <tr>
            <th scope="row" colSpan={3}>
              {sub ? "Invoice total (all lines)" : "Total"}
            </th>
            <td className="num">{inr(total.taxablePaise)}</td>
            <td className="num">{inr(total.cgstPaise)}</td>
            <td className="num">{inr(total.sgstPaise)}</td>
            <td className="num">{inr(total.igstPaise)}</td>
            <td className="num">{inr(total.totalPaise)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

export default async function InvoicePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  await requirePageAdmin("payments:read");
  const { id } = await params;
  const sp = await searchParams;
  // Buyer and supplier details come from the invoice row (stored at issue), never live from the firm.
  const inv = await prisma.invoice.findUnique({ where: { id }, include: { payment: true } });
  if (!inv) notFound();
  const supplier = invoiceSupplier(inv, getAppConfig());
  const b = inv.breakdown as unknown as InvoiceBreakdown;
  const sacs = [...new Set(b.lines.map((l) => l.sac))].sort();
  const lf = parseLineFilter(sp, sacs);
  const filtered = isLineFiltered(lf);
  const shown = filterInvoiceLines(b.lines, lf);
  const sub = filtered ? lineSubtotal(shown.map((s) => s.line)) : null;
  const page = `/admin/invoices/${inv.id}`;
  const all = b.lines.map((line, i) => ({ line, n: i + 1 }));
  const changed = filtered || lf.sort !== "invoice";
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
      {b.lines.length > 1 ? (
        <div className="no-print" style={{ marginTop: 16 }}>
          <form className="row list-tools" method="get" action={`${page}#lines`}>
            <Search name="lq" value={lf.q} placeholder="Description or SAC" />
            <Choice name="lkind" label="Lines" value={lf.kind} options={LINE_KINDS} />
            {sacs.length > 1 ? (
              <Choice name="lsac" label="SAC" value={lf.sac} options={[{ value: "", label: "Any SAC" }, ...sacs.map((c) => ({ value: c, label: c }))]} />
            ) : null}
            <Choice name="lsort" label="Sort" value={lf.sort} options={LINE_SORTS} />
            <Apply />
          </form>
          <Shown shown={shown.length} total={b.lines.length} filtered={filtered} clearHref={`${page}#lines`} />
        </div>
      ) : null}
      {changed ? (
        <>
          <LinesTable rows={shown} sub={sub} total={inv} count={b.lines.length} id="lines" className="no-print" />
          {/* Printing always gives the whole invoice in its own order. */}
          <LinesTable rows={all} sub={null} total={inv} count={b.lines.length} className="print-only" />
        </>
      ) : (
        <LinesTable rows={all} sub={null} total={inv} count={b.lines.length} id="lines" />
      )}
      <p className="muted">
        GST at {b.rateBasisPoints / 100}%: {b.supplyType === "intra_state" ? "CGST + SGST (intra-state)" : "IGST (inter-state)"}.
      </p>
    </div>
  );
}
