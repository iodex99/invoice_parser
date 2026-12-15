import Link from "next/link";
import { notFound } from "next/navigation";
import { toIstDate, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { requirePageAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { quotePlanChange, quoteRenewal, quoteSeatChange, type Quote } from "@/lib/billing";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { bpPlain, inr, ist, rupeesPlain } from "@/lib/format";
import { dbDateDisplay } from "@/lib/ist";
import { paymentStatusBadge, purposeLabel, severityTone } from "@/lib/labels";
import {
  INVOICE_PARAMS,
  INVOICE_SORTS,
  INVOICE_TAXES,
  KEY_BINDINGS,
  KEY_PARAMS,
  KEY_SORTS,
  KEY_STATUSES,
  NOTE_PARAMS,
  NOTE_SEVERITIES,
  NOTE_SORTS,
  NOTE_STATES,
  PAYMENT_INVOICED,
  PAYMENT_PARAMS,
  PAYMENT_PURPOSES,
  PAYMENT_SORTS,
  PAYMENT_STATUSES,
  filterKeys,
  hrefKeeping,
  invoiceOrderBy,
  invoiceWhere,
  isInvoiceFiltered,
  isKeyFiltered,
  isNoteFiltered,
  isPaymentFiltered,
  noteOrderBy,
  noteWhere,
  param,
  parseInvoiceFilter,
  parseKeyFilter,
  parseNoteFilter,
  parsePaymentFilter,
  paymentOrderBy,
  paymentWhere,
  prefixed,
  type Params,
} from "@/lib/list-filters";
import { defaultStartSelection, sortPlansForPicker } from "@/lib/plan-picker";
import {
  createNotification,
  revokeLicenseKey,
  scheduleSeatDecrease,
  setFirmGraceDays,
  setFirmStatus,
  setSubscriptionStatus,
  unbindInstallation,
  updatePricing,
} from "../../actions";
import { Apply, Choice, DateRange, Keep, Search as SearchBox, Shown } from "../../list-tools";
import { LicenseKeyForm, OrderForm, StartSubscriptionForm } from "./client-forms";

/** Each table on this page has its own filter form; the parameters of one are kept when another is applied. */
const QUOTE_PARAMS = ["seats", "plan", "interval"] as const;
const P_PARAMS = prefixed("p", PAYMENT_PARAMS);
const I_PARAMS = prefixed("i", INVOICE_PARAMS);
const ALL_PARAMS = [...QUOTE_PARAMS, ...KEY_PARAMS, ...P_PARAMS, ...I_PARAMS, ...NOTE_PARAMS];
const except = (own: readonly string[]) => ALL_PARAMS.filter((k) => !own.includes(k));
const ROW_CAP = 50;

function Breakdown({ b }: { b: InvoiceBreakdown }) {
  return (
    <div className="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Line</th>
          <th className="num">Taxable</th>
          <th className="num">CGST</th>
          <th className="num">SGST</th>
          <th className="num">IGST</th>
          <th className="num">Total</th>
        </tr>
      </thead>
      <tbody>
        {b.lines.map((l, i) => (
          <tr key={i}>
            <td>{l.description}</td>
            <td className="num">{inr(l.taxablePaise)}</td>
            <td className="num">{inr(l.cgstPaise)}</td>
            <td className="num">{inr(l.sgstPaise)}</td>
            <td className="num">{inr(l.igstPaise)}</td>
            <td className="num">{inr(l.totalPaise)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <th scope="row">Total ({b.supplyType === "intra_state" ? "intra-state: CGST + SGST" : "inter-state: IGST"})</th>
          <td className="num">{inr(b.taxablePaise)}</td>
          <td className="num">{inr(b.cgstPaise)}</td>
          <td className="num">{inr(b.sgstPaise)}</td>
          <td className="num">{inr(b.igstPaise)}</td>
          <td className="num">{inr(b.totalPaise)}</td>
        </tr>
      </tfoot>
    </table>
    </div>
  );
}

function QuoteView({ quote }: { quote: Quote }) {
  return (
    <>
      {quote.explanation.map((e, i) => (
        <div key={i} className="muted">
          {e}
        </div>
      ))}
      {quote.breakdown ? <Breakdown b={quote.breakdown} /> : null}
    </>
  );
}

export default async function FirmPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  const admin = await requirePageAdmin("firms:read");
  const { id } = await params;
  const sp = await searchParams;
  const qp = { seats: param(sp, "seats") || undefined, plan: param(sp, "plan") || undefined, interval: param(sp, "interval") || undefined };
  const firm = await prisma.firm.findUnique({
    where: { id },
    include: {
      subscription: { include: { plan: true } },
      licenseKeys: { include: { installation: true }, orderBy: { createdAt: "desc" } },
    },
  });
  if (!firm) notFound();
  const showMoney = can(admin.role, "payments:read");
  const now = new Date();
  const kf = parseKeyFilter(sp);
  const pf = parsePaymentFilter(sp, "p");
  const inf = parseInvoiceFilter(sp, "i");
  const nf = parseNoteFilter(sp);
  const keys = filterKeys(firm.licenseKeys, kf, now);
  const none = Promise.resolve([] as never[]);
  const [payments, paymentTotal, invoices, invoiceTotal, years, notifications, noteTotal] = await Promise.all([
    showMoney
      ? prisma.payment.findMany({ where: { AND: [{ firmId: firm.id }, paymentWhere(pf)] }, orderBy: paymentOrderBy(pf), take: ROW_CAP, include: { invoice: true } })
      : none,
    showMoney ? prisma.payment.count({ where: { firmId: firm.id } }) : 0,
    showMoney ? prisma.invoice.findMany({ where: { AND: [{ firmId: firm.id }, invoiceWhere(inf)] }, orderBy: invoiceOrderBy(inf), take: ROW_CAP }) : none,
    showMoney ? prisma.invoice.count({ where: { firmId: firm.id } }) : 0,
    showMoney ? prisma.invoice.groupBy({ by: ["fy"], where: { firmId: firm.id }, orderBy: { fy: "desc" } }) : none,
    prisma.notification.findMany({ where: { AND: [{ firmId: firm.id }, noteWhere(nf, now)] }, orderBy: noteOrderBy(nf), take: ROW_CAP }),
    prisma.notification.count({ where: { firmId: firm.id } }),
  ]);
  const page = `/admin/firms/${firm.id}`;
  const clear = (own: readonly string[], anchor: string) => `${hrefKeeping(page, sp, except(own))}#${anchor}`;
  const plans = sortPlansForPicker(await prisma.plan.findMany({ where: { active: true } }));
  const startDefault = defaultStartSelection(plans);
  const cfg = getAppConfig();
  const sub = firm.subscription;
  const today = toIstDate(new Date());
  const canBill = can(admin.role, "billing:write");

  let seatQuote: Quote | null = null;
  let planQuote: Quote | null = null;
  let renewalQuote: Quote | null = null;
  let quoteError: string | null = null;
  if (sub) {
    try {
      renewalQuote = quoteRenewal(firm, sub, sub.plan, today, cfg.supplierStateCode);
      if (qp.seats && /^\d{1,6}$/.test(qp.seats) && !qp.plan) {
        seatQuote = quoteSeatChange(firm, sub, sub.plan, Number(qp.seats), today, cfg.supplierStateCode);
      }
      if (qp.plan) {
        const newPlan = plans.find((p) => p.id === qp.plan);
        const interval = qp.interval === "year" || qp.interval === "month" ? qp.interval : sub.interval;
        const seats = qp.seats && /^\d{1,6}$/.test(qp.seats) ? Number(qp.seats) : sub.seats;
        if (newPlan) planQuote = quotePlanChange(firm, sub, sub.plan, newPlan, seats, interval, today, cfg.supplierStateCode);
      }
    } catch (e) {
      quoteError = (e as Error).message;
    }
  }

  return (
    <>
      <h1>{firm.name}</h1>
      <div className="grid">
        <div className="card">
          <div>
            <span className={`badge ${firm.status === "active" ? "ok" : "bad"}`}>{firm.status}</span>
          </div>
          <div>{firm.contactEmail}</div>
          <div>{firm.contactPhone ?? ""}</div>
          <div>GSTIN: {firm.gstin ?? "-"}</div>
          <div>State code: {firm.stateCode}</div>
          {firm.billingAddress ? <div>Billing address: {firm.billingAddress}</div> : null}
          <div className="muted">Firm id: {firm.id}</div>
          {can(admin.role, "firms:write") ? (
            <>
              <form action={setFirmStatus} className="row" style={{ marginTop: 8 }}>
                <input type="hidden" name="firmId" value={firm.id} />
                <select name="status" defaultValue={firm.status}>
                  <option value="active">active</option>
                  <option value="suspended">suspended</option>
                  <option value="closed">closed</option>
                </select>
                <button type="submit" className="secondary">
                  Set status
                </button>
              </form>
              <form action={setFirmGraceDays} className="row" style={{ marginTop: 8 }}>
                <input type="hidden" name="firmId" value={firm.id} />
                <label>
                  Grace days override (blank = plan default)
                  <input name="graceDays" defaultValue={firm.graceDaysOverride ?? ""} pattern="\d{0,3}" />
                </label>
                <button type="submit" className="secondary">
                  Save
                </button>
              </form>
            </>
          ) : null}
        </div>

        <div className="card">
          <h2 style={{ marginTop: 0 }}>Subscription</h2>
          {sub ? (
            <>
              <div>
                {sub.plan.name} ({sub.plan.code}), {sub.seats} seat(s), billed per {sub.interval}
              </div>
              <div>
                Status: <span className={`badge ${sub.status === "active" ? "ok" : "bad"}`}>{sub.status}</span>
              </div>
              <div>
                Paid term: {dbDateDisplay(sub.currentPeriodStart)} to {dbDateDisplay(sub.currentPeriodEnd)} (exclusive, IST)
              </div>
              {sub.pendingSeats !== null ? <div className="notice">Seats drop to {sub.pendingSeats} at the next renewal.</div> : null}
              {canBill ? (
                <form action={setSubscriptionStatus} className="row" style={{ marginTop: 8 }}>
                  <input type="hidden" name="firmId" value={firm.id} />
                  <select name="status" defaultValue={sub.status}>
                    <option value="active">active</option>
                    <option value="past_due">past_due</option>
                    <option value="suspended">suspended</option>
                    <option value="cancelled">cancelled</option>
                  </select>
                  <button type="submit" className="secondary">
                    Set status
                  </button>
                </form>
              ) : null}
            </>
          ) : canBill ? (
            startDefault ? (
              <StartSubscriptionForm
                firmId={firm.id}
                plans={plans.map((p) => ({ id: p.id, label: `${p.name} (${p.code})`, minSeats: p.minSeats, maxSeats: p.maxSeats }))}
                defaultPlanId={startDefault.plan.id}
                defaultSeats={startDefault.seats}
              />
            ) : (
              <div className="muted">No active plan: create or activate a plan first.</div>
            )
          ) : (
            <div className="muted">No subscription.</div>
          )}
        </div>
      </div>

      {sub && canBill ? (
        <>
          <h2>Renewal</h2>
          <div className="card">
            {renewalQuote ? <QuoteView quote={renewalQuote} /> : null}
            <OrderForm firmId={firm.id} purpose="renewal" label="Create Razorpay renewal order" />
          </div>

          <h2>Change seats</h2>
          <div className="card">
            <form method="get" className="row">
              <Keep sp={sp} keys={except(QUOTE_PARAMS)} />
              <label>
                New seat count
                <input name="seats" type="number" min={1} defaultValue={qp.seats ?? sub.seats} />
              </label>
              <button type="submit" className="secondary">
                Preview proration
              </button>
            </form>
            {quoteError ? <div className="error">{quoteError}</div> : null}
            {seatQuote ? (
              <>
                <QuoteView quote={seatQuote} />
                {seatQuote.intent ? (
                  <OrderForm firmId={firm.id} purpose="seat_increase" seats={Number(qp.seats)} label="Create Razorpay order for the extra seats" />
                ) : null}
                {seatQuote.noPayment?.reason === "seat_decrease" ? (
                  <form action={scheduleSeatDecrease}>
                    <input type="hidden" name="firmId" value={firm.id} />
                    <input type="hidden" name="seats" value={qp.seats} />
                    <button type="submit">Schedule decrease at next renewal</button>
                  </form>
                ) : null}
              </>
            ) : null}
          </div>

          <h2>Change plan</h2>
          <div className="card">
            <form method="get" className="row">
              <Keep sp={sp} keys={except(QUOTE_PARAMS)} />
              <label>
                Plan
                <select name="plan" defaultValue={qp.plan ?? sub.planId}>
                  {plans.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.code})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Seats
                <input name="seats" type="number" min={1} defaultValue={qp.seats ?? sub.seats} />
              </label>
              <label>
                Interval
                <select name="interval" defaultValue={qp.interval ?? sub.interval}>
                  <option value="month">month</option>
                  <option value="year">year</option>
                </select>
              </label>
              <button type="submit" className="secondary">
                Preview plan change
              </button>
            </form>
            {planQuote ? (
              <>
                <QuoteView quote={planQuote} />
                {planQuote.intent ? (
                  <OrderForm
                    firmId={firm.id}
                    purpose="plan_change"
                    planId={planQuote.intent.planId}
                    seats={planQuote.intent.seats}
                    interval={planQuote.intent.interval}
                    label="Create Razorpay order for the plan change"
                  />
                ) : null}
              </>
            ) : null}
          </div>

          <h2>Custom pricing</h2>
          <div className="card">
            <form action={updatePricing} className="row">
              <input type="hidden" name="firmId" value={firm.id} />
              <label>
                Per seat / month (Rs)
                <input name="customPerSeatMonthly" defaultValue={rupeesPlain(sub.customPerSeatMonthlyPaise)} />
              </label>
              <label>
                Per seat / year (Rs)
                <input name="customPerSeatAnnual" defaultValue={rupeesPlain(sub.customPerSeatAnnualPaise)} />
              </label>
              <label>
                Base fee / month (Rs)
                <input name="customBaseFeeMonthly" defaultValue={rupeesPlain(sub.customBaseFeeMonthlyPaise)} />
              </label>
              <label>
                Base fee / year (Rs)
                <input name="customBaseFeeAnnual" defaultValue={rupeesPlain(sub.customBaseFeeAnnualPaise)} />
              </label>
              <label>
                Discount
                <select name="discountType" defaultValue={sub.discountPercentBp !== null ? "percent" : sub.discountFixedPaise !== null ? "fixed" : "none"}>
                  <option value="none">none</option>
                  <option value="percent">percent</option>
                  <option value="fixed">fixed Rs per period</option>
                </select>
              </label>
              <label>
                Discount value
                <input
                  name="discountValue"
                  defaultValue={sub.discountPercentBp !== null ? bpPlain(sub.discountPercentBp) : rupeesPlain(sub.discountFixedPaise)}
                />
              </label>
              <button type="submit" className="secondary">
                Save pricing
              </button>
            </form>
            <div className="muted">Blank = plan list price. Display values only; amounts are parsed to integer paise server-side.</div>
          </div>
        </>
      ) : null}

      <h2 id="keys">Licence keys</h2>
      {firm.licenseKeys.length > 1 || isKeyFiltered(kf) ? (
        <>
          <form className="row list-tools" method="get" action={`${page}#keys`}>
            <SearchBox name="kq" value={kf.q} placeholder="Licence id, last 4, installation or version" />
            <Choice name="kstatus" label="Status" value={kf.status} options={KEY_STATUSES} />
            <Choice name="kbound" label="Installation" value={kf.bound} options={KEY_BINDINGS} />
            <Choice name="ksort" label="Sort" value={kf.sort} options={KEY_SORTS} />
            <Keep sp={sp} keys={except(KEY_PARAMS)} />
            <Apply />
          </form>
          <Shown shown={keys.length} total={firm.licenseKeys.length} filtered={isKeyFiltered(kf)} clearHref={clear(KEY_PARAMS, "keys")} />
        </>
      ) : null}
      <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Licence id</th>
            <th>Key</th>
            <th>Status</th>
            <th>Installation</th>
            <th>App version</th>
            <th>Last seen</th>
            <th className="num" title="Peak seats in use at the last refresh / highest peak ever reported">
              Peak seats
            </th>
            <th />
          </tr>
        </thead>
        <tbody>
          {keys.length === 0 ? (
            <tr>
              <td colSpan={8} className="empty">
                {firm.licenseKeys.length ? "No licence key matches these filters." : "No licence keys yet."}
              </td>
            </tr>
          ) : null}
          {keys.map((k) => (
            <tr key={k.id}>
              <td>
                <code>{k.id}</code>
              </td>
              <td className="mono">XXXX-XXXX-XXXX-{k.last4}</td>
              <td>
                <span className={`badge ${k.status === "active" ? "ok" : "bad"}`}>{k.status}</span>
              </td>
              <td>{k.installation ? <code>{k.installation.installationId}</code> : <span className="muted">unbound</span>}</td>
              <td className="nowrap">{k.installation?.appVersion ?? "-"}</td>
              <td className="nowrap">{ist(k.installation?.lastSeenAt)}</td>
              <td className="num">{k.installation ? `${k.installation.seatsInUsePeak} / ${k.installation.seatsInUseMax}` : "-"}</td>
              <td className="actions">
                {can(admin.role, "licenses:write") ? (
                  <>
                    {k.installation ? (
                      <form action={unbindInstallation} className="inline">
                        <input type="hidden" name="licenseId" value={k.id} />
                        <button type="submit" className="secondary">
                          Unbind (transfer)
                        </button>
                      </form>
                    ) : null}
                    {k.status === "active" ? (
                      <form action={revokeLicenseKey} className="inline">
                        <input type="hidden" name="licenseId" value={k.id} />
                        <button type="submit" className="danger">
                          Revoke
                        </button>
                      </form>
                    ) : null}
                  </>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {can(admin.role, "licenses:write") ? (
        <div className="card" style={{ marginTop: 12 }}>
          <LicenseKeyForm firmId={firm.id} />
        </div>
      ) : null}

      {showMoney ? (
        <>
          <h2 id="payments">Payments</h2>
          {paymentTotal > 1 || isPaymentFiltered(pf) ? (
            <>
              <form className="row list-tools" method="get" action={`${page}#payments`}>
                <SearchBox name="pq" value={pf.q} placeholder="Order or payment id, invoice number" />
                <Choice name="pstatus" label="Status" value={pf.status} options={PAYMENT_STATUSES} />
                <Choice name="ppurpose" label="Purpose" value={pf.purpose} options={PAYMENT_PURPOSES} />
                <Choice name="pinvoiced" label="Invoice" value={pf.invoiced} options={PAYMENT_INVOICED} />
                <DateRange from={pf.from} to={pf.to} fromName="pfrom" toName="pto" />
                <Choice name="psort" label="Sort" value={pf.sort} options={PAYMENT_SORTS.filter((o) => o.value !== "firm")} />
                <Keep sp={sp} keys={except(P_PARAMS)} />
                <Apply />
              </form>
              <Shown shown={payments.length} total={paymentTotal} cap={ROW_CAP} filtered={isPaymentFiltered(pf)} clearHref={clear(P_PARAMS, "payments")} />
            </>
          ) : null}
          <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Created</th>
                <th>Purpose</th>
                <th className="num">Amount</th>
                <th>Status</th>
                <th>Razorpay order</th>
                <th>Razorpay payment</th>
                <th>Invoice</th>
              </tr>
            </thead>
            <tbody>
              {payments.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty">
                    {paymentTotal ? "No payment matches these filters." : "No payments yet."}
                  </td>
                </tr>
              ) : null}
              {payments.map((p) => {
                const st = paymentStatusBadge(p.status);
                return (
                <tr key={p.id}>
                  <td className="nowrap">{ist(p.createdAt)}</td>
                  <td className="nowrap">{purposeLabel(p.purpose)}</td>
                  <td className="num">{inr(p.amountPaise)}</td>
                  <td>
                    <span className={`badge ${st.tone}`}>{st.label}</span>
                    {p.failureCode ? <div className="muted mono">{p.failureCode}</div> : null}
                  </td>
                  <td>
                    <code>{p.razorpayOrderId}</code>
                  </td>
                  <td>
                    <code>{p.razorpayPaymentId ?? "-"}</code>
                  </td>
                  <td className="nowrap">{p.invoice ? <Link href={`/admin/invoices/${p.invoice.id}`}>{p.invoice.number}</Link> : "-"}</td>
                </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          <h2 id="invoices">Invoices</h2>
          {invoiceTotal > 1 || isInvoiceFiltered(inf) ? (
            <>
              <form className="row list-tools" method="get" action={`${page}#invoices`}>
                <SearchBox name="iq" value={inf.q} placeholder="Invoice number" />
                <Choice name="ify" label="Financial year" value={inf.fy} options={[{ value: "", label: "Any year" }, ...years.map((y) => ({ value: y.fy, label: y.fy }))]} />
                <DateRange from={inf.from} to={inf.to} fromName="ifrom" toName="ito" />
                <Choice name="itax" label="Tax" value={inf.tax} options={INVOICE_TAXES} />
                <Choice name="isort" label="Sort" value={inf.sort} options={INVOICE_SORTS.filter((o) => o.value !== "customer")} />
                <Keep sp={sp} keys={except(I_PARAMS)} />
                <Apply />
              </form>
              <Shown shown={invoices.length} total={invoiceTotal} cap={ROW_CAP} filtered={isInvoiceFiltered(inf)} clearHref={clear(I_PARAMS, "invoices")} />
            </>
          ) : null}
          <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Date</th>
                <th className="num">Taxable</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {invoices.length === 0 ? (
                <tr>
                  <td colSpan={4} className="empty">
                    {invoiceTotal ? "No invoice matches these filters." : "No invoices yet."}
                  </td>
                </tr>
              ) : null}
              {invoices.map((inv) => (
                <tr key={inv.id}>
                  <td className="nowrap">
                    <Link href={`/admin/invoices/${inv.id}`}>{inv.number}</Link>
                  </td>
                  <td className="nowrap">{dbDateDisplay(inv.issueDate)}</td>
                  <td className="num">{inr(inv.taxablePaise)}</td>
                  <td className="num">{inr(inv.totalPaise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </>
      ) : null}

      <h2 id="notifications">Notifications</h2>
      {can(admin.role, "notifications:write") ? (
        <div className="card">
          <form action={createNotification} className="stack">
            <input type="hidden" name="firmId" value={firm.id} />
            <label>
              Title
              <input name="title" required maxLength={120} />
            </label>
            <label>
              Message
              <textarea name="body" required maxLength={2000} />
            </label>
            <label>
              Severity
              <select name="severity" defaultValue="info">
                <option value="info">info</option>
                <option value="warning">warning</option>
                <option value="critical">critical</option>
              </select>
            </label>
            <button type="submit">Send to this firm</button>
          </form>
        </div>
      ) : null}
      {noteTotal > 1 || isNoteFiltered(nf) ? (
        <>
          <form className="row list-tools" method="get" action={`${page}#notifications`} style={{ marginTop: 12 }}>
            <SearchBox name="nq" value={nf.q} placeholder="Title or message" />
            <Choice name="nsev" label="Severity" value={nf.severity} options={NOTE_SEVERITIES} />
            <Choice name="nstate" label="Showing" value={nf.state} options={NOTE_STATES} />
            <Choice name="nsort" label="Sort" value={nf.sort} options={NOTE_SORTS} />
            <Keep sp={sp} keys={except(NOTE_PARAMS)} />
            <Apply />
          </form>
          <Shown shown={notifications.length} total={noteTotal} cap={ROW_CAP} filtered={isNoteFiltered(nf)} clearHref={clear(NOTE_PARAMS, "notifications")} />
        </>
      ) : null}
      <div className="table-wrap compact">
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Severity</th>
              <th>Title</th>
              <th>Shows until</th>
            </tr>
          </thead>
          <tbody>
            {notifications.length === 0 ? (
              <tr>
                <td colSpan={4} className="empty">
                  {noteTotal ? "No notification matches these filters." : "No notifications sent to this firm."}
                </td>
              </tr>
            ) : null}
            {notifications.map((n) => (
              <tr key={n.id}>
                <td className="nowrap">{ist(n.createdAt)}</td>
                <td>
                  <span className={`badge ${severityTone(n.severity)}`}>{n.severity}</span>
                </td>
                <td>{n.title}</td>
                <td className="nowrap">
                  {n.expiresAt === null ? (
                    <span className="muted">no end</span>
                  ) : n.expiresAt <= now ? (
                    <>
                      {ist(n.expiresAt)} <span className="badge">expired</span>
                    </>
                  ) : (
                    ist(n.expiresAt)
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
