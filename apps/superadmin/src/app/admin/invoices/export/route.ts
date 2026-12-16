import { toIstDate } from "@invoice-parser/billing-engine";
import { audit } from "@/lib/audit";
import { can } from "@/lib/auth/roles";
import { getAdmin } from "@/lib/auth/session";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { fileResponse, INVOICE_PAYMENT_SELECT, invoicePdf, registerRow } from "@/lib/invoice-documents";
import {
  EXPORT_FORMATS,
  exportBaseName,
  exportPeriod,
  exportSpan,
  exportZip,
  MAX_EXPORT_INVOICES,
  registerCsv,
  type DateSpan,
  type ExportProblem,
} from "@/lib/invoice-export";
import { istToDbDate } from "@/lib/ist";

/**
 * Every tax invoice of a period, for the accountant: a ZIP of the PDFs with the GST register and a summary, or the
 * register alone. Problems go back to the Invoices page with a message; each download is recorded in the audit log.
 */
export async function GET(req: Request): Promise<Response> {
  const admin = await getAdmin();
  if (!admin) return new Response("Sign in first.", { status: 401 });
  if (!can(admin.role, "payments:read")) return new Response("Your role does not allow this.", { status: 403 });
  const cfg = getAppConfig();
  const back = (code: ExportProblem, span?: DateSpan) => {
    const u = new URL("/admin/invoices", cfg.appOrigin ?? req.url);
    u.searchParams.set("xerr", code);
    if (span) {
      u.searchParams.set("xfrom", span.from);
      u.searchParams.set("xto", span.to);
    }
    u.hash = "export";
    return Response.redirect(u, 303);
  };
  const q = new URL(req.url).searchParams;
  const period = exportPeriod(q.get("period"), q.get("from"), q.get("to"));
  const format = EXPORT_FORMATS.find((f) => f.value === q.get("format"))?.value ?? "zip";
  const span = exportSpan(period, toIstDate(new Date()), q.get("from") ?? "", q.get("to") ?? "");
  if ("error" in span) return back(span.error);
  const invoices = await prisma.invoice.findMany({
    where: { issueDate: { gte: istToDbDate(span.from), lte: istToDbDate(span.to) } },
    orderBy: [{ issueDate: "asc" }, { fy: "asc" }, { sequence: "asc" }],
    include: { payment: INVOICE_PAYMENT_SELECT },
    take: MAX_EXPORT_INVOICES + 1,
  });
  if (invoices.length === 0) return back("empty", span);
  if (invoices.length > MAX_EXPORT_INVOICES) return back("too_many", span);
  const rows = invoices.map(registerRow);
  await audit(admin.id, "invoice.export", { type: "invoice" }, { from: span.from, to: span.to, format, invoices: invoices.length });
  const base = exportBaseName(span);
  if (format === "csv") {
    return fileResponse(new TextEncoder().encode(registerCsv(rows)), `${base}-GST-register.csv`, "text/csv; charset=utf-8");
  }
  const pdfs = [];
  for (const inv of invoices) pdfs.push(await invoicePdf(inv, cfg));
  return fileResponse(exportZip(span, rows, pdfs), `${base}.zip`, "application/zip");
}
