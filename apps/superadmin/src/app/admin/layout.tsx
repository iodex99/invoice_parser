import Link from "next/link";
import type { ReactNode } from "react";
import { requireAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { logout } from "./actions";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const admin = await requireAdmin();
  const testMode = !(process.env.RAZORPAY_KEY_ID ?? "").startsWith("rzp_live_");
  return (
    <>
      <header className="top">
        <span className="brand">Off Manual</span>
        <Link href="/admin">Dashboard</Link>
        <Link href="/admin/firms">Firms</Link>
        <Link href="/admin/plans">Plans</Link>
        {can(admin.role, "payments:read") ? <Link href="/admin/payments">Payments</Link> : null}
        {can(admin.role, "payments:read") ? <Link href="/admin/invoices">Invoices</Link> : null}
        <Link href="/admin/releases">Releases</Link>
        {can(admin.role, "audit:read") ? <Link href="/admin/audit">Audit log</Link> : null}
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
