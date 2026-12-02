import { FunctionsHttpError } from "@supabase/supabase-js";
import { clearCachedBankAccess } from "./bank";
import { resetBrandingCache } from "./branding";
import { clearCachedTeamPresence } from "./presence";
import { clearCachedProfile } from "./profiles";
import { clearCachedMyTeams } from "./teams";
import { anonClient, getClient, resetClientCache } from "./supabase";
import { clearSession, saveSession, type Session } from "./session";

// Every in-memory, tab-lifetime cache keyed to "whoever is currently
// logged in" — must be dropped on both login and logout, or the next
// person to use this tab (a shared computer, or just switching accounts
// without closing the tab) keeps seeing the previous person's name, role,
// and menu permissions even though the actual session token underneath
// has already changed. This was a real bug: nothing ever called this.
function clearUserScopedCaches(): void {
  clearCachedProfile();
  clearCachedTeamPresence();
  clearCachedMyTeams();
  resetBrandingCache();
  clearCachedBankAccess();
}

export interface LoginError {
  errorCode: string;
  lockedUntil?: string;
}

export async function login(email: string, pin: string): Promise<Session | LoginError> {
  // Edge Function, not a table/RPC call — see
  // supabase/functions/pin-login/index.ts: it's the piece that actually
  // signs the session JWT, which plain PostgREST can't do.
  const { data, error } = await anonClient.functions.invoke("pin-login", {
    body: { email, pin },
  });

  if (error) {
    // pin-login answers a wrong PIN / locked account with HTTP 401, which
    // functions.invoke surfaces as an error (not data) — read the body so
    // those show their real message instead of "Não foi possível conectar".
    if (error instanceof FunctionsHttpError) {
      try {
        const body = await error.context.json();
        if (body?.errorCode) {
          return { errorCode: body.errorCode, lockedUntil: body.lockedUntil };
        }
      } catch {
        // fall through to the generic error
      }
    }
    return { errorCode: "SERVER_ERROR" };
  }
  if (!data.success) {
    return { errorCode: data.errorCode, lockedUntil: data.lockedUntil };
  }

  const session: Session = {
    accessToken: data.access_token,
    expiresAt: data.expires_at,
    profileId: parseJwtSub(data.access_token),
  };
  saveSession(session);
  resetClientCache();
  clearUserScopedCaches();
  return session;
}

export async function logout(): Promise<void> {
  try {
    await getClient().rpc("logout");
  } finally {
    clearSession();
    resetClientCache();
    clearUserScopedCaches();
  }
}

function parseJwtSub(token: string): string {
  const payload = token.split(".")[1];
  const decoded = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
  return decoded.sub as string;
}
