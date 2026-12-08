"use client";

import { useActionState, useState } from "react";
import { formatInr } from "@invoice-parser/billing-engine";
import { clampSeats } from "@/lib/plan-picker";
import { createLicenseKey, createOrder, startSubscription, type LicenseKeyState, type OrderState } from "../../actions";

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

interface StartPlan {
  id: string;
  label: string;
  minSeats: number;
  maxSeats: number | null;
}

/**
 * Start a subscription. Defaults to the smallest plan at its minimum seats; switching plan keeps the seat count
 * inside the new plan's limits. Without JavaScript the server still checks the limits.
 */
export function StartSubscriptionForm(props: { firmId: string; plans: StartPlan[]; defaultPlanId: string; defaultSeats: number }) {
  const [planId, setPlanId] = useState(props.defaultPlanId);
  const [seats, setSeats] = useState(String(props.defaultSeats));
  const plan = props.plans.find((p) => p.id === planId) ?? props.plans[0];
  return (
    <form action={startSubscription} className="stack">
      <input type="hidden" name="firmId" value={props.firmId} />
      <label>
        Plan
        <select
          name="planId"
          required
          value={planId}
          onChange={(e) => {
            const next = props.plans.find((p) => p.id === e.target.value);
            setPlanId(e.target.value);
            if (next) setSeats(String(clampSeats(Number(seats), next)));
          }}
        >
          {props.plans.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}, {p.maxSeats === null ? `${p.minSeats}+ seats` : `${p.minSeats}-${p.maxSeats} seats`}
            </option>
          ))}
        </select>
      </label>
      <label>
        Seats
        <input
          name="seats"
          type="number"
          min={plan?.minSeats ?? 1}
          max={plan?.maxSeats ?? undefined}
          value={seats}
          onChange={(e) => setSeats(e.target.value)}
          required
        />
      </label>
      <label>
        Interval
        <select name="interval" defaultValue="year">
          <option value="month">month</option>
          <option value="year">year</option>
        </select>
      </label>
      <label>
        Start date (IST, blank = today)
        <input name="startDate" type="date" />
      </label>
      <button type="submit">Start subscription (trial / offline payment)</button>
    </form>
  );
}
