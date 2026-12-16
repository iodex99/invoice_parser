/**
 * Edge middleware:
 *  - CSRF: unsafe methods (POST/PUT/PATCH/DELETE) outside the public installation API and
 *    provider webhooks must come from our own origin (Origin header, else Sec-Fetch-Site).
 *    Together with SameSite=Strict session cookies this protects admin mutations.
 *  - Content-Security-Policy with a per-request nonce (Next applies it to its own scripts).
 *  - Cheap redirect to /login when there is no session cookie (real validation happens server-side).
 */
import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE } from "./lib/auth/cookie";

const CSRF_EXEMPT = [/^\/api\/v1\//, /^\/api\/webhooks\//];

function originAllowed(req: NextRequest): boolean {
  const expected = process.env.APP_ORIGIN?.trim() || req.nextUrl.origin;
  const origin = req.headers.get("origin");
  // A form posted before the page's scripts run is a navigation, and with Referrer-Policy: no-referrer the browser
  // sends "Origin: null" for it. Sec-Fetch-Site (set by the browser, not by the page) then tells same-origin apart.
  if (origin && origin !== "null") return origin === expected;
  return req.headers.get("sec-fetch-site") === "same-origin";
}

function buildCsp(nonce: string, pathname: string): string {
  const dev = process.env.NODE_ENV !== "production";
  const razorpay = pathname.startsWith("/pay/");
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(razorpay ? ["https://checkout.razorpay.com"] : []), ...(dev ? ["'unsafe-eval'"] : [])],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", ...(razorpay ? ["https://*.razorpay.com"] : [])],
    "font-src": ["'self'"],
    "connect-src": ["'self'", ...(razorpay ? ["https://*.razorpay.com"] : []), ...(dev ? ["ws:"] : [])],
    "frame-src": razorpay ? ["https://api.razorpay.com", "https://checkout.razorpay.com"] : ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'none'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  const parts = Object.entries(directives).map(([k, v]) => `${k} ${v.join(" ")}`);
  if (!dev) parts.push("upgrade-insecure-requests");
  return parts.join("; ");
}

export function middleware(req: NextRequest): NextResponse {
  const { pathname } = req.nextUrl;
  const unsafe = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  if (unsafe && !CSRF_EXEMPT.some((re) => re.test(pathname)) && !originAllowed(req)) {
    return new NextResponse("Forbidden: cross-origin request", { status: 403 });
  }

  if (pathname.startsWith("/api/")) {
    const res = NextResponse.next();
    res.headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    return res;
  }

  if (pathname.startsWith("/admin") && !req.cookies.has(SESSION_COOKIE)) {
    return NextResponse.redirect(new URL("/login", req.url));
  }

  const nonce = btoa(crypto.randomUUID());
  const csp = buildCsp(nonce, pathname);
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  res.headers.set("Content-Security-Policy", csp);
  return res;
}

export const config = {
  matcher: [{ source: "/((?!_next/static|_next/image|favicon.ico).*)" }],
};
