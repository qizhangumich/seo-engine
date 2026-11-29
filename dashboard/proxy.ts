import { NextResponse, type NextRequest } from 'next/server';

/** Cheap gate: no session cookie -> login page. Every page and action still authorizes server-side. */
export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (process.env.DASHBOARD_AUTH === 'off') return pathname === '/login' ? NextResponse.redirect(new URL('/', req.url)) : NextResponse.next();
  if (pathname === '/login' || pathname === '/robots.txt' || pathname === '/api/health') return NextResponse.next();
  if (!req.cookies.get('seo_session')?.value) {
    if (req.method !== 'GET') return new NextResponse('authentication required', { status: 401 });
    return NextResponse.redirect(new URL('/login', req.url));
  }
  return NextResponse.next();
}
export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] };
