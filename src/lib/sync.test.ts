import { describe, it, expect, vi, afterEach } from 'vitest';
import { Store, memoryKV, SRS_SCHEMA_VERSION, type KV } from './storage.ts';
import { Rating } from './srs.ts';
import {
  createSyncEngine,
  startSyncRunner,
  readSyncMeta,
  SYNC_DEBOUNCE_MS,
  type Remote,
  type SyncEngine,
  type SyncRunner,
} from './sync.ts';

const T0 = new Date('2026-06-20T08:00:00Z');
const T1 = new Date('2026-06-21T08:00:00Z');
const SRS = 'dansk4svensk:srs:v1';

// jsonb hands keys back in its own order: reverse them to prove nothing
// compares by JSON string.
const reorder = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(reorder);
  if (typeof v === 'object' && v !== null)
    return Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)]));
  return v;
};

/** In-memory "database": one row per user, optimistic lock on rev. */
class FakeServer {
  rows = new Map<string, { rev: number; data: unknown }>();
  /** Runs once at the start of the next push (simulate a concurrent writer). */
  beforePush: Array<() => void> = [];
}

function fakeRemote(server: FakeServer, user: { id: string | null }) {
  const calls: string[] = [];
  const remote: Remote = {
    async userId() {
      calls.push('userId');
      return user.id;
    },
    async head() {
      calls.push('head');
      return server.rows.get(user.id!)?.rev ?? null;
    },
    async pull() {
      calls.push('pull');
      const row = server.rows.get(user.id!);
      return row ? { rev: row.rev, data: reorder(structuredClone(row.data)) } : null;
    },
    async push(data, expectedRev) {
      calls.push('push');
      server.beforePush.shift()?.();
      const row = server.rows.get(user.id!);
      const matches = expectedRev === null ? !row : row?.rev === expectedRev;
      if (!matches) return { ok: false, conflict: true };
      const rev = (row?.rev ?? 0) + 1;
      server.rows.set(user.id!, { rev, data: JSON.parse(JSON.stringify(data)) });
      return { ok: true, rev };
    },
  };
  return { remote, calls };
}

function device(server: FakeServer, user: { id: string | null }, kv: KV = memoryKV()) {
  const { remote, calls } = fakeRemote(server, user);
  const emit = vi.fn();
  const engine = createSyncEngine({ remote, kv, emit, now: () => 1000 });
  return { kv, store: new Store(kv), engine, calls, emit, remote };
}

/** Put device-only legacy data on a device (the `missionLog` of the removed
 *  "Daglig praktik" block): it must never be uploaded. */
const setLegacyMission = (store: Store, day: string) =>
  store.syncApply({ ...store.syncSnapshot(), missionLog: { [day]: true } });

const rowSrs = (server: FakeServer, uid: string) =>
  (server.rows.get(uid)?.data as { srs: Record<string, unknown> }).srs;

describe('sync engine: flow', () => {
  it('first login adopts local progress into the account', async () => {
    const server = new FakeServer();
    const a = device(server, { id: 'u1' });
    a.store.grade('v1', 'produce', Rating.Good, T0);
    setLegacyMission(a.store, '2026-06-20');
    const st = await a.engine.sync();
    expect(st.state).toBe('ok');
    expect(st.lastSyncedAt).toBe(1000);
    expect(Object.keys(rowSrs(server, 'u1'))).toEqual(['v1::produce']);
    expect(server.rows.get('u1')!.data).not.toHaveProperty('missionLog'); // never uploaded
    expect(readSyncMeta(a.kv)).toEqual({ active: true, lastUserId: 'u1', lastRev: 1, lastSyncedAt: 1000 });
    expect(a.engine.isDirty()).toBe(false);
    expect(a.emit).not.toHaveBeenCalled(); // local data did not change
  });

  it('a second device receives it (and emits)', async () => {
    const server = new FakeServer();
    const user = { id: 'u1' };
    const a = device(server, user);
    a.store.grade('v1', 'produce', Rating.Good, T0);
    await a.engine.sync();
    const b = device(server, user);
    b.store.getSettings(); // an island with a cached root
    expect((await b.engine.sync()).state).toBe('ok');
    expect(b.store.getRecord('v1', 'produce')?.reps).toBe(1); // cache invalidated
    expect(b.emit).toHaveBeenCalledTimes(1);
    expect(b.calls).not.toContain('push'); // nothing to add
  });

  it('both sides with new data end with the union', async () => {
    const server = new FakeServer();
    const user = { id: 'u1' };
    const a = device(server, user);
    const b = device(server, user);
    a.store.grade('va', 'produce', Rating.Good, T0);
    b.store.grade('vb', 'listen', Rating.Good, T0);
    b.store.markLessonComplete('l1', 5);
    await a.engine.sync();
    await b.engine.sync();
    await a.engine.sync();
    for (const d of [a, b]) {
      const s = new Store(d.kv);
      expect(s.getRecord('va', 'produce')).not.toBeNull();
      expect(s.getRecord('vb', 'listen')).not.toBeNull();
      expect(s.isLessonComplete('l1')).toBe(true);
    }
    expect(Object.keys(rowSrs(server, 'u1')).sort()).toEqual(['va::produce', 'vb::listen']);
  });

  it('nothing changed since last sync -> head only, no pull', async () => {
    const server = new FakeServer();
    const a = device(server, { id: 'u1' });
    a.store.grade('v1', 'produce', Rating.Good, T0);
    await a.engine.sync();
    a.calls.length = 0;
    expect((await a.engine.sync()).state).toBe('ok');
    expect(a.calls).toEqual(['userId', 'head']);
  });

  it('a conflict re-pulls, merges and retries', async () => {
    const server = new FakeServer();
    const a = device(server, { id: 'u1' });
    a.store.grade('va', 'produce', Rating.Good, T0);
    await a.engine.sync(); // rev 1
    a.store.grade('va2', 'produce', Rating.Good, T0);
    // Another device writes between A's head check and A's push.
    server.beforePush.push(() => {
      const row = server.rows.get('u1')!;
      const data = structuredClone(row.data) as { srs: Record<string, unknown> };
      data.srs['vb::produce'] = data.srs['va::produce'];
      server.rows.set('u1', { rev: row.rev + 1, data });
    });
    expect((await a.engine.sync()).state).toBe('ok');
    expect(a.calls.filter((c) => c === 'push').length).toBe(3); // first sync + conflict + retry
    expect(Object.keys(rowSrs(server, 'u1')).sort()).toEqual([
      'va2::produce',
      'va::produce',
      'vb::produce',
    ]);
    expect(server.rows.get('u1')!.rev).toBe(3);
    expect(new Store(a.kv).getRecord('vb', 'produce')).not.toBeNull();
    expect(a.emit).toHaveBeenCalledTimes(1);
  });

  it('gives up after the capped number of conflicting pushes', async () => {
    const server = new FakeServer();
    const a = device(server, { id: 'u1' });
    a.store.grade('v1', 'produce', Rating.Good, T0);
    const bump = () => {
      const row = server.rows.get('u1');
      server.rows.set('u1', { rev: (row?.rev ?? 0) + 1, data: row?.data ?? {} });
    };
    server.beforePush.push(bump, bump, bump, bump);
    const st = await a.engine.sync();
    expect(st.state).toBe('error');
    expect(a.calls.filter((c) => c === 'push').length).toBe(3);
    expect(a.engine.isDirty()).toBe(true); // not synced, still dirty
  });

  it('a push never drops remote-only data, even when local was overwritten by a stale copy', async () => {
    const server = new FakeServer();
    const user = { id: 'u1' };
    const a = device(server, user);
    a.store.grade('v1', 'produce', Rating.Good, T0);
    const stale = a.kv.getItem(SRS)!;
    a.store.grade('v2', 'produce', Rating.Good, T0);
    await a.engine.sync(); // remote has v1 + v2
    // Another tab with an old copy writes it back, then grades v3.
    const tab = new Store(a.kv);
    a.kv.setItem(SRS, stale);
    tab.syncSnapshot(); // that tab read the stale blob
    tab.grade('v3', 'produce', Rating.Good, T0);
    expect(new Store(a.kv).getRecord('v2', 'produce')).toBeNull();
    await a.engine.sync();
    expect(Object.keys(rowSrs(server, 'u1')).sort()).toEqual([
      'v1::produce',
      'v2::produce',
      'v3::produce',
    ]);
    expect(new Store(a.kv).getRecord('v2', 'produce')).not.toBeNull(); // local healed too
  });

  it('the dirty token survives a grade made mid-push', async () => {
    const server = new FakeServer();
    const a = device(server, { id: 'u1' });
    a.store.grade('v1', 'produce', Rating.Good, T0);
    server.beforePush.push(() => {
      a.store.grade('v2', 'produce', Rating.Good, T1);
    });
    await a.engine.sync();
    expect(a.engine.isDirty()).toBe(true);
    expect(Object.keys(rowSrs(server, 'u1'))).toEqual(['v1::produce']);
    await a.engine.sync(); // the follow-up picks it up
    expect(Object.keys(rowSrs(server, 'u1')).sort()).toEqual(['v1::produce', 'v2::produce']);
    expect(a.engine.isDirty()).toBe(false);
  });
});

describe('sync engine: accounts and guards', () => {
  it('switching account replaces local with that account (stash first), never merges', async () => {
    const server = new FakeServer();
    const user = { id: 'u1' as string | null };
    const other = device(server, { id: 'u2' });
    other.store.grade('theirs', 'produce', Rating.Good, T0);
    await other.engine.sync();

    const a = device(server, user);
    a.store.grade('mine', 'produce', Rating.Good, T0);
    setLegacyMission(a.store, '2026-06-20');
    await a.engine.sync();
    const u1Blob = a.kv.getItem(SRS);

    user.id = 'u2';
    expect((await a.engine.sync()).state).toBe('ok');
    const s = new Store(a.kv);
    expect(s.getRecord('mine', 'produce')).toBeNull();
    expect(s.getRecord('theirs', 'produce')).not.toBeNull();
    expect(s.syncSnapshot().missionLog?.['2026-06-20']).toBeUndefined(); // device-only logs reset too
    expect(a.kv.getItem(`${SRS}:pre-reset`)).toBe(u1Blob);
    expect(Object.keys(rowSrs(server, 'u2'))).toEqual(['theirs::produce']); // u1 not merged in
    expect(Object.keys(rowSrs(server, 'u1'))).toEqual(['mine::produce']);
    expect(readSyncMeta(a.kv).lastUserId).toBe('u2');
    expect(a.emit).toHaveBeenCalled();
  });

  it('switching to an account with no row yet leaves a fresh local root', async () => {
    const server = new FakeServer();
    const user = { id: 'u1' };
    const a = device(server, user);
    a.store.grade('mine', 'produce', Rating.Good, T0);
    await a.engine.sync();
    user.id = 'u3';
    await a.engine.sync();
    expect(new Store(a.kv).startedCount()).toBe(0);
    expect(Object.keys(rowSrs(server, 'u3'))).toEqual([]);
  });

  it('no session -> signed-out, inactive, no data calls, lastUserId kept', async () => {
    const server = new FakeServer();
    const user = { id: 'u1' as string | null };
    const a = device(server, user);
    await a.engine.sync();
    user.id = null;
    a.calls.length = 0;
    expect((await a.engine.sync()).state).toBe('signed-out');
    expect(a.calls).toEqual(['userId']);
    expect(readSyncMeta(a.kv)).toMatchObject({ active: false, lastUserId: 'u1' });
  });

  it('signedOut() deactivates and keeps lastUserId', async () => {
    const server = new FakeServer();
    const a = device(server, { id: 'u1' });
    await a.engine.sync();
    a.engine.signedOut();
    expect(a.engine.status().state).toBe('signed-out');
    expect(readSyncMeta(a.kv)).toMatchObject({ active: false, lastUserId: 'u1' });
  });

  it('a remote from a newer build -> outdated, nothing written on either side', async () => {
    const server = new FakeServer();
    const newer = { schemaVersion: SRS_SCHEMA_VERSION + 1, srs: {}, future: true };
    server.rows.set('u1', { rev: 4, data: newer });
    const a = device(server, { id: 'u1' });
    a.store.grade('v1', 'produce', Rating.Good, T0);
    const before = a.kv.getItem(SRS);
    expect((await a.engine.sync()).state).toBe('outdated');
    expect(a.calls).not.toContain('push');
    expect(server.rows.get('u1')).toEqual({ rev: 4, data: newer });
    expect(a.kv.getItem(SRS)).toBe(before);
  });

  it('a local blob from a newer build -> outdated, nothing written on either side', async () => {
    const server = new FakeServer();
    server.rows.set('u1', { rev: 2, data: { schemaVersion: SRS_SCHEMA_VERSION, srs: {}, onboarded: true } });
    const a = device(server, { id: 'u1' });
    const blob = JSON.stringify({ schemaVersion: SRS_SCHEMA_VERSION + 1, srs: {}, settings: {}, future: 1 });
    a.kv.setItem(SRS, blob);
    a.kv.setItem('dansk4svensk:srs:dirty', 'x');
    expect((await a.engine.sync()).state).toBe('outdated');
    expect(a.calls).not.toContain('push');
    expect(a.kv.getItem(SRS)).toBe(blob);
    expect(server.rows.get('u1')!.rev).toBe(2);
  });

  it('unknown local keys and malformed local records survive sync, are not uploaded, and cause no churn', async () => {
    const server = new FakeServer();
    const user = { id: 'u1' };
    const b = device(server, user);
    b.store.grade('remote', 'produce', Rating.Good, T0);
    await b.engine.sync();

    const a = device(server, user);
    a.store.grade('mine', 'produce', Rating.Good, T0);
    const raw = JSON.parse(a.kv.getItem(SRS)!);
    raw.futureFeature = { keep: true };
    raw.srs['broken::produce'] = { due: 5 };
    a.kv.setItem(SRS, JSON.stringify(raw));
    await a.engine.sync(); // merge changes local (gains 'remote') and pushes 'mine'

    const after = JSON.parse(a.kv.getItem(SRS)!);
    expect(after.futureFeature).toEqual({ keep: true });
    expect(after.srs['broken::produce']).toEqual({ due: 5 });
    expect(after.srs['remote::produce']).toBeDefined();
    const row = server.rows.get('u1')!.data as Record<string, unknown>;
    expect(Object.keys(row['srs'] as object).sort()).toEqual(['mine::produce', 'remote::produce']);
    expect(row).not.toHaveProperty('futureFeature');

    // Second sync: nothing to do, the preserved extras cause no apply or push.
    const kvBefore = a.kv.getItem(SRS);
    a.calls.length = 0;
    a.emit.mockClear();
    a.kv.setItem('dansk4svensk:srs:dirty', 'x'); // force the full path, not the head shortcut
    expect((await a.engine.sync()).state).toBe('ok');
    expect(a.calls).not.toContain('push');
    expect(a.emit).not.toHaveBeenCalled();
    expect(a.kv.getItem(SRS)).toBe(kvBefore);
    expect(a.engine.isDirty()).toBe(false);
  });

  it('a throwing remote yields an error status, never a rejection', async () => {
    const kv = memoryKV();
    const remote: Remote = {
      userId: async () => 'u1',
      head: async () => {
        throw new Error('offline');
      },
      pull: async () => null,
      push: async () => ({ ok: false, conflict: true }),
    };
    const engine = createSyncEngine({ remote, kv });
    const seen: string[] = [];
    engine.subscribe((s) => seen.push(s.state));
    const st = await engine.sync();
    expect(st).toMatchObject({ state: 'error', error: 'offline' });
    expect(seen).toEqual(['syncing', 'error']);
  });

  it('calls during a run coalesce into ONE follow-up run', async () => {
    const server = new FakeServer();
    const a = device(server, { id: 'u1' });
    const p1 = a.engine.sync();
    const p2 = a.engine.sync();
    const p3 = a.engine.sync();
    expect(p2).toBe(p3);
    await Promise.all([p1, p2, p3]);
    expect(a.calls.filter((c) => c === 'userId').length).toBe(2);
  });
});

describe('sync runner', () => {
  let runner: SyncRunner | null = null;
  afterEach(() => {
    runner?.stop();
    runner = null;
    vi.useRealTimers();
  });

  const stubEngine = (dirty = false): SyncEngine & { sync: ReturnType<typeof vi.fn> } => {
    const listeners = new Set<(s: { state: string; lastSyncedAt: null }) => void>();
    return {
      sync: vi.fn(async () => ({ state: 'ok' as const, lastSyncedAt: null })),
      status: () => ({ state: 'idle', lastSyncedAt: null }),
      subscribe: (cb) => {
        listeners.add(cb as never);
        return () => listeners.delete(cb as never);
      },
      signedOut: () => {
        for (const cb of listeners) cb({ state: 'signed-out', lastSyncedAt: null });
      },
      isDirty: () => dirty,
      meta: () => ({ active: true, lastUserId: null, lastRev: null, lastSyncedAt: null }),
    };
  };

  it('syncs on start, then 30 s after the LAST write (debounced)', () => {
    vi.useFakeTimers();
    const engine = stubEngine();
    runner = startSyncRunner(engine);
    expect(engine.sync).toHaveBeenCalledTimes(1);
    const s = new Store(memoryKV());
    s.grade('v1', 'produce', Rating.Good, T0);
    vi.advanceTimersByTime(SYNC_DEBOUNCE_MS - 1000);
    s.grade('v2', 'produce', Rating.Good, T0); // restarts the wait
    vi.advanceTimersByTime(SYNC_DEBOUNCE_MS - 1000);
    expect(engine.sync).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(engine.sync).toHaveBeenCalledTimes(2);
  });

  it('flushes on visibilitychange -> hidden only when dirty', () => {
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const clean = stubEngine(false);
    runner = startSyncRunner(clean, { doc });
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(clean.sync).toHaveBeenCalledTimes(1); // start only
    runner.stop();

    const dirty = stubEngine(true);
    runner = startSyncRunner(dirty, { doc });
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(dirty.sync).toHaveBeenCalledTimes(1);
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(dirty.sync).toHaveBeenCalledTimes(2);
  });

  it("another tab's SRS write invalidates Store caches; other keys do not", () => {
    const win = new EventTarget();
    runner = startSyncRunner(stubEngine(), { win });
    const kv = memoryKV();
    const s = new Store(kv);
    expect(s.isLessonComplete('l1')).toBe(false); // root now cached
    // The other tab writes straight to storage (no Store save on this page).
    kv.setItem(SRS, JSON.stringify({ schemaVersion: SRS_SCHEMA_VERSION, srs: {}, settings: {}, lessonsCompleted: { l1: 1 } }));
    const ev = (key: string) => Object.assign(new Event('storage'), { key });
    win.dispatchEvent(ev('dfs-theme'));
    expect(s.isLessonComplete('l1')).toBe(false); // still cached
    win.dispatchEvent(ev(SRS));
    expect(s.isLessonComplete('l1')).toBe(true);
  });

  it('stops on signed-out: no more debounced syncs', () => {
    vi.useFakeTimers();
    const engine = stubEngine();
    runner = startSyncRunner(engine);
    engine.signedOut();
    new Store(memoryKV()).grade('v1', 'produce', Rating.Good, T0);
    vi.advanceTimersByTime(SYNC_DEBOUNCE_MS * 2);
    expect(engine.sync).toHaveBeenCalledTimes(1);
  });
});
