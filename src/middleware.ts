import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

/** Routes any visitor can hit without an active session. */
const PUBLIC_PATHS = ["/", "/login", "/signup", "/forgot-password", "/reset-password"];

/**
 * Upper bound on the Supabase auth round-trip. Vercel's middleware invocation
 * cap is ~25s; if Supabase is paused or unreachable we'd otherwise hang the
 * whole request and return MIDDLEWARE_INVOCATION_TIMEOUT (504). Failing fast
 * lets us redirect unauthenticated traffic to /login instead.
 */
const AUTH_TIMEOUT_MS = 5000;

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.includes(pathname);
}

class AuthTimeoutError extends Error {}

/**
 * Middleware: refresh Supabase auth cookies on every request and redirect
 * unauthenticated visitors to /login when they touch a protected route.
 */
export async function middleware(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  const pathname = request.nextUrl.pathname;

  let user: Awaited<ReturnType<typeof supabase.auth.getUser>>["data"]["user"] = null;
  let authFailed = false;
  try {
    const result = await Promise.race([
      supabase.auth.getUser(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new AuthTimeoutError("supabase auth timeout")), AUTH_TIMEOUT_MS),
      ),
    ]);
    user = result.data.user;
  } catch (err) {
    authFailed = true;
    console.error("[middleware] supabase.auth.getUser failed", err);
  }

  if (!user && !isPublicPath(pathname)) {
    const redirectUrl = new URL("/login", request.url);
    redirectUrl.searchParams.set("next", pathname);
    if (authFailed) redirectUrl.searchParams.set("auth_error", "1");
    return NextResponse.redirect(redirectUrl);
  }

  // Bounce signed-in users away from auth screens (UX nicety; prevents
  // confusing "log in again?" loop after a fresh signup).
  if (user && (pathname === "/login" || pathname === "/signup")) {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  return supabaseResponse;
}

export const config = {
  // Skip Next internals, static assets, the API surface, and the Supabase OAuth
  // callback route. The callback writes its own session cookies and must not
  // race the session-refresh middleware.
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|api|auth/callback|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
