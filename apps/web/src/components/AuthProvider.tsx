"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, post, type User } from "@/lib/api";
import { AuthMutationQueue } from "@/lib/authMutations";

type AuthContextValue = {
  user: User | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<string>;
  recover: (email: string, recoveryCode: string, newPassword: string) => Promise<string>;
  rotateRecoveryCode: (currentPassword: string) => Promise<string>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  // Serialize cookie-changing calls and ignore any read/mutation response made stale by a newer action.
  const authMutations = useRef(new AuthMutationQueue());

  const refresh = useCallback(async () => {
    const revision = authMutations.current.captureRead();
    if (revision === null) return;
    try {
      const result = await api<{ user: User | null }>("/auth/me");
      if (authMutations.current.isCurrent(revision)) setUser(result.user);
    } catch (cause) {
      // A brief network or service error does not invalidate the HttpOnly
      // session cookie. Keep the last known account and retry on focus/online.
      if (authMutations.current.isCurrent(revision) && cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) setUser(null);
    } finally {
      if (authMutations.current.isCurrent(revision)) setLoading(false);
    }
  }, []);

  const runAuthMutation = useCallback(async <T,>(
    operation: () => Promise<T>,
    commit: (value: T) => void,
    settled?: () => void,
  ) => authMutations.current.enqueueWithReconcile(operation, commit, refresh, settled), [refresh]);

  useEffect(() => {
    void refresh();
    const onAvailable = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("online", onAvailable);
    window.addEventListener("focus", onAvailable);
    document.addEventListener("visibilitychange", onAvailable);
    return () => {
      window.removeEventListener("online", onAvailable);
      window.removeEventListener("focus", onAvailable);
      document.removeEventListener("visibilitychange", onAvailable);
    };
  }, [refresh]);

  const login = useCallback(async (email: string, password: string) => {
    // Hide account-owned dashboard data as soon as a different sign-in starts.
    setUser(null);
    await runAuthMutation(
      () => post<{ user: User }>("/auth/login", { email, password }),
      (result) => setUser(result.user),
      () => setLoading(false),
    );
  }, [runAuthMutation]);

  const register = useCallback(async (name: string, email: string, password: string) => {
    setUser(null);
    const result = await runAuthMutation(
      () => post<{ user: User; recoveryCode: string }>("/auth/register", { name, email, password }),
      (response) => setUser(response.user),
      () => setLoading(false),
    );
    return result.recoveryCode;
  }, [runAuthMutation]);

  const logout = useCallback(async () => {
    // Sign out locally immediately so another account's data cannot linger
    // while the server clears the session cookie.
    setUser(null);
    await runAuthMutation(
      () => post("/auth/logout"),
      () => setUser(null),
      () => setLoading(false),
    );
  }, [runAuthMutation]);

  const recover = useCallback(async (email: string, recoveryCode: string, newPassword: string) => {
    setUser(null);
    const result = await runAuthMutation(
      () => post<{ user: User; recoveryCode: string }>("/auth/recover", { email, recoveryCode, newPassword }),
      (response) => setUser(response.user),
      () => setLoading(false),
    );
    return result.recoveryCode;
  }, [runAuthMutation]);

  const rotateRecoveryCode = useCallback(async (currentPassword: string) => {
    const result = await runAuthMutation(
      () => post<{ recoveryCode: string }>("/auth/recovery-code/rotate", { currentPassword }),
      () => {},
    );
    return result.recoveryCode;
  }, [runAuthMutation]);

  const value = useMemo(() => ({ user, loading, login, register, recover, rotateRecoveryCode, logout, refresh }), [user, loading, login, register, recover, rotateRecoveryCode, logout, refresh]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}
