// Pure merge of two copies of the SRS root for cloud sync (ADR-004).
// No DOM, no I/O. Every rule is deterministic AND symmetric, ties included:
// if merge(a, b) and merge(b, a) differed, two devices would each keep their
// own value and push it back and forth forever.
import {
  DEFAULT_SETTINGS,
  SRS_SCHEMA_VERSION,
  migrateSrsBlob,
  type Settings,
  type SrsRecord,
  type SrsRoot,
} from './storage.ts';

/** The part of the root that is uploaded. `missionLog`, `inputLog` and
 *  `activeDeck` stay on the device (not in v1). */
export interface SyncedRoot {
  schemaVersion: number;
  srs: Record<string, SrsRecord>;
  lessonsCompleted: Record<string, number>;
  onboarded: boolean;
  firstRunAt: number | null;
  streak: { lastReviewIso: string; current: number } | null;
  newLog?: { day: string; count: number };
  settings: Settings;
  settingsUpdatedAt?: number;
}

// ---- helpers ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** JSON with sorted keys — a stable total order for last-resort tie-breaks. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x === undefined ? null : x)).join(',')}]`;
  if (isObj(v)) {
    const keys = Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Structural equality; key order is irrelevant (jsonb reorders keys) and a
 *  key holding `undefined` counts as absent, as in JSON. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  if (!isObj(a) || !isObj(b)) return false;
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

/** -1 / 0 / 1 by canonical form: the final, total tie-break. */
const canonicalCmp = (a: unknown, b: unknown): number => {
  const ca = canonicalJson(a);
  const cb = canonicalJson(b);
  return ca < cb ? -1 : ca > cb ? 1 : 0;
};

// ---- normalisation (remote arrives as `unknown`) ----

function normRecord(v: unknown): SrsRecord | null {
  if (!isObj(v)) return null;
  const numKeys = ['stability', 'difficulty', 'elapsed_days', 'scheduled_days', 'learning_steps', 'reps', 'lapses'];
  if (typeof v['due'] !== 'string') return null;
  if (!numKeys.every((k) => isNum(v[k]))) return null;
  if (![0, 1, 2, 3].includes(v['state'] as number)) return null;
  if (v['last_review'] !== null && typeof v['last_review'] !== 'string') return null;
  // Valid: keep the record as-is (unknown future keys pass through).
  return structuredClone(v) as unknown as SrsRecord;
}

function normSettings(v: unknown): Settings {
  const out = structuredClone(DEFAULT_SETTINGS) as unknown as Obj;
  if (isObj(v)) {
    const defaults = DEFAULT_SETTINGS as unknown as Obj;
    for (const [k, val] of Object.entries(v)) {
      const d = defaults[k];
      if (val === undefined) continue;
      if (d === undefined) out[k] = structuredClone(val); // newer build's key: keep
      else if (Array.isArray(d)) {
        if (Array.isArray(val) && val.every((x) => typeof x === 'string')) out[k] = [...val];
      } else if (typeof d === 'number') {
        if (isNum(val)) out[k] = val;
      } else if (typeof val === typeof d) out[k] = val;
    }
  }
  return out as unknown as Settings;
}

/** Project any value onto the synced shape. Never throws: whatever is not
 *  usable (wrong type, malformed record) is treated as empty / default.
 *  Does NOT check `schemaVersion` — run `prepareRemote` on cloud data first. */
export function toSynced(v: unknown): SyncedRoot {
  const o = isObj(v) ? v : {};
  const srs: Record<string, SrsRecord> = {};
  if (isObj(o['srs'])) {
    for (const [k, r] of Object.entries(o['srs'])) {
      const rec = normRecord(r);
      if (rec) srs[k] = rec;
    }
  }
  const lessonsCompleted: Record<string, number> = {};
  if (isObj(o['lessonsCompleted'])) {
    for (const [k, t] of Object.entries(o['lessonsCompleted'])) if (isNum(t)) lessonsCompleted[k] = t;
  }
  const st = o['streak'];
  const streak =
    isObj(st) && typeof st['lastReviewIso'] === 'string' && isNum(st['current'])
      ? { lastReviewIso: st['lastReviewIso'], current: st['current'] }
      : null;
  const out: SyncedRoot = {
    schemaVersion: SRS_SCHEMA_VERSION,
    srs,
    lessonsCompleted,
    onboarded: o['onboarded'] === true,
    firstRunAt: isNum(o['firstRunAt']) ? o['firstRunAt'] : null,
    streak,
    settings: normSettings(o['settings']),
  };
  const nl = o['newLog'];
  if (isObj(nl) && typeof nl['day'] === 'string' && isNum(nl['count'])) {
    out.newLog = { day: nl['day'], count: nl['count'] };
  }
  if (isNum(o['settingsUpdatedAt'])) out.settingsUpdatedAt = o['settingsUpdatedAt'];
  return out;
}

// ---- schema guard ----

export type RemoteCheck =
  | { kind: 'ok'; root: SyncedRoot }
  | { kind: 'newer'; version: number }
  | { kind: 'unmigratable'; version: number };

/** Gate cloud data before merging. A NEWER schema than this build is never
 *  merged or overwritten (sync stops, the page asks for a reload). An older
 *  one goes through the storage migration ladder. Data that is not even an
 *  object, or has no numeric `schemaVersion`, is normalised as current —
 *  this build always stamps the version, so such a row is damage, not age. */
export function prepareRemote(data: unknown): RemoteCheck {
  if (!isObj(data) || !isNum(data['schemaVersion'])) return { kind: 'ok', root: toSynced(data) };
  const version = data['schemaVersion'];
  if (version > SRS_SCHEMA_VERSION) return { kind: 'newer', version };
  if (version < SRS_SCHEMA_VERSION) {
    const migrated = migrateSrsBlob(data);
    if (migrated === null) return { kind: 'unmigratable', version };
    return { kind: 'ok', root: toSynced(migrated) };
  }
  return { kind: 'ok', root: toSynced(data) };
}

/** True when `data` is a root from a newer build than this one. */
export function isNewerSchema(data: unknown): boolean {
  return isObj(data) && isNum(data['schemaVersion']) && data['schemaVersion'] > SRS_SCHEMA_VERSION;
}

// ---- per-field rules (each returns the winner; symmetric by construction) ----

const reviewMs = (r: SrsRecord): number => {
  const t = r.last_review === null ? NaN : Date.parse(r.last_review);
  return Number.isFinite(t) ? t : -Infinity; // null / unparseable = oldest
};

/** >0 when `a` should win. Later review; then more reps; then the copy
 *  WITHOUT `suspended` (resumeAllSuspended is the only non-review edit);
 *  then canonical order. */
function cmpRecord(a: SrsRecord, b: SrsRecord): number {
  const ta = reviewMs(a);
  const tb = reviewMs(b);
  if (ta !== tb) return ta > tb ? 1 : -1;
  if (a.reps !== b.reps) return a.reps > b.reps ? 1 : -1;
  const sa = a.suspended === true;
  const sb = b.suspended === true;
  if (sa !== sb) return sa ? -1 : 1;
  return canonicalCmp(a, b);
}

function pickStreak(a: SyncedRoot['streak'], b: SyncedRoot['streak']): SyncedRoot['streak'] {
  if (!a || !b) return a ?? b;
  // YYYY-MM-DD compares correctly as a string.
  if (a.lastReviewIso !== b.lastReviewIso) return a.lastReviewIso > b.lastReviewIso ? a : b;
  if (a.current !== b.current) return a.current > b.current ? a : b;
  return a; // identical
}

function pickNewLog(a: SyncedRoot['newLog'], b: SyncedRoot['newLog']): SyncedRoot['newLog'] {
  if (!a || !b) return a ?? b;
  if (a.day !== b.day) return a.day > b.day ? a : b;
  return a.count >= b.count ? a : b; // equal count & day = identical
}

function pickSettings(a: SyncedRoot, b: SyncedRoot): Settings {
  const ta = a.settingsUpdatedAt ?? 0;
  const tb = b.settingsUpdatedAt ?? 0;
  if (ta !== tb) return ta > tb ? a.settings : b.settings;
  // Tie (typically both predate the stamp): a customised object beats the
  // defaults; two different customised ones fall back to canonical order.
  const da = !deepEqual(a.settings, DEFAULT_SETTINGS);
  const db = !deepEqual(b.settings, DEFAULT_SETTINGS);
  if (da !== db) return da ? a.settings : b.settings;
  return canonicalCmp(a.settings, b.settings) >= 0 ? a.settings : b.settings;
}

const minNullable = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.min(a, b);

/** Merge two synced projections (inputs are normalised first). */
export function mergeSynced(aIn: unknown, bIn: unknown): SyncedRoot {
  const a = toSynced(aIn);
  const b = toSynced(bIn);

  const srs: Record<string, SrsRecord> = {};
  for (const k of new Set([...Object.keys(a.srs), ...Object.keys(b.srs)])) {
    const ra = a.srs[k];
    const rb = b.srs[k];
    const win = !ra ? rb : !rb ? ra : cmpRecord(ra, rb) >= 0 ? ra : rb;
    if (win) srs[k] = win;
  }

  const lessonsCompleted: Record<string, number> = { ...a.lessonsCompleted };
  for (const [k, t] of Object.entries(b.lessonsCompleted)) {
    const cur = lessonsCompleted[k];
    lessonsCompleted[k] = cur === undefined ? t : Math.min(cur, t);
  }

  const out: SyncedRoot = {
    schemaVersion: SRS_SCHEMA_VERSION,
    srs,
    lessonsCompleted,
    onboarded: a.onboarded || b.onboarded,
    firstRunAt: minNullable(a.firstRunAt, b.firstRunAt),
    streak: pickStreak(a.streak, b.streak),
    settings: pickSettings(a, b),
  };
  const newLog = pickNewLog(a.newLog, b.newLog);
  if (newLog) out.newLog = newLog;
  if (a.settingsUpdatedAt !== undefined || b.settingsUpdatedAt !== undefined) {
    out.settingsUpdatedAt = Math.max(a.settingsUpdatedAt ?? 0, b.settingsUpdatedAt ?? 0);
  }
  return structuredClone(out);
}

/** Full root for local use: a clone of `local` with the merged synced
 *  fields laid over it. Sync never deletes local data it doesn't understand:
 *  unknown root keys (and the device-only `missionLog`, `inputLog`,
 *  `activeDeck`) stay, and local SRS records the normaliser rejects are kept
 *  as they are. None of that is uploaded — the upload is `toSynced(merged)`. */
export function mergeRoots(local: SrsRoot, remote: unknown): SrsRoot {
  const merged = mergeSynced(local, remote);
  const root = structuredClone(local) as unknown as Obj;
  const srs: Obj = {};
  const localSrs: unknown = root['srs'];
  if (isObj(localSrs)) {
    for (const [k, r] of Object.entries(localSrs)) if (!normRecord(r)) srs[k] = r;
  }
  Object.assign(srs, merged.srs); // a valid merged record beats a rejected one
  Object.assign(root, merged, { srs });
  return root as unknown as SrsRoot;
}

/** Combine a synced projection with `local`'s device-only fields. */
export function withLocalFields(synced: SyncedRoot, local: SrsRoot): SrsRoot {
  const root: SrsRoot = { ...structuredClone(synced), activeDeck: local.activeDeck ?? null };
  if (local.missionLog !== undefined) root.missionLog = structuredClone(local.missionLog);
  if (local.inputLog !== undefined) root.inputLog = structuredClone(local.inputLog);
  return root;
}

/** Structural equality of two copies' synced parts. */
export function syncedEqual(a: unknown, b: unknown): boolean {
  return deepEqual(toSynced(a), toSynced(b));
}
