import { requirePageAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { planTerm, termText } from "@/lib/billing";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { planKindLabel } from "@/lib/labels";
import { PLAN_ACTIVE, PLAN_KINDS, PLAN_SORTS, isPlanFiltered, parsePlanFilter, planOrderBy, planWhere, type Params } from "@/lib/list-filters";
import { createPlan, setPlanActive } from "../actions";
import { Apply, Choice, Search, Shown } from "../list-tools";

type PlanRow = Awaited<ReturnType<typeof prisma.plan.findMany>>[number];

/** The plan's price in words, for its kind. */
function priceText(p: PlanRow): string {
  if (p.kind === "free") return "free";
  if (p.kind === "one_time") return `${inr(p.oneTimePerSeatPaise)}/seat once${p.oneTimeBaseFeePaise > 0n ? ` + ${inr(p.oneTimeBaseFeePaise)}` : ""}`;
  const base = p.baseFeeMonthlyPaise > 0n || p.baseFeeAnnualPaise > 0n ? `; base ${inr(p.baseFeeMonthlyPaise)}/month, ${inr(p.baseFeeAnnualPaise)}/year` : "";
  return `${inr(p.perSeatMonthlyPaise)}/seat/month, ${inr(p.perSeatAnnualPaise)}/seat/year${base}`;
}

function updatesText(p: PlanRow): string {
  if (p.kind !== "one_time" || p.updatesMonths === null) return "all";
  return `${p.updatesMonths} month(s)${p.updatesRenewalPaise !== null ? `, renewal ${inr(p.updatesRenewalPaise)}` : ""}`;
}

export default async function PlansPage({ searchParams }: { searchParams: Promise<Params> }) {
  const admin = await requirePageAdmin("firms:read");
  const f = parsePlanFilter(await searchParams);
  const filtered = isPlanFiltered(f);
  const [plans, total] = await Promise.all([
    prisma.plan.findMany({ where: planWhere(f), orderBy: planOrderBy(f), include: { _count: { select: { subscriptions: true } } } }),
    prisma.plan.count(),
  ]);
  return (
    <>
      <h1>Plans</h1>
      <form className="row list-tools" method="get">
        <Search value={f.q} placeholder="Code or name" />
        <Choice name="kind" label="Kind" value={f.kind} options={PLAN_KINDS} />
        <Choice name="active" label="Show" value={f.active} options={PLAN_ACTIVE} />
        <Choice name="sort" label="Sort" value={f.sort} options={PLAN_SORTS} />
        <Apply />
      </form>
      <Shown shown={plans.length} total={total} filtered={filtered} clearHref="/admin/plans" />
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th>Kind</th>
              <th>Price</th>
              <th>Licence lasts</th>
              <th>Updates</th>
              <th className="num">Setup fee</th>
              <th className="num">Seats</th>
              <th className="num">Grace days</th>
              <th className="num">Subscriptions</th>
              <th>Active</th>
            </tr>
          </thead>
          <tbody>
            {plans.length === 0 ? (
              <tr>
                <td colSpan={11} className="empty">
                  {filtered ? "No plan matches these filters." : "No plans yet."}
                </td>
              </tr>
            ) : null}
            {plans.map((p) => (
              <tr key={p.id}>
                <td className="mono">{p.code}</td>
                <td>
                  {p.name} {p.active ? null : <span className="badge warn">inactive</span>}
                </td>
                <td>{planKindLabel(p.kind)}</td>
                <td>{priceText(p)}</td>
                <td className="nowrap">{p.kind === "recurring" ? "while paid" : termText(planTerm(p))}</td>
                <td>{updatesText(p)}</td>
                <td className="num">{p.setupFeePaise > 0n ? inr(p.setupFeePaise) : "-"}</td>
                <td className="num nowrap">{p.maxSeats === null ? `${p.minSeats}+` : `${p.minSeats}-${p.maxSeats}`}</td>
                <td className="num">{p.graceDays}</td>
                <td className="num">{p._count.subscriptions}</td>
                <td>
                  {can(admin.role, "plans:write") ? (
                    <form action={setPlanActive} className="inline">
                      <input type="hidden" name="planId" value={p.id} />
                      <input type="hidden" name="active" value={p.active ? "false" : "true"} />
                      <button type="submit" className="secondary">
                        {p.active ? "Deactivate" : "Activate"}
                      </button>
                    </form>
                  ) : p.active ? (
                    <span className="badge ok">active</span>
                  ) : (
                    <span className="badge warn">inactive</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {can(admin.role, "plans:write") ? (
        <>
          <h2>New plan</h2>
          <div className="card">
            <form action={createPlan} className="stack">
              <div className="row">
                <label>
                  Code
                  <input name="code" required pattern="[a-z0-9_-]{2,32}" />
                </label>
                <label>
                  Name
                  <input name="name" required />
                </label>
                <label>
                  Kind
                  <select name="kind" defaultValue="recurring">
                    <option value="recurring">Recurring: paid per month or year</option>
                    <option value="one_time">One-time: paid once</option>
                    <option value="free">Free: no payment</option>
                  </select>
                </label>
              </div>
              <fieldset>
                <legend>Recurring prices (recurring plans)</legend>
                <div className="row">
                  <label>
                    Per seat / month (Rs)
                    <input name="perSeatMonthly" inputMode="decimal" />
                  </label>
                  <label>
                    Per seat / year (Rs)
                    <input name="perSeatAnnual" inputMode="decimal" />
                  </label>
                  <label>
                    Base fee / month (Rs)
                    <input name="baseFeeMonthly" inputMode="decimal" />
                  </label>
                  <label>
                    Base fee / year (Rs)
                    <input name="baseFeeAnnual" inputMode="decimal" />
                  </label>
                </div>
              </fieldset>
              <fieldset>
                <legend>One-time price (one-time plans)</legend>
                <div className="row">
                  <label>
                    Per seat (Rs)
                    <input name="oneTimePerSeat" inputMode="decimal" />
                  </label>
                  <label>
                    Flat fee (Rs)
                    <input name="oneTimeBaseFee" inputMode="decimal" />
                  </label>
                  <label>
                    Updates included for (months, blank = every update)
                    <input name="updatesMonths" type="number" min={1} />
                  </label>
                  <label>
                    Updates renewal price (Rs, blank = not sold)
                    <input name="updatesRenewal" inputMode="decimal" />
                  </label>
                </div>
              </fieldset>
              <fieldset>
                <legend>Licence term (one-time and free plans)</legend>
                <div className="row">
                  <label>
                    Lasts (blank = no end date)
                    <input name="termCount" type="number" min={1} />
                  </label>
                  <label>
                    Unit
                    <select name="termUnit" defaultValue="month">
                      <option value="day">days</option>
                      <option value="month">months</option>
                      <option value="year">years</option>
                    </select>
                  </label>
                </div>
              </fieldset>
              <div className="row">
                <label>
                  Setup fee (Rs, once, with the first payment)
                  <input name="setupFee" inputMode="decimal" />
                </label>
                <label>
                  Min seats
                  <input name="minSeats" type="number" min={1} defaultValue={1} />
                </label>
                <label>
                  Max seats
                  <input name="maxSeats" type="number" min={1} />
                </label>
                <label>
                  Grace days
                  <input name="graceDays" type="number" min={0} defaultValue={15} />
                </label>
              </div>
              <div>
                <button type="submit">Create plan</button>
              </div>
            </form>
            <div className="muted">
              Fill in the prices of the plan&apos;s kind; the others are ignored. A free trial is a free plan with a term (for example 30 days); a
              free plan without a term never ends. Prices are in rupees and stored as integer paise; GST (18%) is added on invoices.
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}
