import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { loadRazorpayConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { inr } from "@/lib/format";
import { sha256Hex } from "@/lib/license-key";
import { CheckoutButton } from "./checkout-button";

export const dynamic = "force-dynamic";

/** Public checkout page for one Razorpay order, reached via the unguessable link created by an admin. */
export default async function PayPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) notFound();
  const payment = await prisma.payment.findUnique({ where: { payTokenHash: sha256Hex(token) }, include: { firm: true } });
  if (!payment) notFound();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const rzp = loadRazorpayConfig();
  return (
    <main style={{ maxWidth: 520 }}>
      <h1>Invoice Parser by Off Manual</h1>
      {rzp.mode === "test" ? <div className="notice">Razorpay TEST MODE: no real money is charged.</div> : null}
      <div className="card">
        <div>{payment.firm.name}</div>
        <div>Purpose: {payment.purpose.replace("_", " ")}</div>
        <div style={{ fontSize: 22, margin: "8px 0" }}>{inr(payment.amountPaise)} (incl. GST)</div>
        {payment.status === "captured" ? (
          <div className="notice">This order has been paid. Thank you.</div>
        ) : (
          <CheckoutButton
            nonce={nonce}
            keyId={rzp.keyId}
            orderId={payment.razorpayOrderId}
            amountPaise={Number(payment.amountPaise)}
            firmName={payment.firm.name}
            payToken={token}
          />
        )}
      </div>
    </main>
  );
}
