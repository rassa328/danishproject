// The one wiring module for cloud sync (ADR-004). The head script imports it
// (dynamically) on devices marked active; the account page talks to it. It
// owns one adapter, one engine and at most one runner per page. The Supabase
// SDK itself loads behind a further dynamic import(), only when a sync or an
// auth action actually needs it.
import {
  createSyncEngine,
  readSyncMeta,
  startSyncRunner,
  SYNCED_EVENT,
  SYNC_META_KEY,
  type Remote,
  type SyncEngine,
  type SyncRunner,
  type SyncStatus,
} from './sync.ts';
import { defaultKV } from './storage.ts';
import { STORAGE_PREFIX } from './preview.ts';
import { SUPABASE_KEY, SUPABASE_URL, SYNC_ENABLED } from './sync-config.ts';
import type { SupabaseRemote } from './supabase-remote.ts';

/** Where the SDK keeps its session. Set explicitly (instead of the SDK's
 *  default derived from the project URL) so this module can tell "a session
 *  may exist" without loading the SDK. */
export const AUTH_STORAGE_KEY = STORAGE_PREFIX + 'dansk4svensk:auth';

/** URL parameters an OAuth round trip can leave behind. */
const AUTH_PARAMS = ['code', 'sb_flow_id', 'error', 'error_code', 'error_description'];

let remoteP: Promise<SupabaseRemote> | null = null;
let engine: SyncEngine | null = null;
let runner: SyncRunner | null = null;

function loadRemote(): Promise<SupabaseRemote> {
  if (!remoteP) {
    const p = import('./supabase-remote.ts').then((m) =>
      m.createSupabaseRemote(m.createBrowserClient(SUPABASE_URL, SUPABASE_KEY, AUTH_STORAGE_KEY)),
    );
    // A failed chunk load (offline) must not poison later attempts.
    p.catch(() => {
      if (remoteP === p) remoteP = null;
    });
    remoteP = p;
  }
  return remoteP;
}

// The engine gets a Remote that loads the SDK on first use, so the engine
// (and its status) exists without the 220 kB download.
const lazyRemote: Remote = {
  userId: async () => (await loadRemote()).userId(),
  head: async () => (await loadRemote()).head(),
  pull: async () => (await loadRemote()).pull(),
  push: async (data, rev) => (await loadRemote()).push(data, rev),
};

function getEngine(): SyncEngine {
  if (!engine) {
    engine = createSyncEngine({
      remote: lazyRemote,
      emit: () => window.dispatchEvent(new Event(SYNCED_EVENT)),
    });
    // The runner stops itself on these; forget it so a later sign-in can
    // start a fresh one.
    engine.subscribe((s) => {
      if (s.state === 'signed-out' || s.state === 'outdated') runner = null;
    });
  }
  return engine;
}

function startRunner(): void {
  if (runner) return;
  runner = startSyncRunner(getEngine(), { doc: document, win: window });
}

function stopRunner(): void {
  runner?.stop();
  runner = null;
}

/** Head script entry (device already marked active): sync now and on
 *  progress writes. Idempotent; never throws. */
export function boot(): void {
  if (!SYNC_ENABLED) return;
  try {
    startRunner();
  } catch {
    /* sync is optional; the page must work without it */
  }
}

// ---- account page ----

function urlParams(): URLSearchParams[] {
  const u = new URL(window.location.href);
  return [u.searchParams, new URLSearchParams(u.hash.replace(/^#/, ''))];
}

function urlHasAuthError(): boolean {
  return urlParams().some((p) => p.has('error') || p.has('error_description') || p.has('error_code'));
}

function urlHasCallback(): boolean {
  return urlHasAuthError() || urlParams()[0]!.has('code');
}

/** Drop OAuth leftovers from the address bar (the SDK only removes `code`
 *  after a successful exchange; errors and failed codes would stay). */
function cleanUrl(): void {
  const url = new URL(window.location.href);
  let changed = false;
  for (const k of AUTH_PARAMS) {
    if (url.searchParams.has(k)) {
      url.searchParams.delete(k);
      changed = true;
    }
  }
  const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
  if (hash.has('error') || hash.has('error_description') || hash.has('access_token')) {
    url.hash = '';
    changed = true;
  }
  if (changed) window.history.replaceState(window.history.state, '', url.href);
}

/** Whether the account page needs the SDK to know if someone is logged in.
 *  False = definitely logged out, and the page can say so without the
 *  download. */
export function accountNeedsSdk(): boolean {
  if (!SYNC_ENABLED) return false;
  if (urlHasCallback()) return true;
  const kv = defaultKV();
  if (readSyncMeta(kv).active) return true;
  try {
    return kv.getItem(AUTH_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export interface AccountInit {
  signedIn: boolean;
  email: string | null;
  /** An OAuth round trip came back with an error (or its code failed). */
  loginFailed: boolean;
}

/** Account page start: finish an OAuth redirect if there is one, clean the
 *  URL, and when signed in start syncing (the first successful sync marks
 *  the device active). Never rejects. */
export async function initAccount(): Promise<AccountInit> {
  const callback = urlHasCallback();
  let loginFailed = urlHasAuthError();
  if (!accountNeedsSdk()) {
    cleanUrl();
    return { signedIn: false, email: null, loginFailed };
  }
  try {
    const remote = await loadRemote();
    const { error } = await remote.ready();
    cleanUrl();
    if (error && callback) loginFailed = true;
    let signedIn: boolean;
    let email: string | null = null;
    try {
      signedIn = (await remote.userId()) !== null;
      if (signedIn) email = await remote.email();
    } catch {
      // Unknown right now (e.g. offline): trust the device's last state.
      signedIn = readSyncMeta(defaultKV()).active;
    }
    if (signedIn) startRunner();
    return { signedIn, email, loginFailed };
  } catch {
    cleanUrl();
    return { signedIn: readSyncMeta(defaultKV()).active, email: null, loginFailed: callback };
  }
}

/** Redirects to Google. Rejects only if the redirect could not start. */
export async function signIn(): Promise<void> {
  await (await loadRemote()).signInWithGoogle();
}

/** Logs out this device; local progress stays. */
export async function signOut(): Promise<void> {
  await (await loadRemote()).signOut();
  stopRunner();
  getEngine().signedOut();
}

/** Deletes the account and its cloud row, then logs out; local progress
 *  stays. The device forgets the deleted account's id, so a later login
 *  (a new account id) adopts local progress instead of replacing it. */
export async function deleteAccount(): Promise<void> {
  await (await loadRemote()).deleteAccount();
  stopRunner();
  getEngine().signedOut();
  try {
    const kv = defaultKV();
    kv.setItem(SYNC_META_KEY, JSON.stringify({ ...readSyncMeta(kv), lastUserId: null, lastRev: null }));
  } catch {
    /* bookkeeping only */
  }
}

/** Sync once now (coalesces with a running sync). Never rejects. */
export function syncNow(): Promise<SyncStatus> {
  return getEngine().sync();
}

export function syncStatus(): SyncStatus {
  return getEngine().status();
}

/** Status listener; returns an unsubscribe. */
export function onSyncStatus(cb: (s: SyncStatus) => void): () => void {
  return getEngine().subscribe(cb);
}

/** Signed-in e-mail, null when none or unknown. Never rejects. */
export async function currentEmail(): Promise<string | null> {
  try {
    return await (await loadRemote()).email();
  } catch {
    return null;
  }
}
