import { getAdmin } from "@/lib/auth/session";
import { can } from "@/lib/auth/roles";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { fileResponse, INVOICE_PAYMENT_SELECT, invoicePdf } from "@/lib/invoice-documents";

/** One tax invoice as a PDF, for admins who may see payments. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await getAdmin();
  if (!admin) return new Response("Sign in first.", { status: 401 });
  if (!can(admin.role, "payments:read")) return new Response("Your role does not allow this.", { status: 403 });
  const { id } = await params;
  if (!/^[a-z0-9]{1,64}$/.test(id)) return new Response("Not found.", { status: 404 });
  const inv = await prisma.invoice.findUnique({ where: { id }, include: { payment: INVOICE_PAYMENT_SELECT } });
  if (!inv) return new Response("Not found.", { status: 404 });
  const pdf = await invoicePdf(inv, getAppConfig());
  return fileResponse(pdf.bytes, pdf.name, "application/pdf");
}
