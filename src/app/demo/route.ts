import { NextRequest, NextResponse } from 'next/server';
import { createSessionToken, SESSION_COOKIE, SESSION_TTL_SECONDS } from '@/lib/auth';

export const dynamic = 'force-dynamic';

/**
 * Public read-only showcase entry point for portfolio reviewers.
 * Mints a signed `demo` session cookie and redirects to the dashboard (or safe `?to=/...` path).
 */
export async function GET(req: NextRequest) {
  const token = await createSessionToken('demo');
  const requestedTo = req.nextUrl.searchParams.get('to') || '/';
  const safePath = requestedTo.startsWith('/') && !requestedTo.startsWith('//') ? requestedTo : '/';

  const response = NextResponse.redirect(new URL(safePath, req.url));
  response.cookies.set({
    name: SESSION_COOKIE,
    value: token,
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS
  });
  return response;
}
