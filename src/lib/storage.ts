// Versioned, quota-safe localStorage layer.
// Two SEPARATE keys so re-importing deck CONTENT never rewrites SRS state, and
// grading never rewrites the (large) imported-deck blob:
//   dansk4svensk:srs:v1   -> scheduling state, settings, progress  (small, hot)
//   dansk4svensk:decks:v1 -> imported card content                 (large, cold)
// Backend is injectable => headless unit tests + SSR-safe (no top-level access).
import { newCard, review, Rating, type ReviewGrade, type FsrsCard } from './srs.ts';
import type { Card } from './vocab.ts';
import { localDayIso, daysBetween } from './day.ts';

// 'speak' (shadowing) is self-graded: the learner says the word aloud, hears the
// native clip, and rates their own pronunciation — no typed answer to check.
// 'cloze' tests a word inside its example sentence (fill in the blank); like
// produce it is matchAnswer-graded. 'listen-sentence' plays the example sentence
// audio (text hidden) and is self-graded for comprehension — connected-speech
// listening, the core gap for a Swede.
export type Direction =
  | 'produce'
  | 'listen'
  | 'recognize'
  | 'speak'
  | 'cloze'
  | 'listen-sentence';

/** Runtime list (the union has no runtime form) — radio order + URL validation. */
export const DIRECTIONS: Direction[] = [
  'produce',
  'recognize',
  'listen',
  'listen-sentence',
  'speak',
  'cloze',
];

/** ts-fsrs Card persisted verbatim (Dates as ISO) + our app-level flags. */
export interface SrsRecord {
  due: string;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  learning_steps: number;
  reps: number;
  lapses: number;
  state: 0 | 1 | 2 | 3;
  last_review: string | null;
  suspended?: boolean;
  leech?: boolean;
}

export interface Settings {
  /** Daily new-card budget. -1 = unlimited (∞ in the settings stepper). */
  newPerDay: number;
  /** Per-session due-backlog cap. -1 = unlimited (∞). */
  reviewPerDay: number;
  requestRetention: number;
  directions: Direction[];
  leechThreshold: number;
  ttsEnabled: boolean;
  /** Auto-play the card's recorded audio when the answer is revealed (reading/
   *  writing modes — listen/speak already voice the card). */
  autoSpeech: boolean;
  /** With autoSpeech on, also play the example sentence after the word. */
  speakSentence: boolean;
  theme: 'light' | 'dark' | 'system';
  /** Last picked reviewer study group ('' = never picked — the reviewer applies
   *  its own default). Additive: old blobs get '' via the getSettings merge. */
  selectedGroupId: string;
}

/** A logged piece of real Danish input (TV, podcast, conversation…) plus any
 *  new words the learner noticed — the bridge between the app and immersion. */
export interface InputEntry {
  id: string;
  at: number;
  source: string;
  note: string;
}

export interface SrsRoot {
  schemaVersion: number;
  srs: Record<string, SrsRecord>;
  lessonsCompleted: Record<string, number>;
  activeDeck: string | null;
  onboarded: boolean;
  firstRunAt: number | null;
  streak: { lastReviewIso: string; current: number } | null;
  settings: Settings;
  /** ms epoch of the last setSettings — the cloud-sync merge keeps the newer
   *  settings object. Additive (no schema bump); missing reads as 0. */
  settingsUpdatedAt?: number;
  // Phase 6 — added without a schema bump (predates the MIGRATIONS ladder,
  // which has since made bumps non-destructive); read defensively (?? / ??=)
  // since older saved blobs won't have them.
  missionLog?: Record<string, boolean>; // YYYY-MM-DD -> done
  inputLog?: InputEntry[];
  // Per-day new-card introductions (shared across directions) for a true daily
  // budget — prevents review-debt blowup. Defensive-optional like the above.
  newLog?: { day: string; count: number };
}

interface DecksRoot {
  schemaVersion: number;
  importedDecks: Record<string, Card[]>;
}

export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WriteResult {
  ok: boolean;
  quotaExceeded?: boolean;
}

const SRS_KEY = 'dansk4svensk:srs:v1';
const DECKS_KEY = 'dansk4svensk:decks:v1';
const SCHEMA_VERSION = 1;

/** The SRS key (cross-tab `storage` events) and the schema this build writes. */
export const SRS_STORAGE_KEY = SRS_KEY;
export const SRS_SCHEMA_VERSION = SCHEMA_VERSION;
/** Changes on every normal SRS save; cloud sync clears it only if it still
 *  holds the token seen when the upload was built (a grade made mid-push
 *  keeps the store dirty). */
export const SRS_DIRTY_KEY = 'dansk4svensk:srs:dirty';

// ---- module-level coordination between Store instances (one per island) ----

// Bumped on every SRS save: an instance whose cached root is from an older
// generation re-reads, so a stale island can't overwrite a newer blob.
let srsGeneration = 0;
/** Invalidate every Store's cached root (e.g. another tab wrote the key). */
export function bumpSrsGeneration(): void {
  srsGeneration++;
}

const writeListeners = new Set<() => void>();
/** Called after every successful normal SRS save (not after sync's own
 *  writes, or sync would trigger itself). Returns an unsubscribe. */
export function onSrsWrite(cb: () => void): () => void {
  writeListeners.add(cb);
  return () => {
    writeListeners.delete(cb);
  };
}

let tokenSeq = 0;
// Time + counter + random: unique per save even within one millisecond and
// across tabs.
const newDirtyToken = (): string =>
  `${Date.now().toString(36)}.${(++tokenSeq).toString(36)}.${Math.random().toString(36).slice(2, 8)}`;

/** Stepwise schema migrations: MIGRATIONS[n] upgrades a version-n blob to n+1.
 *  When SCHEMA_VERSION bumps, register a rung here instead of letting old blobs
 *  reset — months of review history live in them. v1 is the first schema, so
 *  the ladder is empty today. Exported so tests can exercise the machinery. */
export const MIGRATIONS: Record<number, (old: unknown) => unknown> = {};

export const DEFAULT_SETTINGS: Settings = {
  newPerDay: 10,
  reviewPerDay: 200,
  requestRetention: 0.9,
  // Default study mode a fresh learner opens in. A Swede gains most from
  // recognition/listening first, not blind production — the settings dashboard
  // surfaces this as the default STANDARDLÄGE chip (Känn igen). Existing users'
  // saved preference is untouched; this only seeds brand-new installs.
  directions: ['recognize'],
  leechThreshold: 8,
  ttsEnabled: true,
  autoSpeech: true,
  speakSentence: false,
  theme: 'system',
  selectedGroupId: '',
};

function defaultSrsRoot(): SrsRoot {
  return {
    schemaVersion: SCHEMA_VERSION,
    srs: {},
    lessonsCompleted: {},
    activeDeck: null,
    onboarded: false,
    firstRunAt: null,
    streak: null,
    settings: { ...DEFAULT_SETTINGS },
    missionLog: {},
    inputLog: [],
  };
}

function defaultDecksRoot(): DecksRoot {
  return { schemaVersion: SCHEMA_VERSION, importedDecks: {} };
}

const toIso = (d: Date | string): string =>
  d instanceof Date ? d.toISOString() : new Date(d).toISOString();

function toFsrs(r: SrsRecord): FsrsCard {
  return {
    due: new Date(r.due),
    stability: r.stability,
    difficulty: r.difficulty,
    elapsed_days: r.elapsed_days,
    scheduled_days: r.scheduled_days,
    learning_steps: r.learning_steps,
    reps: r.reps,
    lapses: r.lapses,
    state: r.state,
    last_review: r.last_review ? new Date(r.last_review) : undefined,
  } as FsrsCard;
}

function fromFsrs(c: FsrsCard, prev?: SrsRecord): SrsRecord {
  const rec: SrsRecord = {
    due: toIso(c.due),
    stability: c.stability,
    difficulty: c.difficulty,
    elapsed_days: c.elapsed_days,
    scheduled_days: c.scheduled_days,
    learning_steps: c.learning_steps,
    reps: c.reps,
    lapses: c.lapses,
    state: c.state as 0 | 1 | 2 | 3,
    last_review: c.last_review ? toIso(c.last_review) : null,
  };
  // Preserve app-level flags; only set when true (exactOptionalPropertyTypes-safe).
  if (prev?.suspended) rec.suspended = true;
  if (prev?.leech) rec.leech = true;
  return rec;
}

/** In-memory KV — the default headless/SSR fallback and the test backend. */
export function memoryKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => (m.has(k) ? (m.get(k) as string) : null),
    setItem: (k, v) => {
      m.set(k, v);
    },
    removeItem: (k) => {
      m.delete(k);
    },
  };
}

function browserKV(): KV {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* SecurityError in some privacy modes */
  }
  return memoryKV();
}

export class Store {
  private kv: KV;
  private srsRoot?: SrsRoot;
  private srsGen = -1;

  constructor(kv: KV = browserKV()) {
    this.kv = kv;
  }

  // ---- low-level, never throws to the UI ----
  private read<T extends { schemaVersion?: number }>(key: string, fallback: () => T): T {
    let raw: string | null = null;
    try {
      raw = this.kv.getItem(key);
    } catch {
      return fallback();
    }
    if (!raw) return fallback();
    try {
      const parsed = JSON.parse(raw) as T & { schemaVersion?: number };
      const migrated = migrate(parsed);
      if (migrated !== null) return migrated;
    } catch {
      /* corrupt JSON -> stash + fresh default below, never crash */
    }
    // Unusable blob (corrupt JSON, or a version the ladder can't upgrade):
    // stash the raw payload before resetting so data is always recoverable.
    this.stashPreReset(key, raw);
    return fallback();
  }

  /** Best-effort copy of the blob being abandoned to `key:pre-reset`, so a
   *  fallback reset never silently destroys the only copy of review history.
   *  With no `raw` given, stashes whatever is currently stored at `key`. */
  private stashPreReset(key: string, raw?: string | null): void {
    try {
      const blob = raw ?? this.kv.getItem(key);
      if (blob) this.kv.setItem(`${key}:pre-reset`, blob);
    } catch {
      /* stashing must never block the reset path */
    }
  }

  private write(key: string, value: unknown): WriteResult {
    try {
      this.kv.setItem(key, JSON.stringify(value));
      return { ok: true };
    } catch (e) {
      const quota =
        e instanceof Error &&
        (e.name === 'QuotaExceededError' || e.name === 'SecurityError');
      return { ok: false, quotaExceeded: quota };
    }
  }

  // ---- SRS root (cached in memory; write-through on change) ----
  private loadSrs(): SrsRoot {
    if (!this.srsRoot || this.srsGen !== srsGeneration) {
      this.srsRoot = this.read<SrsRoot>(SRS_KEY, defaultSrsRoot);
      this.srsGen = srsGeneration;
    }
    return this.srsRoot;
  }
  /** Persist the cached root; on success bump the generation (this instance
   *  stays current, so it doesn't needlessly re-read itself). */
  private persistSrs(): WriteResult {
    const r = this.write(SRS_KEY, this.loadSrs());
    if (r.ok) this.srsGen = ++srsGeneration;
    return r;
  }
  /** A normal (user-driven) save: persist, mark dirty, notify listeners. */
  private saveSrs(): WriteResult {
    const r = this.persistSrs();
    if (!r.ok) return r;
    try {
      this.kv.setItem(SRS_DIRTY_KEY, newDirtyToken());
    } catch {
      /* a lost dirty mark only delays sync to the next page load */
    }
    for (const cb of [...writeListeners]) {
      try {
        cb();
      } catch {
        /* a listener must never break the save */
      }
    }
    return r;
  }

  /** Replace the cached root, marked current so the next load keeps it
   *  instead of re-reading the old stored blob. */
  private adoptRoot(root: SrsRoot): void {
    this.srsRoot = root;
    this.srsGen = srsGeneration;
  }

  // ---- entry points for cloud sync (src/lib/sync.ts) ----

  /** Fresh copy of the stored root (bypasses a possibly stale cache). */
  syncSnapshot(): SrsRoot {
    this.srsGen = -1; // force a re-read on this load
    return structuredClone(this.loadSrs());
  }
  /** Write a merged root WITHOUT marking dirty or notifying onSrsWrite —
   *  the data came from sync, so re-syncing it would loop. */
  syncApply(root: SrsRoot): WriteResult {
    this.adoptRoot(structuredClone(root));
    return this.persistSrs();
  }
  /** Account switch: stash the current blob to `:pre-reset`, then write
   *  `root` in its place (same no-dirty/no-notify rules as syncApply). */
  syncReplace(root: SrsRoot): WriteResult {
    this.stashPreReset(SRS_KEY);
    return this.syncApply(root);
  }
  /** Current dirty token, or null when nothing changed since the last sync. */
  dirtyToken(): string | null {
    try {
      return this.kv.getItem(SRS_DIRTY_KEY);
    } catch {
      return null;
    }
  }
  /** Clear the dirty mark only if it still equals `token`. Returns whether
   *  it was cleared. */
  clearDirtyToken(token: string): boolean {
    try {
      if (this.kv.getItem(SRS_DIRTY_KEY) !== token) return false;
      this.kv.removeItem(SRS_DIRTY_KEY);
      return true;
    } catch {
      return false;
    }
  }

  getSettings(): Settings {
    // Merge over defaults (fills MISSING keys) and then coerce any non-finite
    // numeric field back to its default — spread is null-blind, so a value an
    // earlier bug poisoned to null (NaN serializes to null) would otherwise
    // survive and empty sessions via slice(0, null).
    const s = { ...DEFAULT_SETTINGS, ...this.loadSrs().settings };
    const numKeys = ['newPerDay', 'reviewPerDay', 'requestRetention', 'leechThreshold'] as const;
    for (const k of numKeys) if (!Number.isFinite(s[k])) s[k] = DEFAULT_SETTINGS[k];
    return s;
  }
  setSettings(patch: Partial<Settings>, now: number = Date.now()): WriteResult {
    const root = this.loadSrs();
    root.settings = { ...root.settings, ...patch };
    root.settingsUpdatedAt = now;
    return this.saveSrs();
  }

  recordKey(vocabId: string, direction: Direction): string {
    return `${vocabId}::${direction}`;
  }
  getRecord(vocabId: string, direction: Direction): SrsRecord | null {
    return this.loadSrs().srs[this.recordKey(vocabId, direction)] ?? null;
  }

  /** Grade a card: load-or-create FSRS state, schedule, leech-check, persist
   *  ONLY the changed record (write-through of the small SRS root). */
  grade(
    vocabId: string,
    direction: Direction,
    grade: ReviewGrade,
    now: Date = new Date(),
  ): { record: SrsRecord; result: WriteResult } {
    const root = this.loadSrs();
    const key = this.recordKey(vocabId, direction);
    const prev = root.srs[key];
    const isNew = !prev; // first time this (card, direction) is studied
    const card = prev ? toFsrs(prev) : newCard(now);
    const next = review(card, grade, now, root.settings.requestRetention);
    const rec = fromFsrs(next, prev);
    // A suspended (leeched) card the learner now recalls well — Good or Easy,
    // e.g. in free practice — resumes scheduled review. `leech` stays for
    // history; only the suspension is lifted.
    if (prev?.suspended && (grade === Rating.Good || grade === Rating.Easy)) {
      delete rec.suspended;
    }
    if (grade === Rating.Again && rec.lapses >= root.settings.leechThreshold) {
      rec.leech = true;
      rec.suspended = true;
    }
    root.srs[key] = rec;
    if (isNew) this.bumpNewCount(root, now);
    this.bumpStreak(root, now);
    return { record: rec, result: this.saveSrs() };
  }

  /** Count a new-card introduction toward today's shared budget. */
  private bumpNewCount(root: SrsRoot, now: Date): void {
    const today = localDayIso(now);
    if (!root.newLog || root.newLog.day !== today) root.newLog = { day: today, count: 1 };
    else root.newLog.count += 1;
  }

  /** New cards already introduced today (across all directions). */
  newCardsToday(now: Date = new Date()): number {
    const log = this.loadSrs().newLog;
    return log && log.day === localDayIso(now) ? log.count : 0;
  }

  /** Advance the day-streak. Idempotent within a calendar day; consecutive days
   *  increment, a gap of 2+ days resets to 1. Stores a date-only ISO string so
   *  comparison is timezone-stable within a session. Mutates root (no save). */
  private bumpStreak(root: SrsRoot, now: Date): void {
    const today = localDayIso(now);
    const prev = root.streak;
    if (!prev) {
      root.streak = { lastReviewIso: today, current: 1 };
      return;
    }
    const last = prev.lastReviewIso.slice(0, 10);
    if (last === today) return; // already counted today
    const diff = daysBetween(last, today);
    root.streak = { lastReviewIso: today, current: diff === 1 ? prev.current + 1 : 1 };
  }

  /** Current consecutive-day study streak (0 if never studied or broken). */
  getStreak(now: Date = new Date()): number {
    const s = this.loadSrs().streak;
    if (!s) return 0;
    // A streak not continued today or yesterday (local) is already broken.
    return daysBetween(s.lastReviewIso.slice(0, 10), localDayIso(now)) <= 1 ? s.current : 0;
  }

  /** Distinct vocab cards the learner has started (any direction/state). */
  startedCount(): number {
    const srs = this.loadSrs().srs;
    const ids = new Set<string>();
    for (const k of Object.keys(srs)) ids.add(k.split('::')[0] as string);
    return ids.size;
  }

  /** Distinct vocab cards with at least one suspended (leeched) record —
   *  drives the "Pausade ord: N" line in settings. */
  suspendedCount(): number {
    const srs = this.loadSrs().srs;
    const ids = new Set<string>();
    for (const k of Object.keys(srs)) {
      if (srs[k]?.suspended) ids.add(k.split('::')[0] as string);
    }
    return ids.size;
  }

  /** Lift every suspension (all cards re-enter scheduled review). The `leech`
   *  flags are kept as history. */
  resumeAllSuspended(): WriteResult {
    const root = this.loadSrs();
    for (const k of Object.keys(root.srs)) {
      const r = root.srs[k];
      if (r?.suspended) delete r.suspended;
    }
    return this.saveSrs();
  }

  /** Count of records due now (+ new cards are handled by the reviewer queue). */
  dueCount(now: Date = new Date()): number {
    const srs = this.loadSrs().srs;
    let n = 0;
    for (const k of Object.keys(srs)) {
      const r = srs[k];
      if (r && !r.suspended && new Date(r.due) <= now) n++;
    }
    return n;
  }

  /** Soonest strictly-future due date across all non-suspended records, or null
   *  if nothing is scheduled ahead. Drives the empty state's "nästa repetition
   *  väntar {nextDue}" phrase when the whole backlog is cleared. */
  nextDueDate(now: Date = new Date()): Date | null {
    const srs = this.loadSrs().srs;
    const t = now.getTime();
    let best: number | null = null;
    for (const k of Object.keys(srs)) {
      const r = srs[k];
      if (!r || r.suspended) continue;
      const due = new Date(r.due).getTime();
      if (due > t && (best === null || due < best)) best = due;
    }
    return best === null ? null : new Date(best);
  }

  // ---- daily output missions (bridge to real speaking) ----
  isMissionDone(dateIso: string): boolean {
    return this.loadSrs().missionLog?.[dateIso] === true;
  }
  setMissionDone(dateIso: string, done = true): WriteResult {
    const root = this.loadSrs();
    (root.missionLog ??= {})[dateIso] = done;
    return this.saveSrs();
  }

  // ---- input log (Danish media/conversations + noticed words) ----
  getInputLog(): InputEntry[] {
    const root = this.loadSrs();
    const log = root.inputLog ?? [];
    // Backfill ids on entries persisted before `id` existed, so keyed lists are
    // unique and remove-by-id targets a single entry (else legacy rows share an
    // undefined key and one delete would drop them all).
    let changed = false;
    log.forEach((e, i) => {
      if (!e.id) {
        e.id = `legacy-${e.at}-${i}`;
        changed = true;
      }
    });
    if (changed) {
      root.inputLog = log;
      this.saveSrs();
    }
    return log;
  }
  /** Prepend an entry (newest first); cap the log so the hot blob stays small. */
  addInputEntry(entry: InputEntry): WriteResult {
    const root = this.loadSrs();
    const log = (root.inputLog ??= []);
    log.unshift(entry);
    root.inputLog = log.slice(0, 200);
    return this.saveSrs();
  }
  removeInputEntry(id: string): WriteResult {
    const root = this.loadSrs();
    root.inputLog = (root.inputLog ?? []).filter((e) => e.id !== id);
    return this.saveSrs();
  }

  markLessonComplete(slug: string, at: number): WriteResult {
    this.loadSrs().lessonsCompleted[slug] = at;
    return this.saveSrs();
  }
  isLessonComplete(slug: string): boolean {
    return this.loadSrs().lessonsCompleted[slug] !== undefined;
  }
  setOnboarded(at: number): WriteResult {
    const root = this.loadSrs();
    root.onboarded = true;
    if (root.firstRunAt === null) root.firstRunAt = at;
    return this.saveSrs();
  }

  // ---- imported decks (separate key) ----
  getImportedDeck(name: string): Card[] {
    const root = this.read<DecksRoot>(DECKS_KEY, defaultDecksRoot);
    return root.importedDecks[name] ?? [];
  }

  /** Non-destructive merge: update card CONTENT, never touch srs[id]; cards
   *  whose id disappears are kept unless prune=true. Returns {added,updated}. */
  mergeDeck(
    name: string,
    incoming: Card[],
    prune = false,
  ): { added: number; updated: number; result: WriteResult } {
    const root = this.read<DecksRoot>(DECKS_KEY, defaultDecksRoot);
    const existing = root.importedDecks[name] ?? [];
    const byId = new Map(existing.map((c) => [c.id, c]));
    let added = 0;
    let updated = 0;
    for (const card of incoming) {
      if (byId.has(card.id)) updated++;
      else added++;
      byId.set(card.id, card); // content overwrite; SRS lives in the other key
    }
    let merged = [...byId.values()];
    if (prune) {
      const keep = new Set(incoming.map((c) => c.id));
      merged = merged.filter((c) => keep.has(c.id));
    }
    root.importedDecks[name] = merged;
    return { added, updated, result: this.write(DECKS_KEY, root) };
  }

  // ---- backup ----
  exportBackup(): string {
    return JSON.stringify({
      srs: this.loadSrs(),
      decks: this.read<DecksRoot>(DECKS_KEY, defaultDecksRoot),
    });
  }
  importBackup(json: string): WriteResult {
    let data: { srs?: SrsRoot; decks?: DecksRoot };
    try {
      data = JSON.parse(json);
    } catch {
      return { ok: false };
    }
    if (data.srs) {
      const migrated = migrate(data.srs);
      // An un-upgradeable import must not silently destroy the CURRENT data
      // it is about to overwrite — stash the stored blob first.
      if (migrated === null) this.stashPreReset(SRS_KEY);
      this.adoptRoot(migrated ?? defaultSrsRoot());
      const r = this.saveSrs();
      if (!r.ok) return r;
    }
    if (data.decks) {
      const migrated = migrate(data.decks);
      if (migrated === null) this.stashPreReset(DECKS_KEY);
      return this.write(DECKS_KEY, migrated ?? defaultDecksRoot());
    }
    return { ok: true };
  }
}

/** Run a blob from elsewhere (the cloud copy) through the same ladder the
 *  stored blob uses: upgraded/unchanged blob, or null when unmigratable.
 *  A NEWER version is returned unchanged — check `schemaVersion` against
 *  SRS_SCHEMA_VERSION first. */
export function migrateSrsBlob(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return null;
  return migrate(structuredClone(value) as { schemaVersion?: number });
}

/** A fresh default root (e.g. local state for an account with no cloud row). */
export function emptySrsRoot(): SrsRoot {
  return defaultSrsRoot();
}

/** The real browser backend, or memory when localStorage is unavailable.
 *  Call only at runtime, never at module top level. */
export function defaultKV(): KV {
  return browserKV();
}

/** Walk the MIGRATIONS ladder from the blob's version up to SCHEMA_VERSION.
 *  Returns the upgraded blob (stamped with the current version), the blob
 *  unchanged when it is current or NEWER (forward-compat: keep unknown data),
 *  or null when a rung is missing — the caller stashes and falls back. */
function migrate<T extends { schemaVersion?: number }>(value: T): T | null {
  const v = typeof value?.schemaVersion === 'number' ? value.schemaVersion : 0;
  if (v >= SCHEMA_VERSION) return value;
  let cur: unknown = value;
  for (let from = v; from < SCHEMA_VERSION; from++) {
    const step = MIGRATIONS[from];
    if (!step) return null; // no path from this version -> caller resets
    cur = step(cur);
  }
  (cur as { schemaVersion?: number }).schemaVersion = SCHEMA_VERSION;
  return cur as T;
}
