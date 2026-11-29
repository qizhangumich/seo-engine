import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { logout } from '@seo/shared';
import { db, SESSION_COOKIE } from '@/lib/server';

export async function POST(req: Request) {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) await logout(await db(), token);
  jar.delete(SESSION_COOKIE);
  return NextResponse.redirect(new URL('/login', req.url), 303);
}
