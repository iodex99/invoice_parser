import Link from "next/link";
import { GST_STATE_CODES } from "@invoice-parser/billing-engine";
import { requirePageAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { prisma } from "@/lib/db";
import { dbDateDisplay } from "@/lib/ist";
import { planKindLabel } from "@/lib/labels";
import {
  FIRM_RENEWALS,
  FIRM_SORTS,
  FIRM_STATUSES,
  firmOrderBy,
  firmWhere,
  isFirmFiltered,
  istToday,
  parseFirmFilter,
  type Params,
} from "@/lib/list-filters";
import { createFirm } from "../actions";
import { Apply, Choice, Search, Shown } from "../list-tools";

const CAP = 200;

export default async function FirmsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const admin = await requirePageAdmin("firms:read");
  const sp = await searchParams;
  const [plans, states, total] = await Promise.all([
    prisma.plan.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }),
    prisma.firm.groupBy({ by: ["stateCode"], orderBy: { stateCode: "asc" } }),
    prisma.firm.count(),
  ]);
  const f = parseFirmFilter(sp, plans.map((p) => p.id));
  const filtered = isFirmFiltered(f);
  const firms = await prisma.firm.findMany({
    where: firmWhere(f, istToday()),
    include: { subscription: { include: { plan: true } } },
    orderBy: firmOrderBy(f),
    take: CAP,
  });
  const stateName = GST_STATE_CODES as Record<string, string>;
  return (
    <>
      <h1>Firms</h1>
      <form className="row list-tools" method="get">
        <Search value={f.q} placeholder="Name, email, phone or GSTIN" />
        <Choice name="status" label="Status" value={f.status} options={FIRM_STATUSES} />
        <Choice
          name="plan"
          label="Plan"
          value={f.plan}
          options={[{ value: "", label: "Any plan" }, ...plans.map((p) => ({ value: p.id, label: `${p.name} (${p.code})` })), { value: "none", label: "No subscription" }]}
        />
        <Choice
          name="state"
          label="State"
          value={f.state}
          options={[{ value: "", label: "Any state" }, ...states.map((s) => ({ value: s.stateCode, label: `${s.stateCode} ${stateName[s.stateCode] ?? ""}`.trim() }))]}
        />
        <Choice name="renewal" label="Renewal" value={f.renewal} options={FIRM_RENEWALS} />
        <Choice name="sort" label="Sort" value={f.sort} options={FIRM_SORTS} />
        <Apply />
      </form>
      <Shown shown={firms.length} total={total} cap={CAP} filtered={filtered} clearHref="/admin/firms" />
      <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Contact</th>
            <th>State</th>
            <th>Status</th>
            <th>Plan</th>
            <th className="num">Seats</th>
            <th>Paid until</th>
          </tr>
        </thead>
        <tbody>
          {firms.length === 0 ? (
            <tr>
              <td colSpan={7} className="empty">
                {filtered ? "No firm matches these filters." : "No firms yet."}
              </td>
            </tr>
          ) : null}
          {firms.map((firm) => (
            <tr key={firm.id}>
              <td>
                <Link href={`/admin/firms/${firm.id}`}>{firm.name}</Link>
              </td>
              <td>{firm.contactEmail}</td>
              <td>{firm.stateCode}</td>
              <td>
                <span className={`badge ${firm.status === "active" ? "ok" : "bad"}`}>{firm.status}</span>
              </td>
              <td>{firm.subscription ? `${firm.subscription.plan.name} (${firm.subscription.plan.kind === "recurring" ? firm.subscription.interval : planKindLabel(firm.subscription.plan.kind).toLowerCase()})` : "-"}</td>
              <td className="num">{firm.subscription?.seats ?? "-"}</td>
              <td className="nowrap">{!firm.subscription
                  ? "-"
                  : firm.subscription.status === "pending"
                    ? "first payment due"
                    : firm.subscription.currentPeriodEnd
                      ? dbDateDisplay(firm.subscription.currentPeriodEnd)
                      : "no end date"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {can(admin.role, "firms:write") ? (
        <>
          <h2>New firm</h2>
          <div className="card">
            <form action={createFirm} className="stack">
              <label>
                Firm name
                <input name="name" required maxLength={200} />
              </label>
              <label>
                Contact email
                <input name="contactEmail" type="email" required />
              </label>
              <label>
                Contact phone
                <input name="contactPhone" maxLength={20} />
              </label>
              <label>
                GSTIN (optional)
                <input name="gstin" maxLength={15} />
              </label>
              <label>
                State (place of supply)
                <select name="stateCode" required defaultValue="27">
                  {Object.entries(GST_STATE_CODES).map(([code, name]) => (
                    <option key={code} value={code}>
                      {code} {name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Billing address
                <textarea name="billingAddress" maxLength={500} />
              </label>
              <button type="submit">Create firm</button>
            </form>
          </div>
        </>
      ) : null}
    </>
  );
}
