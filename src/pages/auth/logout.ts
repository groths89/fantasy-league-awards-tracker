import type { APIRoute } from 'astro';
import { COOKIE, deleteSession } from '../../lib/auth.ts';

export const POST: APIRoute = ({ cookies, redirect }) => {
  deleteSession(cookies.get(COOKIE)?.value);
  cookies.delete(COOKIE, { path: '/' });
  return redirect('/login?msg=' + encodeURIComponent('You have been signed out.'));
};
