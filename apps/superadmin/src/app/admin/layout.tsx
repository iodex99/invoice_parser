import type { ReactNode } from "react";
import { requireAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { NavLink } from "@/components/NavLink";
import { logout } from "./actions";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const admin = await requireAdmin();
  const testMode = !(process.env.RAZORPAY_KEY_ID ?? "").startsWith("rzp_live_");
  return (
    <>
      <header className="top">
        <span className="brand">Off Manual</span>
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
        {testMode ? <span className="testmode">RAZORPAY TEST MODE</span> : null}
        <span>
          {admin.email} ({admin.role})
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
