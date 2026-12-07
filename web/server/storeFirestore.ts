/**
 * The storage interface (store.ts) on Google Firestore, through firebase-admin (only its Firestore).
 * It behaves as storeSqlite.ts does; that file is the specification.
 *
 * Where things live. Everything is under one document, envs/{namespace}, so that environments never
 * mix (SPLIT_TRACKER_NAMESPACE, default "prod"). Beneath it:
 *
 *   users/{id}                       an account. id is a number from counters/users. It also carries its
 *                                    sign-ins (sessions: tokenHash -> expiresAt, sessionHashes[]) and the
 *                                    hashes of its plugin keys (keyIds: tokenHash -> key id, keyHashes[]),
 *                                    so finding who a request comes from is one read of one document.
 *   pluginKeys/{id}                  a plugin key. id is a number from counters/pluginKeys.
 *   counters/{users|messages|pluginKeys}   { next }: the next numeric id, raised inside a transaction.
 *   loginFailures/{sha256(key)}      failed sign-ins: count, resetAt (and expireAt, should a TTL policy be set on it).
 *                                    Also counts other things limited per address or per account (linking, look-ups).
 *   deviceLinks/{linkHash}           a computer asking to be linked from the plugin: codeHash, computerName, status,
 *                                    userId and the key once approved (deleted when the plugin collects it).
 *   lookupCache/{sha256(key)}        a public look-up's answer (JSON text) and when it expires.
 *   works/{songId}                   a song, WITH its split sheet (people[]), its history head
 *                                    (ev: count, last hash, current page), its message head (msg),
 *                                    the last few history lines (recent[]) and the fields that
 *                                    decide who may see it (viewers[], sheetEmails[], sourceKeys[]).
 *   works/{songId}/eventPages/{n}    the hash-chained history, many entries to a document.
 *   works/{songId}/messagePages/{n}  the messages, many to a document.
 *   works/{songId}/fingerprints/{fpId}             what is known about one fingerprint file.
 *   works/{songId}/fingerprints/{fpId}/chunks/{gen}-{i}   its bytes, 800 KB to a document.
 *   sources/{userId}_{projectId}     one DAW project feeding a song, with its uploader's artist name.
 *   sources/{key}/chunks/{gen}-e{i} and {gen}-l{i}   its evidence and its log (JSON), 800 KB to a document.
 *   syncHistory/{time-ordered id}    a short note of each upload.
 *
 * The first build of this store, which ran for a short while on the live site, kept sign-ins as
 * sessions/{tokenHash} documents and found plugin keys by a query on pluginKeys; accounts and songs
 * it wrote lack the fields added since. Those are still read (marked "first build" below), so
 * nothing it stored is stranded.
 *
 * Reads are by document id wherever one is known. The queries are all on one field (equality,
 * array-contains, array-contains-any, in), which Firestore indexes by itself: no composite index is
 * needed. Sorting and any second condition are done in memory.
 *
 * Transactions. Firestore wants every read of a transaction before its first write, while app.ts
 * calls coarse operations that read after earlier writes. So a transaction here keeps an overlay
 * (class Session): every document it has read, and every write it has been asked for. Reads are
 * answered from the overlay first; nothing is written to Firestore until the callback has finished,
 * and then all of it is written at once, inside the same Firestore transaction. See `transaction`.
 *
 * Round trips. Each call to Firestore is a network round trip, so the store avoids the ones it can
 * without guessing at an answer: a transaction that begins with a project record fetches the song
 * and accounts it will want in the same call (FirestoreStore.hints, FsOps.lookAhead); and for half a
 * second after a transaction commits, a plain read by id of a document that transaction read or
 * wrote is answered from what was committed (FirestoreStore.committed), which is how app.ts builds
 * its reply. Everything a transaction decides on is read from Firestore inside that transaction.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cert, deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { FieldValue, Timestamp, getFirestore, type DocumentReference, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { Evidence, LogLine, Profile } from '../src/core/api.ts';
import type { Decision, WorkStatus } from '../src/core/splits.ts';
import { normaliseLinks, normaliseStanding, type ProfileLinks, type Standing } from '../src/core/standing.ts';
import { normaliseAutofill, type AutofillEntry } from '../src/core/autofill.ts';
import { eventGenesis, eventHash } from './store.ts';
import type {
  ActivityRecord, EventRecord, FingerprintInfo, MessageRecord, NewSource, NewUser, NewWork, PersonInput, PersonRecord, PluginKeyRecord,
  SourcePayload, SourceRecord, Store, StoreTx, SyncHistoryRecord, UserRecord, Viewer, WorkRecord, AdminUser, AdminWork, DeviceLinkRecord } from './store.ts';

// ---------- credentials ----------

interface ServiceAccount { project_id: string; client_email: string; private_key: string }

const DEFAULT_KEY_FILE = join(homedir(), '.config', 'split-tracker', 'firebase-key.json');

/** Finds the service-account key: FIREBASE_SERVICE_ACCOUNT (the JSON itself), else FIREBASE_KEY_FILE
    (a path), else ~/.config/split-tracker/firebase-key.json. The key is never printed. */
export function loadServiceAccount(env: NodeJS.ProcessEnv = process.env): ServiceAccount {
  const parse = (text: string, from: string): ServiceAccount => {
    let key: Partial<ServiceAccount> | null = null;
    try { key = JSON.parse(text) as Partial<ServiceAccount>; } catch { /* reported below, without the contents */ }
    if (!key || typeof key.project_id !== 'string' || typeof key.client_email !== 'string' || typeof key.private_key !== 'string')
      throw new Error(`${from} is not a Firebase service-account key (JSON with project_id, client_email and private_key).`);
    return { project_id: key.project_id, client_email: key.client_email, private_key: key.private_key };
  };
  if (env.FIREBASE_SERVICE_ACCOUNT) return parse(env.FIREBASE_SERVICE_ACCOUNT, 'FIREBASE_SERVICE_ACCOUNT');
  if (env.FIREBASE_KEY_FILE) {
    if (!existsSync(env.FIREBASE_KEY_FILE)) throw new Error(`FIREBASE_KEY_FILE points at ${env.FIREBASE_KEY_FILE}, which does not exist.`);
    return parse(readFileSync(env.FIREBASE_KEY_FILE, 'utf8'), `The file ${env.FIREBASE_KEY_FILE}`);
  }
  if (existsSync(DEFAULT_KEY_FILE)) return parse(readFileSync(DEFAULT_KEY_FILE, 'utf8'), `The file ${DEFAULT_KEY_FILE}`);
  throw new Error('No Firebase credentials found. Set FIREBASE_SERVICE_ACCOUNT to the service-account JSON, or FIREBASE_KEY_FILE to the path of the key file, '
    + `or put the key file at ${DEFAULT_KEY_FILE}.`);
}

/**
 * How many connections to Firestore this process keeps, used in turn. One would do the work; several
 * keep calls that follow each other closely (or run side by side) from queueing behind one another
 * on a single connection, which on some systems (macOS among them) adds a quarter to half a second
 * to every second call. A connection is only opened when its turn first comes.
 */
const CONNECTIONS = 6;

const connections = new Map<string, { apps: App[]; clients: Firestore[] }>();
let appCount = 0;
function connect(account: ServiceAccount): Firestore[] {
  const id = `${account.project_id}|${account.client_email}`;
  let c = connections.get(id);
  if (!c) {
    const credential = cert({ projectId: account.project_id, clientEmail: account.client_email, privateKey: account.private_key });
    const apps = Array.from({ length: CONNECTIONS }, () => initializeApp({ credential, projectId: account.project_id }, `split-tracker-${++appCount}`));
    const clients = apps.map((app) => { const db = getFirestore(app); db.settings({ ignoreUndefinedProperties: true }); return db; });
    connections.set(id, c = { apps, clients });
  }
  return c.clients;
}

// ---------- documents ----------

type Doc = Record<string, any>;
type Op = '==' | 'in' | 'array-contains' | 'array-contains-any';
interface Found { path: string; id: string; data: Doc }

/** Where a paged list (history, messages) has got to. */
interface Head { count: number; page: number; pageCount: number; pageBytes: number }
interface PersonDoc extends PersonInput { id: number; decision: Decision; decidedAt: number | null }
interface WorkDoc {
  id: string; ownerId: number; createdBy: number; ownerStated: boolean; songCode: string; title: string; album: string; status: WorkStatus;
  shared: boolean; isrc: string; iswc: string; splitVersion: number; createdAt: number; updatedAt: number;
  /** The split sheet, in order. */
  people: PersonDoc[];
  /** Every email on the sheet (for "which draft sheets name this account"). */
  sheetEmails: string[];
  /** Who may see the song: "u<account id>" for owner, starter and anyone whose project feeds it; "e<email>" for people on the sheet once it is sent. */
  viewers: string[];
  /** The projects feeding the song, as source document ids, and the next linking order number. */
  sourceKeys: string[]; sourceSeq: number;
  /** History head: how many entries, the last hash, and the page being filled. */
  ev: Head & { hash: string };
  /** The newest history lines, so the activity list needs no further reads. */
  recent: { seq: number; time: number; text: string }[];
  msg: Head;
  /** Accounts that have written a message here (for removing an account's messages). */
  msgUserIds: number[];
  /** How many fingerprint files the song has (so "none" needs no look). Absent on a song from the first build. */
  fpCount?: number;
}
interface Blob { gen: string; ev: number; log: number }
interface SourceDoc {
  userId: number; projectId: string; workId: string; via: string; chainOk: boolean; chainHead: string; linkedAt: number; syncedAt: number;
  seq: number; uploaderName: string; blob: Blob | null;
}

/** Raw bytes per chunk document. A Firestore document may hold 1 MiB; this leaves ample room. */
const CHUNK_BYTES = 800_000;
/** Chunks are uploaded a few at a time: one commit may carry 10 MiB. */
const UPLOAD_BYTES = 3_500_000;
/** A page of history or messages is closed at this many entries or bytes, whichever comes first. */
const PAGE_ITEMS = 100, PAGE_BYTES = 200_000;
/** History lines kept on the song for the activity list (app.ts asks for 12). */
const RECENT = 12;
/** How long what a transaction committed answers plain reads by id (see FirestoreStore.committed). */
const SNAPSHOT_MS = 500;

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const pad = (n: number): string => String(n).padStart(6, '0');
const sourceKey = (userId: number, projectId: string): string => `${userId}_${projectId}`;
const userOfKey = (key: string): number => Number(key.slice(0, key.indexOf('_')));
const unique = <T>(items: T[]): T[] => [...new Set(items)];
const newHead = (): Head => ({ count: 0, page: 0, pageCount: 0, pageBytes: 0 });

const matches = (d: Doc, field: string, op: Op, value: unknown): boolean => {
  const v = d[field];
  if (op === '==') return v === value;
  if (op === 'in') return (value as unknown[]).includes(v);
  if (op === 'array-contains') return Array.isArray(v) && v.includes(value);
  return Array.isArray(v) && v.some((x) => (value as unknown[]).includes(x));
};

/** Fills in the fields a song is found by. Called on every write that could change them. */
function indexed(w: WorkDoc): WorkDoc {
  const sheetEmails = unique(w.people.map((p) => p.email).filter(Boolean));
  const viewers = unique([`u${w.ownerId}`, `u${w.createdBy}`, ...w.sourceKeys.map((k) => `u${userOfKey(k)}`), ...sheetEmails.map((e) => `e${e}`)]);
  return { ...w, sheetEmails, viewers };
}

/** storeSqlite.ts's VISIBLE rule: owner, starter, anyone whose own project feeds the song, and anyone on its sheet (drafts too). */
const visibleTo = (w: WorkDoc, viewer: Viewer): boolean => w.ownerId === viewer.id || w.createdBy === viewer.id
  || w.sourceKeys.some((k) => userOfKey(k) === viewer.id) || w.people.some((p) => p.email === viewer.email);

/** Where the next entry of a paged list goes, and the head after it. */
function advance(head: Head, item: unknown): { page: number; head: Head } {
  const bytes = Buffer.byteLength(JSON.stringify(item));
  const roll = head.pageCount >= PAGE_ITEMS || (head.pageCount > 0 && head.pageBytes + bytes > PAGE_BYTES);
  const page = roll ? head.page + 1 : head.page;
  return { page, head: { count: head.count + 1, page, pageCount: roll ? 1 : head.pageCount + 1, pageBytes: roll ? bytes : head.pageBytes + bytes } };
}

/** An account document with its sign-ins replaced (and the list they are found by kept in step). */
const withSessions = (u: Doc, sessions: Record<string, number>): Doc => ({ ...u, sessions, sessionHashes: Object.keys(sessions) });
/** An account document with its plugin-key hashes replaced. */
const withKeys = (u: Doc, keyIds: Record<string, number>): Doc => ({ ...u, keyIds, keyHashes: Object.keys(keyIds) });
const without = <T>(map: Record<string, T>, drop: (key: string, value: T) => boolean): Record<string, T> =>
  Object.fromEntries(Object.entries(map).filter(([k, v]) => !drop(k, v)));

const userRecord = (u: Doc): UserRecord => ({
  id: u.id, email: u.email, passHash: u.passHash, passSalt: u.passSalt, artistId: u.artistId, artistName: u.artistName, legalName: u.legalName,
  role: u.role, pro: u.pro, ipi: u.ipi, publisher: u.publisher, publisherIpi: u.publisherIpi, isni: u.isni, phone: u.phone,
  // Accounts made before links and standing existed have neither field.
  links: normaliseLinks(u.links), standing: normaliseStanding(u.standing), autofill: normaliseAutofill(u.autofill),
});
const deviceLinkRecord = (d: Doc): DeviceLinkRecord => ({
  linkHash: d.linkHash, codeHash: d.codeHash, computerName: d.computerName, createdAt: d.createdAt, expiresAt: d.expiresAt,
  status: d.status, userId: d.userId ?? null, key: d.key ?? '',
});
const workRecord = (w: WorkDoc): WorkRecord => ({
  id: w.id, ownerId: w.ownerId, createdBy: w.createdBy, ownerStated: w.ownerStated, songCode: w.songCode, title: w.title, album: w.album,
  status: w.status, shared: w.shared, isrc: w.isrc, iswc: w.iswc, splitVersion: w.splitVersion, createdAt: w.createdAt, updatedAt: w.updatedAt,
});
const personDoc = (r: PersonInput, position: number): PersonDoc => ({
  id: position + 1, artistName: r.artistName, legalName: r.legalName, role: r.role, writerShare: r.writerShare, masterShare: r.masterShare,
  email: r.email, artistId: r.artistId, pro: r.pro, ipi: r.ipi, publisher: r.publisher, publisherIpi: r.publisherIpi, terms: r.terms, seconds: r.seconds,
  decision: 'none', decidedAt: null,
});
const sourceRecord = (s: SourceDoc): SourceRecord => ({
  userId: s.userId, projectId: s.projectId, workId: s.workId, via: s.via, chainOk: s.chainOk, chainHead: s.chainHead,
  linkedAt: s.linkedAt, syncedAt: s.syncedAt, uploaderName: s.uploaderName,
});

/** A stored payload was replaced between reading where it is and reading it. The read is tried again. */
class MissingChunk extends Error {}

/** Thrown out of a transaction that turned out to have nothing to write, carrying what it returned. */
class NothingToWrite {
  result: unknown;
  constructor(result: unknown) { this.result = result; }
}

// ---------- the overlay ----------

/**
 * What one transaction (or one plain read) has seen and has been asked to write.
 *
 * - `docs` holds every document read so far, and every pending write as the document's new state
 *   (null for a delete). A later read of the same document is answered from here, so it sees the
 *   transaction's own writes, and Firestore is never asked to read after a write.
 * - `appends` holds entries to add to the end of a page nobody has read (history, messages): they
 *   are written with arrayUnion, so appending costs no read.
 * - `staged` holds chunk documents of large payloads, always under a fresh name. Small ones are
 *   written with the rest. Large ones are uploaded just before the transaction's writes, outside it
 *   (one commit may carry 10 MiB, a long log more); the transaction then only switches the small
 *   record to point at them. `cleanup` lists the chunks that record pointed at before: they are
 *   deleted in the same commit.
 * - Nothing reaches Firestore until `commit`. Without a transaction (`t` null) only reads are allowed.
 */
class Session {
  store: FirestoreStore;
  t: Transaction | null;
  docs = new Map<string, { data: Doc | null; dirty: boolean }>();
  appends = new Map<string, { field: string; items: unknown[] }>();
  staged: { path: string; data: Buffer }[] = [];
  /** Payloads staged in this transaction, by owner and kind, so it can read back what it wrote. */
  pending = new Map<string, Buffer>();
  /** Chunk documents uploaded ahead of the commit by this attempt (to remove if it does not go through). */
  uploaded: string[] = [];
  /** Chunk documents nothing will point at once this transaction has gone through. */
  cleanup: string[] = [];
  /** Reads under way, so two operations asking for one document at the same moment share one read. */
  private loading = new Map<string, Promise<void>>();
  /** Which documents each query returned, so asking the same thing twice costs one read. */
  private asked = new Map<string, string[]>();
  /** The project record a transaction began by reading, if it began that way (see FirestoreStore.hints). */
  entry: string | null = null;

  /** The connection the transaction runs on. (A plain read takes whichever connection is next.) */
  private db: Firestore;

  constructor(store: FirestoreStore, t: Transaction | null, db: Firestore) { this.store = store; this.t = t; this.db = db; }

  private ref(path: string, db: Firestore = this.db): DocumentReference { return db.doc(`${this.store.root.path}/${path}`); }

  /** Reads documents straight from Firestore (through the transaction, if there is one). */
  async raw(paths: string[]): Promise<(Doc | null)[]> {
    if (paths.length === 0) return [];
    const db = this.t ? this.db : this.store.next();
    const refs = paths.map((p) => this.ref(p, db));
    const snaps = this.t ? await this.t.getAll(...refs) : await db.getAll(...refs);
    this.store.stats.reads += paths.length;
    return snaps.map((d) => (d.exists ? d.data() as Doc : null));
  }

  /** Takes a document as read from Firestore into the overlay, with any entries waiting to be appended to it. */
  private admit(path: string, data: Doc | null): Doc | null {
    const more = this.appends.get(path);
    if (more) {
      this.appends.delete(path);
      data = { ...(data ?? {}), [more.field]: [...((data?.[more.field] as unknown[] | undefined) ?? []), ...more.items] };
    }
    this.docs.set(path, { data, dirty: !!more });
    if (data && path.startsWith('users/')) this.store.learn(data.artistId as string, data.id as number);
    return data;
  }

  async getMany(paths: string[]): Promise<(Doc | null)[]> {
    let wanted = paths;
    // A transaction that begins with a project record nearly always goes on to read the same song and
    // accounts as the last one that did: fetch those in the same round trip.
    // (The first time, the one thing known is whose project it is; linking a project needs that account.)
    if (this.t && this.docs.size === 0 && this.loading.size === 0 && paths.length === 1 && paths[0].startsWith('sources/')) {
      this.entry = paths[0];
      wanted = [paths[0], ...(this.store.hints.get(paths[0]) ?? [`users/${userOfKey(paths[0].slice('sources/'.length))}`])];
    }
    // Outside a transaction, what this store committed a moment ago is known without asking.
    if (!this.t) for (const p of wanted) { const known = this.docs.has(p) ? undefined : this.store.justCommitted(p); if (known !== undefined) this.admit(p, known); }
    const missing = unique(wanted.filter((p) => !this.docs.has(p) && !this.loading.has(p)));
    if (missing.length > 0) {
      const load = this.raw(missing).then((fetched) => missing.forEach((p, i) => { if (!this.docs.has(p)) this.admit(p, fetched[i]); }))
        .finally(() => missing.forEach((p) => this.loading.delete(p)));
      for (const p of missing) this.loading.set(p, load);
    }
    await Promise.all(unique(wanted.map((p) => this.loading.get(p)).filter((x) => !!x)));
    return paths.map((p) => this.docs.get(p)!.data);
  }
  /** Notes what this transaction read beside the project record it began with, for the next one that begins there. */
  remember(): void {
    if (!this.entry) return;
    const also = [...this.docs].filter(([p, e]) => e.data && /^(works|users)\/[^/]+$/.test(p)).map(([p]) => p).sort().reverse().slice(0, 4);   // the song, then accounts
    if (this.docs.get(this.entry)?.data && also.length > 0) this.store.hints.set(this.entry, also); else this.store.hints.delete(this.entry);
  }
  /** Whether this document can be had without asking Firestore: read (or written) here already, or just committed by this store. */
  has(path: string): boolean { return this.docs.has(path) || (!this.t && this.store.justCommitted(path) !== undefined); }
  /** Starts reading documents a transaction is about to want, without waiting; a later read of them waits for this one. */
  ahead(paths: string[]): void { if (this.t) void this.getMany(paths).catch(() => { /* the read that needs them will fail and say why */ }); }
  async get(path: string): Promise<Doc | null> { return (await this.getMany([path]))[0]; }

  /** The documents of a collection (all of them, or those matching one condition), as this transaction sees them. */
  async query(collection: string, field?: string, op?: Op, value?: unknown): Promise<Found[]> {
    const ok = (d: Doc): boolean => !field || matches(d, field, op!, value);
    const out = new Map<string, Doc>();
    const question = `${collection}|${field ?? ''}|${op ?? ''}|${JSON.stringify(value ?? null)}`;
    let returned = this.asked.get(question);
    if (!returned) {
      const col = (this.t ? this.db : this.store.next()).collection(`${this.store.root.path}/${collection}`);
      const q = field ? col.where(field, op!, value) : col;
      const snap = this.t ? await this.t.get(q) : await q.get();
      this.store.stats.reads += Math.max(1, snap.size);
      returned = snap.docs.map((d) => `${collection}/${d.id}`);
      snap.docs.forEach((d, i) => { if (!this.docs.has(returned![i])) this.admit(returned![i], d.data() as Doc); });
      this.asked.set(question, returned);
    }
    for (const path of returned) {
      const data = this.docs.get(path)!.data;
      if (data && ok(data)) out.set(path, data);
    }
    // What this transaction has written, or is waiting to append, that Firestore does not know yet.
    const parent = (path: string): string => path.slice(0, path.lastIndexOf('/'));
    // (A page waiting for appends that a whole-collection read did not return does not exist yet.)
    if (!field) for (const path of [...this.appends.keys()]) if (parent(path) === collection) this.admit(path, null);
    for (const [path, e] of this.docs) if (e.dirty && e.data && parent(path) === collection && ok(e.data)) out.set(path, e.data);
    return [...out].map(([path, data]) => ({ path, id: path.slice(path.lastIndexOf('/') + 1), data })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  private writing(): void { if (!this.t) throw new Error('A write needs a transaction'); }

  /** Writes a whole document. `data` must be a new object, not one handed out by a read and then changed. */
  set(path: string, data: Doc): void {
    this.writing(); this.appends.delete(path); this.docs.set(path, { data, dirty: true });
    if (path.startsWith('users/')) this.store.learn(data.artistId as string, data.id as number);
  }
  del(path: string): void { this.writing(); this.appends.delete(path); this.docs.set(path, { data: null, dirty: true }); }

  /** Adds an entry to the end of a list held in a document, creating the document if need be. No read. */
  append(path: string, field: string, item: unknown): void {
    this.writing();
    const seen = this.docs.get(path);
    if (seen) { this.docs.set(path, { data: { ...(seen.data ?? {}), [field]: [...((seen.data?.[field] as unknown[] | undefined) ?? []), item] }, dirty: true }); return; }
    const more = this.appends.get(path);
    if (more) more.items.push(item); else this.appends.set(path, { field, items: [item] });
  }

  /** Splits a payload into chunk documents `${owner}/chunks/${prefix}${i}` and returns how many. */
  stage(owner: string, prefix: string, bytes: Buffer): number {
    this.writing();
    let n = 0;
    for (let at = 0; at < bytes.length; at += CHUNK_BYTES) this.staged.push({ path: `${owner}/chunks/${prefix}${n++}`, data: bytes.subarray(at, at + CHUNK_BYTES) });
    return n;
  }
  /** Reads a payload back from its chunk documents. */
  async blob(owner: string, prefix: string, chunks: number): Promise<Buffer> {
    const parts = await this.raw(Array.from({ length: chunks }, (_, i) => `${owner}/chunks/${prefix}${i}`));
    if (parts.some((p) => !p)) throw new MissingChunk(`A stored payload of ${owner} is incomplete`);
    return Buffer.concat(parts.map((p) => p!.d as Buffer));
  }
  static chunkPaths(owner: string, prefix: string, chunks: number): string[] {
    return Array.from({ length: chunks }, (_, i) => `${owner}/chunks/${prefix}${i}`);
  }

  /** Waits for reads still under way (those started ahead of need), so none is left running when the transaction ends. */
  async settle(): Promise<void> { await Promise.allSettled([...this.loading.values()]); }

  /** Whether this transaction has anything to write. */
  hasWrites(): boolean {
    return this.appends.size > 0 || this.staged.length > 0 || this.cleanup.length > 0 || [...this.docs.values()].some((e) => e.dirty);
  }

  /** Hands every pending write to the Firestore transaction (uploading large payloads first). */
  async commit(): Promise<void> {
    const t = this.t!;
    this.store.stats.writes += this.staged.length;
    if (this.staged.reduce((n, c) => n + c.data.length, 0) <= UPLOAD_BYTES) {
      for (const c of this.staged) t.set(this.ref(c.path), { d: c.data });
    } else {
      let batch = this.db.batch(), size = 0, held: string[] = [];
      const flush = async (): Promise<void> => {
        if (held.length === 0) return;
        await batch.commit();
        this.uploaded.push(...held);
        batch = this.db.batch(); size = 0; held = [];
      };
      for (const c of this.staged) {
        if (size + c.data.length > UPLOAD_BYTES) await flush();
        batch.set(this.ref(c.path), { d: c.data });
        size += c.data.length; held.push(c.path);
      }
      await flush();
    }
    for (const path of this.cleanup) { t.delete(this.ref(path)); this.store.stats.deletes++; }

    for (const [path, e] of this.docs) {
      if (!e.dirty) continue;
      if (e.data) { t.set(this.ref(path), e.data); this.store.stats.writes++; } else { t.delete(this.ref(path)); this.store.stats.deletes++; }
    }
    for (const [path, a] of this.appends) { t.set(this.ref(path), { [a.field]: FieldValue.arrayUnion(...a.items) }, { merge: true }); this.store.stats.writes++; }
  }
}

// ---------- the operations ----------

/** Every operation of StoreTx, written once against a Session: a transaction's, or a plain read's. */
class FsOps implements StoreTx {
  s: Session;
  constructor(s: Session) { this.s = s; }

  private async work(id: string): Promise<WorkDoc | null> { return this.lookAhead(await this.s.get(`works/${id}`) as WorkDoc | null); }
  /** In a transaction that began with a project record (a sync), a song that has just been read is
      followed by its owner and its other projects: they are fetched together now, not one after another later. */
  private lookAhead<W extends WorkDoc | null>(w: W): W {
    if (w && this.s.entry && !this.ahead.has(w.id)) {
      this.ahead.add(w.id);
      this.s.ahead([`users/${w.ownerId}`, ...w.sourceKeys.map((k) => `sources/${k}`)]);
    }
    return w;
  }
  private ahead = new Set<string>();
  private async source(key: string): Promise<SourceDoc | null> { return await this.s.get(`sources/${key}`) as SourceDoc | null; }

  /** The next number of a counter document, raised in this transaction. */
  private async nextId(counter: string): Promise<number> {
    const c = await this.s.get(`counters/${counter}`);
    const id = (c?.next as number | undefined) ?? 1;
    this.s.set(`counters/${counter}`, { next: id + 1 });
    return id;
  }

  // ---------- accounts ----------

  private async userWhere(field: string, value: string): Promise<UserRecord | null> {
    const found = await this.s.query('users', field, '==', value);
    return found.length > 0 ? userRecord(found[0].data) : null;
  }
  async userById(id: number): Promise<UserRecord | null> {
    const u = await this.s.get(`users/${id}`);
    return u ? userRecord(u) : null;
  }
  async userByEmail(email: string): Promise<UserRecord | null> { return this.userWhere('email', email); }
  async userByArtistId(artistId: string): Promise<UserRecord | null> {
    // An account already read here that has this Artist ID is the answer (an Artist ID belongs to one account).
    const id = this.s.store.artistIds.get(artistId);
    if (id !== undefined && this.s.has(`users/${id}`)) {
      const u = await this.s.get(`users/${id}`);
      if (u && u.artistId === artistId) return userRecord(u);
    }
    return this.userWhere('artistId', artistId);
  }

  async emailsWithAccount(emails: string[]): Promise<string[]> {
    const asked = unique(emails).filter(Boolean);
    const have = new Set<string>();
    for (let i = 0; i < asked.length; i += 30)
      for (const u of await this.s.query('users', 'email', 'in', asked.slice(i, i + 30))) have.add(u.data.email as string);
    return asked.filter((e) => have.has(e));
  }

  async createUser(user: NewUser): Promise<UserRecord> {
    const [sameEmail, sameArtistId, id] = await Promise.all([this.userByEmail(user.email), this.userByArtistId(user.artistId), this.nextId('users')]);
    // The two things SQLite's unique indexes refuse.
    if (sameEmail) throw new Error('That email already has an account');
    if (sameArtistId) throw new Error('That Artist ID is already taken');
    const doc = { id, email: user.email, passHash: user.passHash, passSalt: user.passSalt, artistId: user.artistId, artistName: user.artistName, legalName: user.legalName,
      role: 'Artist', pro: '', ipi: '', publisher: '', publisherIpi: '', isni: '', phone: '', createdAt: user.createdAt,
      sessions: {}, sessionHashes: [], keyIds: {}, keyHashes: [] };
    this.s.set(`users/${id}`, doc);
    return userRecord(doc);
  }

  async updateProfile(userId: number, p: Profile): Promise<UserRecord> {
    const before = await this.s.get(`users/${userId}`);
    if (!before) throw new Error(`There is no account ${userId}`);
    const after = { ...before, artistName: p.artistName, legalName: p.legalName, role: p.role, pro: p.pro, ipi: p.ipi, publisher: p.publisher, publisherIpi: p.publisherIpi, isni: p.isni, phone: p.phone };
    this.s.set(`users/${userId}`, after);
    // Draft sheets that name this account follow the profile. Sent and signed sheets stay as approved.
    for (const found of await this.s.query('works', 'sheetEmails', 'array-contains', before.email)) {
      const w = found.data as WorkDoc;
      if (w.status !== 'draft') continue;
      this.s.set(found.path, { ...w, splitVersion: w.splitVersion + 1, people: w.people.map((r) => (r.email === before.email
        ? { ...r, artistName: p.artistName, legalName: p.legalName, pro: p.pro, ipi: p.ipi, publisher: p.publisher, publisherIpi: p.publisherIpi } : r)) });
    }
    // Each project carries its uploader's artist name, so reading a song's projects needs no account lookups.
    if (before.artistName !== p.artistName)
      for (const found of await this.s.query('sources', 'userId', '==', userId)) this.s.set(found.path, { ...found.data, uploaderName: p.artistName });
    return userRecord(after);
  }

  async setUserLinks(userId: number, links: ProfileLinks): Promise<void> {
    const before = await this.s.get(`users/${userId}`);
    if (!before) throw new Error(`There is no account ${userId}`);
    this.s.set(`users/${userId}`, { ...before, links });
  }
  async setUserStanding(userId: number, standing: Standing | null): Promise<void> {
    const before = await this.s.get(`users/${userId}`);
    if (!before) throw new Error(`There is no account ${userId}`);
    this.s.set(`users/${userId}`, { ...before, standing });
  }

  async setUserAutofill(userId: number, entries: AutofillEntry[]): Promise<void> {
    const before = await this.s.get(`users/${userId}`);
    if (!before) throw new Error(`There is no account ${userId}`);
    this.s.set(`users/${userId}`, { ...before, autofill: entries });
  }

  async deleteAccount(userId: number, ownedWorkIds: string[]): Promise<void> {
    for (const id of ownedWorkIds) await this.deleteWork(id);
    // As in SQLite, an account that still owns a song cannot go.
    if ((await this.s.query('works', 'ownerId', '==', userId)).length > 0) throw new Error('This account still owns songs');
    for (const found of await this.s.query('works', 'createdBy', '==', userId)) {
      const w = found.data as WorkDoc;
      this.s.set(found.path, indexed({ ...w, createdBy: w.ownerId }));
    }
    for (const found of await this.s.query('works', 'msgUserIds', 'array-contains', userId)) {
      for (const page of await this.s.query(`${found.path}/messagePages`)) {
        const all = (page.data.messages ?? []) as Doc[];
        if (all.some((m) => m.userId === userId)) this.s.set(page.path, { ...page.data, messages: all.filter((m) => m.userId !== userId) });
      }
      const w = (await this.work(found.id))!;
      this.s.set(found.path, { ...w, msgUserIds: w.msgUserIds.filter((u) => u !== userId) });
    }
    for (const found of await this.s.query('pluginKeys', 'userId', '==', userId)) this.s.del(found.path);
    for (const found of await this.s.query('deviceLinks', 'userId', '==', userId)) this.s.del(found.path);
    for (const found of await this.s.query('sessions', 'userId', '==', userId)) this.s.del(found.path);   // first build
    for (const found of await this.s.query('sources', 'userId', '==', userId)) await this.removeSource(userId, found.data.projectId as string);
    this.s.del(`users/${userId}`);   // its sign-ins are on it, and go with it
  }

  // ---------- sign-ins ----------

  async createSession(tokenHash: string, userId: number, expiresAt: number): Promise<void> {
    const u = await this.s.get(`users/${userId}`);
    if (!u) throw new Error(`There is no account ${userId} to sign in`);
    const sessions = (u.sessions ?? {}) as Record<string, number>;   // absent on an account from the first build
    if (sessions[tokenHash] !== undefined) throw new Error('That sign-in already exists');
    // Sign-ins that have expired are dropped here, so the list on the account stays short.
    const now = Date.now();
    this.s.set(`users/${userId}`, withSessions(u, { ...without(sessions, (_, expires) => expires <= now), [tokenHash]: expiresAt }));
  }
  async userBySession(tokenHash: string, now: number): Promise<UserRecord | null> {
    const [found] = await this.s.query('users', 'sessionHashes', 'array-contains', tokenHash);
    if (found) return found.data.sessions[tokenHash] > now ? userRecord(found.data) : null;
    // First build: a sign-in kept as a document of its own.
    const old = await this.s.get(`sessions/${tokenHash}`);
    return old && old.expiresAt > now ? this.userById(old.userId as number) : null;
  }
  async deleteSession(tokenHash: string): Promise<void> {
    for (const found of await this.s.query('users', 'sessionHashes', 'array-contains', tokenHash))
      this.s.set(found.path, withSessions(found.data, without(found.data.sessions as Record<string, number>, (hash) => hash === tokenHash)));
    if (await this.s.get(`sessions/${tokenHash}`)) this.s.del(`sessions/${tokenHash}`);   // first build
  }

  // ---------- plugin keys ----------

  async pluginKeysOf(userId: number): Promise<PluginKeyRecord[]> {
    return (await this.s.query('pluginKeys', 'userId', '==', userId)).map((f) => f.data)
      .map((k) => ({ id: k.id as number, userId: k.userId as number, name: k.name as string, token: k.token as string, createdAt: k.createdAt as number, lastUsedAt: (k.lastUsedAt as number | null) ?? null }))
      .sort((a, b) => a.id - b.id);
  }
  async createPluginKey(userId: number, name: string, token: string, tokenHash: string, createdAt: number): Promise<void> {
    const [id, u] = await Promise.all([this.nextId('pluginKeys'), this.s.get(`users/${userId}`)]);
    if (!u) throw new Error(`There is no account ${userId} to give a plugin key`);
    this.s.set(`pluginKeys/${id}`, { id, userId, name, token, tokenHash, createdAt, lastUsedAt: null });
    this.s.set(`users/${userId}`, withKeys(u, { ...(u.keyIds ?? {}), [tokenHash]: id }));
  }
  async deletePluginKey(userId: number, keyId: number): Promise<void> {
    const [k, u] = await this.s.getMany([`pluginKeys/${keyId}`, `users/${userId}`]);
    if (!k || k.userId !== userId) return;
    this.s.del(`pluginKeys/${keyId}`);
    if (u) this.s.set(`users/${userId}`, withKeys(u, without((u.keyIds ?? {}) as Record<string, number>, (_, id) => id === keyId)));
  }
  async userByPluginKey(tokenHash: string): Promise<{ user: UserRecord; keyId: number } | null> {
    const [found] = await this.s.query('users', 'keyHashes', 'array-contains', tokenHash);
    if (found) return { user: userRecord(found.data), keyId: found.data.keyIds[tokenHash] as number };
    // First build: a key that is not noted on its account.
    const [old] = await this.s.query('pluginKeys', 'tokenHash', '==', tokenHash);
    const user = old ? await this.userById(old.data.userId as number) : null;
    return user ? { user, keyId: old.data.id as number } : null;
  }
  async touchPluginKey(keyId: number, at: number): Promise<void> {
    const k = await this.s.get(`pluginKeys/${keyId}`);
    if (k) this.s.set(`pluginKeys/${keyId}`, { ...k, lastUsedAt: at });
  }

  // ---------- songs ----------

  async workById(id: string): Promise<WorkRecord | null> {
    const w = await this.work(id);
    return w ? workRecord(w) : null;
  }
  async workBySongCode(songCode: string): Promise<WorkRecord | null> {
    const found = await this.s.query('works', 'songCode', '==', songCode);
    return found.length > 0 ? workRecord(this.lookAhead(found[0].data as WorkDoc)) : null;
  }
  async workVisibleTo(viewer: Viewer, id: string): Promise<WorkRecord | null> {
    const w = await this.work(id);
    return w && visibleTo(w, viewer) ? workRecord(w) : null;
  }
  private async visibleDocs(viewer: Viewer): Promise<WorkDoc[]> {
    return (await this.s.query('works', 'viewers', 'array-contains-any', [`u${viewer.id}`, `e${viewer.email}`])).map((f) => f.data as WorkDoc);
  }
  async worksVisibleTo(viewer: Viewer): Promise<WorkRecord[]> {
    return (await this.visibleDocs(viewer)).sort((a, b) => b.updatedAt - a.updatedAt).map(workRecord);
  }
  async worksOwnedBy(userId: number): Promise<WorkRecord[]> {
    return (await this.s.query('works', 'ownerId', '==', userId)).map((f) => workRecord(f.data as WorkDoc));
  }

  async createWork(work: NewWork, people: PersonInput[]): Promise<void> {
    this.s.set(`works/${work.id}`, indexed({
      id: work.id, ownerId: work.ownerId, createdBy: work.createdBy, ownerStated: work.ownerStated, songCode: work.songCode, title: work.title, album: work.album,
      status: 'draft', shared: false, isrc: '', iswc: '', splitVersion: 1, createdAt: work.createdAt, updatedAt: work.createdAt,
      people: people.map(personDoc), sheetEmails: [], viewers: [], sourceKeys: [], sourceSeq: 0,
      ev: { ...newHead(), hash: '' }, recent: [], msg: newHead(), msgUserIds: [], fpCount: 0,
    }));
  }

  /** Changes a song, if it exists (as an SQL UPDATE would), and keeps its lookup fields right. */
  private async change(id: string, fn: (w: WorkDoc) => WorkDoc): Promise<void> {
    const w = await this.work(id);
    if (w) this.s.set(`works/${id}`, indexed(fn(w)));
  }

  async updateWorkDetails(id: string, details: { title?: string; album?: string; isrc?: string; iswc?: string }): Promise<void> {
    const columns = (['title', 'album', 'isrc', 'iswc'] as const).filter((c) => details[c] !== undefined);
    if (columns.length === 0) return;
    await this.change(id, (w) => { const next = { ...w }; for (const c of columns) next[c] = details[c]!; return next; });
  }
  async setWorkOwner(id: string, ownerId: number): Promise<void> { await this.change(id, (w) => ({ ...w, ownerId, ownerStated: true })); }
  async markSent(id: string): Promise<void> { await this.change(id, (w) => ({ ...w, status: 'sent', shared: true })); }
  async markSigned(id: string): Promise<void> { await this.change(id, (w) => ({ ...w, status: 'signed' })); }

  async deleteWork(id: string): Promise<void> {
    const w = await this.work(id);
    if (!w) return;
    this.s.del(`works/${id}`);
    if (w.ev.count > 0) for (let p = 0; p <= w.ev.page; p++) this.s.del(`works/${id}/eventPages/${pad(p)}`);
    if (w.msg.count > 0) for (let p = 0; p <= w.msg.page; p++) this.s.del(`works/${id}/messagePages/${pad(p)}`);
    for (const key of w.sourceKeys) await this.dropSource(key);
    for (const f of await this.s.query(`works/${id}/fingerprints`)) {
      this.s.del(f.path);
      this.s.cleanup.push(...Session.chunkPaths(f.path, `${f.data.gen}-`, f.data.chunks as number));
    }
    for (const h of await this.s.query('syncHistory', 'workId', '==', id)) this.s.del(h.path);
  }

  // ---------- split sheets ----------

  async peopleOf(workId: string): Promise<PersonRecord[]> {
    const w = await this.work(workId);
    return (w?.people ?? []).map((p, position) => ({ ...p, workId, position }));
  }
  async personOnSheet(workId: string, email: string, artistId: string): Promise<boolean> {
    const w = await this.work(workId);
    return !!w && w.people.some((p) => p.email === email || p.artistId === artistId);
  }
  async writePeople(workId: string, rows: PersonInput[]): Promise<void> {
    // Any change withdraws earlier approvals: people approve the sheet as it stands, not an older one.
    await this.change(workId, (w) => ({ ...w, people: rows.map(personDoc), status: 'draft', splitVersion: w.splitVersion + 1 }));
  }
  async setDecisions(workId: string, personIds: number[], decision: Decision, at: number): Promise<void> {
    await this.change(workId, (w) => ({ ...w, people: w.people.map((p) => (personIds.includes(p.id) ? { ...p, decision, decidedAt: at } : p)) }));
  }
  async setPeopleSeconds(workId: string, entries: { artistName: string; seconds: number }[]): Promise<void> {
    await this.change(workId, (w) => {
      let people = w.people;
      for (const e of entries) people = people.map((p) => (p.artistName === e.artistName ? { ...p, seconds: e.seconds } : p));
      return { ...w, people };
    });
  }

  // ---------- messages and history ----------

  async messagesOf(workId: string): Promise<MessageRecord[]> {
    const all = (await this.s.query(`works/${workId}/messagePages`)).flatMap((p) => (p.data.messages ?? []) as Doc[]).sort((a, b) => a.id - b.id);
    const ids = unique(all.map((m) => m.userId as number));
    const authors = new Map((await this.s.getMany(ids.map((id) => `users/${id}`))).map((u, i) => [ids[i], u]));
    return all.filter((m) => authors.get(m.userId)).map((m) => ({ id: m.id, userId: m.userId, authorName: authors.get(m.userId)!.artistName, body: m.body, createdAt: m.createdAt }));
  }
  async addMessage(workId: string, userId: number, body: string, at: number): Promise<void> {
    const w = await this.work(workId);
    if (!w) throw new Error(`There is no song ${workId} to add a message to`);
    const item = { id: await this.nextId('messages'), userId, body, createdAt: at };
    const { page, head } = advance(w.msg, item);
    this.s.append(`works/${workId}/messagePages/${pad(page)}`, 'messages', item);
    this.s.set(`works/${workId}`, { ...w, updatedAt: at, msg: head, msgUserIds: unique([...w.msgUserIds, userId]) });
  }
  async eventsOf(workId: string): Promise<EventRecord[]> {
    return (await this.s.query(`works/${workId}/eventPages`)).flatMap((p) => (p.data.events ?? []) as Doc[])
      .map((e) => ({ time: e.time, type: e.type, text: e.text, hash: e.hash }));
  }
  async appendEvent(workId: string, type: string, text: string): Promise<void> {
    // The head of the chain is on the song, which this transaction has read (or made): no query.
    const w = await this.work(workId);
    if (!w) throw new Error(`There is no song ${workId} to add history to`);
    const time = Date.now();
    const hash = eventHash(w.ev.hash || eventGenesis(workId), time, type, text);
    const item = { time, type, text, hash };
    const { page, head } = advance(w.ev, item);
    this.s.append(`works/${workId}/eventPages/${pad(page)}`, 'events', item);
    this.s.set(`works/${workId}`, { ...w, updatedAt: time, ev: { ...head, hash }, recent: [...w.recent, { seq: w.ev.count, time, text }].slice(-RECENT) });
  }
  async activityVisibleTo(viewer: Viewer, limit: number): Promise<ActivityRecord[]> {
    const all: { workTitle: string; time: number; text: string; seq: number; workId: string }[] = [];
    for (const w of await this.visibleDocs(viewer)) {
      let lines = w.recent;
      // More was asked for than a song keeps to hand: read its whole history.
      if (limit > lines.length && w.ev.count > lines.length) lines = (await this.eventsOf(w.id)).map((e, seq) => ({ seq, time: e.time, text: e.text }));
      for (const e of lines) all.push({ workTitle: w.title, time: e.time, text: e.text, seq: e.seq, workId: w.id });
    }
    all.sort((a, b) => b.time - a.time || (a.workId === b.workId ? b.seq - a.seq : a.workId < b.workId ? -1 : 1));
    return all.slice(0, Math.max(0, limit)).map((e) => ({ workTitle: e.workTitle, time: e.time, text: e.text }));
  }

  // ---------- projects feeding songs ----------

  async findSource(userId: number, projectId: string): Promise<SourceRecord | null> {
    const s = await this.source(sourceKey(userId, projectId));
    return s ? sourceRecord(s) : null;
  }
  async sourcesOfWork(workId: string): Promise<SourceRecord[]> {
    // A song that has been read here already lists its projects, which are then fetched by id (often already read too).
    const keys = this.s.has(`works/${workId}`) ? ((await this.work(workId))?.sourceKeys ?? []).map((k) => `sources/${k}`) : null;
    const all = keys && (this.s.t || keys.every((k) => this.s.has(k)))
      ? (await this.s.getMany(keys)).filter((d) => !!d) as SourceDoc[]
      : (await this.s.query('sources', 'workId', '==', workId)).map((f) => f.data as SourceDoc);
    return all.sort((a, b) => a.linkedAt - b.linkedAt || a.seq - b.seq).map(sourceRecord);
  }
  async addSource(n: NewSource): Promise<void> {
    const key = sourceKey(n.userId, n.projectId);
    if (await this.source(key)) throw new Error('That project is already linked for this account');
    const w = await this.work(n.workId), u = await this.s.get(`users/${n.userId}`);
    if (!w || !u) throw new Error('A project can only be linked to a song and an account that exist');
    this.s.set(`sources/${key}`, { userId: n.userId, projectId: n.projectId, workId: n.workId, via: n.via, chainOk: true, chainHead: '', linkedAt: n.at, syncedAt: n.at,
      seq: w.sourceSeq, uploaderName: u.artistName, blob: null });
    this.s.set(`works/${n.workId}`, indexed({ ...w, sourceKeys: [...w.sourceKeys, key], sourceSeq: w.sourceSeq + 1 }));
  }
  async setSourceVia(userId: number, projectId: string, via: string): Promise<void> {
    const key = sourceKey(userId, projectId), s = await this.source(key);
    if (s) this.s.set(`sources/${key}`, { ...s, via });
  }
  /** Deletes a project's record and its stored payloads. */
  private async dropSource(key: string): Promise<SourceDoc | null> {
    const s = await this.source(key);
    if (!s) return null;
    this.s.del(`sources/${key}`);
    if (s.blob) this.forget(key, s.blob);
    return s;
  }
  private forget(key: string, b: Blob): void {
    this.s.cleanup.push(...Session.chunkPaths(`sources/${key}`, `${b.gen}-e`, b.ev), ...Session.chunkPaths(`sources/${key}`, `${b.gen}-l`, b.log));
  }
  async removeSource(userId: number, projectId: string): Promise<void> {
    const key = sourceKey(userId, projectId), s = await this.dropSource(key);
    if (s) await this.change(s.workId, (w) => ({ ...w, sourceKeys: w.sourceKeys.filter((k) => k !== key) }));
  }
  async putSourceRecord(userId: number, projectId: string, p: SourcePayload): Promise<void> {
    const key = sourceKey(userId, projectId), s = await this.source(key);
    if (!s) return;
    // The new payload goes under a fresh name; the record is switched to it in the transaction,
    // and the one it replaces is removed afterwards. A reader sees one upload or the other, whole.
    const gen = randomBytes(6).toString('hex');
    const evidence = Buffer.from(JSON.stringify(p.evidence)), log = Buffer.from(JSON.stringify(p.log));
    const blob: Blob = { gen, ev: this.s.stage(`sources/${key}`, `${gen}-e`, evidence), log: p.log.length > 0 ? this.s.stage(`sources/${key}`, `${gen}-l`, log) : 0 };
    this.s.pending.set(`${key}|e`, evidence); this.s.pending.set(`${key}|l`, log);
    if (s.blob) this.forget(key, s.blob);
    this.s.set(`sources/${key}`, { ...s, chainOk: p.chainOk, chainHead: p.chainHead, syncedAt: p.syncedAt, blob });
  }
  async getSourceEvidence(userId: number, projectId: string): Promise<Evidence | null> {
    const key = sourceKey(userId, projectId), s = await this.source(key);
    if (!s) return null;
    if (!s.blob) return {} as Evidence;
    return JSON.parse((this.s.pending.get(`${key}|e`) ?? await this.s.blob(`sources/${key}`, `${s.blob.gen}-e`, s.blob.ev)).toString('utf8')) as Evidence;
  }
  async getSourceLog(userId: number, projectId: string): Promise<LogLine[]> {
    const key = sourceKey(userId, projectId), s = await this.source(key);
    if (!s?.blob || s.blob.log === 0) return [];
    return JSON.parse((this.s.pending.get(`${key}|l`) ?? await this.s.blob(`sources/${key}`, `${s.blob.gen}-l`, s.blob.log)).toString('utf8')) as LogLine[];
  }
  async addSyncHistory(h: SyncHistoryRecord): Promise<void> {
    // Ids sort in the order they were made (to the millisecond, then by this process's count).
    const id = `${String(Date.now()).padStart(14, '0')}-${pad(historyCount++ % 1_000_000)}-${randomBytes(3).toString('hex')}`;
    this.s.set(`syncHistory/${id}`, { workId: h.workId, userId: h.userId, projectId: h.projectId, syncedAt: h.syncedAt, chainHead: h.chainHead, chainOk: h.chainOk, summary: h.summary });
  }
  async syncHistoryOf(userId: number): Promise<SyncHistoryRecord[]> {
    return (await this.s.query('syncHistory', 'userId', '==', userId)).map((f) => f.data)
      .map((h) => ({ workId: h.workId, userId, projectId: h.projectId, syncedAt: h.syncedAt, chainHead: h.chainHead, chainOk: h.chainOk, summary: h.summary }));
  }

  // ---------- fingerprints ----------

  async putFingerprint(workId: string, info: FingerprintInfo, data: Uint8Array): Promise<void> {
    const path = `works/${workId}/fingerprints/${info.fpId}`;
    const [song, old] = await this.s.getMany([`works/${workId}`, path]);
    if (!song) throw new Error(`There is no song ${workId} to keep a fingerprint for`);
    if (old) this.s.cleanup.push(...Session.chunkPaths(path, `${old.gen}-`, old.chunks as number));
    else if (typeof song.fpCount === 'number') this.s.set(`works/${workId}`, { ...song, fpCount: song.fpCount + 1 });   // (a song from the first build keeps no count)
    const gen = randomBytes(6).toString('hex');
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    this.s.set(path, { fpId: info.fpId, kind: info.kind, name: info.name, bounce: info.bounce, seconds: info.seconds, gen, chunks: this.s.stage(path, `${gen}-`, bytes), bytes: bytes.length });
  }
  async getFingerprint(workId: string, fpId: string): Promise<Uint8Array | null> {
    const path = `works/${workId}/fingerprints/${fpId}`;
    const meta = await this.s.get(path);
    return meta ? this.s.blob(path, `${meta.gen}-`, meta.chunks as number) : null;
  }
  async fingerprintsOf(workId: string): Promise<FingerprintInfo[]> {
    // A song already to hand that says it has none (or is gone) settles it without a look.
    if (this.s.has(`works/${workId}`)) {
      const w = await this.work(workId);
      if (!w || w.fpCount === 0) return [];
    }
    return (await this.s.query(`works/${workId}/fingerprints`)).map((f) => f.data)
      .map((f) => ({ fpId: f.fpId, kind: f.kind, name: f.name, bounce: f.bounce, seconds: f.seconds }));
  }
}

let historyCount = 0;

/** Operations that only read: on the store they run as plain reads, without a transaction. */
const READS: (keyof StoreTx)[] = ['userById', 'userByEmail', 'userByArtistId', 'emailsWithAccount', 'userBySession', 'pluginKeysOf', 'userByPluginKey',
  'workById', 'workBySongCode', 'workVisibleTo', 'worksVisibleTo', 'worksOwnedBy', 'peopleOf', 'personOnSheet', 'messagesOf', 'eventsOf', 'activityVisibleTo',
  'findSource', 'sourcesOfWork', 'getSourceEvidence', 'getSourceLog', 'syncHistoryOf', 'getFingerprint', 'fingerprintsOf'];
/** Operations that write: on the store each runs as a transaction of its own. */
const WRITES: (keyof StoreTx)[] = ['createUser', 'updateProfile', 'setUserLinks', 'setUserStanding', 'setUserAutofill', 'deleteAccount', 'createSession', 'deleteSession', 'createPluginKey', 'deletePluginKey', 'touchPluginKey',
  'createWork', 'updateWorkDetails', 'setWorkOwner', 'markSent', 'markSigned', 'deleteWork', 'writePeople', 'setDecisions', 'setPeopleSeconds', 'addMessage', 'appendEvent',
  'addSource', 'setSourceVia', 'removeSource', 'putSourceRecord', 'addSyncHistory', 'putFingerprint'];

const NOT_FOUND = 5;

/**
 * The store the server is given. It offers every operation of StoreTx (declared just below, filled
 * in by the constructor) plus `transaction` and the sign-in rate limit.
 *
 * Called on the store, a reading operation is a plain read and a writing operation is a
 * transaction of its own. Inside `transaction`, operations go through the `tx` object.
 */
export interface FirestoreStore extends StoreTx {}
export class FirestoreStore implements Store {
  /** The connections to Firestore, used in turn (see CONNECTIONS); `db` is the first. */
  clients: Firestore[];
  db: Firestore;
  private turn = 0;
  namespace: string;
  /** The document everything of this environment lives under: envs/{namespace}. */
  root: DocumentReference;
  /** A rough count of what this store has asked of Firestore (documents read, written, deleted). */
  stats = { reads: 0, writes: 0, deletes: 0 };
  /**
   * Hints, kept in memory and used only to save round trips, never to answer anything: which song and
   * accounts the last transaction that began with a given project record went on to read, and which
   * account id an Artist ID was last seen on. What a hint points at is still read from Firestore, in
   * the transaction; a hint that is out of date costs a wasted read, not a wrong answer.
   */
  hints = new Map<string, string[]>();
  artistIds = new Map<string, number>();
  /** Writes started but not waited for (see touchPluginKey). */
  private background = new Set<Promise<void>>();
  /** The transaction now running in this process, or the last one; the next waits for it. */
  private tail: Promise<unknown> = Promise.resolve();
  /**
   * The documents the last transactions read and wrote, exactly as they stood when each committed,
   * kept for SNAPSHOT_MS. A plain read by id in that moment is answered from here: it is the read
   * app.ts makes straight after its transaction, to build the reply ("the song as it now stands").
   * Transactions never use it; they always read from Firestore.
   */
  private committed = new Map<string, { data: Doc | null; until: number }>();

  constructor(clients: Firestore[], namespace: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(namespace)) throw new Error('SPLIT_TRACKER_NAMESPACE must be letters, digits, "-" and "_" (at most 100, starting with a letter or digit).');
    this.clients = clients;
    this.db = clients[0];
    this.namespace = namespace;
    this.root = this.db.collection('envs').doc(namespace);

    const self = this as unknown as Record<string, unknown>;
    const call = (ops: FsOps, name: string, args: unknown[]) => (ops as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name](...args);
    for (const name of READS) self[name] = (...args: unknown[]) => this.read((ops) => call(ops, name, args));
    for (const name of WRITES) self[name] = (...args: unknown[]) => this.transaction((tx) => call(tx as FsOps, name, args));

    // Every plugin request notes that its key was used. That one write is started here and not waited
    // for, so it costs the request no round trip; `transaction` and `idle` wait for it to land.
    this.touchPluginKey = async (keyId, at) => {
      const write: Promise<void> = this.next().doc(`${this.root.path}/pluginKeys/${keyId}`).update({ lastUsedAt: at }).then(() => { this.stats.writes++; }, (e) => {
        if ((e as { code?: number }).code !== NOT_FOUND) console.error('Could not note that a plugin key was used:', (e as Error).message);   // NOT_FOUND: the key was removed a moment ago
      }).finally(() => { this.background.delete(write); });
      this.background.add(write);
    };
  }

  justCommitted(path: string): Doc | null | undefined {
    const hit = this.committed.get(path);
    return hit && hit.until > Date.now() ? hit.data : undefined;
  }
  private keep(s: Session): void {
    const now = Date.now();
    for (const [path, hit] of this.committed) if (hit.until <= now) this.committed.delete(path);
    for (const [path, e] of s.docs) this.committed.set(path, { data: e.data, until: now + SNAPSHOT_MS });
  }

  /** The connection whose turn it is. */
  next(): Firestore { return this.clients[this.turn++ % this.clients.length]; }

  learn(artistId: string, userId: number): void {
    if (this.artistIds.size > 20_000) this.artistIds.clear();
    this.artistIds.set(artistId, userId);
  }

  /** Resolves once every write that was started without being waited for has landed. */
  async idle(): Promise<void> { await Promise.all([...this.background]); }

  /** Opens the store the environment describes: credentials as `loadServiceAccount` finds them, namespace from SPLIT_TRACKER_NAMESPACE (default "prod"). */
  static open(env: NodeJS.ProcessEnv = process.env, namespace: string = env.SPLIT_TRACKER_NAMESPACE || 'prod'): FirestoreStore {
    return new FirestoreStore(connect(loadServiceAccount(env)), namespace);
  }

  private async read<T>(fn: (ops: FsOps) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await fn(new FsOps(new Session(this, null, this.db))); } catch (e) {
        // A payload replaced while it was being read: read again, from the record that now points at the new one.
        if (!(e instanceof MissingChunk) || attempt >= 4) throw e;
      }
    }
  }

  /**
   * Runs `fn` as one Firestore transaction.
   *
   * `fn` works on an overlay (Session): its reads go to Firestore through the transaction and are
   * remembered; its writes are only noted. When `fn` returns, the noted writes are handed to
   * Firestore together and committed. Firestore commits only if nothing `fn` read has changed since
   * it was read; otherwise it runs `fn` again from the start, on a fresh overlay, with fresh reads.
   * So the history chain (the last hash is on the song document, which every appendEvent reads) and
   * split_version cannot be built on a stale value, whatever else is happening at the same moment.
   *
   * `fn` may therefore run more than once. app.ts's callbacks are safe to run again: each makes its
   * decisions from what it reads through `tx`, and changes nothing outside itself until it returns.
   * An error `fn` throws (an HttpError, say) is not retried: the transaction is dropped and nothing is written.
   *
   * Within this process transactions take turns, as they do in SqliteStore: two requests changing
   * the same song then never hold each other's locks (which Firestore resolves, but only by making
   * one wait several seconds and start again). Between processes, Firestore's own check above decides.
   */
  async createPairCode(codeHash: string, userId: number, expiresAt: number): Promise<void> {
    const codes = this.root.collection('pairCodes');
    const old = await codes.where('userId', '==', userId).get();
    const batch = this.db.batch();
    for (const d of old.docs) batch.delete(d.ref);
    batch.set(codes.doc(codeHash), { userId, expiresAt, expireAt: Timestamp.fromMillis(expiresAt) });
    await batch.commit();
    this.stats.reads += old.size; this.stats.writes += 1; this.stats.deletes += old.size;
  }
  async takePairCode(codeHash: string, now: number): Promise<number | null> {
    const ref = this.root.collection('pairCodes').doc(codeHash);
    const found = await this.db.runTransaction(async (t) => {
      const d = (await t.get(ref)).data();
      if (d) t.delete(ref);
      return d ?? null;
    });
    this.stats.reads++;
    return found && (found.expiresAt as number) > now ? found.userId as number : null;
  }

  // ---------- linking a computer from the plugin: deviceLinks/{linkHash} ----------

  async createDeviceLink(link: DeviceLinkRecord): Promise<boolean> {
    const links = this.root.collection('deviceLinks');
    const made = await this.db.runTransaction(async (t) => {
      const same = await t.get(links.where('codeHash', '==', link.codeHash));
      if (same.docs.some((d) => (d.data().expiresAt as number) > link.createdAt)) return false;
      for (const d of same.docs) t.delete(d.ref);
      t.set(links.doc(link.linkHash), { ...link, expireAt: Timestamp.fromMillis(link.expiresAt + 60 * 60_000) });
      return true;
    });
    this.stats.reads++; this.stats.writes++;
    return made;
  }
  async deviceLinkByCode(codeHash: string, now: number): Promise<DeviceLinkRecord | null> {
    const found = await this.root.collection('deviceLinks').where('codeHash', '==', codeHash).get();
    this.stats.reads += Math.max(1, found.size);
    const live = found.docs.map((d) => deviceLinkRecord(d.data())).find((l) => l.expiresAt > now);
    return live ?? null;
  }
  async decideDeviceLink(codeHash: string, now: number, outcome: { userId: number; key: string } | null): Promise<boolean> {
    const links = this.root.collection('deviceLinks');
    const done = await this.db.runTransaction(async (t) => {
      const found = await t.get(links.where('codeHash', '==', codeHash));
      const d = found.docs.find((x) => x.data().status === 'pending' && (x.data().expiresAt as number) > now);
      if (!d) return false;
      if (outcome) {
        // An approval leaves the plugin two minutes to collect the key, even right at the end of the ten.
        const expiresAt = Math.max(d.data().expiresAt as number, now + 2 * 60_000);
        t.update(d.ref, { status: 'approved', userId: outcome.userId, key: outcome.key, expiresAt, expireAt: Timestamp.fromMillis(expiresAt + 60 * 60_000) });
      } else t.update(d.ref, { status: 'denied' });
      return true;
    });
    this.stats.reads++; this.stats.writes++;
    return done;
  }
  async collectDeviceLink(linkHash: string, now: number): Promise<DeviceLinkRecord | null> {
    const ref = this.root.collection('deviceLinks').doc(linkHash);
    const found = await this.db.runTransaction(async (t) => {
      const d = (await t.get(ref)).data();
      if (!d) return null;
      const link = deviceLinkRecord(d);
      if (link.status !== 'pending' || link.expiresAt <= now) t.delete(ref);
      return link;
    });
    this.stats.reads++;
    return found;
  }

  // ---------- cached public look-ups: lookupCache/{sha256(key)} ----------

  async lookupCache(key: string, now: number): Promise<string | null> {
    const d = (await this.next().doc(`${this.root.path}/lookupCache/${sha(key)}`).get()).data();
    this.stats.reads++;
    return d && (d.expiresAt as number) > now && typeof d.value === 'string' ? d.value : null;
  }
  async putLookupCache(key: string, value: string, expiresAt: number): Promise<void> {
    await this.next().doc(`${this.root.path}/lookupCache/${sha(key)}`).set({ value, expiresAt, expireAt: Timestamp.fromMillis(expiresAt) });
    this.stats.writes++;
  }

  async adminOverview(limit: number): Promise<{ users: AdminUser[]; works: AdminWork[] }> {
    const [u, w] = await Promise.all([this.root.collection('users').limit(limit).get(), this.root.collection('works').limit(limit).get()]);
    this.stats.reads += u.size + w.size;
    const users = u.docs.map((d) => d.data()).map((x) => ({ id: x.id as number, email: x.email as string, artistId: (x.artistId ?? '') as string, artistName: x.artistName as string,
      legalName: x.legalName as string, role: (x.role ?? '') as string, createdAt: (x.createdAt ?? 0) as number,
      links: normaliseLinks(x.links), standing: normaliseStanding(x.standing) }))
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
    const works = w.docs.map((d) => d.data()).map((x) => ({ id: x.id as string, title: x.title as string, album: (x.album ?? '') as string, status: x.status as AdminWork['status'],
      ownerId: x.ownerId as number, songCode: (x.songCode ?? '') as string, people: Array.isArray(x.people) ? x.people.length : 0,
      projects: Array.isArray(x.sourceKeys) ? x.sourceKeys.length : 0, createdAt: (x.createdAt ?? 0) as number, updatedAt: (x.updatedAt ?? 0) as number }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return { users, works };
  }

  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    const result = this.tail.then(() => this.runTransaction(fn));
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async runTransaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    const attempts: Session[] = [];
    const db = this.next();
    try {
      const out = await db.runTransaction(async (t) => {
        const s = new Session(this, t, db);
        attempts.push(s);
        const result = await fn(new FsOps(s));
        await s.settle();
        s.remember();
        // Nothing to write: leave the transaction (which releases what it read) rather than commit nothing.
        if (!s.hasWrites()) throw new NothingToWrite(result);
        await s.commit();
        return result;
      }, { maxAttempts: 8 });
      this.keep(attempts.pop()!);
      await this.sweep(attempts.flatMap((a) => a.uploaded));
      return out;
    } catch (e) {
      if (e instanceof NothingToWrite) return e.result as T;
      await this.sweep(attempts.flatMap((a) => a.uploaded));
      throw e;
    } finally {
      if (this.hints.size > 20_000) this.hints.clear();
      await this.idle();
    }
  }

  /** Deletes chunks uploaded by an attempt that did not go through. A failure here loses nothing: it leaves unused chunks behind. */
  private async sweep(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    try {
      const db = this.next();
      for (let i = 0; i < paths.length; i += 400) {
        const batch = db.batch();
        for (const p of paths.slice(i, i + 400)) batch.delete(db.doc(`${this.root.path}/${p}`));
        await batch.commit();
        this.stats.deletes += Math.min(400, paths.length - i);
      }
    } catch (e) {
      console.error('Could not remove unused payload chunks:', (e as Error).message);
    }
  }

  // ---------- sign-in rate limit: in Firestore, so it holds across serverless invocations ----------

  private failures(key: string): DocumentReference { return this.next().doc(`${this.root.path}/loginFailures/${sha(key)}`); }

  async loginFailures(key: string, now: number): Promise<number> {
    const f = (await this.failures(key).get()).data();
    this.stats.reads++;
    return f && f.resetAt > now ? f.count as number : 0;
  }
  async recordLoginFailure(key: string, now: number, windowMs: number): Promise<void> {
    const ref = this.failures(key);
    await ref.firestore.runTransaction(async (t) => {
      const f = (await t.get(ref)).data();
      const cur = f && f.resetAt > now ? { count: f.count as number, resetAt: f.resetAt as number } : { count: 0, resetAt: now + windowMs };
      t.set(ref, { count: cur.count + 1, resetAt: cur.resetAt, expireAt: Timestamp.fromMillis(cur.resetAt) });
    });
    this.stats.reads++; this.stats.writes++;
  }
  async clearLoginFailures(key: string): Promise<void> {
    await this.failures(key).delete();
    this.stats.deletes++;
  }

  // ---------- for tests ----------

  /** Deletes everything under this namespace. Only for test namespaces ("test-…"); returns how many documents went. */
  async deleteNamespace(): Promise<number> {
    if (!this.namespace.startsWith('test-')) throw new Error(`Refusing to delete the namespace "${this.namespace}": only test namespaces (test-…) are deleted this way.`);
    await this.idle();
    const writer = this.db.bulkWriter();
    let deleted = 0;
    writer.onWriteResult(() => { deleted++; });
    await this.db.recursiveDelete(this.root, writer);
    await writer.close();
    this.stats.reads += deleted; this.stats.deletes += deleted;
    return deleted;
  }
}

/** Closes every Firestore connection this process opened, so it can exit. */
export async function closeFirestore(): Promise<void> {
  const open = [...connections.values()];
  connections.clear();
  for (const c of open) for (const app of c.apps) await deleteApp(app);
}
