/**
 * Runs once when the server starts. Refuses to start on unsafe configuration, in particular a
 * live Razorpay key without ALLOW_LIVE_PAYMENTS=true (see src/lib/config.ts).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { assertStartupConfig } = await import("./lib/config");
    assertStartupConfig();
  }
}
