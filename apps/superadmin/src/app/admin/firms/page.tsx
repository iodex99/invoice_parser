import Link from "next/link";
import { GST_STATE_CODES } from "@invoice-parser/billing-engine";
import { requirePageAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { prisma } from "@/lib/db";
import { dbDateDisplay } from "@/lib/ist";
import { createFirm } from "../actions";

export default async function FirmsPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const admin = await requirePageAdmin("firms:read");
  const { q } = await searchParams;
  const query = (q ?? "").slice(0, 100);
  const firms = await prisma.firm.findMany({
    where: query ? { OR: [{ name: { contains: query, mode: "insensitive" } }, { contactEmail: { contains: query, mode: "insensitive" } }] } : {},
    include: { subscription: { include: { plan: true } } },
    orderBy: { name: "asc" },
    take: 200,
  });
  return (
    <>
      <h1>Firms</h1>
      <form className="row" method="get">
        <label>
          Search
          <input name="q" defaultValue={query} />
        </label>
        <button type="submit" className="secondary">
          Search
        </button>
      </form>
      <div className="table-wrap" style={{ marginTop: 12 }}>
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
                {query ? `No firm matches "${query}".` : "No firms yet."}
              </td>
            </tr>
          ) : null}
          {firms.map((f) => (
            <tr key={f.id}>
              <td>
                <Link href={`/admin/firms/${f.id}`}>{f.name}</Link>
              </td>
              <td>{f.contactEmail}</td>
              <td>{f.stateCode}</td>
              <td>
                <span className={`badge ${f.status === "active" ? "ok" : "bad"}`}>{f.status}</span>
              </td>
              <td>{f.subscription ? `${f.subscription.plan.name} (${f.subscription.interval})` : "-"}</td>
              <td className="num">{f.subscription?.seats ?? "-"}</td>
              <td className="nowrap">{f.subscription ? dbDateDisplay(f.subscription.currentPeriodEnd) : "-"}</td>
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
