"use client";

import { useActionState } from "react";
import { formatInr } from "@invoice-parser/billing-engine";
import { createLicenseKey, createOrder, type LicenseKeyState, type OrderState } from "../../actions";

export function LicenseKeyForm({ firmId }: { firmId: string }) {
  const [state, action, pending] = useActionState<LicenseKeyState, FormData>(createLicenseKey, {});
  return (
    <form action={action} className="stack">
      <input type="hidden" name="firmId" value={firmId} />
      {state.error ? <div className="error">{state.error}</div> : null}
      {state.key ? (
        <div className="notice">
          <div>New licence key (shown once, it is not stored; copy it now and send it to the firm securely):</div>
          <div className="secret">{state.key}</div>
        </div>
      ) : null}
      <button type="submit" disabled={pending}>
        {pending ? "Creating..." : "Create licence key"}
      </button>
    </form>
  );
}

export function OrderForm(props: { firmId: string; purpose: "renewal" | "seat_increase" | "plan_change"; seats?: number; planId?: string; interval?: string; label: string }) {
  const [state, action, pending] = useActionState<OrderState, FormData>(createOrder, {});
  return (
    <form action={action} className="stack">
      <input type="hidden" name="firmId" value={props.firmId} />
      <input type="hidden" name="purpose" value={props.purpose} />
      <input type="hidden" name="seats" value={props.seats ?? ""} />
      <input type="hidden" name="planId" value={props.planId ?? ""} />
      <input type="hidden" name="interval" value={props.interval ?? ""} />
      {state.error ? <div className="error">{state.error}</div> : null}
      {state.payUrl ? (
        <div className="notice">
          Razorpay order created for {formatInr(state.amountPaise ?? 0)}. Send this checkout link to the firm (shown once):
          <div>
            <code>{state.payUrl}</code>
          </div>
        </div>
      ) : null}
      <button type="submit" disabled={pending}>
        {pending ? "Creating order..." : props.label}
      </button>
    </form>
  );
}
