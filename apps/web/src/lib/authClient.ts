import type { Me } from './api';
import { useSessionState } from './session';

/**
 * Logto (Traditional Web) session client. The API owns the session — the browser only ever holds
 * the opaque `cf_sid` cookie; no token touches client JS. "Auth actions" are top-level navigations
 * to the API's /api/auth/* routes, which redirect to Logto's hosted UI (email/password, social,
 * passkeys, MFA). Same-origin in prod (chat.robyrew.com → /api); in dev, Vite proxies /api → the API
 * (see vite.config) so the cookie stays same-origin over http. Set VITE_API_URL for a cross-origin
 * setup (then also configure CORS + SameSite=None;Secure cookies).
 */
const API_URL = import.meta.env.VITE_API_URL ?? '';

/** Logto's hosted account UI — where password, passkeys, social logins and 2FA are managed. */
export const ACCOUNT_URL = 'https://auth.robyrew.com';

/** Begin sign-in: full-page redirect to Logto (via the API), returning to `returnTo` (or here). */
export function signIn(returnTo?: string): void {
  const rt = returnTo ?? window.location.pathname + window.location.search;
  window.location.href = `${API_URL}/api/auth/sign-in?returnTo=${encodeURIComponent(rt)}`;
}

/** Sign out everywhere: ends the Logto SSO session, then returns home. */
export function signOut(): void {
  window.location.href = `${API_URL}/api/auth/sign-out`;
}

/** The current session, or `null` when signed out; the same shared value `useMe()` reads (lib/session.ts). */
export function useSession(): { data: { user: Me } | null; isPending: boolean } {
  const { me, loading } = useSessionState();
  return { data: me ? { user: me } : null, isPending: loading };
}
