import Link from "next/link";
import { notFound } from "next/navigation";
import { toIstDate, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { requireAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { quotePlanChange, quoteRenewal, quoteSeatChange, type Quote } from "@/lib/billing";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { bpPlain, inr, ist, rupeesPlain } from "@/lib/format";
import { dbDateDisplay } from "@/lib/ist";
import {
  createNotification,
  revokeLicenseKey,
  scheduleSeatDecrease,
  setFirmGraceDays,
  setFirmStatus,
  setSubscriptionStatus,
  startSubscription,
  unbindInstallation,
  updatePricing,
} from "../../actions";
import { LicenseKeyForm, OrderForm } from "./client-forms";

function Breakdown({ b }: { b: InvoiceBreakdown }) {
  return (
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
        <tr>
          <th>Total ({b.supplyType === "intra_state" ? "intra-state: CGST + SGST" : "inter-state: IGST"})</th>
          <th className="num">{inr(b.taxablePaise)}</th>
          <th className="num">{inr(b.cgstPaise)}</th>
          <th className="num">{inr(b.sgstPaise)}</th>
          <th className="num">{inr(b.igstPaise)}</th>
          <th className="num">{inr(b.totalPaise)}</th>
        </tr>
      </tbody>
    </table>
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

type Search = { seats?: string; plan?: string; interval?: string };

export default async function FirmPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Search> }) {
  const admin = await requireAdmin("firms:read");
  const { id } = await params;
  const sp = await searchParams;
  const firm = await prisma.firm.findUnique({
    where: { id },
    include: {
      subscription: { include: { plan: true } },
      licenseKeys: { include: { installation: true }, orderBy: { createdAt: "desc" } },
      payments: { orderBy: { createdAt: "desc" }, take: 20 },
      invoices: { orderBy: { createdAt: "desc" }, take: 20 },
      notifications: { orderBy: { createdAt: "desc" }, take: 10 },
    },
  });
  if (!firm) notFound();
  const plans = await prisma.plan.findMany({ where: { active: true }, orderBy: { code: "asc" } });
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
      renewalQuote = quoteRenewal(firm, sub, sub.plan, cfg.supplierStateCode);
      if (sp.seats && /^\d{1,6}$/.test(sp.seats) && !sp.plan) {
        seatQuote = quoteSeatChange(firm, sub, sub.plan, Number(sp.seats), today, cfg.supplierStateCode);
      }
      if (sp.plan) {
        const newPlan = plans.find((p) => p.id === sp.plan);
        const interval = sp.interval === "year" || sp.interval === "month" ? sp.interval : sub.interval;
        const seats = sp.seats && /^\d{1,6}$/.test(sp.seats) ? Number(sp.seats) : sub.seats;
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
            <form action={startSubscription} className="stack">
              <input type="hidden" name="firmId" value={firm.id} />
              <label>
                Plan
                <select name="planId" required>
                  {plans.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.code})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Seats
                <input name="seats" type="number" min={1} defaultValue={1} required />
              </label>
              <label>
                Interval
                <select name="interval" defaultValue="year">
                  <option value="month">month</option>
                  <option value="year">year</option>
                </select>
              </label>
              <label>
                Start date (IST, blank = today)
                <input name="startDate" type="date" />
              </label>
              <button type="submit">Start subscription (trial / offline payment)</button>
            </form>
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
              <label>
                New seat count
                <input name="seats" type="number" min={1} defaultValue={sp.seats ?? sub.seats} />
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
                  <OrderForm firmId={firm.id} purpose="seat_increase" seats={Number(sp.seats)} label="Create Razorpay order for the extra seats" />
                ) : null}
                {seatQuote.noPayment?.reason === "seat_decrease" ? (
                  <form action={scheduleSeatDecrease}>
                    <input type="hidden" name="firmId" value={firm.id} />
                    <input type="hidden" name="seats" value={sp.seats} />
                    <button type="submit">Schedule decrease at next renewal</button>
                  </form>
                ) : null}
              </>
            ) : null}
          </div>

          <h2>Change plan</h2>
          <div className="card">
            <form method="get" className="row">
              <label>
                Plan
                <select name="plan" defaultValue={sp.plan ?? sub.planId}>
                  {plans.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.code})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Seats
                <input name="seats" type="number" min={1} defaultValue={sp.seats ?? sub.seats} />
              </label>
              <label>
                Interval
                <select name="interval" defaultValue={sp.interval ?? sub.interval}>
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

      <h2>Licence keys</h2>
      <table>
        <thead>
          <tr>
            <th>Licence id</th>
            <th>Key</th>
            <th>Status</th>
            <th>Installation</th>
            <th>App version</th>
            <th>Last seen</th>
            <th className="num">Peak seats (last / max)</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {firm.licenseKeys.map((k) => (
            <tr key={k.id}>
              <td>
                <code>{k.id}</code>
              </td>
              <td>XXXX-XXXX-XXXX-{k.last4}</td>
              <td>
                <span className={`badge ${k.status === "active" ? "ok" : "bad"}`}>{k.status}</span>
              </td>
              <td>{k.installation?.installationId ?? "unbound"}</td>
              <td>{k.installation?.appVersion ?? "-"}</td>
              <td>{ist(k.installation?.lastSeenAt)}</td>
              <td className="num">{k.installation ? `${k.installation.seatsInUsePeak} / ${k.installation.seatsInUseMax}` : "-"}</td>
              <td>
                {can(admin.role, "licenses:write") ? (
                  <>
                    {k.installation ? (
                      <form action={unbindInstallation} className="inline">
                        <input type="hidden" name="licenseId" value={k.id} />
                        <button type="submit" className="secondary">
                          Unbind (transfer)
                        </button>
                      </form>
                    ) : null}{" "}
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
      {can(admin.role, "licenses:write") ? (
        <div className="card" style={{ marginTop: 12 }}>
          <LicenseKeyForm firmId={firm.id} />
        </div>
      ) : null}

      {can(admin.role, "payments:read") ? (
        <>
          <h2>Payments</h2>
          <table>
            <thead>
              <tr>
                <th>Created</th>
                <th>Purpose</th>
                <th className="num">Amount</th>
                <th>Status</th>
                <th>Razorpay order</th>
                <th>Razorpay payment</th>
              </tr>
            </thead>
            <tbody>
              {firm.payments.map((p) => (
                <tr key={p.id}>
                  <td>{ist(p.createdAt)}</td>
                  <td>{p.purpose}</td>
                  <td className="num">{inr(p.amountPaise)}</td>
                  <td>{p.status}</td>
                  <td>
                    <code>{p.razorpayOrderId}</code>
                  </td>
                  <td>
                    <code>{p.razorpayPaymentId ?? "-"}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2>Invoices</h2>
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
              {firm.invoices.map((inv) => (
                <tr key={inv.id}>
                  <td>
                    <Link href={`/admin/invoices/${inv.id}`}>{inv.number}</Link>
                  </td>
                  <td>{dbDateDisplay(inv.issueDate)}</td>
                  <td className="num">{inr(inv.taxablePaise)}</td>
                  <td className="num">{inr(inv.totalPaise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      <h2>Notifications</h2>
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
      <table>
        <tbody>
          {firm.notifications.map((n) => (
            <tr key={n.id}>
              <td>{ist(n.createdAt)}</td>
              <td>{n.severity}</td>
              <td>{n.title}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
