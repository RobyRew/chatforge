import { useCallback } from 'react';
import type { Me } from './api';
import { refreshSession, useSessionState } from './session';

/**
 * Current user + **server-computed** effective permissions (from /api/me). `null` when signed out. The server is
 * always the real gate; this only drives what is shown.
 */
export function useMe(): { me: Me | null; loading: boolean; refresh: () => Promise<void>; can: (perm: string) => boolean } {
  const { me, loading } = useSessionState();
  const can = useCallback((perm: string) => !!me?.permissions.includes(perm), [me]);
  return { me, loading, refresh: refreshSession, can };
}
