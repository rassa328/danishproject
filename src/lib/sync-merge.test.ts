import { describe, it, expect } from 'vitest';
import { DEFAULT_SETTINGS, MIGRATIONS, SRS_SCHEMA_VERSION, emptySrsRoot, type SrsRecord, type SrsRoot } from './storage.ts';
import {
  canonicalJson,
  deepEqual,
  isNewerSchema,
  mergeRoots,
  mergeSynced,
  prepareRemote,
  syncedEqual,
  toSynced,
} from './sync-merge.ts';

const rec = (over: Partial<SrsRecord> = {}): SrsRecord => ({
  due: '2026-06-21T08:00:00.000Z',
  stability: 3,
  difficulty: 5,
  elapsed_days: 0,
  scheduled_days: 1,
  learning_steps: 0,
  reps: 2,
  lapses: 0,
  state: 2,
  last_review: '2026-06-20T08:00:00.000Z',
  ...over,
});

const root = (over: Partial<SrsRoot> = {}): SrsRoot => ({ ...emptySrsRoot(), ...over });

describe('mergeRoots: one rule per table row', () => {
  it('srs: later last_review wins; null is oldest; one-sided keys kept', () => {
    const older = rec({ last_review: '2026-06-01T00:00:00.000Z', reps: 9 });
    const newer = rec({ last_review: '2026-06-02T00:00:00.000Z', reps: 1 });
    const never = rec({ last_review: null, reps: 50 });
    const a = root({ srs: { x: older, n: rec({ last_review: '2026-01-01T00:00:00.000Z' }), onlyA: rec() } });
    const b = root({ srs: { x: newer, n: never, onlyB: rec({ reps: 7 }) } });
    const m = mergeRoots(a, b);
    expect(m.srs['x']).toEqual(newer);
    expect(m.srs['n']?.last_review).toBe('2026-01-01T00:00:00.000Z');
    expect(m.srs['onlyA']).toEqual(rec());
    expect(m.srs['onlyB']?.reps).toBe(7);
  });

  it('srs: same last_review -> higher reps; then the copy WITHOUT suspended', () => {
    const m1 = mergeRoots(root({ srs: { x: rec({ reps: 3 }) } }), root({ srs: { x: rec({ reps: 4 }) } }));
    expect(m1.srs['x']?.reps).toBe(4);
    const susp = rec({ suspended: true, leech: true });
    const resumed = rec({ leech: true });
    expect(mergeRoots(root({ srs: { x: susp } }), root({ srs: { x: resumed } })).srs['x']).toEqual(resumed);
    expect(mergeRoots(root({ srs: { x: resumed } }), root({ srs: { x: susp } })).srs['x']).toEqual(resumed);
  });

  it('srs: a full tie on review/reps/suspended picks the same record from either side', () => {
    const p = rec({ stability: 1 });
    const q = rec({ stability: 2 });
    const ab = mergeRoots(root({ srs: { x: p } }), root({ srs: { x: q } })).srs['x'];
    const ba = mergeRoots(root({ srs: { x: q } }), root({ srs: { x: p } })).srs['x'];
    expect(ab).toEqual(ba);
  });

  it('lessonsCompleted: union, earliest timestamp', () => {
    const m = mergeRoots(
      root({ lessonsCompleted: { a: 5, b: 1 } }),
      root({ lessonsCompleted: { a: 3, c: 9 } }),
    );
    expect(m.lessonsCompleted).toEqual({ a: 3, b: 1, c: 9 });
  });

  it('streak: later lastReviewIso wins; tie -> higher current; null loses', () => {
    const s1 = { lastReviewIso: '2026-06-01', current: 10 };
    const s2 = { lastReviewIso: '2026-06-02', current: 1 };
    expect(mergeRoots(root({ streak: s1 }), root({ streak: s2 })).streak).toEqual(s2);
    expect(
      mergeRoots(root({ streak: { ...s1, current: 4 } }), root({ streak: s1 })).streak,
    ).toEqual(s1);
    expect(mergeRoots(root({ streak: null }), root({ streak: s1 })).streak).toEqual(s1);
  });

  it('newLog: later day wins; same day -> higher count; missing loses', () => {
    expect(
      mergeRoots(
        root({ newLog: { day: '2026-06-02', count: 1 } }),
        root({ newLog: { day: '2026-06-01', count: 9 } }),
      ).newLog,
    ).toEqual({ day: '2026-06-02', count: 1 });
    expect(
      mergeRoots(
        root({ newLog: { day: '2026-06-02', count: 1 } }),
        root({ newLog: { day: '2026-06-02', count: 5 } }),
      ).newLog,
    ).toEqual({ day: '2026-06-02', count: 5 });
    expect(mergeRoots(root(), root({ newLog: { day: 'd', count: 1 } })).newLog).toEqual({
      day: 'd',
      count: 1,
    });
    expect('newLog' in mergeRoots(root(), root())).toBe(false);
  });

  it('onboarded: true if either', () => {
    expect(mergeRoots(root({ onboarded: false }), root({ onboarded: true })).onboarded).toBe(true);
    expect(mergeRoots(root({ onboarded: true }), root({ onboarded: false })).onboarded).toBe(true);
    expect(mergeRoots(root(), root()).onboarded).toBe(false);
  });

  it('firstRunAt: earliest non-null', () => {
    expect(mergeRoots(root({ firstRunAt: 50 }), root({ firstRunAt: 20 })).firstRunAt).toBe(20);
    expect(mergeRoots(root({ firstRunAt: null }), root({ firstRunAt: 20 })).firstRunAt).toBe(20);
    expect(mergeRoots(root({ firstRunAt: null }), root({ firstRunAt: null })).firstRunAt).toBeNull();
  });

  it('settings: whole object from the later settingsUpdatedAt (missing = 0)', () => {
    const a = root({ settings: { ...DEFAULT_SETTINGS, newPerDay: 5, theme: 'dark' }, settingsUpdatedAt: 200 });
    const b = root({ settings: { ...DEFAULT_SETTINGS, newPerDay: 20 }, settingsUpdatedAt: 100 });
    const m = mergeRoots(a, b);
    expect(m.settings).toEqual(a.settings); // whole object, not per key
    expect(m.settingsUpdatedAt).toBe(200);
    const c = root({ settings: { ...DEFAULT_SETTINGS, newPerDay: 1 } }); // no stamp
    expect(mergeRoots(c, b).settings.newPerDay).toBe(20);
  });

  it('settings tie: customised beats defaults; two customised pick one deterministically', () => {
    const custom = root({ settings: { ...DEFAULT_SETTINGS, newPerDay: 15 } });
    const plain = root();
    expect(mergeRoots(plain, custom).settings.newPerDay).toBe(15);
    expect(mergeRoots(custom, plain).settings.newPerDay).toBe(15);
    const other = root({ settings: { ...DEFAULT_SETTINGS, theme: 'dark' } });
    expect(mergeRoots(custom, other).settings).toEqual(mergeRoots(other, custom).settings);
    const stamped = (r: SrsRoot) => ({ ...r, settingsUpdatedAt: 7 });
    expect(mergeRoots(stamped(custom), stamped(other)).settings).toEqual(
      mergeRoots(stamped(other), stamped(custom)).settings,
    );
  });

  it('missionLog, inputLog, activeDeck: local kept, never taken from remote', () => {
    const local = root({ missionLog: { d: true }, inputLog: [], activeDeck: 'mine' });
    const remote = root({
      missionLog: { other: true },
      inputLog: [{ id: 'r', at: 1, source: 'tv', note: '' }],
      activeDeck: 'theirs',
    });
    const m = mergeRoots(local, remote);
    expect(m.missionLog).toEqual({ d: true });
    expect(m.inputLog).toEqual([]);
    expect(m.activeDeck).toBe('mine');
  });

  it('the upload projection never carries the device-only fields', () => {
    const p = toSynced(root({ missionLog: { d: true }, inputLog: [], activeDeck: 'x' }));
    expect(Object.keys(p)).not.toContain('missionLog');
    expect(Object.keys(p)).not.toContain('inputLog');
    expect(Object.keys(p)).not.toContain('activeDeck');
  });
});

// Varied fixtures for the algebraic properties.
const fixtures: SrsRoot[] = [
  root(),
  root({
    srs: { 'a::produce': rec(), 'b::listen': rec({ last_review: null, reps: 0, state: 0 }) },
    lessonsCompleted: { l1: 10 },
    onboarded: true,
    firstRunAt: 5,
    streak: { lastReviewIso: '2026-06-20', current: 3 },
    newLog: { day: '2026-06-20', count: 4 },
    settings: { ...DEFAULT_SETTINGS, newPerDay: 3 },
    settingsUpdatedAt: 100,
  }),
  root({
    srs: {
      'a::produce': rec({ reps: 5, suspended: true, leech: true }),
      'c::cloze': rec({ last_review: '2026-07-01T00:00:00.000Z' }),
    },
    lessonsCompleted: { l1: 4, l2: 8 },
    firstRunAt: 9,
    streak: { lastReviewIso: '2026-06-20', current: 7 },
    newLog: { day: '2026-06-20', count: 1 },
    settings: { ...DEFAULT_SETTINGS, theme: 'dark' },
  }),
  root({
    srs: { 'a::produce': rec({ reps: 5 }), 'b::listen': rec({ stability: 9 }) },
    streak: { lastReviewIso: '2026-06-25', current: 1 },
    settings: { ...DEFAULT_SETTINGS, directions: ['produce', 'listen'] },
    missionLog: { '2026-06-25': true },
    activeDeck: 'x',
  }),
  root({
    srs: { 'a::produce': rec({ reps: 5, suspended: true }) },
    settings: { ...DEFAULT_SETTINGS, theme: 'light' },
    settingsUpdatedAt: 100,
  }),
];

describe('mergeSynced: properties over varied fixtures', () => {
  it('merge(a, a) = a', () => {
    for (const a of fixtures) expect(syncedEqual(mergeSynced(a, a), a)).toBe(true);
  });

  it('merge(merge(a, b), b) = merge(a, b)', () => {
    for (const a of fixtures)
      for (const b of fixtures) {
        const ab = mergeSynced(a, b);
        expect(deepEqual(mergeSynced(ab, b), ab)).toBe(true);
      }
  });

  it('symmetric: merge(a, b) = merge(b, a), ties included', () => {
    for (const a of fixtures)
      for (const b of fixtures) expect(deepEqual(mergeSynced(a, b), mergeSynced(b, a))).toBe(true);
  });

  it('mergeRoots keeps the synced part symmetric too', () => {
    for (const a of fixtures)
      for (const b of fixtures) expect(syncedEqual(mergeRoots(a, b), mergeRoots(b, a))).toBe(true);
  });
});

describe('structural equality', () => {
  it('ignores key order (jsonb reorders) and undefined-valued keys', () => {
    const a = fixtures[1]!;
    const reordered = JSON.parse(
      JSON.stringify(Object.fromEntries(Object.entries(toSynced(a)).reverse())),
    );
    expect(syncedEqual(a, reordered)).toBe(true);
    expect(deepEqual({ x: 1, y: undefined }, { x: 1 })).toBe(true);
    expect(deepEqual({ x: [1, 2] }, { x: [2, 1] })).toBe(false);
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
  });

  it('detects a real difference', () => {
    expect(syncedEqual(fixtures[1], fixtures[2])).toBe(false);
    expect(syncedEqual(root({ missionLog: { a: true } }), root())).toBe(true); // not synced
  });
});

describe('malformed remote input never crashes', () => {
  const bad: unknown[] = [
    null,
    undefined,
    42,
    'str',
    [],
    { srs: 'nope' },
    { srs: [1, 2] },
    { srs: { x: null, y: 'z', z: { due: 1 }, w: { ...rec(), state: 9 } } },
    { lessonsCompleted: { a: 'x', b: null }, streak: 'hot', newLog: { day: 3 } },
    { settings: 'dark', settingsUpdatedAt: 'later', firstRunAt: '1' },
    { settings: { newPerDay: 'many', directions: [1, 2], theme: 7 } },
  ];

  it('treats unusable parts as empty / default', () => {
    for (const b of bad) {
      const m = mergeRoots(fixtures[1]!, b);
      expect(syncedEqual(m, fixtures[1])).toBe(true);
    }
  });

  it('keeps the usable parts of a partly broken blob', () => {
    const remote = { srs: { good: rec({ reps: 8 }), broken: { due: 5 } }, lessonsCompleted: { l: 3, bad: 'x' } };
    const m = mergeRoots(root(), remote);
    expect(Object.keys(m.srs)).toEqual(['good']);
    expect(m.lessonsCompleted).toEqual({ l: 3 });
  });

  it('fills settings missing from an older remote with defaults', () => {
    const m = mergeRoots(root(), { settings: { newPerDay: 4 }, settingsUpdatedAt: 9 });
    expect(m.settings).toEqual({ ...DEFAULT_SETTINGS, newPerDay: 4 });
  });
});

describe('mergeRoots never deletes local data it does not understand', () => {
  it('keeps unknown root keys and rejected local records; the upload has neither', () => {
    const local = {
      ...root({ srs: { good: rec(), weird: { due: 5, custom: true } as unknown as SrsRecord } }),
      futureFeature: { x: 1 },
    } as SrsRoot;
    const m = mergeRoots(local, root({ srs: { other: rec({ reps: 3 }) }, onboarded: true }));
    expect((m as unknown as Record<string, unknown>)['futureFeature']).toEqual({ x: 1 });
    expect(m.srs['weird']).toEqual({ due: 5, custom: true });
    expect(m.srs['other']?.reps).toBe(3);
    expect(m.onboarded).toBe(true);
    const up = toSynced(m);
    expect(Object.keys(up.srs).sort()).toEqual(['good', 'other']);
    expect(up).not.toHaveProperty('futureFeature');
  });

  it('a valid remote record replaces a rejected local one under the same key', () => {
    const local = root({ srs: { k: { due: 5 } as unknown as SrsRecord } });
    expect(mergeRoots(local, root({ srs: { k: rec() } })).srs['k']).toEqual(rec());
  });
});

describe('flip direction records (Vänd)', () => {
  it('a ::flip record is accepted, merged by the usual rule and uploaded', () => {
    const older = rec({ last_review: '2026-06-01T00:00:00.000Z' });
    const newer = rec({ last_review: '2026-06-03T00:00:00.000Z', reps: 3 });
    const local = root({ srs: { 'v1::flip': older, 'v1::produce': rec() } });
    const remote = root({ srs: { 'v1::flip': newer, 'v2::flip': rec({ reps: 5 }) } });
    const m = mergeRoots(local, remote);
    expect(m.srs['v1::flip']).toEqual(newer);
    expect(m.srs['v2::flip']?.reps).toBe(5);
    expect(m.srs['v1::produce']).toEqual(rec());
    expect(Object.keys(toSynced(m).srs).sort()).toEqual(['v1::flip', 'v1::produce', 'v2::flip']);
    expect(mergeSynced(remote, local)).toEqual(mergeSynced(local, remote));
  });

  it('a remote with only ::flip records survives a merge into an empty local copy', () => {
    const remote = root({ srs: { 'v9::flip': rec() } });
    expect(mergeRoots(emptySrsRoot(), remote).srs).toEqual({ 'v9::flip': rec() });
  });

  it('flip as the default study mode syncs like any other', () => {
    const remote = { ...root(), settings: { ...DEFAULT_SETTINGS, directions: ['flip'] }, settingsUpdatedAt: 5 };
    expect(mergeRoots(root(), remote).settings.directions).toEqual(['flip']);
  });
});

describe('schema guard', () => {
  it('current or unversioned data is accepted', () => {
    expect(prepareRemote({ schemaVersion: SRS_SCHEMA_VERSION, onboarded: true })).toMatchObject({
      kind: 'ok',
      root: { onboarded: true },
    });
    expect(prepareRemote('garbage').kind).toBe('ok');
  });

  it('a NEWER schemaVersion is flagged, not merged', () => {
    const newer = { schemaVersion: SRS_SCHEMA_VERSION + 1 };
    expect(prepareRemote(newer)).toEqual({ kind: 'newer', version: SRS_SCHEMA_VERSION + 1 });
    expect(isNewerSchema(newer)).toBe(true);
    expect(isNewerSchema({ schemaVersion: SRS_SCHEMA_VERSION })).toBe(false);
    expect(isNewerSchema(null)).toBe(false);
  });

  it('an older one runs through the migration ladder, or is reported unmigratable', () => {
    expect(prepareRemote({ schemaVersion: 0 })).toEqual({ kind: 'unmigratable', version: 0 });
    MIGRATIONS[0] = (old) => ({ ...(old as object), lessonsCompleted: { migrated: 1 } });
    try {
      const r = prepareRemote({ schemaVersion: 0 });
      expect(r.kind).toBe('ok');
      if (r.kind === 'ok') expect(r.root.lessonsCompleted).toEqual({ migrated: 1 });
    } finally {
      delete MIGRATIONS[0];
    }
  });
});
