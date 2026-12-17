// The Supabase side of cloud sync (ADR-004): the `Remote` the engine talks to,
// plus the auth helpers the account page needs. The ONLY module that imports
// @supabase/supabase-js (~220 kB); it must only ever be reached through a
// dynamic import() so logged-out visitors never download it.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Remote } from './sync.ts';
import { withBase } from './url.ts';

const TABLE = 'progress';
/** Postgres unique_violation: another device inserted the first row. */
const UNIQUE_VIOLATION = '23505';

export interface SupabaseRemote extends Remote {
  /** Settles the SDK's start-up work (incl. exchanging an OAuth `?code=`);
   *  resolves to that work's error, if any. Never rejects. */
  ready(): Promise<{ error: Error | null }>;
  /** Redirects the page to Google; resolves only if the redirect failed. */
  signInWithGoogle(origin?: string): Promise<void>;
  /** Logs out THIS device only (other devices stay logged in). */
  signOut(): Promise<void>;
  /** Deletes the auth user (the row goes by cascade), then logs out here. */
  deleteAccount(): Promise<void>;
  /** Signed-in user's e-mail, null when none. */
  email(): Promise<string | null>;
}

/** The browser client: PKCE, persisted session, auto refresh, and the OAuth
 *  `?code=` picked up from the URL on load. */
export function createBrowserClient(url: string, key: string, storageKey: string): SupabaseClient {
  return createClient(url, key, {
    auth: {
      storageKey,
      flowType: 'pkce',
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });
}

/** Absolute URL of the account page, WITH the trailing slash: GitHub Pages
 *  redirects the slash-less form and may drop `?code=` on the way. */
export function accountRedirectUrl(origin: string): string {
  return new URL(withBase('konto/'), origin).href;
}

const asError = (e: unknown, what: string): Error =>
  e instanceof Error ? e : new Error(`${what}: ${JSON.stringify(e)}`);

export function createSupabaseRemote(client: SupabaseClient): SupabaseRemote {
  const auth = client.auth;

  /** The session's user, or null ONLY when there is definitely no session.
   *  getSession() reports a refresh it could not do (offline with an expired
   *  access token, a 5xx) as `{ session: null, error }` while keeping the
   *  session stored — that is "unknown", not "logged out", so it throws. */
  async function sessionUser(): Promise<{ id: string; email: string | null } | null> {
    const first = await auth.getSession();
    let result = first;
    if (first.error) {
      // The SDK deletes a session it knows is dead (refresh token rejected);
      // a re-read tells "gone" (null, no error) from "can't tell right now"
      // (the failure is cached for a while, so this sends no new request).
      result = await auth.getSession();
      if (result.error) throw asError(first.error, 'getSession');
    }
    const session = result.data.session;
    if (!session) return null;
    const id = session.user?.id;
    if (typeof id !== 'string' || id === '') throw new Error('session without user id');
    return { id, email: session.user.email ?? null };
  }

  async function requireUid(): Promise<string> {
    const u = await sessionUser();
    if (!u) throw new Error('no session');
    return u.id;
  }

  return {
    async userId() {
      return (await sessionUser())?.id ?? null;
    },

    async head() {
      const uid = await requireUid();
      const { data, error } = await client.from(TABLE).select('rev').eq('user_id', uid).maybeSingle();
      if (error) throw asError(error, 'head');
      return data ? (data as { rev: number }).rev : null;
    },

    async pull() {
      const uid = await requireUid();
      const { data, error } = await client
        .from(TABLE)
        .select('rev, data')
        .eq('user_id', uid)
        .maybeSingle();
      if (error) throw asError(error, 'pull');
      if (!data) return null;
      const row = data as { rev: number; data: unknown };
      return { rev: row.rev, data: row.data };
    },

    async push(data, expectedRev) {
      const uid = await requireUid();
      if (expectedRev === null) {
        const { data: row, error } = await client
          .from(TABLE)
          .insert({ user_id: uid, data, rev: 1 })
          .select('rev')
          .single();
        if (error) {
          if (error.code === UNIQUE_VIOLATION) return { ok: false, conflict: true };
          throw asError(error, 'insert');
        }
        return { ok: true, rev: (row as { rev: number }).rev };
      }
      const { data: rows, error } = await client
        .from(TABLE)
        .update({ data, rev: expectedRev + 1 })
        .eq('user_id', uid)
        .eq('rev', expectedRev)
        .select('rev');
      if (error) throw asError(error, 'update');
      // Zero rows: the row moved past expectedRev (another device won).
      const first = (rows as { rev: number }[] | null)?.[0];
      if (!first) return { ok: false, conflict: true };
      return { ok: true, rev: first.rev };
    },

    async ready() {
      try {
        const { error } = await auth.initialize();
        return { error: error ? asError(error, 'initialize') : null };
      } catch (e) {
        return { error: asError(e, 'initialize') };
      }
    },

    async signInWithGoogle(origin = globalThis.location.origin) {
      const { error } = await auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: accountRedirectUrl(origin) },
      });
      if (error) throw asError(error, 'signInWithOAuth');
    },

    async signOut() {
      // scope 'local': the stored session is removed before any request, so
      // this works offline; the request only revokes this device's token.
      const { error } = await auth.signOut({ scope: 'local' });
      if (error && (await auth.getSession()).data.session) throw asError(error, 'signOut');
    },

    async deleteAccount() {
      const { error } = await client.rpc('delete_my_account');
      if (error) throw asError(error, 'delete_my_account');
      // The user no longer exists, so the revoke request may fail; the local
      // session is removed either way.
      await auth.signOut({ scope: 'local' }).catch(() => undefined);
    },

    async email() {
      return (await sessionUser())?.email ?? null;
    },
  };
}
