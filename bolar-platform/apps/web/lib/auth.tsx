'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MeResponseDto } from '@bolar/contracts';
import { ApiError, authApi, clearActAsOrg, getActAsOrg, hasSession, setTokens } from './api-client';

/**
 * `mfa_required`: the password was accepted but the account has MFA enabled and this session has not verified a code yet;
 * the portals treat it like `anonymous` and send the user back to the login step-up. `error`: `/me` failed for a reason
 * other than an expired session (for example a 403 from a stale act-as header) and the shell shows the error instead of
 * bouncing between login and the portal.
 */
export type AuthStatus = 'loading' | 'anonymous' | 'mfa_required' | 'authenticated' | 'error';

interface AuthState {
  me: MeResponseDto | null;
  status: AuthStatus;
  /** The `/me` failure behind `status === 'error'`. */
  error: unknown;
  login: (input: { email: string; password: string; orgSlug?: string }) => Promise<{ me: MeResponseDto; mfaRequired: boolean }>;
  /** Completes login-time step-up for users with MFA enabled (POST /auth/mfa/verify). */
  verifyMfa: (code: string) => Promise<MeResponseDto>;
  logout: () => Promise<void>;
  refetch: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

/** A session that still owes an MFA code: `/me` answers but the actor is not verified for an MFA-enabled account. */
export function needsMfaStepUp(me: MeResponseDto | null | undefined): boolean {
  return Boolean(me && me.actor.mfaEnabled && !me.actor.mfaVerified);
}

function AuthInner({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [enabled, setEnabled] = useState(false);
  const [booted, setBooted] = useState(false);
  const clearedActAs = useRef(false);
  // Session discovery runs after hydration; until then status is 'loading' so guards never redirect on first paint.
  useEffect(() => { setEnabled(hasSession()); setBooted(true); }, []);
  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: () => authApi.me(),
    enabled,
    retry: (count, err) => !(err instanceof ApiError && (err.isUnauthenticated || err.status === 403)) && count < 1,
    staleTime: 60_000,
  });
  // A 403 from /me with an act-as target stored means the header belongs to a previous (platform) user of this browser:
  // drop it once and retry as the home org instead of looping between login and the portal.
  useEffect(() => {
    if (!meQuery.isError || !(meQuery.error instanceof ApiError) || meQuery.error.status !== 403) return;
    if (clearedActAs.current || !getActAsOrg()) return;
    clearedActAs.current = true;
    clearActAsOrg();
    void meQuery.refetch();
  }, [meQuery]);
  const login = useCallback(async (input: { email: string; password: string; orgSlug?: string }) => {
    clearActAsOrg();
    clearedActAs.current = false;
    const res = await authApi.login(input);
    // Until the MFA code is verified the pair lives in memory only; a reload cannot resume the half-authenticated session.
    setTokens(res, res.org.slug, { persist: !res.mfaRequired });
    setEnabled(true);
    const me = await authApi.me();
    qc.setQueryData(['me'], me);
    return { me, mfaRequired: res.mfaRequired };
  }, [qc]);
  const verifyMfa = useCallback(async (code: string) => {
    const tokens = await authApi.verifyMfa(code);
    setTokens(tokens, meQuery.data?.org.slug);
    const me = await authApi.me();
    qc.setQueryData(['me'], me);
    return me;
  }, [qc, meQuery.data?.org.slug]);
  const logout = useCallback(async () => {
    await authApi.logout();
    qc.clear();
    setEnabled(false);
  }, [qc]);
  const value = useMemo<AuthState>(() => {
    let status: AuthStatus;
    if (!booted) status = 'loading';
    else if (!enabled) status = 'anonymous';
    else if (meQuery.data) status = needsMfaStepUp(meQuery.data) ? 'mfa_required' : 'authenticated';
    else if (meQuery.isError) status = meQuery.error instanceof ApiError && meQuery.error.isUnauthenticated ? 'anonymous' : meQuery.isFetching ? 'loading' : 'error';
    else status = 'loading';
    return {
      me: meQuery.data ?? null,
      status,
      error: status === 'error' ? meQuery.error : null,
      login,
      verifyMfa,
      logout,
      refetch: async () => { await meQuery.refetch(); },
    };
  }, [booted, enabled, meQuery, login, verifyMfa, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: (count, err) => !(err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404)) && count < 2, refetchOnWindowFocus: false } } }));
  return (
    <QueryClientProvider client={client}>
      <AuthInner>{children}</AuthInner>
    </QueryClientProvider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within Providers');
  return ctx;
}

export function useCan(permission: string): boolean {
  const { me } = useAuth();
  return Boolean(me?.permissions.includes(permission as never));
}
