import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { tokenStorage } from "./tokenStorage";
import { useQueryClient } from "@tanstack/react-query";
import { api, setAuthToken, setUnauthorizedHandler } from "./api";
import type { User } from "./types";
import { clearReminders } from "./reminders";
import { clearActiveWorkout } from "./activeWorkout";
import { clearAiConsent } from "./aiConsent";
import { clearAiSettings } from "./aiSettings";

const TOKEN_KEY = "auth-token";
// Whose data (linked AI keys, reminders, a workout in progress) is on this phone.
const OWNER_KEY = "data-owner";

interface AuthState {
  loading: boolean;
  user: User | null;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (name: string, email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  updateProfile: (patch: Partial<User>) => Promise<User>;
  setUser: (u: User) => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const queryClient = useQueryClient();

  /** Everything this account left on the phone. A linked AI key goes first: the next account must never be able to use it. */
  const clearLocalData = useCallback(async () => {
    queryClient.clear();
    await clearAiSettings();
    await clearAiConsent();
    await clearReminders();
    await clearActiveWorkout();
  }, [queryClient]);

  const signOut = useCallback(async () => {
    await tokenStorage.remove(TOKEN_KEY);
    setAuthToken(null);
    setUser(null);
    await clearLocalData();
    await tokenStorage.remove(OWNER_KEY).catch(() => {});
  }, [clearLocalData]);

  /**
   * Makes sure the data on this phone belongs to the account that is about to use it. Signing out
   * wipes it, but the app can also start signed out without anyone signing out (the server could
   * not be reached), and then a different person may sign in. Called before the session starts, so
   * no screen can send a request with someone else's AI key.
   */
  const claimLocalData = useCallback(
    async (userId: string, freshSignIn: boolean) => {
      const owner = await tokenStorage.get(OWNER_KEY).catch(() => null);
      // Data without a known owner is theirs when a saved session resumes (installs from before
      // owners were recorded), but not after a fresh sign-in: a normal sign-out leaves none behind.
      const theirs = owner === userId || (owner === null && !freshSignIn);
      if (!theirs) await clearLocalData().catch(() => {});
      await tokenStorage.set(OWNER_KEY, userId).catch(() => {});
    },
    [clearLocalData],
  );

  useEffect(() => {
    setUnauthorizedHandler(() => void signOut());
    (async () => {
      try {
        const token = await tokenStorage.get(TOKEN_KEY);
        if (token) {
          setAuthToken(token);
          const me = await api.get<User>("/me");
          await claimLocalData(me.id, false);
          setUser(me);
        }
      } catch {
        // Bad/expired token or server unreachable: start signed out.
        setAuthToken(null);
      } finally {
        setLoading(false);
      }
    })();
  }, [signOut, claimLocalData]);

  const finishAuth = useCallback(
    async (res: { token: string; user: User }) => {
      await claimLocalData(res.user.id, true);
      await tokenStorage.set(TOKEN_KEY, res.token);
      setAuthToken(res.token);
      setUser(res.user);
    },
    [claimLocalData],
  );

  const value = useMemo<AuthState>(
    () => ({
      loading,
      user,
      signIn: async (email, password) => finishAuth(await api.post("/auth/login", { email, password })),
      signUp: async (name, email, password) => finishAuth(await api.post("/auth/register", { name, email, password })),
      signOut,
      updateProfile: async (patch) => {
        const updated = await api.put<User>("/me", patch);
        setUser(updated);
        return updated;
      },
      setUser,
    }),
    [loading, user, signOut, finishAuth],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

/** For screens behind the auth guard, where a user always exists. */
export function useUser(): User {
  const { user } = useAuth();
  if (!user) throw new Error("No signed-in user");
  return user;
}
