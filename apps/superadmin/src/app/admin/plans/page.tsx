import { requirePageAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { createPlan, setPlanActive } from "../actions";

export default async function PlansPage() {
  const admin = await requirePageAdmin("firms:read");
  const plans = await prisma.plan.findMany({ orderBy: { code: "asc" }, include: { _count: { select: { subscriptions: true } } } });
  return (
    <>
      <h1>Plans</h1>
      <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Code</th>
            <th>Name</th>
            <th className="num">Seat / month</th>
            <th className="num">Seat / year</th>
            <th className="num">Base / month</th>
            <th className="num">Base / year</th>
            <th className="num">Seats</th>
            <th className="num">Grace days</th>
            <th className="num">Subscriptions</th>
            <th>Active</th>
          </tr>
        </thead>
        <tbody>
          {plans.length === 0 ? (
            <tr>
              <td colSpan={10} className="empty">
                No plans yet.
              </td>
            </tr>
          ) : null}
          {plans.map((p) => (
            <tr key={p.id}>
              <td className="mono">{p.code}</td>
              <td>
                {p.name} {p.active ? null : <span className="badge warn">inactive</span>}
              </td>
              <td className="num">{inr(p.perSeatMonthlyPaise)}</td>
              <td className="num">{inr(p.perSeatAnnualPaise)}</td>
              <td className="num">{inr(p.baseFeeMonthlyPaise)}</td>
              <td className="num">{inr(p.baseFeeAnnualPaise)}</td>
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
            <form action={createPlan} className="row">
              <label>
                Code
                <input name="code" required pattern="[a-z0-9_-]{2,32}" />
              </label>
              <label>
                Name
                <input name="name" required />
              </label>
              <label>
                Per seat / month (Rs)
                <input name="perSeatMonthly" required inputMode="decimal" />
              </label>
              <label>
                Per seat / year (Rs)
                <input name="perSeatAnnual" required inputMode="decimal" />
              </label>
              <label>
                Base fee / month (Rs)
                <input name="baseFeeMonthly" inputMode="decimal" />
              </label>
              <label>
                Base fee / year (Rs)
                <input name="baseFeeAnnual" inputMode="decimal" />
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
              <button type="submit">Create plan</button>
            </form>
            <div className="muted">Prices are entered in rupees and stored as integer paise; GST (18%) is added on invoices.</div>
          </div>
        </>
      ) : null}
    </>
  );
}
