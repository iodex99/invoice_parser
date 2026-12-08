"use client";

import Script from "next/script";
import { useEffect, useState } from "react";

interface RazorpayResponse {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

declare global {
  interface Window {
    Razorpay?: new (opts: Record<string, unknown>) => { open: () => void };
  }
}

export function CheckoutButton(props: { nonce: string | undefined; keyId: string; orderId: string; amountPaise: number; firmName: string; payToken: string }) {
  const [status, setStatus] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  // If the checkout script neither loads nor fails (a hung connection), say so instead of a silently disabled button.
  useEffect(() => {
    if (ready) return;
    const t = setTimeout(() => setLoadFailed(true), 20_000);
    return () => clearTimeout(t);
  }, [ready]);

  function pay() {
    if (!window.Razorpay) return;
    const rzp = new window.Razorpay({
      key: props.keyId,
      order_id: props.orderId,
      amount: props.amountPaise,
      currency: "INR",
      name: "Off Manual",
      description: "Invoice Parser subscription",
      handler: async (resp: RazorpayResponse) => {
        setStatus("Verifying payment...");
        let ok = false;
        try {
          const res = await fetch("/api/pay/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              pay_token: props.payToken,
              razorpay_order_id: resp.razorpay_order_id,
              razorpay_payment_id: resp.razorpay_payment_id,
              razorpay_signature: resp.razorpay_signature,
            }),
          });
          ok = res.ok;
        } catch {
          // Network failure: Razorpay still notifies us by webhook, so the payment is not lost.
          ok = false;
        }
        setStatus(ok ? "Payment received. Your licence updates within a day (or at the next refresh)." : "We could not verify the payment. Please contact Off Manual.");
      },
    });
    rzp.open();
  }

  return (
    <>
      <Script
        src="https://checkout.razorpay.com/v1/checkout.js"
        nonce={props.nonce}
        onLoad={() => {
          setReady(true);
          setLoadFailed(false);
        }}
        onError={() => setLoadFailed(true)}
      />
      <button type="button" onClick={pay} disabled={!ready}>
        {ready || loadFailed ? "Pay with Razorpay" : "Loading Razorpay checkout..."}
      </button>
      {loadFailed && !ready ? (
        <div className="error" role="alert">
          The Razorpay payment window could not be loaded, so the payment button is unavailable. Check your internet
          connection (or any ad or script blocker) and reload this page to try again. If it keeps happening, contact
          Off Manual support. You have not been charged.
        </div>
      ) : null}
      {status ? <div className="notice">{status}</div> : null}
    </>
  );
}
