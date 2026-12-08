import type { ReactNode } from "react";
import { requirePageAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { BrandMark } from "@/components/BrandMark";
import { NavLink } from "@/components/NavLink";
import { logout } from "./actions";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const admin = await requirePageAdmin();
  const testMode = !(process.env.RAZORPAY_KEY_ID ?? "").startsWith("rzp_live_");
  return (
    <>
      <header className="top">
        <span className="brand">
          <BrandMark />
          <span>
            Off Manual <small>control plane</small>
          </span>
        </span>
        <nav aria-label="Sections" className="sections">
          <NavLink href="/admin">Dashboard</NavLink>
          <NavLink href="/admin/firms">Firms</NavLink>
          <NavLink href="/admin/plans">Plans</NavLink>
          {can(admin.role, "payments:read") ? <NavLink href="/admin/payments">Payments</NavLink> : null}
          {can(admin.role, "payments:read") ? <NavLink href="/admin/invoices">Invoices</NavLink> : null}
          <NavLink href="/admin/releases">Releases</NavLink>
          {can(admin.role, "audit:read") ? <NavLink href="/admin/audit">Audit log</NavLink> : null}
        </nav>
        <span className="spacer" />
        {testMode ? (
          <span className="testmode">
            <span className="wide-only">RAZORPAY </span>TEST MODE
          </span>
        ) : null}
        <span className="who" title={`${admin.email} (${admin.role})`}>
          <span className="avatar" aria-hidden="true">
            {admin.email.slice(0, 2)}
          </span>
          <span>
            {admin.email} <small>({admin.role})</small>
          </span>
        </span>
        <form action={logout} className="inline">
          <button type="submit" className="secondary">
            Sign out
          </button>
        </form>
      </header>
      <main>{children}</main>
    </>
  );
}
