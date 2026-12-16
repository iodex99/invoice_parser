import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { fileResponse, INVOICE_PAYMENT_SELECT, invoicePdf } from "@/lib/invoice-documents";
import { sha256Hex } from "@/lib/license-key";

/**
 * A firm's own tax invoice as a PDF, reached from its payment link: the link's payment and the invoice must belong
 * to the same firm. Anything else is "not found", so a link cannot be used to learn about other firms' invoices.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string; id: string }> }): Promise<Response> {
  const { token, id } = await params;
  const notFound = () => new Response("Not found.", { status: 404 });
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !/^[a-z0-9]{1,64}$/.test(id)) return notFound();
  const payment = await prisma.payment.findUnique({ where: { payTokenHash: sha256Hex(token) }, select: { firmId: true } });
  if (!payment) return notFound();
  const inv = await prisma.invoice.findUnique({ where: { id }, include: { payment: INVOICE_PAYMENT_SELECT } });
  if (!inv || inv.firmId !== payment.firmId) return notFound();
  const pdf = await invoicePdf(inv, getAppConfig());
  return fileResponse(pdf.bytes, pdf.name, "application/pdf");
}
