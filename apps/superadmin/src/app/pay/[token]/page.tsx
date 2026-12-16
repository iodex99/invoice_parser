import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { loadRazorpayConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { inr, ist } from "@/lib/format";
import { dbDateDisplay } from "@/lib/ist";
import { paymentStatusBadge, purposeLabel } from "@/lib/labels";
import { sha256Hex } from "@/lib/license-key";
import {
  HISTORY_PARAMS,
  HISTORY_SORTS,
  LINE_KEYS,
  LINE_KINDS,
  LINE_SORTS,
  PAYMENT_PURPOSES,
  PAYMENT_STATUSES,
  RECEIPT_LINE_PARAMS,
  RECEIPT_LINE_SORTS,
  RECEIPT_PARAMS,
  RECEIPT_SORTS,
  TIMELINE_PARAMS,
  TIMELINE_SHOWS,
  TIMELINE_SORTS,
  filterInvoiceLines,
  filterReceiptLines,
  filterTimeline,
  historyWhere,
  hrefKeeping,
  isLineFiltered,
  isPaymentFiltered,
  isReceiptFiltered,
  isReceiptLineFiltered,
  isTimelineFiltered,
  orderTimeline,
  lineSubtotal,
  parseHistoryFilter,
  parseLineFilter,
  parseReceiptFilter,
  parseReceiptLineFilter,
  parseTimelineFilter,
  paymentOrderBy,
  prefixed,
  receiptLines,
  receiptOrderBy,
  receiptWhere,
  type Params,
} from "@/lib/list-filters";
import { payLinkView } from "@/lib/payments/pay-link";
import { Apply, Choice, DateRange, Keep, Search, Shown } from "../../admin/list-tools";
import { CheckoutButton } from "./checkout-button";

export const dynamic = "force-dynamic";

const HISTORY_CAP = 50;
const RECEIPT_CAP = 50;
const LINE_PARAMS = prefixed("l", LINE_KEYS);
/** Each of the page's forms (lines, timeline, history, receipts, receipt lines) keeps the others' settings. */
const others = (own: readonly string[]) =>
  [...LINE_PARAMS, ...TIMELINE_PARAMS, ...HISTORY_PARAMS, ...RECEIPT_PARAMS, ...RECEIPT_LINE_PARAMS].filter((k) => !own.includes(k));

/** Public checkout page for one Razorpay order, reached via the unguessable link created by an admin. */
export default async function PayPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<Params> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) notFound();
  const payment = await prisma.payment.findUnique({ where: { payTokenHash: sha256Hex(token) }, include: { firm: true, invoice: { select: { number: true, createdAt: true } } } });
  if (!payment) notFound();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const rzp = loadRazorpayConfig();
  const view = payLinkView(payment.status);
  // The GST breakdown and line descriptions (plan, seats, term) computed when the order was created.
  const b = payment.breakdown as unknown as InvoiceBreakdown;
  // Filtering only changes which lines are listed: the tax and the total payable always cover the whole order.
  const sp = await searchParams;
  const lf = parseLineFilter(sp, []);
  const filtered = isLineFiltered(lf);
  const shown = filterInvoiceLines(b.lines, lf);
  const many = b.lines.length > 1;
  const page = `/pay/${token}`;
  const tf = parseTimelineFilter(sp);
  const events = orderTimeline(payment);
  const shownEvents = filterTimeline(events, tf);
  // The firm's payments: date, purpose, amount, status and invoice number only (this page is reached by a link).
  const hf = parseHistoryFilter(sp);
  const historyFiltered = isPaymentFiltered(hf);
  const [history, historyTotal] = await Promise.all([
    prisma.payment.findMany({
      where: historyWhere(payment.firmId, hf),
      orderBy: paymentOrderBy(hf),
      take: HISTORY_CAP,
      select: { id: true, createdAt: true, purpose: true, amountPaise: true, status: true, invoice: { select: { number: true } } },
    }),
    prisma.payment.count({ where: { firmId: payment.firmId } }),
  ]);
  // The firm's tax invoices: number, date, purpose and amounts only (no addresses, GSTINs or Razorpay ids).
  const rf = parseReceiptFilter(sp);
  const [receipts, receiptTotal] = await Promise.all([
    prisma.invoice.findMany({
      where: receiptWhere(payment.firmId, rf),
      orderBy: receiptOrderBy(rf),
      take: RECEIPT_CAP,
      select: {
        id: true,
        number: true,
        issueDate: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
        totalPaise: true,
        paymentId: true,
        payment: { select: { purpose: true } },
      },
    }),
    prisma.invoice.count({ where: { firmId: payment.firmId } }),
  ]);
  // The lines of the firm's latest tax invoices (descriptions and amounts from each invoice's stored breakdown).
  const lineInvoices = await prisma.invoice.findMany({
    where: { firmId: payment.firmId },
    orderBy: [{ fy: "desc" }, { sequence: "desc" }],
    take: RECEIPT_CAP,
    select: { number: true, issueDate: true, paymentId: true, breakdown: true },
  });
  const allReceiptLines = receiptLines(lineInvoices);
  const rlf = parseReceiptLineFilter(
    sp,
    lineInvoices.map((i) => i.number),
  );
  const rlFiltered = isReceiptLineFiltered(rlf);
  const shownReceiptLines = filterReceiptLines(allReceiptLines, rlf);
  return (
    <main style={{ maxWidth: 520 }}>
      <h1>Invoice Parser by Off Manual</h1>
      {rzp.mode === "test" ? <div className="notice">Razorpay TEST MODE: no real money is charged.</div> : null}
      <div className="card">
        <div>
          <strong>{payment.firm.name}</strong>
        </div>
        <div>Purpose: {purposeLabel(payment.purpose)}</div>
        {/* The tools also show when a filter is set, so a link with one can always be cleared. */}
        {many || filtered ? (
          <div id="lines" style={{ marginTop: 10 }}>
            <form className="row list-tools" method="get" action={`${page}#lines`}>
              <Search name="lq" value={lf.q} label="Find a line" />
              <Choice name="lkind" label="Lines" value={lf.kind} options={LINE_KINDS} />
              <Choice name="lsort" label="Sort" value={lf.sort} options={LINE_SORTS} />
              <Keep sp={sp} keys={others(LINE_PARAMS)} />
              <Apply />
            </form>
            <Shown shown={shown.length} total={b.lines.length} filtered={filtered} clearHref={`${hrefKeeping(page, sp, others(LINE_PARAMS))}#lines`} />
          </div>
        ) : null}
        <div className="table-wrap compact">
          <table>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td colSpan={2} className="empty">
                    No line matches these filters.
                  </td>
                </tr>
              ) : null}
              {shown.map(({ line: l, n }) => (
                <tr key={n}>
                  <td>
                    {many ? <span className="muted">{n}. </span> : null}
                    {l.description}
                  </td>
                  <td className="num">{inr(l.taxablePaise)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              {filtered ? (
                <tr>
                  <th scope="row">
                    Lines shown ({shown.length} of {b.lines.length})
                  </th>
                  <td className="num">{inr(lineSubtotal(shown.map((r) => r.line)).taxablePaise)}</td>
                </tr>
              ) : null}
              <tr>
                <th scope="row">{filtered ? "Taxable value, all lines" : "Taxable value"}</th>
                <td className="num">{inr(b.taxablePaise)}</td>
              </tr>
              {b.supplyType === "intra_state" ? (
                <>
                  <tr>
                    <th scope="row">CGST ({b.rateBasisPoints / 200}%)</th>
                    <td className="num">{inr(b.cgstPaise)}</td>
                  </tr>
                  <tr>
                    <th scope="row">SGST ({b.rateBasisPoints / 200}%)</th>
                    <td className="num">{inr(b.sgstPaise)}</td>
                  </tr>
                </>
              ) : (
                <tr>
                  <th scope="row">IGST ({b.rateBasisPoints / 100}%)</th>
                  <td className="num">{inr(b.igstPaise)}</td>
                </tr>
              )}
              <tr>
                <th scope="row">Total payable</th>
                <td className="num">{inr(payment.amountPaise)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        {view === "paid" ? (
          <div className="notice">This order has been paid. Thank you.</div>
        ) : view === "processing" ? (
          <div className="notice">Payment received and being confirmed. Your licence updates within a day (or at the next refresh).</div>
        ) : (
          <CheckoutButton
            nonce={nonce}
            keyId={rzp.keyId}
            orderId={payment.razorpayOrderId}
            amountPaise={Number(payment.amountPaise)}
            firmName={payment.firm.name}
            payToken={token}
          />
        )}
      </div>
      <h2 id="timeline">This order</h2>
      {events.length > 1 || isTimelineFiltered(tf) ? (
        <>
          <form className="row list-tools" method="get" action={`${page}#timeline`}>
            <Choice name="tshow" label="Show" value={tf.show} options={TIMELINE_SHOWS} />
            <Choice name="tsort" label="Sort" value={tf.sort} options={TIMELINE_SORTS} />
            <Keep sp={sp} keys={others(TIMELINE_PARAMS)} />
            <Apply />
          </form>
          <Shown shown={shownEvents.length} total={events.length} filtered={isTimelineFiltered(tf)} clearHref={`${hrefKeeping(page, sp, others(TIMELINE_PARAMS))}#timeline`} />
        </>
      ) : null}
      <div className="table-wrap compact">
        <table>
          <tbody>
            {shownEvents.length === 0 ? (
              <tr>
                <td colSpan={2} className="empty">
                  Nothing of this kind has happened to this order.
                </td>
              </tr>
            ) : null}
            {shownEvents.map((e) => (
              <tr key={e.kind}>
                <td className="nowrap">{e.at ? ist(e.at) : <span className="muted">time not recorded</span>}</td>
                <td>
                  {e.kind === "failed" ? <span className="badge bad">failed</span> : null} {e.label}
                  {e.detail ? <div className="muted">{e.detail}</div> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h2 id="history">Payments by this firm</h2>
      {historyTotal > 1 || historyFiltered ? (
        <>
          <form className="row list-tools" method="get" action={`${page}#history`}>
            <Search name="hq" value={hf.q} label="Invoice number" />
            <Choice name="hstatus" label="Status" value={hf.status} options={PAYMENT_STATUSES} />
            <Choice name="hpurpose" label="Purpose" value={hf.purpose} options={PAYMENT_PURPOSES} />
            <Choice name="hsort" label="Sort" value={hf.sort} options={HISTORY_SORTS} />
            <Keep sp={sp} keys={others(HISTORY_PARAMS)} />
            <Apply />
          </form>
          <Shown shown={history.length} total={historyTotal} cap={HISTORY_CAP} filtered={historyFiltered} clearHref={`${hrefKeeping(page, sp, others(HISTORY_PARAMS))}#history`} />
        </>
      ) : null}
      <div className="table-wrap compact">
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Payment</th>
              <th className="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {history.length === 0 ? (
              <tr>
                <td colSpan={3} className="empty">
                  No payment matches these filters.
                </td>
              </tr>
            ) : null}
            {history.map((h) => {
              const st = paymentStatusBadge(h.status);
              return (
                <tr key={h.id}>
                  <td className="nowrap">{ist(h.createdAt).slice(0, 10)}</td>
                  <td>
                    {purposeLabel(h.purpose)}
                    {h.id === payment.id ? <span className="muted"> (this order)</span> : null}
                    <div>
                      <span className={`badge ${st.tone}`}>{st.label}</span>
                    </div>
                  </td>
                  <td className="num">
                    {inr(h.amountPaise)}
                    <div className="muted" style={{ overflowWrap: "anywhere" }}>
                      {h.invoice ? h.invoice.number : "no invoice"}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <h2 id="receipts">Receipts</h2>
      <p className="muted">Tax invoices issued to this firm for payments received. Each one can be downloaded as a PDF.</p>
      {receiptTotal > 1 || isReceiptFiltered(rf) ? (
        <>
          <form className="row list-tools" method="get" action={`${page}#receipts`}>
            <Search name="rq" value={rf.q} label="Invoice number" />
            <Choice name="rpurpose" label="Purpose" value={rf.purpose} options={PAYMENT_PURPOSES} />
            <DateRange from={rf.from} to={rf.to} fromName="rfrom" toName="rto" />
            <Choice name="rsort" label="Sort" value={rf.sort} options={RECEIPT_SORTS} />
            <Keep sp={sp} keys={others(RECEIPT_PARAMS)} />
            <Apply />
          </form>
          <Shown shown={receipts.length} total={receiptTotal} cap={RECEIPT_CAP} filtered={isReceiptFiltered(rf)} clearHref={`${hrefKeeping(page, sp, others(RECEIPT_PARAMS))}#receipts`} />
        </>
      ) : null}
      <div className="table-wrap compact">
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Invoice</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {receipts.length === 0 ? (
              <tr>
                <td colSpan={3} className="empty">
                  {receiptTotal === 0 ? "No tax invoice has been issued to this firm yet." : "No receipt matches these filters."}
                </td>
              </tr>
            ) : null}
            {receipts.map((r) => (
              <tr key={r.id}>
                <td className="nowrap">{dbDateDisplay(r.issueDate)}</td>
                <td>
                  <div style={{ overflowWrap: "anywhere" }}>{r.number}</div>
                  <div className="muted">
                    {r.payment ? purposeLabel(r.payment.purpose) : "Other"}
                    {r.paymentId === payment.id ? " (this order)" : null}
                  </div>
                  <a href={`${page}/invoices/${r.id}`} download>
                    Download PDF
                  </a>
                </td>
                <td className="num">
                  {inr(r.totalPaise)}
                  <div className="muted nowrap">
                    incl. GST {inr(r.cgstPaise + r.sgstPaise + r.igstPaise)}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {allReceiptLines.length > 0 || rlFiltered ? (
        <>
          <h2 id="receipt-lines">Receipt lines</h2>
          <p className="muted">
            The lines of {receiptTotal > RECEIPT_CAP ? `the latest ${RECEIPT_CAP} tax invoices` : "these tax invoices"}, as on each invoice.
          </p>
          {allReceiptLines.length > 1 || rlFiltered ? (
            <>
              <form className="row list-tools" method="get" action={`${page}#receipt-lines`}>
                <Search name="rlq" value={rlf.q} label="Find a line" />
                <Choice
                  name="rlinv"
                  label="Invoice"
                  value={rlf.inv}
                  options={[{ value: "", label: "All invoices" }, ...lineInvoices.map((i) => ({ value: i.number, label: i.number }))]}
                />
                <Choice name="rlkind" label="Lines" value={rlf.kind} options={LINE_KINDS} />
                <Choice name="rlsort" label="Sort" value={rlf.sort} options={RECEIPT_LINE_SORTS} />
                <Keep sp={sp} keys={others(RECEIPT_LINE_PARAMS)} />
                <Apply />
              </form>
              <Shown
                shown={shownReceiptLines.length}
                total={allReceiptLines.length}
                filtered={rlFiltered}
                clearHref={`${hrefKeeping(page, sp, others(RECEIPT_LINE_PARAMS))}#receipt-lines`}
              />
            </>
          ) : null}
          <div className="table-wrap compact">
            <table>
              <thead>
                <tr>
                  <th>Line</th>
                  <th className="num">Total</th>
                </tr>
              </thead>
              <tbody>
                {shownReceiptLines.length === 0 ? (
                  <tr>
                    <td colSpan={2} className="empty">
                      No line matches these filters.
                    </td>
                  </tr>
                ) : null}
                {shownReceiptLines.map((r) => (
                  <tr key={`${r.number}-${r.n}`}>
                    <td>
                      {r.line.description}
                      <div className="muted">
                        <span className="nowrap">
                          {r.number}, line {r.n}
                        </span>{" "}
                        · <span className="nowrap">{dbDateDisplay(r.issueDate)}</span>
                        {r.paymentId === payment.id ? " (this order)" : null}
                      </div>
                    </td>
                    <td className="num">
                      {inr(r.line.totalPaise)}
                      <div className="muted nowrap">incl. GST {inr(r.line.cgstPaise + r.line.sgstPaise + r.line.igstPaise)}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
              {rlFiltered && shownReceiptLines.length > 0 ? (
                <tfoot>
                  <tr>
                    <th scope="row">
                      Lines shown ({shownReceiptLines.length} of {allReceiptLines.length})
                    </th>
                    <td className="num">{inr(lineSubtotal(shownReceiptLines.map((r) => r.line)).totalPaise)}</td>
                  </tr>
                </tfoot>
              ) : null}
            </table>
          </div>
        </>
      ) : null}
    </main>
  );
}
