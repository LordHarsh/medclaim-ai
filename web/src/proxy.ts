import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth/server";

/**
 * Sends signed-out visitors to the sign-in page before a protected route renders.
 * This file has to sit next to `app/` (inside `src/`), or Next.js ignores it. The pages, their data functions
 * and the server actions check the session again, so they stay closed even if this file is ever skipped.
 */
const requireSession = auth.middleware({ loginUrl: "/auth/sign-in" });

export default function proxy(request: NextRequest) {
  // The auth library looks the session up with the incoming request's own method and body, so a server action (a POST)
  // from a signed-in user could be turned away. Those requests go straight to the checks behind this file.
  if (request.method !== "GET") return NextResponse.next();
  return requireSession(request);
}

export const config = {
  matcher: ["/claims/:path*", "/dashboard/:path*", "/admin/:path*"],
};
