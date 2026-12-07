import Link from "next/link";
import { requireAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { dbDateDisplay } from "@/lib/ist";

export default async function InvoicesPage() {
  await requireAdmin("payments:read");
  const invoices = await prisma.invoice.findMany({ orderBy: [{ fy: "desc" }, { sequence: "desc" }], take: 300 });
  return (
    <>
      <h1>Invoices</h1>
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
          {invoices.map((i) => (
            <tr key={i.id}>
              <td>
                <Link href={`/admin/invoices/${i.id}`}>{i.number}</Link>
              </td>
              <td>{dbDateDisplay(i.issueDate)}</td>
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
    </>
  );
}
