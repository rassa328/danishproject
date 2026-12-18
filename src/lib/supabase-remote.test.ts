import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseRemote, accountRedirectUrl } from './supabase-remote.ts';
import { SYNC_META_KEY } from './sync.ts';

type Err = { code?: string; message: string } | null;
type Session = { user: { id: string; email?: string } } | null;

/** Just enough of SupabaseClient for the adapter: an in-memory `progress`
 *  table with the optimistic-lock semantics of the real one, and a scripted
 *  auth.getSession(). */
class Fake {
  row: { user_id: string; data: unknown; rev: number } | null = null;
  /** Next table call fails with this error (then clears). */
  failNext: Err = null;
  /** getSession results, consumed in order; the last one repeats. */
  sessions: { data: { session: Session }; error: unknown }[] = [
    { data: { session: { user: { id: 'u1', email: 'a@example.com' } } }, error: null },
  ];
  calls: string[] = [];
  rpcCalls: string[] = [];
  signOuts: unknown[] = [];

  auth = {
    getSession: async () => (this.sessions.length > 1 ? this.sessions.shift()! : this.sessions[0]!),
    initialize: async () => ({ error: null }),
    signOut: async (o: unknown) => {
      this.signOuts.push(o);
      this.sessions = [{ data: { session: null }, error: null }];
      return { error: null };
    },
    signInWithOAuth: async () => ({ data: {}, error: null }),
  };

  rpc = async (fn: string) => {
    this.rpcCalls.push(fn);
    return this.take() ?? { data: null, error: null };
  };

  private take(): { data: null; error: Err } | null {
    const e = this.failNext;
    this.failNext = null;
    return e ? { data: null, error: e } : null;
  }

  from(table: string) {
    expect(table).toBe('progress');
    const fake = this;
    const filters: Record<string, unknown> = {};
    const matches = () =>
      fake.row !== null && Object.entries(filters).every(([k, v]) => (fake.row as Record<string, unknown>)[k] === v);
    const pick = (cols: string) => {
      const r = fake.row as Record<string, unknown>;
      return Object.fromEntries(cols.split(',').map((c) => [c.trim(), r[c.trim()]]));
    };
    const filterable = (run: (cols: string) => { data: unknown; error: Err }) => {
      let cols = '';
      const b = {
        eq(k: string, v: unknown) {
          filters[k] = v;
          return b;
        },
        select(c: string) {
          cols = c;
          return b;
        },
        maybeSingle: async () => {
          const r = run(cols);
          return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error };
        },
        then(ok: (v: { data: unknown; error: Err }) => unknown, bad?: (e: unknown) => unknown) {
          return Promise.resolve(run(cols)).then(ok, bad);
        },
      };
      return b;
    };
    return {
      select(cols: string) {
        fake.calls.push(`select ${cols}`);
        return filterable(() => fake.take() ?? { data: matches() ? [pick(cols)] : [], error: null });
      },
      insert(row: { user_id: string; data: unknown; rev: number }) {
        fake.calls.push(`insert rev=${row.rev}`);
        return {
          select: (cols: string) => ({
            single: async () => {
              const f = fake.take();
              if (f) return f;
              if (fake.row) return { data: null, error: { code: '23505', message: 'duplicate key' } };
              fake.row = { ...row };
              return { data: pick(cols), error: null };
            },
          }),
        };
      },
      update(vals: { data: unknown; rev: number }) {
        fake.calls.push(`update rev=${vals.rev}`);
        return filterable((cols) => {
          const f = fake.take();
          if (f) return f;
          if (!matches()) return { data: [], error: null };
          fake.row = { ...fake.row!, ...vals };
          return { data: [pick(cols)], error: null };
        });
      },
    };
  }
}

const make = (f = new Fake()) => ({ f, r: createSupabaseRemote(f as unknown as SupabaseClient) });

describe('supabase remote: userId()', () => {
  it('returns the session user id', async () => {
    const { r } = make();
    expect(await r.userId()).toBe('u1');
  });

  it('returns null only when there is definitely no session', async () => {
    const { f, r } = make();
    f.sessions = [{ data: { session: null }, error: null }];
    expect(await r.userId()).toBeNull();
  });

  it('throws when the session cannot be determined (refresh failed, offline)', async () => {
    const { f, r } = make();
    // What auth-js returns offline with an expired access token: no session
    // AND an error, the session still stored (so the re-read errors too).
    const offline = { data: { session: null }, error: new Error('Failed to fetch') };
    f.sessions = [offline, offline];
    await expect(r.userId()).rejects.toThrow('Failed to fetch');
  });

  it('returns null when the SDK dropped a dead session (re-read: no session, no error)', async () => {
    const { f, r } = make();
    f.sessions = [
      { data: { session: null }, error: new Error('Invalid Refresh Token') },
      { data: { session: null }, error: null },
    ];
    expect(await r.userId()).toBeNull();
  });

  it('uses the re-read session when another tab refreshed meanwhile', async () => {
    const { f, r } = make();
    f.sessions = [
      { data: { session: null }, error: new Error('refresh discarded') },
      { data: { session: { user: { id: 'u1' } } }, error: null },
    ];
    expect(await r.userId()).toBe('u1');
  });

  it('throws on a session without a user id', async () => {
    const { f, r } = make();
    f.sessions = [{ data: { session: { user: { id: '' } } }, error: null }];
    await expect(r.userId()).rejects.toThrow();
  });
});

describe('supabase remote: head / pull', () => {
  it('no row -> null', async () => {
    const { f, r } = make();
    expect(await r.head()).toBeNull();
    expect(await r.pull()).toBeNull();
    expect(f.calls).toEqual(['select rev', 'select rev, data']);
  });

  it('row found -> rev, and rev + data', async () => {
    const { f, r } = make();
    f.row = { user_id: 'u1', data: { a: 1 }, rev: 4 };
    expect(await r.head()).toBe(4);
    expect(await r.pull()).toEqual({ rev: 4, data: { a: 1 } });
  });

  it('only reads the signed-in user\'s row', async () => {
    const { f, r } = make();
    f.row = { user_id: 'someone-else', data: {}, rev: 2 };
    expect(await r.head()).toBeNull();
  });

  it('errors throw', async () => {
    const { f, r } = make();
    f.failNext = { code: 'PGRST301', message: 'JWT expired' };
    await expect(r.head()).rejects.toThrow();
    f.failNext = { message: 'boom' };
    await expect(r.pull()).rejects.toThrow();
  });

  it('no session -> throws (never reads as "no row")', async () => {
    const { f, r } = make();
    f.sessions = [{ data: { session: null }, error: null }];
    await expect(r.head()).rejects.toThrow();
  });
});

describe('supabase remote: push', () => {
  it('first push inserts rev 1 for the user', async () => {
    const { f, r } = make();
    expect(await r.push({ x: 1 }, null)).toEqual({ ok: true, rev: 1 });
    expect(f.row).toEqual({ user_id: 'u1', data: { x: 1 }, rev: 1 });
  });

  it('insert losing to another device (unique violation) -> conflict', async () => {
    const { f, r } = make();
    f.row = { user_id: 'u1', data: {}, rev: 1 };
    expect(await r.push({ x: 1 }, null)).toEqual({ ok: false, conflict: true });
  });

  it('update at the expected rev bumps it', async () => {
    const { f, r } = make();
    f.row = { user_id: 'u1', data: {}, rev: 3 };
    expect(await r.push({ x: 2 }, 3)).toEqual({ ok: true, rev: 4 });
    expect(f.row).toEqual({ user_id: 'u1', data: { x: 2 }, rev: 4 });
  });

  it('update when the row moved on (zero rows) -> conflict, row untouched', async () => {
    const { f, r } = make();
    f.row = { user_id: 'u1', data: { keep: true }, rev: 5 };
    expect(await r.push({ x: 2 }, 3)).toEqual({ ok: false, conflict: true });
    expect(f.row.data).toEqual({ keep: true });
  });

  it('other errors throw (insert and update)', async () => {
    const { f, r } = make();
    f.failNext = { code: '23514', message: 'progress_size' };
    await expect(r.push({}, null)).rejects.toThrow();
    f.row = { user_id: 'u1', data: {}, rev: 1 };
    f.failNext = { code: '500', message: 'server' };
    await expect(r.push({}, 1)).rejects.toThrow();
  });
});

describe('supabase remote: auth helpers', () => {
  it('email of the signed-in user, null when none', async () => {
    const { f, r } = make();
    expect(await r.email()).toBe('a@example.com');
    f.sessions = [{ data: { session: null }, error: null }];
    expect(await r.email()).toBeNull();
  });

  it('sign-out is local scope (other devices stay logged in)', async () => {
    const { f, r } = make();
    await r.signOut();
    expect(f.signOuts).toEqual([{ scope: 'local' }]);
  });

  it('delete account calls the rpc, then signs out locally', async () => {
    const { f, r } = make();
    await r.deleteAccount();
    expect(f.rpcCalls).toEqual(['delete_my_account']);
    expect(f.signOuts).toEqual([{ scope: 'local' }]);
  });

  it('delete account: rpc error throws and does not sign out', async () => {
    const { f, r } = make();
    f.failNext = { message: 'nope' };
    await expect(r.deleteAccount()).rejects.toThrow();
    expect(f.signOuts).toEqual([]);
  });

  it('redirect URL is the account page with a trailing slash', () => {
    const u = accountRedirectUrl('https://example.github.io');
    expect(u.startsWith('https://example.github.io/')).toBe(true);
    expect(u.endsWith('/konto/')).toBe(true);
  });
});

describe('boot script', () => {
  it('reads the same localStorage key as SYNC_META_KEY', () => {
    // SiteHead's script must not import sync.ts (it would bundle the SRS
    // library for every visitor), so the key is a literal there.
    const src = readFileSync(new URL('../components/SiteHead.astro', import.meta.url), 'utf8');
    // STORAGE_PREFIX is empty in tests, so SYNC_META_KEY is the bare key here.
    expect(src).toContain(`localStorage.getItem(STORAGE_PREFIX + '${SYNC_META_KEY}')`);
  });
});
