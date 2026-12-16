import type { Plan, PrismaClient, Subscription } from "@prisma/client";
import { setupFeeDue } from "./billing";

/** A payment link older than this no longer holds the setup fee back from a new link. */
export const OPEN_LINK_DAYS = 30;

/**
 * The setup fee to put on a new payment link: the fee still due, unless a recent unpaid link already carries it
 * (so the firm is never asked for it twice). `plan` is the plan being bought.
 */
export async function setupFeeForNewOrder(
  db: Pick<PrismaClient, "payment">,
  sub: Subscription,
  plan: Plan,
  now: Date = new Date(),
): Promise<{ fee: number; onOpenLink: boolean }> {
  const due = setupFeeDue(sub, plan);
  if (due <= 0) return { fee: 0, onOpenLink: false };
  const open = await db.payment.count({
    where: {
      firmId: sub.firmId,
      status: { in: ["created", "authorized", "failed"] },
      createdAt: { gte: new Date(now.getTime() - OPEN_LINK_DAYS * 86_400_000) },
      intent: { path: ["setupFeePaise"], gt: 0 },
    },
  });
  return open > 0 ? { fee: 0, onOpenLink: true } : { fee: due, onOpenLink: false };
}
