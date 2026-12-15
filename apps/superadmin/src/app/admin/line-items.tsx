/**
 * The lines of an invoice breakdown with their filter form: on a tax invoice's page, and in the quote previews on
 * a firm's page. Filters only change what is shown; each line keeps its number and the totals stay the invoice's.
 */
import type { InvoiceLine } from "@invoice-parser/billing-engine";
import { inr } from "@/lib/format";
import {
  LINE_KEYS,
  LINE_KINDS,
  LINE_SORTS,
  filterInvoiceLines,
  hrefKeeping,
  isLineFiltered,
  lineSubtotal,
  parseLineFilter,
  prefixed,
  type Params,
} from "@/lib/list-filters";
import { Apply, Choice, Keep, Search, Shown } from "./list-tools";

type Row = { line: InvoiceLine; n: number };
type Amount = bigint | number;
type Totals = { taxablePaise: Amount; cgstPaise: Amount; sgstPaise: Amount; igstPaise: Amount; totalPaise: Amount };

function LinesTable({
  rows,
  sub,
  total,
  allName,
  totalNote,
  count,
  className,
}: {
  rows: Row[];
  sub: Totals | null;
  total: Totals;
  allName: string;
  totalNote?: string;
  count: number;
  className?: string;
}) {
  return (
    <div className={`table-wrap ${className ?? ""}`.trim()} style={{ marginTop: 12 }}>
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
              {sub ? `${allName}, all lines` : "Total"}
              {totalNote ? ` (${totalNote})` : null}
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

/**
 * `prefix` names this table's parameters; `keep` lists the page's other parameters, carried along when this form
 * is applied. With `printWhole`, printing always gives every line in the invoice's own order.
 */
export function LineItems({
  lines,
  total,
  allName = "Total",
  totalNote,
  sp,
  prefix,
  page,
  anchor,
  keep,
  printWhole = false,
}: {
  lines: readonly InvoiceLine[];
  total: Totals;
  /** What the invoice-wide total row is called while the lines are filtered, e.g. "Invoice total". */
  allName?: string;
  /** Shown after the total, e.g. "intra-state: CGST + SGST". */
  totalNote?: string;
  sp: Params;
  prefix: string;
  page: string;
  anchor: string;
  keep: readonly string[];
  printWhole?: boolean;
}) {
  const sacs = [...new Set(lines.map((l) => l.sac))].sort();
  const f = parseLineFilter(sp, sacs, prefix);
  const filtered = isLineFiltered(f);
  const shown = filterInvoiceLines(lines, f);
  const sub = filtered ? lineSubtotal(shown.map((s) => s.line)) : null;
  const all = lines.map((line, i) => ({ line, n: i + 1 }));
  const changed = filtered || f.sort !== "invoice";
  const own = prefixed(prefix, LINE_KEYS);
  const others = keep.filter((k) => !own.includes(k));
  const table = { total, allName, totalNote, count: lines.length };
  return (
    <div id={anchor}>
      {lines.length > 1 ? (
        <div className="no-print" style={{ marginTop: 12 }}>
          <form className="row list-tools" method="get" action={`${page}#${anchor}`}>
            <Search name={`${prefix}q`} value={f.q} placeholder="Description or SAC" />
            <Choice name={`${prefix}kind`} label="Lines" value={f.kind} options={LINE_KINDS} />
            {sacs.length > 1 ? (
              <Choice name={`${prefix}sac`} label="SAC" value={f.sac} options={[{ value: "", label: "Any SAC" }, ...sacs.map((c) => ({ value: c, label: c }))]} />
            ) : null}
            <Choice name={`${prefix}sort`} label="Sort" value={f.sort} options={LINE_SORTS} />
            <Keep sp={sp} keys={others} />
            <Apply />
          </form>
          <Shown shown={shown.length} total={lines.length} filtered={filtered} clearHref={`${hrefKeeping(page, sp, others)}#${anchor}`} />
        </div>
      ) : null}
      {changed ? (
        <>
          <LinesTable rows={shown} sub={sub} {...table} className={printWhole ? "no-print" : undefined} />
          {printWhole ? <LinesTable rows={all} sub={null} {...table} className="print-only" /> : null}
        </>
      ) : (
        <LinesTable rows={all} sub={null} {...table} />
      )}
    </div>
  );
}
