import Link from "next/link";
import { requirePageAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { dbDateDisplay } from "@/lib/ist";

export default async function InvoicesPage() {
  await requirePageAdmin("payments:read");
  const invoices = await prisma.invoice.findMany({ orderBy: [{ fy: "desc" }, { sequence: "desc" }], take: 300 });
  return (
    <>
      <h1>Invoices</h1>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Number</th>
              <th>Date</th>
              <th>Customer</th>
              <th className="num">Taxable</th>
              <th className="num">CGST</th>
              <th className="num">SGST</th>
              <th className="num">IGST</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {invoices.length === 0 ? (
              <tr>
                <td colSpan={8} className="empty">
                  No invoices yet. A tax invoice is issued when a Razorpay payment is captured.
                </td>
              </tr>
            ) : null}
            {invoices.map((i) => (
              <tr key={i.id}>
                <td className="nowrap">
                  <Link href={`/admin/invoices/${i.id}`}>{i.number}</Link>
                </td>
                <td className="nowrap">{dbDateDisplay(i.issueDate)}</td>
                <td>{i.customerName}</td>
                <td className="num">{inr(i.taxablePaise)}</td>
                <td className="num">{inr(i.cgstPaise)}</td>
                <td className="num">{inr(i.sgstPaise)}</td>
                <td className="num">{inr(i.igstPaise)}</td>
                <td className="num">{inr(i.totalPaise)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
