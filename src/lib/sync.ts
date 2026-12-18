// Cloud sync engine + runner (ADR-004). localStorage stays primary; the cloud
// row is a mirror. Written against a tiny `Remote` interface so vitest drives
// it with a fake; only supabase-remote.ts imports the SDK. DOM-free: timers
// and event targets are injected; nothing runs at module top level.
import {
  Store,
  defaultKV,
  emptySrsRoot,
  onSrsWrite,
  bumpSrsGeneration,
  SRS_STORAGE_KEY,
  type KV,
} from './storage.ts';
import {
  mergeRoots,
  isNewerSchema,
  prepareRemote,
  syncedEqual,
  toSynced,
  withLocalFields,
  type SyncedRoot,
} from './sync-merge.ts';
import { STORAGE_PREFIX } from './preview.ts';

/** Window event fired after a sync changed local data. */
export const SYNCED_EVENT = 'dansk4svensk:synced';
/** Local bookkeeping key (also read by the boot script: `active`). */
export const SYNC_META_KEY = STORAGE_PREFIX + 'dansk4svensk:sync:v1';
/** Debounce after the last progress write before syncing. */
export const SYNC_DEBOUNCE_MS = 30_000;
/** Push attempts per run before giving up on repeated rev conflicts. */
export const MAX_PUSH_ATTEMPTS = 3;

/** The cloud row. Network/auth failures are thrown; the engine catches them. */
export interface Remote {
  /** Signed-in user's id, null = no session. */
  userId(): Promise<string | null>;
  /** Current remote rev, null = no row yet. */
  head(): Promise<number | null>;
  pull(): Promise<{ rev: number; data: unknown } | null>;
  /** Optimistic lock: write only if the row is still at `expectedRev`
   *  (null = insert the first row). */
  push(
    data: unknown,
    expectedRev: number | null,
  ): Promise<{ ok: true; rev: number } | { ok: false; conflict: true }>;
}

export interface SyncMeta {
  active: boolean;
  lastUserId: string | null;
  lastRev: number | null;
  lastSyncedAt: number | null;
}

export type SyncState = 'idle' | 'syncing' | 'ok' | 'error' | 'signed-out' | 'outdated';

export interface SyncStatus {
  state: SyncState;
  lastSyncedAt: number | null;
  /** Developer-facing reason for `error` (not UI copy). */
  error?: string;
}

const DEFAULT_META: SyncMeta = { active: false, lastUserId: null, lastRev: null, lastSyncedAt: null };

/** Read the bookkeeping record; anything unreadable reads as the default. */
export function readSyncMeta(kv: KV): SyncMeta {
  try {
    const raw = kv.getItem(SYNC_META_KEY);
    const o: unknown = raw ? JSON.parse(raw) : null;
    if (typeof o !== 'object' || o === null) return { ...DEFAULT_META };
    const m = o as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return {
      active: m['active'] === true,
      lastUserId: typeof m['lastUserId'] === 'string' ? m['lastUserId'] : null,
      lastRev: num(m['lastRev']),
      lastSyncedAt: num(m['lastSyncedAt']),
    };
  } catch {
    return { ...DEFAULT_META };
  }
}

function writeSyncMeta(kv: KV, meta: SyncMeta): void {
  try {
    kv.setItem(SYNC_META_KEY, JSON.stringify(meta));
  } catch {
    /* bookkeeping only; the next run redoes the work */
  }
}

export interface SyncEngineOptions {
  remote: Remote;
  /** Defaults to localStorage (memory fallback). Call only in the browser. */
  kv?: KV;
  now?: () => number;
  /** Called after a sync changed local data (browser: dispatch SYNCED_EVENT). */
  emit?: () => void;
  maxAttempts?: number;
}

export interface SyncEngine {
  /** Run a sync. Never rejects. Calls made while one runs coalesce into a
   *  single follow-up run (all of them get its result). */
  sync(): Promise<SyncStatus>;
  status(): SyncStatus;
  /** Status listener (called on every change); returns an unsubscribe. */
  subscribe(cb: (s: SyncStatus) => void): () => void;
  /** User logged out: active = false, keep lastUserId, drop the remote copy;
   *  status becomes 'signed-out' (which stops a runner). */
  signedOut(): void;
  /** Local progress changed since the last successful sync. */
  isDirty(): boolean;
  meta(): SyncMeta;
}

export function createSyncEngine(opts: SyncEngineOptions): SyncEngine {
  const kv = opts.kv ?? defaultKV();
  const store = new Store(kv);
  const remote = opts.remote;
  const now = opts.now ?? (() => Date.now());
  const maxAttempts = opts.maxAttempts ?? MAX_PUSH_ATTEMPTS;

  // The last remote copy seen this page life (pulled or pushed), normalised.
  // Pushes are always merge(local, THIS at its rev), never local alone.
  let cached: { rev: number; root: SyncedRoot } | null = null;
  let cachedFor: string | null = null;

  let current: SyncStatus = { state: 'idle', lastSyncedAt: readSyncMeta(kv).lastSyncedAt };
  const listeners = new Set<(s: SyncStatus) => void>();
  const setStatus = (s: SyncStatus): SyncStatus => {
    current = s;
    for (const cb of [...listeners]) {
      try {
        cb(s);
      } catch {
        /* a UI listener must never break sync */
      }
    }
    return s;
  };

  const fail = (e: unknown): SyncStatus =>
    setStatus({
      state: 'error',
      lastSyncedAt: readSyncMeta(kv).lastSyncedAt,
      error: e instanceof Error ? e.message : String(e),
    });

  async function runOnce(): Promise<SyncStatus> {
    try {
      setStatus({ state: 'syncing', lastSyncedAt: current.lastSyncedAt });
      const meta = readSyncMeta(kv);
      const uid = await remote.userId();
      if (!uid) {
        writeSyncMeta(kv, { ...readSyncMeta(kv), active: false });
        cached = null;
        return setStatus({ state: 'signed-out', lastSyncedAt: meta.lastSyncedAt });
      }
      if (cachedFor !== uid) cached = null;
      // A different account than last time: its data REPLACES local (one
      // person's progress never merges into another's).
      const switching = meta.lastUserId !== null && meta.lastUserId !== uid;

      const headRev = await remote.head();
      if (
        !switching &&
        headRev !== null &&
        headRev === meta.lastRev &&
        store.dirtyToken() === null
      ) {
        const m = { ...readSyncMeta(kv), active: true, lastUserId: uid, lastSyncedAt: now() };
        writeSyncMeta(kv, m);
        return setStatus({ state: 'ok', lastSyncedAt: m.lastSyncedAt });
      }

      let row: { rev: number; root: SyncedRoot } | null;
      if (headRev === null) row = null;
      else if (cached && cached.rev === headRev) row = cached;
      else {
        const pulled = await pullChecked(uid);
        if (pulled === 'outdated') return outdated();
        row = pulled;
      }

      let replaced = false;
      let localChanged = false;
      for (let attempt = 1; ; attempt++) {
        // ---- synchronous: read local -> merge -> write local (no await) ----
        const token = store.dirtyToken();
        let local = store.syncSnapshot();
        // Written by a newer build (this tab runs an older cached one):
        // uploading it would stamp it with our older version. Touch nothing.
        if (isNewerSchema(local)) {
          if (localChanged) emitSafe();
          return outdated();
        }
        if (switching && !replaced) {
          // Fresh device-only fields too: the previous person's logs go to
          // the stash with the rest of their blob.
          const fresh = emptySrsRoot();
          const next = row ? withLocalFields(row.root, fresh) : fresh;
          const w = store.syncReplace(next);
          if (!w.ok) return fail(new Error('local write failed (replace)'));
          // Record the new owner at once: a crash before the end of the run
          // must not replace again and overwrite the stash.
          writeSyncMeta(kv, { ...readSyncMeta(kv), active: true, lastUserId: uid, lastRev: null });
          replaced = true;
          localChanged = true;
          local = next;
        }
        const merged = mergeRoots(local, row?.root ?? null);
        if (!syncedEqual(merged, local)) {
          const w = store.syncApply(merged);
          if (!w.ok) return fail(new Error('local write failed (apply)'));
          localChanged = true;
        }
        const upload = toSynced(merged);
        const needPush = row === null || !syncedEqual(upload, row.root);
        // ---- end synchronous section ----

        if (!needPush) {
          if (token !== null) store.clearDirtyToken(token);
          return finish(uid, row?.rev ?? null, localChanged);
        }
        const res = await remote.push(upload, row?.rev ?? null);
        if (res.ok) {
          cached = { rev: res.rev, root: upload };
          cachedFor = uid;
          // A grade made during the push changed the token: stay dirty.
          if (token !== null) store.clearDirtyToken(token);
          return finish(uid, res.rev, localChanged);
        }
        if (attempt >= maxAttempts) {
          if (localChanged) emitSafe();
          return fail(new Error(`push conflict after ${attempt} attempts`));
        }
        // Another device got there first: re-pull and merge again.
        const pulled = await pullChecked(uid);
        if (pulled === 'outdated') {
          if (localChanged) emitSafe();
          return outdated();
        }
        row = pulled;
      }
    } catch (e) {
      return fail(e);
    }

    async function pullChecked(uid: string): Promise<{ rev: number; root: SyncedRoot } | null | 'outdated'> {
      const p = await remote.pull();
      if (!p) return null;
      const check = prepareRemote(p.data);
      if (check.kind === 'newer') return 'outdated';
      if (check.kind === 'unmigratable') {
        throw new Error(`remote schemaVersion ${check.version} cannot be migrated`);
      }
      cached = { rev: p.rev, root: check.root };
      cachedFor = uid;
      return cached;
    }
  }

  function outdated(): SyncStatus {
    // Written by a newer build: neither merged nor overwritten.
    return setStatus({ state: 'outdated', lastSyncedAt: readSyncMeta(kv).lastSyncedAt });
  }

  function emitSafe(): void {
    try {
      opts.emit?.();
    } catch {
      /* the event is a UI nicety */
    }
  }

  function finish(uid: string, rev: number | null, localChanged: boolean): SyncStatus {
    const at = now();
    writeSyncMeta(kv, { active: true, lastUserId: uid, lastRev: rev, lastSyncedAt: at });
    if (localChanged) emitSafe();
    return setStatus({ state: 'ok', lastSyncedAt: at });
  }

  let inflight: Promise<SyncStatus> | null = null;
  let followUp: Promise<SyncStatus> | null = null;
  const start = (): Promise<SyncStatus> => {
    const p = runOnce().finally(() => {
      inflight = null;
    });
    inflight = p;
    return p;
  };

  return {
    sync() {
      if (!inflight) return start();
      followUp ??= inflight.then(() => {
        followUp = null;
        return start();
      });
      return followUp;
    },
    status: () => current,
    subscribe(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    signedOut() {
      writeSyncMeta(kv, { ...readSyncMeta(kv), active: false });
      cached = null;
      setStatus({ state: 'signed-out', lastSyncedAt: current.lastSyncedAt });
    },
    isDirty: () => store.dirtyToken() !== null,
    meta: () => readSyncMeta(kv),
  };
}

// ---- runner: when to sync (browser glue, injected for tests) ----

interface EventSource {
  addEventListener(type: string, cb: (e: Event) => void): void;
  removeEventListener(type: string, cb: (e: Event) => void): void;
}

export interface SyncRunnerEnv {
  /** `document` in the browser: 'visibilitychange' events. */
  doc?: EventSource & { readonly visibilityState: string };
  /** `window` in the browser: cross-tab 'storage' events. */
  win?: EventSource;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  debounceMs?: number;
}

export interface SyncRunner {
  stop(): void;
}

/** Sync once now, 30 s after the last progress write (debounced), and on
 *  tab-hide if dirty; on another tab's SRS write, invalidate Store caches.
 *  Stops itself when the engine reports 'signed-out' or 'outdated'. */
export function startSyncRunner(engine: SyncEngine, env: SyncRunnerEnv = {}): SyncRunner {
  const setT = env.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearT =
    env.clearTimeout ?? ((h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>));
  const delay = env.debounceMs ?? SYNC_DEBOUNCE_MS;
  let timer: unknown = null;
  let stopped = false;

  const run = () => {
    if (!stopped) void engine.sync();
  };
  const offWrite = onSrsWrite(() => {
    if (stopped) return;
    if (timer !== null) clearT(timer);
    timer = setT(() => {
      timer = null;
      run();
    }, delay);
  });
  const onVisibility = () => {
    // Best effort: the page may die mid-request; the next load finishes it.
    if (env.doc?.visibilityState === 'hidden' && engine.isDirty()) run();
  };
  const onStorage = (e: Event) => {
    const key = (e as Event & { key?: string | null }).key;
    // key null = storage.clear() in another tab.
    if (key === SRS_STORAGE_KEY || key === null) bumpSrsGeneration();
  };
  env.doc?.addEventListener('visibilitychange', onVisibility);
  env.win?.addEventListener('storage', onStorage);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) clearT(timer);
    timer = null;
    offWrite();
    offStatus();
    env.doc?.removeEventListener('visibilitychange', onVisibility);
    env.win?.removeEventListener('storage', onStorage);
  };
  const offStatus = engine.subscribe((s) => {
    if (s.state === 'signed-out' || s.state === 'outdated') stop();
  });

  run();
  return { stop };
}
