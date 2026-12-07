/**
 * The Split Tracker web server: accounts, profiles, split sheets with approvals,
 * messages and a hash-chained history per song. Plain node:http, no framework.
 */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import type { Activity, AdminAccount, AdminOverview, ArtistCard, Evidence, HeardMix, HeardStem, SourceInfo, FingerprintDetails, LogLine, Signature, Message, PluginKey, Profile, StoredFingerprint, User, WorkDetail, WorkEvent, WorkSummary } from '../src/core/api.ts';
import { makeArtistId, makeSongCode, normaliseArtistId, normaliseSongCode } from '../src/core/artistId.ts';
import { fullyApproved, hasShare, personStatus, sendProblem, type Decision, type Person, type WorkStatus } from '../src/core/splits.ts';
import { MAX_PARTS_LINE, PARTS_EVENT, PARTS_OK_EVENT, TOO_MANY_CHOICES, choicesFromEvents, contributionOf, noChoices, parseChoices, partsConfirmation, partsEventText, partsOkText, sameChoices, sameName, taggedPartsOf, withoutData } from '../src/core/contribution.ts';
import { ENGAGEMENT_PLATFORMS, INTERNAL_LABEL, LINK_PLATFORMS, PLATFORM_RECENT, audienceOf, bandOfAccount, changeLinks, describeInternal, emptyStanding, linkProblem, type Band, type LinkPlatform, type PlatformFigures, type Standing } from '../src/core/standing.ts';
import { producerPoolOf, readOptions, suggestSplit, suggestionEventText, type FromSuggestion, type Suggestion } from '../src/core/suggest.ts';
import { DID_EVENT, DID_ITEMS, DID_OFF_EVENT, DID_OK_EVENT, DID_SIZES, MAX_DID, PRODUCERS_EVENT, PRODUCERS_OK_EVENT, agreementFromEvents, capSize, didFromEvents, didOffText, didOkText, didText,
  producersOkText, producersText, readShares, type Agreement, type DidItem, type DidSize, type DidState } from '../src/core/work.ts';
import { YOUTUBE_KEY_MISSING, YouTubeError, fetchYouTubeFigures } from './youtube.ts';
import { cleanValue, isFillField, NEVER_FILLED, type AutofillEntry, type CareerField, type DetailsResult, type FillField, type FoundField, type LookupResult } from '../src/core/autofill.ts';
import { findArtist, gapsOf, searchWithClaude, type ClaudeClient, type Found } from './lookup.ts';
import { normName } from '../tools/heat/heat.ts';
import type { AdminUser, PersonInput, PersonRecord, SourceRecord, Store, StoreTx, UserRecord, WorkRecord } from './store.ts';
import { eventGenesis, eventHash } from './store.ts';

/** A JSON object as it arrives in a request. */
type Json = Record<string, any>;

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

const SESSION_COOKIE = 'st_session';
const SESSION_DAYS = 30;
const MAX_BODY = 100_000;
const MAX_SYNC_BODY = 4_000_000, MAX_FINGERPRINT = 8_000_000, MAX_RECEIPT = 64_000_000;
const MIN_PASSWORD = 10;
/** How a change request starts in a song's messages, and how its history line reads after the person's name. */
const REQUEST_PREFIX = 'Change request: ', REQUEST_SAID = ' asked for a change: ';
const LOGIN_TRIES = 10, LOGIN_WINDOW_MS = 15 * 60_000;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

// ---------- input checks ----------

function text(v: unknown, field: string, max: number, required = false): string {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`);
  const t = v.trim();
  if (required && !t) throw new HttpError(400, `${field} is required`);
  if (t.length > max) throw new HttpError(400, `${field} is too long`);
  return t;
}
function email(v: unknown, required: boolean): string {
  const e = text(v, 'Email', 254, required).toLowerCase();
  if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new HttpError(400, 'Enter a valid email address');
  return e;
}
function percent(v: unknown, field: string): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(400, `${field} must be between 0 and 100`);
  return Math.round(n * 100) / 100;
}

// ---------- records to JSON ----------

const userJson = (u: UserRecord): User => ({
  id: u.id, email: u.email, artistId: u.artistId, artistName: u.artistName, legalName: u.legalName, role: u.role, pro: u.pro,
  ipi: u.ipi, publisher: u.publisher, publisherIpi: u.publisherIpi, isni: u.isni, phone: u.phone,
  links: u.links, standing: u.standing, autofill: u.autofill,
});

/** The year career is measured in when the figures carry no collection date. */
const thisYear = (): number => new Date().getUTCFullYear();
/** INTERNAL: an account's audience band, for the suggestion formula only. It is never put in a reply. Someone with no account is not measured. */
const bandOfUser = (u: Pick<UserRecord, 'links' | 'standing'> | null): Band | null => (u ? bandOfAccount(u.links, u.standing, thisYear()) : null);

/** A whole number from a form, or null when the field was left empty. */
function wholeNumber(v: unknown, field: string, max: number, min = 0): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${field} must be a number between ${min} and ${max}, or empty`);
  return Math.round(n);
}

/** Audience figures as an administrator sends them. */
function standingIn(v: unknown): Standing {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'Send the audience figures');
  const b = v as Json, c = (b.career && typeof b.career === 'object' ? b.career : {}) as Json;
  const sent = (b.platforms && typeof b.platforms === 'object' && !Array.isArray(b.platforms) ? b.platforms : {}) as Json;
  const day = (raw: unknown, field: string): string => {
    const d = text(raw, field, 10);
    if (d && (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d)))) throw new HttpError(400, `${field} must be a date like 2026-12-05`);
    return d;
  };
  const collectedOn = day(b.collectedOn, 'Collected on');
  if (b.sources !== undefined && !Array.isArray(b.sources)) throw new HttpError(400, 'Sources must be a list of addresses');
  const sources = ((b.sources ?? []) as unknown[]).map((x) => text(x, 'Source', 300)).filter(Boolean);
  if (sources.length > 40) throw new HttpError(400, 'Keep it to 40 sources');
  for (const src of sources) {
    let ok = false;
    try { ok = ['https:', 'http:'].includes(new URL(src).protocol); } catch { /* not an address */ }
    if (!ok) throw new HttpError(400, `Each source must be a web address: ${src.slice(0, 60)}`);
  }
  const out = emptyStanding();
  for (const p of ENGAGEMENT_PLATFORMS) {
    const f = (sent[p] && typeof sent[p] === 'object' ? sent[p] : {}) as Json;
    const figures: PlatformFigures = { audience: wholeNumber(f.audience, `${p} audience`, 1e12), collectedOn: day(f.collectedOn, `${p} collected on`), source: text(f.source, `${p} source`, 300) };
    for (const signal of PLATFORM_RECENT[p]) figures[signal] = wholeNumber(f[signal], `${p} ${signal}`, 1e13);
    out.platforms[p] = figures;
  }
  return {
    collectedOn, platforms: out.platforms, sources,
    career: {
      firstReleaseYear: wholeNumber(c.firstReleaseYear, 'First release year', 2200, 1900), studioAlbums: wholeNumber(c.studioAlbums, 'Studio albums', 1000) ?? 0, eps: wholeNumber(c.eps, 'EPs', 1000) ?? 0,
      grammyWins: wholeNumber(c.grammyWins, 'Grammy wins', 1000) ?? 0, grammyNominations: wholeNumber(c.grammyNominations, 'Grammy nominations', 1000) ?? 0,
      otherAwards: wholeNumber(c.otherAwards ?? c.otherMajorAwards, 'Other major awards', 1000) ?? 0,
    },
  };
}

/** What a save that started from a suggested split sends along, or null when it did not. */
function fromSuggestionIn(v: unknown): FromSuggestion | null {
  if (v === undefined || v === null) return null;
  const b = v as Json, options = typeof v === 'object' && b.options && typeof b.options === 'object' ? readOptions(b.options) : 'missing';
  if (typeof options === 'string' || !Array.isArray(b.rows) || b.rows.length > 50)
    throw new HttpError(400, 'The suggested split sent with this save cannot be read');
  return { options,
    rows: (b.rows as Json[]).map((r) => ({ artistName: text(r?.artistName, 'Artist name', 80), songwriting: percent(r?.songwriting ?? 0, 'Suggested songwriting share'), recording: percent(r?.recording ?? 0, 'Suggested recording share') })) };
}

export interface AppOptions {
  /** Built page to serve at "/". */
  pagePath?: string;
  /** Set when served over HTTPS so the session cookie is marked Secure. */
  secureCookies?: boolean;
  /** Set when a trusted proxy (Vercel) sits in front and passes the caller's address in X-Forwarded-For.
      Never set it on a server reached directly: the header could then be made up to dodge the sign-in limit. */
  trustProxy?: boolean;
  /** Emails (lower-case) whose accounts may open the read-only administrator's overview. */
  adminEmails?: string[];
  /** A YouTube Data API key (env YOUTUBE_API_KEY). Without one, figures are typed in by an administrator. */
  youtubeApiKey?: string;
  /** How the server reaches the network (the YouTube fetcher and "Fill in my details"). Tests pass a stand-in. */
  fetch?: typeof fetch;
  /** A Claude API client (built from env ANTHROPIC_API_KEY). Without one, "Fill in my details" uses official sources only. Tests pass a stand-in. */
  claude?: ClaudeClient | null;
  /** The site's canonical address (env PUBLIC_URL), told to plugins so they follow a move to a new domain. */
  publicUrl?: string;
}

/**
 * Builds the request handler on a store (server/store.ts).
 *
 * The helpers below take the store, or a transaction of it, as their first argument `s`, so the
 * same code reads through whichever is in hand. Routes that change something do their checks and
 * their writes inside one `store.transaction`, reads first and writes after, and build their reply
 * from a fresh read once it has finished.
 */
export function createApp(store: Store, options: AppOptions = {}) {
  const admins = new Set((options.adminEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
  const youtubeKey = (options.youtubeApiKey ?? '').trim();
  /** An account as its owner sees it. */
  const me = (u: UserRecord): User => ({ ...userJson(u), isAdmin: admins.has(u.email) || undefined });

  // ---------- Artist IDs ----------

  async function newArtistId(s: StoreTx): Promise<string> {
    for (;;) {
      const id = makeArtistId(randomBytes(7));
      if (!await s.userByArtistId(id)) return id;
    }
  }

  async function artistCard(raw: unknown): Promise<ArtistCard> {
    const id = normaliseArtistId(typeof raw === 'string' ? raw : '');
    if (!id) throw new HttpError(400, 'That is not an Artist ID. It looks like ST-7K2Q-9FXM.');
    const u = await store.userByArtistId(id);
    if (!u) throw new HttpError(404, 'No account has that Artist ID. They need to sign up first.');
    return { artistId: u.artistId, artistName: u.artistName, legalName: u.legalName, role: u.role, pro: u.pro, ipi: u.ipi, publisher: u.publisher, publisherIpi: u.publisherIpi, email: u.email };
  }

  // ---------- history ----------

  function chainIntact(workId: string, events: WorkEvent[]): boolean {
    let prev = eventGenesis(workId);
    for (const e of events) {
      if (e.hash !== eventHash(prev, e.time, e.type, e.text)) return false;
      prev = e.hash;
    }
    return true;
  }

  // ---------- sessions ----------

  async function startSession(res: ServerResponse, userId: number): Promise<void> {
    const token = randomBytes(32).toString('base64url');
    const maxAge = SESSION_DAYS * 86_400;
    await store.createSession(sha256(token), userId, Date.now() + maxAge * 1000);
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${options.secureCookies ? '; Secure' : ''}`);
  }

  function sessionToken(req: IncomingMessage): string | null {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const [k, v] = part.trim().split('=');
      if (k === SESSION_COOKIE && v) return v;
    }
    return null;
  }

  async function currentUser(req: IncomingMessage): Promise<UserRecord | null> {
    const token = sessionToken(req);
    if (!token) return null;
    return store.userBySession(sha256(token), Date.now());
  }

  async function requireUser(req: IncomingMessage): Promise<UserRecord> {
    const u = await currentUser(req);
    if (!u) throw new HttpError(401, 'Sign in to continue');
    return u;
  }

  // ---------- works ----------

  /** The song, for someone who may see it (the store decides who may). For everyone else it does not exist. */
  async function visibleWork(s: StoreTx, user: UserRecord, id: string): Promise<WorkRecord> {
    const w = await s.workVisibleTo(user, id);
    if (!w) throw new HttpError(404, 'Song not found');
    return w;
  }

  /** The owner, and the person who started the song, may change it. */
  const manages = (user: UserRecord, w: WorkRecord): boolean => w.ownerId === user.id || w.createdBy === user.id;

  /**
   * Everyone's input on a song (work.ts), read from its history: the "What I did" claims, the producers'
   * agreement, and who is in the producer portion now. `managers` are the names of the owner and of whoever
   * started the song, whose confirmations count even when they have no row.
   */
  async function inputOf(s: StoreTx, w: WorkRecord, people: PersonRecord[], events: { type: string; text: string; time: number }[]): Promise<{ did: DidState[]; agreement: Agreement | null; pool: string[]; managers: string[] }> {
    const [owner, starter] = await Promise.all([s.userById(w.ownerId), w.createdBy === w.ownerId ? null : s.userById(w.createdBy)]);
    const managers = [owner?.artistName ?? '', starter?.artistName ?? ''].filter(Boolean);
    const did = didFromEvents(events, people.map((p) => p.artistName), managers);
    const pool = producerPoolOf(people.map((p) => ({ artistName: p.artistName, role: p.role, isOwner: !!owner && ((!!p.email && p.email === owner.email) || (!!p.artistId && p.artistId === owner.artistId)) })), did);
    return { did, agreement: agreementFromEvents(events, pool), pool, managers };
  }
  /** The name the signed-in person counts as on this song: their row, else their account name if they manage it, else ''. */
  const nameOn = (u: UserRecord, w: WorkRecord, people: PersonRecord[]): string =>
    people.find((p) => (!!p.email && p.email === u.email) || (!!p.artistId && p.artistId === u.artistId))?.artistName ?? (manages(u, w) ? u.artistName : '');

  async function newSongCode(s: StoreTx): Promise<string> {
    for (;;) {
      const code = makeSongCode(randomBytes(7));
      if (!await s.workBySongCode(code)) return code;
    }
  }

  const shareOf = (p: { writerShare: number; masterShare: number }) => hasShare({ writerShare: p.writerShare, masterShare: p.masterShare });

  async function summary(s: StoreTx, user: UserRecord, w: WorkRecord, given?: PersonRecord[]): Promise<WorkSummary> {
    const people = given ?? await s.peopleOf(w.id);
    const mine = people.find((p) => p.email === user.email);
    const sent = w.status === 'sent';
    const owner = (await s.userById(w.ownerId))!;
    return {
      id: w.id, title: w.title, album: w.album, status: w.status, isOwner: manages(user, w),
      songCode: w.songCode, ownerName: owner.artistName, ownerArtistId: owner.artistId, ownerStated: w.ownerStated, youOwn: w.ownerId === user.id,
      people: people.map((p) => p.artistName),
      yourWriterShare: mine ? mine.writerShare : null,
      awaiting: sent ? people.filter((p) => shareOf(p) && p.decision !== 'approved').length : 0,
      needsYou: sent && !!mine && mine.decision === 'none' && shareOf(mine),
      updatedAt: w.updatedAt,
    };
  }

  /** A split sheet as the page shows it, with whether each person has an account. */
  async function sheetRows(s: StoreTx, status: WorkStatus, people: PersonRecord[]): Promise<Person[]> {
    const accounts = new Set(await s.emailsWithAccount(people.map((p) => p.email).filter(Boolean)));
    return people.map((p) => ({
      artistName: p.artistName, legalName: p.legalName, role: p.role, writerShare: p.writerShare, masterShare: p.masterShare,
      email: p.email, status: personStatus(status, p.decision, shareOf(p)),
      hasAccount: !!p.email && accounts.has(p.email),
      artistId: p.artistId, pro: p.pro, ipi: p.ipi, publisher: p.publisher, publisherIpi: p.publisherIpi, terms: p.terms, seconds: p.seconds,
    }));
  }

  async function detail(s: StoreTx, user: UserRecord, w: WorkRecord): Promise<WorkDetail> {
    // Independent reads, asked for together: a store that answers over a network need not be waited on one at a time.
    const [people, stored, events, sources] = await Promise.all([s.peopleOf(w.id), s.messagesOf(w.id), s.eventsOf(w.id) as Promise<WorkEvent[]>, loadSources(s, w.id)]);
    const messages: Message[] = stored.map((m) => ({ id: m.id, author: m.authorName, mine: m.userId === user.id, body: m.body, time: m.createdAt }));
    const mine = people.find((p) => p.email === user.email);
    const [top, rows, input] = await Promise.all([summary(s, user, w, people), sheetRows(s, w.status, people), inputOf(s, w, people, events)]);
    return {
      did: input.did, producerAgreement: input.agreement, producerPool: input.pool, youAre: nameOn(user, w, people),
      ...top, rows, messages, events,
      isrc: w.isrc, iswc: w.iswc, splitVersion: w.splitVersion, sources: sourceList(w, sources),
      yourDecision: mine ? mine.decision : null,
      openRequest: openRequest(events),
      chainIntact: chainIntact(w.id, events),
      evidence: evidenceOf(w.ownerId, sources),
    };
  }

  /** The latest change request nobody has marked as handled yet: who asked, and for what. Read from the song's history. */
  function openRequest(events: { type: string; text: string; time: number }[]): WorkDetail['openRequest'] {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'REQUEST_DONE') return null;
      if (events[i].type !== 'REQUEST') continue;
      const cut = events[i].text.indexOf(REQUEST_SAID);
      return cut < 0 ? null : { artistName: events[i].text.slice(0, cut), text: events[i].text.slice(cut + REQUEST_SAID.length), time: events[i].time };
    }
    return null;
  }

  /** One row of a split sheet as it comes in. Rows may name an account by Artist ID; that fixes the row's email. */
  type RowIn = PersonInput;

  /** Ties each row to its account (by Artist ID, else by email) and makes sure no address is on the sheet twice. Reads only. */
  async function resolveRows(s: StoreTx, rows: RowIn[]): Promise<PersonInput[]> {
    const used = new Set<string>();
    const out: PersonInput[] = [];
    const accounts = await Promise.all(rows.map((r) => (r.artistId ? s.userByArtistId(r.artistId) : r.email ? s.userByEmail(r.email) : null)));
    for (const [i, r] of rows.entries()) {
      const account = accounts[i];
      let address = account?.email ?? r.email;
      if (used.has(address)) address = '';   // nobody approves twice
      if (address) used.add(address);
      out.push({ ...r, email: address, artistId: account?.artistId ?? r.artistId });
    }
    return out;
  }

  const rowIn = (p: Json): RowIn => ({
    artistName: text(p?.artistName, 'Artist name', 80, true), legalName: text(p?.legalName, 'Legal name', 120),
    role: text(p?.role, 'Role', 60) || 'Other', writerShare: percent(p?.writerShare ?? 0, 'Writer share'), masterShare: percent(p?.masterShare ?? 0, 'Master share'),
    email: email(p?.email, false), artistId: normaliseArtistId(text(p?.artistId, 'Artist ID', 20)) ?? '',
    pro: text(p?.pro, 'PRO', 60), ipi: text(p?.ipi, 'IPI number', 40), publisher: text(p?.publisher, 'Publisher', 120),
    publisherIpi: text(p?.publisherIpi, 'Publisher IPI', 40), terms: text(p?.terms, 'Deal notes', 300),
    seconds: Math.max(0, Math.round(Number(p?.seconds) || 0)),
  });

  const fresh = async (user: UserRecord, id: string): Promise<WorkDetail> => detail(store, user, await visibleWork(store, user, id));

  /** Whether everyone with a share has approved, given the sheet as read and the decisions about to be written. */
  const completes = (people: PersonRecord[], changed: number[], decision: Decision): boolean =>
    fullyApproved(people.map((p) => ({ share: shareOf(p), decision: changed.includes(p.id) ? decision : p.decision })));

  async function sign(tx: StoreTx, workId: string): Promise<void> {
    await tx.markSigned(workId);
    await tx.appendEvent(workId, 'SIGNED', 'Everyone with a share approved. The split sheet is signed.');
  }

  const describeSplit = (rows: { artistName: string; writerShare: number; masterShare: number }[]): string =>
    rows.map((r) => `${r.artistName} ${r.writerShare}/${r.masterShare}`).join(', ');

  // ---------- routes ----------

  type Handler = (ctx: { req: IncomingMessage; res: ServerResponse; body: Json; raw: Buffer; params: string[] }) => unknown | Promise<unknown>;
  interface RouteOptions {
    /** 'key' routes are called by the plugin with a plugin key instead of a browser session. */
    auth?: 'session' | 'key';
    /** Take the body as bytes instead of JSON. */
    raw?: boolean;
    maxBody?: number;
  }
  const routes: { method: string; pattern: RegExp; handler: Handler; opts: RouteOptions }[] = [];
  const route = (method: string, pattern: RegExp, handler: Handler, opts: RouteOptions = {}) => routes.push({ method, pattern, handler, opts });

  route('GET', /^\/api\/health$/, () => ({ ok: true }));

  route('POST', /^\/api\/register$/, async ({ res, body }) => {
    const address = email(body.email, true);
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < MIN_PASSWORD) throw new HttpError(400, `Use a password of at least ${MIN_PASSWORD} characters`);
    if (password.length > 200) throw new HttpError(400, 'Password is too long');
    const artistName = text(body.artistName, 'Artist name', 80, true);
    const legalName = text(body.legalName, 'Legal name', 120, true);
    if (await store.userByEmail(address)) throw new HttpError(409, 'That email already has an account. Sign in instead.');

    const salt = randomBytes(16);
    const hash = await scryptAsync(password, salt, 64);
    const created = await store.createUser({ email: address, passHash: hash.toString('hex'), passSalt: salt.toString('hex'), artistName, legalName,
      createdAt: Date.now(), artistId: await newArtistId(store) });
    await startSession(res, created.id);
    return me(created);
  });

  route('POST', /^\/api\/login$/, async ({ req, res, body }) => {
    const address = email(body.email, true);
    const password = typeof body.password === 'string' ? body.password : '';
    // Behind a proxy the connection is the proxy's (and on Vercel there may be no socket at all).
    const forwarded = options.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
    const key = `${address}|${forwarded || req.socket?.remoteAddress || 'unknown'}`;
    if (await store.loginFailures(key, Date.now()) >= LOGIN_TRIES) throw new HttpError(429, 'Too many attempts. Wait 15 minutes and try again.');

    const u = await store.userByEmail(address);
    // Hash even when the account does not exist, so the reply takes the same time either way.
    const salt = u ? Buffer.from(u.passSalt, 'hex') : Buffer.alloc(16);
    const hash = await scryptAsync(password.slice(0, 200), salt, 64);
    if (!u || !timingSafeEqual(hash, Buffer.from(u.passHash, 'hex'))) {
      await store.recordLoginFailure(key, Date.now(), LOGIN_WINDOW_MS);
      throw new HttpError(401, 'Email or password is incorrect');
    }
    await store.clearLoginFailures(key);
    await startSession(res, u.id);
    return me(u);
  });

  route('POST', /^\/api\/logout$/, async ({ req, res }) => {
    const token = sessionToken(req);
    if (token) await store.deleteSession(sha256(token));
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    return { ok: true };
  });

  route('GET', /^\/api\/me$/, async ({ req }) => me(await requireUser(req)));

  const requireAdmin = async (req: IncomingMessage): Promise<UserRecord> => {
    const u = await requireUser(req);
    // Anyone else is told nothing is there.
    if (!admins.has(u.email)) throw new HttpError(404, 'Not found');
    return u;
  };

  /** An account as the administrator's screen lists it, with the internal measure worked out from its figures. Administrators only. */
  const adminAccount = (x: Pick<AdminUser, 'email' | 'artistId' | 'artistName' | 'legalName' | 'role' | 'links' | 'standing'>, joined: number, songs: number): AdminAccount => {
    const a = audienceOf(x.links, x.standing, thisYear());
    return { email: x.email, artistId: x.artistId, artistName: x.artistName, legalName: x.legalName, role: x.role, joined, songs, isAdmin: admins.has(x.email),
      links: x.links, standing: x.standing, internal: { label: INTERNAL_LABEL, measure: a.measure, band: a.band, lines: describeInternal(a) } };
  };

  /** The account an administrator's route names by its Artist ID. */
  async function accountFor(s: StoreTx, raw: string): Promise<UserRecord> {
    const id = normaliseArtistId(decodeURIComponent(raw));
    const found = id ? await s.userByArtistId(id) : null;
    if (!found) throw new HttpError(404, 'No account has that Artist ID');
    return found;
  }
  const adminAccountNow = async (userId: number): Promise<AdminAccount> => {
    const [u, owned] = await Promise.all([store.userById(userId), store.worksOwnedBy(userId)]);
    return adminAccount(u!, 0, owned.length);
  };

  /** The administrator's overview: every account and every song. It shows no passwords, plugin keys,
      messages or split shares. The only things an administrator changes are below it: whether a
      profile link is verified, and an account's audience figures. */
  route('GET', /^\/api\/admin\/overview$/, async ({ req }): Promise<AdminOverview> => {
    await requireAdmin(req);
    const { users, works } = await store.adminOverview(500);
    const names = new Map(users.map((x) => [x.id, x.artistName]));
    const owned = new Map<number, number>();
    for (const w of works) owned.set(w.ownerId, (owned.get(w.ownerId) ?? 0) + 1);
    const day = Date.now() - 24 * 60 * 60 * 1000, week = Date.now() - 7 * 24 * 60 * 60 * 1000;
    return {
      totals: { accounts: users.length, songs: works.length, signed: works.filter((w) => w.status === 'signed').length,
        waiting: works.filter((w) => w.status === 'sent').length, newAccountsThisWeek: users.filter((x) => x.createdAt >= week).length,
        songsChangedToday: works.filter((w) => w.updatedAt >= day).length },
      accounts: users.map((x) => adminAccount(x, x.createdAt, owned.get(x.id) ?? 0)),
      youtubeFetch: !!youtubeKey,
      songs: works.map((w) => ({ title: w.title, album: w.album, status: w.status, owner: names.get(w.ownerId) ?? `account ${w.ownerId}`, songCode: w.songCode, people: w.people, projects: w.projects, updated: w.updatedAt })),
    };
  });

  /** Marks one profile link of an account as verified (it is really theirs), or takes the mark away. */
  route('PUT', /^\/api\/admin\/accounts\/([^/]{1,40})\/links\/([A-Za-z]{1,20})$/, async ({ req, body, params }): Promise<AdminAccount> => {
    await requireAdmin(req);
    const platform = params[1] as LinkPlatform;
    if (!LINK_PLATFORMS.includes(platform)) throw new HttpError(404, 'Not found');
    if (typeof body.verified !== 'boolean') throw new HttpError(400, 'Say whether the link is verified');
    const id = await store.transaction(async (tx) => {
      const target = await accountFor(tx, params[0]);
      if (!target.links[platform].url) throw new HttpError(400, 'This account has no link for that platform');
      await tx.setUserLinks(target.id, { ...target.links, [platform]: { url: target.links[platform].url, status: body.verified ? 'verified' : 'unverified' } });
      return target.id;
    });
    return adminAccountNow(id);
  });

  /** Saves an account's audience figures, as an administrator typed them. */
  route('PUT', /^\/api\/admin\/accounts\/([^/]{1,40})\/standing$/, async ({ req, body, params }): Promise<AdminAccount> => {
    await requireAdmin(req);
    const standing = standingIn(body.standing);
    const id = await store.transaction(async (tx) => {
      const target = await accountFor(tx, params[0]);
      await tx.setUserStanding(target.id, standing);
      return target.id;
    });
    return adminAccountNow(id);
  });

  /**
   * Fetches an account's YouTube figures with the official YouTube Data API (public data, read with the
   * server's own API key) and stores them. Only for a YouTube link an administrator has verified.
   * This is the only outbound call the server makes.
   */
  route('POST', /^\/api\/admin\/accounts\/([^/]{1,40})\/youtube$/, async ({ req, params }): Promise<AdminAccount> => {
    await requireAdmin(req);
    if (!youtubeKey) throw new HttpError(400, YOUTUBE_KEY_MISSING);
    const target = await accountFor(store, params[0]);
    const link = target.links.youtube;
    if (!link.url || link.status !== 'verified') throw new HttpError(400, 'Verify this account\'s YouTube link first.');
    let figures;
    try { figures = await fetchYouTubeFigures(link.url, youtubeKey, options.fetch ?? fetch, Date.now()); }
    catch (e) { if (e instanceof YouTubeError) throw new HttpError(502, e.message); throw e; }
    const today = new Date().toISOString().slice(0, 10);
    await store.transaction(async (tx) => {
      const now = (await tx.userById(target.id))!;
      const standing = now.standing ?? emptyStanding();
      await tx.setUserStanding(target.id, { ...standing, platforms: { ...standing.platforms,
        youtube: { audience: figures.audience ?? standing.platforms.youtube.audience, recentViews: figures.recentViews, recentInteractions: figures.recentInteractions, collectedOn: today, source: 'YouTube Data API' } } });
    });
    return adminAccountNow(target.id);
  });

  /** Saves the signed-in person's music profile links. A link that changed is unverified again. */
  route('PUT', /^\/api\/profile\/links$/, async ({ req, body }) => {
    const u = await requireUser(req);
    const sent = (body.links && typeof body.links === 'object' && !Array.isArray(body.links) ? body.links : null) as Json | null;
    if (!sent) throw new HttpError(400, 'Send your profile links');
    const urls: Partial<Record<LinkPlatform, string>> = {};
    for (const p of LINK_PLATFORMS) {
      if (sent[p] === undefined) continue;
      const url = text(sent[p], 'Link', 2000);
      const problem = linkProblem(p, url);
      if (problem) throw new HttpError(400, problem);
      urls[p] = url;
    }
    await store.transaction(async (tx) => {
      const now = (await tx.userById(u.id))!;
      await tx.setUserLinks(u.id, changeLinks(now.links, urls));
    });
    return me((await store.userById(u.id))!);
  });

  // ---------- "Fill in my details": public facts about the person, found for them and saved only when they say so ----------

  const LOOKUP_DAYS = 7, LOOKUPS_PER_DAY = 30, AI_LOOKUPS_PER_DAY = 3, DAY_MS = 86_400_000;
  /** How long the AI pass may take, so the whole reply fits in the server's time per request. */
  const AI_BUDGET_MS = 70_000;
  const lookupDeps = () => ({ fetch: options.fetch ?? fetch, claude: options.claude ?? null, now: Date.now });

  function lookupInput(body: Json): { name: string; country: string; key: string } {
    const name = text(body.name, 'Artist name', 80, true);
    const country = text(body.country, 'Country', 2).toLowerCase();
    if (country && !/^[a-z]{2}$/.test(country)) throw new HttpError(400, 'Choose a country from the list');
    const norm = normName(name);
    if (!norm) throw new HttpError(400, 'Type your artist name');
    return { name, country, key: `${norm}|${country}` };
  }

  /** The first pass for a name, from the cache when it is under a week old. Counts against the person's daily look-ups only when it asks the sources. */
  async function foundFor(u: UserRecord, input: { name: string; country: string; key: string }, ask: boolean): Promise<{ found: Found[]; note: string } | null> {
    const cached = await store.lookupCache(`find|${input.key}`, Date.now());
    if (cached) return JSON.parse(cached) as { found: Found[]; note: string };
    if (!ask) return null;
    await limit(`lookup|${u.id}`, LOOKUPS_PER_DAY, DAY_MS, 'That is enough look-ups for today. Try again tomorrow, or type your details on your Profile.');
    const result = await findArtist(lookupDeps(), input.name, input.country);
    // A partial answer (a service was busy) is not kept, so the next press asks again.
    if (!result.note) await store.putLookupCache(`find|${input.key}`, JSON.stringify(result), Date.now() + LOOKUP_DAYS * DAY_MS);
    return result;
  }

  /** Every field found for one candidate: the official sources', then the AI web search's for what they left empty (cached a week). */
  async function detailsFor(u: UserRecord, input: { name: string; country: string; key: string }, candidateId: string, ask: boolean): Promise<DetailsResult | null> {
    const first = await foundFor(u, input, ask);
    const found = first?.found.find((f) => f.candidate.id === candidateId);
    if (!found) return null;
    let fields: FoundField[] = found.fields, searched = false, note = first!.note;
    const claude = options.claude ?? null;
    const gaps = gapsOf(found.fields);
    if (claude && gaps.length > 0) {
      const aiKey = `ai|${input.key}|${candidateId}`;
      const cached = await store.lookupCache(aiKey, Date.now());
      let extra: FoundField[] | null = cached ? JSON.parse(cached) as FoundField[] : null;
      if (!extra && ask) {
        if (await store.loginFailures(`ai|${u.id}`, Date.now()) >= AI_LOOKUPS_PER_DAY) note = note || 'The wider web search can be used 3 times a day. These details come from official sources only.';
        else {
          await store.recordLoginFailure(`ai|${u.id}`, Date.now(), DAY_MS);
          const r = await searchWithClaude(claude, found, gaps, input.name, input.country, Date.now() + AI_BUDGET_MS, Date.now);
          if (!r.note) await store.putLookupCache(aiKey, JSON.stringify(r.fields), Date.now() + LOOKUP_DAYS * DAY_MS);
          extra = r.fields; note = note || r.note;
        }
      }
      if (extra && extra.length) { fields = [...fields, ...extra.filter((x) => gaps.includes(x.field))]; searched = true; }
    }
    return { candidate: found.candidate, fields, searched, note };
  }

  /** Step 1, "Find me": up to three people the name may belong to. */
  route('POST', /^\/api\/profile\/lookup$/, async ({ req, body }): Promise<LookupResult & { note: string }> => {
    const u = await requireUser(req);
    const result = (await foundFor(u, lookupInput(body), true))!;
    return { candidates: result.found.map((f) => f.candidate), note: result.note };
  });

  /** Step 2, "This is me": what would be filled for that person, field by field, each with its source. Nothing is saved. */
  route('POST', /^\/api\/profile\/lookup\/details$/, async ({ req, body }): Promise<DetailsResult> => {
    const u = await requireUser(req);
    const d = await detailsFor(u, lookupInput(body), text(body.candidateId, 'Candidate', 200, true), true);
    if (!d) throw new HttpError(404, 'That look-up has expired. Press Find me again.');
    return d;
  });

  /** Step 3, "Save these details": saves the ticked fields, as the person left them. Only fields the look-up found can be saved here. */
  route('POST', /^\/api\/profile\/autofill$/, async ({ req, body }) => {
    const u = await requireUser(req);
    const input = lookupInput(body);
    const sent = Array.isArray(body.fields) ? (body.fields as Json[]).slice(0, 40) : null;
    if (!sent || sent.length === 0) throw new HttpError(400, 'Tick at least one detail to save');
    for (const f of sent) {
      if ((NEVER_FILLED as readonly string[]).includes(String(f?.field))) throw new HttpError(400, 'Legal name, email, phone and IPI numbers are never filled from public sources. Type them on your Profile.');
      if (!isFillField(f?.field)) throw new HttpError(400, 'One of the details cannot be filled in this way');
    }
    const d = await detailsFor(u, input, text(body.candidateId, 'Candidate', 200, true), false);
    if (!d) throw new HttpError(409, 'That look-up has expired. Press Find me again.');

    const year = new Date().getUTCFullYear();
    const saved: AutofillEntry['fields'] = [];
    for (const f of sent) {
      const field = f.field as FillField;
      const found = d.fields.find((x) => x.field === field);
      if (!found) throw new HttpError(400, `${field} was not found publicly. Type it on your Profile instead.`);
      if (saved.some((x) => x.field === field)) continue;
      const value = cleanValue(field, f.value, year);
      if (value === null) throw new HttpError(400, `${found.label}: that value cannot be saved. Check it and try again.`);
      saved.push({ field, value, source: found.source, origin: value === found.value ? 'public' : 'edited' });
    }

    await store.transaction(async (tx) => {
      const now = (await tx.userById(u.id))!;
      const get = (f: FillField) => saved.find((x) => x.field === f)?.value;
      if (get('role') || get('pro') || get('publisher')) {
        await tx.updateProfile(u.id, { artistName: now.artistName, legalName: now.legalName, role: get('role') ?? now.role, pro: get('pro') ?? now.pro, ipi: now.ipi,
          publisher: get('publisher') ?? now.publisher, publisherIpi: now.publisherIpi, isni: now.isni, phone: now.phone });
      }
      const urls = Object.fromEntries(saved.filter((x) => x.field.startsWith('link.')).map((x) => [x.field.slice(5), x.value]));
      // A link that changed is unverified again, as when it is typed in.
      if (Object.keys(urls).length) await tx.setUserLinks(u.id, changeLinks(now.links, urls));
      const career = saved.filter((x) => x.field.startsWith('career.'));
      if (career.length) {
        const standing = now.standing ?? emptyStanding();
        const next = { ...standing.career };
        for (const x of career) (next as Record<CareerField, number | null>)[x.field.slice(7) as CareerField] = Number(x.value);
        const sources = [...standing.sources];
        for (const x of career) if (!sources.includes(x.source) && sources.length < 40) sources.push(x.source);
        await tx.setUserStanding(u.id, { ...standing, career: next, sources });
      }
      await tx.setUserAutofill(u.id, [...now.autofill, { at: Date.now(), candidate: d.candidate.summary, fields: saved }].slice(-20));
    });
    return me((await store.userById(u.id))!);
  });

  route('PUT', /^\/api\/profile$/, async ({ req, body }) => {
    const u = await requireUser(req);
    const p: Profile = {
      artistName: text(body.artistName, 'Artist name', 80, true), legalName: text(body.legalName, 'Legal name', 120, true),
      role: text(body.role, 'Role', 60) || 'Artist', pro: text(body.pro, 'PRO', 60), ipi: text(body.ipi, 'IPI number', 40),
      publisher: text(body.publisher, 'Publisher', 120), publisherIpi: text(body.publisherIpi, 'Publisher IPI', 40),
      isni: text(body.isni, 'ISNI', 40), phone: text(body.phone, 'Phone', 40),
    };
    // Draft sheets that name this account follow the profile. Sent and signed sheets stay as approved.
    return me(await store.updateProfile(u.id, p));
  });

  route('GET', /^\/api\/works$/, async ({ req }) => {
    const u = await requireUser(req);
    return Promise.all((await store.worksVisibleTo(u)).map((w): Promise<WorkSummary> => summary(store, u, w)));
  });

  route('GET', /^\/api\/activity$/, async ({ req }): Promise<Activity[]> => {
    const u = await requireUser(req);
    return (await store.activityVisibleTo(u, 12)).map((e) => ({ work: e.workTitle, time: e.time, text: withoutData(e.text) }));
  });

  route('POST', /^\/api\/works$/, async ({ req, body }) => {
    const u = await requireUser(req);
    const title = text(body.title, 'Title', 120, true);
    const album = text(body.album, 'Album', 120);
    const id = randomBytes(8).toString('hex');
    await store.transaction(async (tx) => {
      // Optionally start from the split of another of your songs, so an album can share one split.
      let template: PersonRecord[] | null = null;
      if (body.copyFrom !== undefined && body.copyFrom !== '') {
        const source = await visibleWork(tx, u, text(body.copyFrom, 'Song to copy', 16));
        if (!manages(u, source)) throw new HttpError(403, 'You can only copy the split of a song you created');
        template = await tx.peopleOf(source.id);
      }
      const [rows, songCode] = await Promise.all([resolveRows(tx, template ? template.map((p) => ({ artistName: p.artistName, legalName: p.legalName, role: p.role, writerShare: p.writerShare, masterShare: p.masterShare,
        email: p.email, artistId: p.artistId, pro: p.pro, ipi: p.ipi, publisher: p.publisher, publisherIpi: p.publisherIpi, terms: p.terms, seconds: 0 })) : [ownRow(u)]), newSongCode(tx)]);

      // A song made here is its maker's from the start. It can be handed to someone else later.
      await tx.createWork({ id, ownerId: u.id, createdBy: u.id, ownerStated: true, songCode, title, album, createdAt: Date.now() }, rows);
      await tx.appendEvent(id, 'CREATE', `${u.artistName} created "${title}"${album ? ` on "${album}"` : ''}${template ? ', starting from the split of another song' : ''}`);
    });
    return fresh(u, id);
  });

  route('PUT', /^\/api\/works\/([0-9a-f]{16})$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (!manages(u, w)) throw new HttpError(403, 'Only the owner, or the person who started this song, can change its details');
      const title = text(body.title, 'Title', 120, true), album = text(body.album, 'Album', 120);
      const isrc = body.isrc === undefined ? w.isrc : text(body.isrc, 'ISRC', 20), iswc = body.iswc === undefined ? w.iswc : text(body.iswc, 'ISWC', 20);
      if (title !== w.title || album !== w.album || isrc !== w.isrc || iswc !== w.iswc) {
        await tx.updateWorkDetails(w.id, { title, album, isrc, iswc });
        await tx.appendEvent(w.id, 'FILE', `${u.artistName} filed this as "${title}"${album ? ` on "${album}"` : ' (single)'}${isrc ? `, ISRC ${isrc}` : ''}${iswc ? `, ISWC ${iswc}` : ''}`);
      }
    });
    return fresh(u, params[0]);
  });

  /** Hands the song to another account, by its Artist ID. Only the owner can. */
  route('POST', /^\/api\/works\/([0-9a-f]{16})\/owner$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      const owner = await ownerToSet(tx, u, w, text(body.artistId, 'Artist ID', 20, true));
      if (owner) await writeOwner(tx, u, w, owner);
    });
    // Someone who hands a song on, and is not otherwise part of it, can no longer open it.
    try { return await fresh(u, params[0]); } catch { return { handedOver: true }; }
  });

  route('DELETE', /^\/api\/works\/([0-9a-f]{16})$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (w.ownerId !== u.id) throw new HttpError(403, 'Only the owner can delete a song');
      if (w.status === 'signed') throw new HttpError(409, 'A signed split sheet is a record other people rely on, so it cannot be deleted');
      if (text(body.confirmTitle, 'Title', 120) !== w.title) throw new HttpError(400, 'Type the song title exactly to confirm');
      await tx.deleteWork(w.id);
    });
    return { ok: true };
  });

  route('GET', /^\/api\/works\/([0-9a-f]{16})$/, async ({ req, params }) => fresh(await requireUser(req), params[0]));

  route('PUT', /^\/api\/works\/([0-9a-f]{16})\/people$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (!manages(u, w)) throw new HttpError(403, 'Only the owner, or the person who started this song, can change the split');
      if (w.status === 'signed') throw new HttpError(409, 'This split sheet is signed and can no longer be changed');
      if (!Array.isArray(body.people) || body.people.length === 0 || body.people.length > 50) throw new HttpError(400, 'A split sheet needs between 1 and 50 people');
      const rows = (body.people as Json[]).map(rowIn);
      // Set when the numbers started from a suggested split: the history then says so, and whose numbers were changed.
      const from = fromSuggestionIn(body.fromSuggestion);
      const resolved = await resolveRows(tx, rows);

      await tx.writePeople(w.id, resolved);
      await tx.appendEvent(w.id, 'SPLIT', `${u.artistName} set the split (songwriting/recording): ${describeSplit(rows)}`);
      if (from) await tx.appendEvent(w.id, 'SUGGEST', suggestionEventText(u.artistName, from, rows));
    });
    return fresh(u, params[0]);
  });

  /**
   * A suggested split for a draft song, for whoever manages it. Worked out here by the published
   * formula (src/core/suggest.ts) from the saved sheet, the plugin's final bounce, who wrote each part
   * and, for the recording side only, each person's audience band. The band is used and never returned.
   *
   * The sheet does not change. The one thing kept is the manager's choices about who wrote what
   * (`parts`, `credits`): when they are sent and differ from the last ones, a PARTS line goes into the
   * song's history, so the panel reopens with them. When neither is sent, the remembered ones are used.
   */
  route('POST', /^\/api\/works\/([0-9a-f]{16})\/suggestion$/, async ({ req, body, params }): Promise<Suggestion> => {
    const u = await requireUser(req);
    const w = await visibleWork(store, u, params[0]);
    if (!manages(u, w)) throw new HttpError(403, 'Only the owner, or the person who started this song, can ask for a suggested split');
    if (w.status !== 'draft') throw new HttpError(409, w.status === 'signed' ? 'This split sheet is signed and can no longer be changed' : 'A split can only be suggested while the sheet is a draft');
    const options = readOptions(body.options);
    if (typeof options === 'string') throw new HttpError(400, options);
    const given = body.parts !== undefined || body.credits !== undefined;
    const sent = given ? parseChoices({ parts: body.parts ?? [], credits: body.credits ?? [] }) : null;
    if (given && !sent) throw new HttpError(400, 'The choices about who wrote each part cannot be read');

    const [people, evidence, owner, events] = await Promise.all([store.peopleOf(w.id), evidenceOfWork(store, w), store.userById(w.ownerId), store.eventsOf(w.id)]);
    const accounts = await Promise.all(people.map((p) => (p.artistId ? store.userByArtistId(p.artistId) : p.email ? store.userByEmail(p.email) : null)));
    const sheet = people.map((p, i) => ({ artistName: p.artistName, role: p.role, artistId: p.artistId, writerShare: p.writerShare, masterShare: p.masterShare,
      isOwner: !!owner && ((!!p.email && p.email === owner.email) || (!!p.artistId && p.artistId === owner.artistId)), band: bandOfUser(accounts[i]) }));
    const remembered = choicesFromEvents(events) ?? noChoices();
    const input = await inputOf(store, w, people, events);
    const contribution = contributionOf(sheet, evidence, sent ?? remembered, input.did);
    if (sent && !sameChoices(contribution.choices, remembered)) {
      const line = partsEventText(u.artistName, contribution.choices);
      if (line.length > MAX_PARTS_LINE) throw new HttpError(400, TOO_MANY_CHOICES);
      await store.transaction(async (tx) => {
        const now = await visibleWork(tx, u, w.id);
        if (now.status !== 'draft') throw new HttpError(409, 'A split can only be suggested while the sheet is a draft');
        await tx.appendEvent(w.id, PARTS_EVENT, line);
      });
    }
    const tagged = contribution.people.filter((p) => p.parts.length > 0).map((p) => p.artistName);
    return suggestSplit(sheet, contribution, options, partsConfirmation(events, contribution.finalBounce, tagged), input.agreement);
  });

  /**
   * The plugin asks for a suggested split for the people in its "Edit split" panel, saved or not yet
   * saved, by the same published formula as the website. Every share is worked out afresh (none is
   * kept), from the session the plugins recorded and the writing choices last made on the website.
   * Nothing is written. The reply has the same shape as the website's suggestion.
   */
  route('POST', /^\/api\/plugin\/works\/([A-Za-z0-9-]{4,20})\/suggestion$/, async ({ req, body, params }): Promise<Suggestion> => {
    const u = await requireKeyUser(req);
    const code = normaliseSongCode(decodeURIComponent(params[0])) ?? '';
    const w = await store.workBySongCode(code);
    if (!w || !(manages(u, w) || await store.personOnSheet(w.id, u.email, u.artistId))) throw new HttpError(404, 'No song of yours has that Song code.');
    if (!manages(u, w)) throw new HttpError(403, 'Only the owner, or the person who started this song, can ask for a suggested split');
    if (w.status !== 'draft') throw new HttpError(409, w.status === 'signed' ? 'This split sheet is signed and can no longer be changed' : 'A split can only be suggested while the sheet is a draft');
    const options = readOptions(body.options);
    if (typeof options === 'string') throw new HttpError(400, options);

    const [saved, evidence, owner, events] = await Promise.all([store.peopleOf(w.id), evidenceOfWork(store, w), store.userById(w.ownerId), store.eventsOf(w.id)]);
    const listed: { artistName: string; role: string; artistId: string; email: string }[] = Array.isArray(body.people) && body.people.length > 0
      ? (body.people as Json[]).slice(0, 50).map((p) => ({ artistName: text(p?.artistName, 'Artist name', 80), role: text(p?.role, 'Role', 60) || 'Other',
        artistId: normaliseArtistId(text(p?.artistId, 'Artist ID', 20)) ?? '', email: '' }))
      : saved.map((p) => ({ artistName: p.artistName, role: p.role, artistId: p.artistId, email: p.email }));
    const accounts = await Promise.all(listed.map((p) => (p.artistId ? store.userByArtistId(p.artistId) : p.email ? store.userByEmail(p.email) : null)));
    listed.forEach((p, i) => { if (accounts[i]) p.artistName = accounts[i]!.artistName; if (!p.artistName) throw new HttpError(400, 'Every person needs a name or an Artist ID'); });
    const sheet = listed.map((p, i) => ({ artistName: p.artistName, role: p.role, artistId: p.artistId, writerShare: 0, masterShare: 0,
      isOwner: !!owner && ((!!p.artistId && p.artistId === owner.artistId) || (!!p.email && p.email === owner.email)), band: bandOfUser(accounts[i]) }));
    // What each person did and the producers' agreement count by the names on the saved sheet; people only
    // in the plugin's panel have none yet. The agreement is used only if the panel's producers are the ones it names.
    const did = didFromEvents(events, listed.map((p) => p.artistName), [owner?.artistName ?? ''].filter(Boolean));
    const contribution = contributionOf(sheet, evidence, choicesFromEvents(events) ?? noChoices(), did);
    const tagged = contribution.people.filter((p) => p.parts.length > 0).map((p) => p.artistName);
    const agreement = agreementFromEvents(events, producerPoolOf(sheet, did));
    return suggestSplit(sheet, contribution, options, partsConfirmation(events, contribution.finalBounce, tagged), agreement);
  }, { auth: 'key' });

  /** Someone on the sheet confirms the parts tagged to them in the final bounce. A new final bounce needs a new confirmation. */
  route('POST', /^\/api\/works\/([0-9a-f]{16})\/parts\/confirm$/, async ({ req, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      const [people, evidence, events] = await Promise.all([tx.peopleOf(w.id), evidenceOfWork(tx, w), tx.eventsOf(w.id)]);
      const mine = people.find((p) => (!!p.email && p.email === u.email) || (!!p.artistId && p.artistId === u.artistId));
      if (!mine) throw new HttpError(403, 'You are not on this split sheet');
      const tagged = taggedPartsOf(evidence, { artistName: mine.artistName, artistId: mine.artistId });
      if (!tagged) throw new HttpError(409, 'No part is tagged to you in the final bounce.');
      if (partsConfirmation(events, tagged.bounce, [mine.artistName]).confirmed.length > 0) throw new HttpError(409, 'You have already confirmed the parts tagged to you in this bounce.');
      await tx.appendEvent(w.id, PARTS_OK_EVENT, partsOkText(mine.artistName, tagged.bounce.num));
    });
    return fresh(u, params[0]);
  });

  // ---------- what each person did, and the producers' agreement (work.ts) ----------

  /** Someone says what they did on a song, or whoever manages it says it for someone on the sheet. It counts once someone else confirms it. */
  route('POST', /^\/api\/works\/([0-9a-f]{16})\/did$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (w.status !== 'draft') throw new HttpError(409, 'What each person did can only be added while the split is a draft');
      const [people, events] = await Promise.all([tx.peopleOf(w.id), tx.eventsOf(w.id)]);
      const me = nameOn(u, w, people);
      if (!me) throw new HttpError(403, 'You are not on this split sheet');
      const who = people.find((p) => sameName(p.artistName, text(body.who, 'Who', 80, true)))?.artistName;
      if (!who) throw new HttpError(400, 'Choose someone on the split sheet');
      if (!sameName(who, me) && !manages(u, w)) throw new HttpError(403, 'You can say what you did yourself. Ask whoever manages the song to add it for someone else.');
      const item = body.item as DidItem, size = body.size as DidSize;
      if (!DID_ITEMS.includes(item)) throw new HttpError(400, 'Choose what they did');
      if (!DID_SIZES.includes(size)) throw new HttpError(400, 'Choose how much: main, shared or small');
      const now = didFromEvents(events, people.map((p) => p.artistName));
      if (now.length >= MAX_DID) throw new HttpError(409, 'That is the most a song can keep here. Withdraw one first.');
      if (now.some((d) => sameName(d.who, who) && d.item === item)) throw new HttpError(409, `That is already there for ${who}. Confirm or withdraw it instead.`);
      const id = randomBytes(6).toString('hex');
      await tx.appendEvent(w.id, DID_EVENT, didText({ id, who, item, size: capSize(item, size), by: me }));
    });
    return fresh(u, params[0]);
  });

  /** Someone else on the song, or whoever manages it, confirms a claim. Nobody confirms their own. */
  route('POST', /^\/api\/works\/([0-9a-f]{16})\/did\/([0-9a-f]{12})\/confirm$/, async ({ req, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (w.status !== 'draft') throw new HttpError(409, 'This can only be confirmed while the split is a draft');
      const [people, events] = await Promise.all([tx.peopleOf(w.id), tx.eventsOf(w.id)]);
      const me = nameOn(u, w, people);
      if (!me) throw new HttpError(403, 'You are not on this split sheet');
      const claim = didFromEvents(events, people.map((p) => p.artistName)).find((d) => d.id === params[1]);
      if (!claim) throw new HttpError(404, 'That is no longer there');
      if (sameName(claim.who, me)) throw new HttpError(403, 'Someone else on the song has to confirm what you did.');
      if (claim.confirmedBy.some((n) => sameName(n, me))) throw new HttpError(409, 'You have already confirmed this.');
      await tx.appendEvent(w.id, DID_OK_EVENT, didOkText(claim.id, me, claim));
    });
    return fresh(u, params[0]);
  });

  route('POST', /^\/api\/works\/([0-9a-f]{16})\/did\/([0-9a-f]{12})\/withdraw$/, async ({ req, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (w.status !== 'draft') throw new HttpError(409, 'This can only be changed while the split is a draft');
      const [people, events] = await Promise.all([tx.peopleOf(w.id), tx.eventsOf(w.id)]);
      const me = nameOn(u, w, people);
      const claim = didFromEvents(events, people.map((p) => p.artistName)).find((d) => d.id === params[1]);
      if (!claim) throw new HttpError(404, 'That is no longer there');
      if (!manages(u, w) && !(me && (sameName(claim.who, me) || sameName(claim.by, me)))) throw new HttpError(403, 'Only whoever added it, whoever it is about, or whoever manages the song can withdraw it');
      await tx.appendEvent(w.id, DID_OFF_EVENT, didOffText(claim.id, me || u.artistName, claim));
    });
    return fresh(u, params[0]);
  });

  /** A producer in the producer portion, or whoever manages the song, proposes how the producers share it. Every producer named must agree. */
  route('POST', /^\/api\/works\/([0-9a-f]{16})\/producers$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (w.status !== 'draft') throw new HttpError(409, "The producers' split can only be set while the split is a draft");
      const [people, events] = await Promise.all([tx.peopleOf(w.id), tx.eventsOf(w.id)]);
      const me = nameOn(u, w, people);
      const { pool } = await inputOf(tx, w, people, events);
      if (pool.length < 2) throw new HttpError(409, 'There is only one producer in the producer portion, so there is nothing to agree between producers.');
      if (!manages(u, w) && !pool.some((n) => sameName(n, me))) throw new HttpError(403, "Only a producer on this song, or whoever manages it, can propose the producers' split");
      const shares = readShares(body.shares);
      if (typeof shares === 'string') throw new HttpError(400, shares);
      const named = shares.map((x) => pool.find((n) => sameName(n, x.name)));
      if (named.some((n) => !n) || shares.length !== pool.length) throw new HttpError(400, `Name every producer in the producer portion, and only them: ${pool.join(', ')}`);
      await tx.appendEvent(w.id, PRODUCERS_EVENT, producersText(randomBytes(6).toString('hex'), me || u.artistName, shares.map((x, i) => ({ name: named[i]!, share: x.share }))));
    });
    return fresh(u, params[0]);
  });

  route('POST', /^\/api\/works\/([0-9a-f]{16})\/producers\/agree$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (w.status !== 'draft') throw new HttpError(409, "The producers' split can only be agreed while the split is a draft");
      const [people, events] = await Promise.all([tx.peopleOf(w.id), tx.eventsOf(w.id)]);
      const me = nameOn(u, w, people);
      const { agreement } = await inputOf(tx, w, people, events);
      if (!agreement || agreement.id !== text(body.id, 'Proposal', 40, true)) throw new HttpError(409, "That proposal has been replaced. Look at the latest producers' split.");
      if (!me || !agreement.shares.some((x) => sameName(x.name, me))) throw new HttpError(403, 'Only a producer it names can agree to it');
      if (agreement.agreed.some((n) => sameName(n, me))) throw new HttpError(409, 'You have already agreed to it.');
      await tx.appendEvent(w.id, PRODUCERS_OK_EVENT, producersOkText(agreement.id, me));
    });
    return fresh(u, params[0]);
  });

  route('POST', /^\/api\/works\/([0-9a-f]{16})\/send$/, async ({ req, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (!manages(u, w)) throw new HttpError(403, 'Only the owner, or the person who started this song, can send it for approval');
      if (w.status !== 'draft') throw new HttpError(409, w.status === 'signed' ? 'This split sheet is already signed' : 'This split sheet has already been sent');
      const people = await tx.peopleOf(w.id);
      const rowsNow = await sheetRows(tx, w.status, people);
      const problem = sendProblem(rowsNow);
      if (problem) throw new HttpError(400, problem);
      // Everyone who has to approve must have an account, so the sheet has somewhere to go.
      const stranger = rowsNow.find((r) => hasShare(r) && !r.hasAccount);
      if (stranger) throw new HttpError(400, `${stranger.artistName} has not signed up yet. They need an account before this can be sent.`);
      // Sending is the owner's own approval.
      const own = people.filter((p) => p.email === u.email).map((p) => p.id);

      await tx.markSent(w.id);
      await tx.setDecisions(w.id, own, 'approved', Date.now());
      await tx.appendEvent(w.id, 'SEND', `${u.artistName} sent the split sheet for approval`);
      if (completes(people, own, 'approved')) await sign(tx, w.id);
    });
    return fresh(u, params[0]);
  });

  route('POST', /^\/api\/works\/([0-9a-f]{16})\/decision$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      const decision = body.decision;
      if (decision !== 'approved' && decision !== 'declined') throw new HttpError(400, 'Choose approve or decline');
      if (w.status !== 'sent') throw new HttpError(409, w.status === 'signed' ? 'This split sheet is already signed' : 'This split sheet has not been sent for approval yet');
      const people = await tx.peopleOf(w.id);
      const mine = people.find((p) => p.email === u.email);
      if (!mine) throw new HttpError(403, 'You are not on this split sheet');

      await tx.setDecisions(w.id, [mine.id], decision, Date.now());
      await tx.appendEvent(w.id, decision === 'approved' ? 'APPROVE' : 'DECLINE',
        `${u.artistName} (${u.legalName}) ${decision} the split: writer ${mine.writerShare}%, master ${mine.masterShare}%`);
      if (completes(people, [mine.id], decision)) await sign(tx, w.id);
    });
    return fresh(u, params[0]);
  });

  route('POST', /^\/api\/works\/([0-9a-f]{16})\/messages$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      const message = text(body.body, 'Message', 2000, true);
      await tx.addMessage(w.id, u.id, message, Date.now());
    });
    return fresh(u, params[0]);
  });

  /** Someone on the song who cannot change the split asks whoever manages it for a change. */
  route('POST', /^\/api\/works\/([0-9a-f]{16})\/requests$/, async ({ req, body, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (manages(u, w)) throw new HttpError(400, 'You can change the split yourself.');
      if (w.status === 'signed') throw new HttpError(409, 'This split sheet is signed and can no longer be changed');
      if (typeof body.text !== 'string' || !body.text.trim()) throw new HttpError(400, 'Say what should change.');
      const wanted = body.text.trim();
      if (wanted.length > 500) throw new HttpError(400, 'Keep the request under 500 characters.');
      await tx.addMessage(w.id, u.id, REQUEST_PREFIX + wanted, Date.now());
      await tx.appendEvent(w.id, 'REQUEST', `${u.artistName}${REQUEST_SAID}${wanted}`);
    });
    return fresh(u, params[0]);
  });

  /** Whoever manages the song says the latest change request has been dealt with. */
  route('POST', /^\/api\/works\/([0-9a-f]{16})\/requests\/handled$/, async ({ req, params }) => {
    const u = await requireUser(req);
    await store.transaction(async (tx) => {
      const w = await visibleWork(tx, u, params[0]);
      if (!manages(u, w)) throw new HttpError(403, 'Only the owner, or the person who started this song, can mark a request as handled');
      if (!openRequest(await tx.eventsOf(w.id))) throw new HttpError(409, 'There is no open change request on this song.');
      await tx.appendEvent(w.id, 'REQUEST_DONE', `${u.artistName} marked the change request as handled`);
    });
    return fresh(u, params[0]);
  });

  // ---------- plugin link ----------

  const keysOf = async (s: StoreTx, userId: number): Promise<PluginKey[]> =>
    (await s.pluginKeysOf(userId)).map((k) => ({ id: k.id, name: k.name, key: k.token, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt }));

  route('GET', /^\/api\/keys$/, async ({ req }) => keysOf(store, (await requireUser(req)).id));

  route('POST', /^\/api\/keys$/, async ({ req, body }) => {
    const u = await requireUser(req);
    const name = text(body.name, 'Name', 60) || 'My computer';
    const key = `stk_${randomBytes(32).toString('base64url')}`;
    await store.transaction(async (tx) => {
      if ((await tx.pluginKeysOf(u.id)).length >= 20) throw new HttpError(400, 'Remove an old key before adding another');
      await tx.createPluginKey(u.id, name, key, sha256(key), Date.now());
    });
    return { key, keys: await keysOf(store, u.id) };
  });

  // ---------- linking a computer with a short code, so nobody has to carry a long key between devices ----------

  const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O or 1/I
  const PAIR_MINUTES = 10;
  const pairHash = (code: string): string => sha256(`pair|${code}`);

  /** Signed in on the website: get a 6-character code to type into the plugin within ten minutes. */
  route('POST', /^\/api\/pair-codes$/, async ({ req }) => {
    const u = await requireUser(req);
    const bytes = randomBytes(6);
    const code = Array.from(bytes, (b) => PAIR_ALPHABET[b & 31]).join('');
    const expiresAt = Date.now() + PAIR_MINUTES * 60_000;
    await store.createPairCode(pairHash(code), u.id, expiresAt);
    return { code, expiresAt, minutes: PAIR_MINUTES };
  });

  /** The plugin hands in the code and gets a plugin key for that account. A code works once. */
  route('POST', /^\/api\/plugin\/pair$/, async ({ req, body }) => {
    const code = (typeof body.code === 'string' ? body.code : '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const forwarded = options.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
    const guard = `pair|${forwarded || req.socket?.remoteAddress || 'unknown'}`;
    if (await store.loginFailures(guard, Date.now()) >= LOGIN_TRIES) throw new HttpError(429, 'Too many wrong codes. Wait 15 minutes and try again.');
    const userId = code.length === 6 ? await store.takePairCode(pairHash(code), Date.now()) : null;
    const u = userId === null ? null : await store.userById(userId);
    if (!u) {
      await store.recordLoginFailure(guard, Date.now(), LOGIN_WINDOW_MS);
      throw new HttpError(404, `That code is not right, or it is more than ${PAIR_MINUTES} minutes old. Get a new one on the website: Profile, "Link a computer".`);
    }
    const name = (typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '') || 'Studio computer';
    const key = `stk_${randomBytes(32).toString('base64url')}`;
    await store.transaction(async (tx) => {
      if ((await tx.pluginKeysOf(u.id)).length >= 20) throw new HttpError(400, 'This account has too many linked computers. Remove one on the Profile page first.');
      await tx.createPluginKey(u.id, name, key, sha256(key), Date.now());
    });
    return { key, account: { artistName: u.artistName, artistId: u.artistId } };
  }, { auth: 'key' });

  // ---------- linking a computer in one click ("Link this computer" in the plugin, approved in the browser) ----------
  //
  // The device-authorisation pattern, as a TV app does it. The plugin asks for a link and gets two codes:
  // a long linkId it keeps to itself, and a 6-character userCode it shows and puts in the address it opens
  // in the browser. Signed in there, the person checks the code and approves; the plugin, asking every few
  // seconds with its linkId, then collects a plugin key, once. The userCode alone can never fetch the key.

  const LINK_MINUTES = 10, LINK_INTERVAL = 2;
  const linkIdHash = (linkId: string): string => sha256(`link|${linkId}`);
  const linkCodeHash = (code: string): string => sha256(`linkcode|${code}`);
  const tidyCode = (v: unknown): string => (typeof v === 'string' ? v : '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const addressOf = (req: IncomingMessage): string =>
    (options.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '') || req.socket?.remoteAddress || 'unknown';
  /** Counts one more request against `key` and refuses once `max` have been made in the window. Kept in the store, as sign-in failures are. */
  async function limit(key: string, max: number, windowMs: number, message: string): Promise<void> {
    const now = Date.now();
    if (await store.loginFailures(key, now) >= max) throw new HttpError(429, message);
    await store.recordLoginFailure(key, now, windowMs);
  }
  /** The site's own address, which plugins keep so that they follow it to a new domain: PUBLIC_URL, else this request's host when it came over HTTPS. */
  function canonicalUrl(req: IncomingMessage): string | undefined {
    const configured = (options.publicUrl ?? '').trim().replace(/\/+$/, '');
    if (/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(configured)) return configured;
    const proto = options.trustProxy ? String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() : (req.socket as { encrypted?: boolean } | null)?.encrypted ? 'https' : 'http';
    const host = String(req.headers['x-forwarded-host'] && options.trustProxy ? req.headers['x-forwarded-host'] : req.headers.host ?? '');
    return proto === 'https' && /^[A-Za-z0-9.-]+(:\d+)?$/.test(host) ? `https://${host}` : undefined;
  }

  /** The plugin asks to be linked. No key needed; limited per address. */
  route('POST', /^\/api\/plugin\/link\/start$/, async ({ req, body }) => {
    await limit(`linkstart|${addressOf(req)}`, 20, 15 * 60_000, 'Too many tries from this connection. Wait 15 minutes and press Link this computer again.');
    const computerName = (typeof body.computerName === 'string' ? body.computerName.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) : '') || 'Studio computer';
    const now = Date.now(), expiresAt = now + LINK_MINUTES * 60_000;
    for (let attempt = 0; attempt < 6; attempt++) {
      const linkId = randomBytes(32).toString('base64url');
      const userCode = Array.from(randomBytes(6), (b) => PAIR_ALPHABET[b & 31]).join('');
      const made = await store.createDeviceLink({ linkHash: linkIdHash(linkId), codeHash: linkCodeHash(userCode), computerName, createdAt: now, expiresAt, status: 'pending', userId: null, key: '' });
      if (made) return { linkId, userCode, expiresAt, interval: LINK_INTERVAL, serverUrl: canonicalUrl(req) };
    }
    throw new HttpError(503, 'Could not start linking just now. Try again.');
  }, { auth: 'key' });

  /** The plugin asks whether the person has approved yet. Before approval the answer is only the status. */
  route('POST', /^\/api\/plugin\/link\/poll$/, async ({ req, body }) => {
    await limit(`linkpoll|${addressOf(req)}`, 900, 15 * 60_000, 'Too many checks from this connection. Wait a few minutes and try again.');
    const linkId = typeof body.linkId === 'string' && /^[A-Za-z0-9_-]{40,60}$/.test(body.linkId) ? body.linkId : '';
    const now = Date.now();
    const link = linkId ? await store.collectDeviceLink(linkIdHash(linkId), now) : null;
    if (!link || (link.status === 'pending' && link.expiresAt <= now)) return { status: 'expired' };
    if (link.status === 'pending') return { status: 'pending', interval: LINK_INTERVAL };
    if (link.status === 'denied') return { status: 'denied' };
    const u = link.userId === null ? null : await store.userById(link.userId);
    if (!u || !link.key) return { status: 'expired' };
    // The key leaves the server here, once: the record it was kept in is already gone.
    return { status: 'approved', key: link.key, account: { artistName: u.artistName, artistId: u.artistId }, serverUrl: canonicalUrl(req) };
  }, { auth: 'key' });

  /** Signed in on the website: which computer is asking, so the person can match the code. */
  async function pendingLink(u: UserRecord, raw: unknown) {
    const code = tidyCode(raw);
    const guard = `linkcode|${u.id}`;
    if (await store.loginFailures(guard, Date.now()) >= LOGIN_TRIES) throw new HttpError(429, 'Too many wrong codes. Wait 15 minutes and try again.');
    const link = code.length === 6 ? await store.deviceLinkByCode(linkCodeHash(code), Date.now()) : null;
    if (!link) {
      await store.recordLoginFailure(guard, Date.now(), LOGIN_WINDOW_MS);
      throw new HttpError(404, `That code is not waiting to be linked, or it is more than ${LINK_MINUTES} minutes old. In your DAW, press Link this computer again.`);
    }
    return { code, link };
  }

  route('GET', /^\/api\/link\/([A-Za-z0-9-]{1,12})$/, async ({ req, params }) => {
    const u = await requireUser(req);
    const { code, link } = await pendingLink(u, params[0]);
    return { userCode: code, computerName: link.computerName, expiresAt: link.expiresAt, status: link.status };
  });

  route('POST', /^\/api\/link\/approve$/, async ({ req, body }) => {
    const u = await requireUser(req);
    const { code, link } = await pendingLink(u, body.userCode);
    if (link.status !== 'pending') throw new HttpError(409, link.status === 'approved' ? 'This computer is already linked.' : 'This request was turned down. In your DAW, press Link this computer again.');
    const key = `stk_${randomBytes(32).toString('base64url')}`;
    await store.transaction(async (tx) => {
      if ((await tx.pluginKeysOf(u.id)).length >= 20) throw new HttpError(400, 'This account has too many linked computers. Remove one on the Profile page first.');
      await tx.createPluginKey(u.id, link.computerName, key, sha256(key), Date.now());
    });
    if (!await store.decideDeviceLink(linkCodeHash(code), Date.now(), { userId: u.id, key })) {
      // Expired or decided a moment ago: the key just made is not handed to anyone, so it goes again.
      const made = (await store.pluginKeysOf(u.id)).find((k) => k.token === key);
      if (made) await store.deletePluginKey(u.id, made.id);
      throw new HttpError(409, 'This request has just expired. In your DAW, press Link this computer again.');
    }
    return { ok: true, computerName: link.computerName };
  });

  route('POST', /^\/api\/link\/deny$/, async ({ req, body }) => {
    const u = await requireUser(req);
    const { code } = await pendingLink(u, body.userCode);
    await store.decideDeviceLink(linkCodeHash(code), Date.now(), null);
    return { ok: true };
  });

  route('DELETE', /^\/api\/keys\/(\d+)$/, async ({ req, params }) => {
    const u = await requireUser(req);
    await store.deletePluginKey(u.id, Number(params[0]));
    return keysOf(store, u.id);
  });

  async function requireKeyUser(req: IncomingMessage): Promise<UserRecord> {
    const m = /^Bearer (stk_[A-Za-z0-9_-]{20,})$/.exec(req.headers.authorization ?? '');
    const found = m ? await store.userByPluginKey(sha256(m[1])) : null;
    if (!found) throw new HttpError(401, 'This plugin key is not valid. Create a new one on your Profile page.');
    await store.touchPluginKey(found.keyId, Date.now());
    return found.user;
  }

  /** Which account this computer's plugin is linked to, so the plugin can show it. */
  route('GET', /^\/api\/plugin\/whoami$/, async ({ req }) => {
    const u = await requireKeyUser(req);
    return { artistName: u.artistName, legalName: u.legalName, email: u.email, artistId: u.artistId };
  }, { auth: 'key' });

  /** The songs this computer's account may open in the plugin, most recently changed first, so the person picks one instead of typing its code. */
  route('GET', /^\/api\/plugin\/songs$/, async ({ req }) => {
    const u = await requireKeyUser(req);
    const works = (await store.worksVisibleTo(u)).slice(0, 200);
    const owners = new Map<number, string>();
    for (const id of new Set(works.map((w) => w.ownerId))) owners.set(id, (await store.userById(id))?.artistName ?? '');
    return works.map((w) => ({ title: w.title, album: w.album, songCode: w.songCode, ownerName: owners.get(w.ownerId) ?? '', status: w.status, updatedAt: w.updatedAt }));
  }, { auth: 'key' });

  /**
   * The plugin sets the split of a song its account manages, the same change the website's song page
   * makes. Each column must come to 100. `splitVersion` is the version the plugin showed, so a change
   * made meanwhile on the website is not overwritten unseen.
   */
  route('PUT', /^\/api\/plugin\/works\/([A-Za-z0-9-]{4,20})\/people$/, async ({ req, body, params }) => {
    const u = await requireKeyUser(req);
    const w0 = await store.workBySongCode(normaliseSongCode(decodeURIComponent(params[0])) ?? "");
    if (!w0 || !(manages(u, w0) || await store.personOnSheet(w0.id, u.email, u.artistId))) throw new HttpError(404, 'No song of yours has that Song code.');
    await store.transaction(async (tx) => {
      const w = (await tx.workById(w0.id))!;
      if (!manages(u, w)) throw new HttpError(403, 'Only the owner, or the person who started this song, can change the split. You can ask for a change on the website.');
      if (w.status === 'signed') throw new HttpError(409, 'This split sheet is signed and can no longer be changed');
      if (body.splitVersion !== undefined && Number(body.splitVersion) !== w.splitVersion)
        throw new HttpError(409, 'Someone changed this split since the plugin loaded it. Sync to see the latest, then edit again.');
      if (!Array.isArray(body.people) || body.people.length === 0 || body.people.length > 50) throw new HttpError(400, 'A split sheet needs between 1 and 50 people');
      // Someone added by Artist ID is named as their account names them.
      const typed = (body.people as Json[]).map((p) => {
        const id = normaliseArtistId(text(p?.artistId, 'Artist ID', 20)) ?? '';
        return { ...p, legalName: text(p?.legalName, 'Legal name', 120), artistId: id, artistName: text(p?.artistName, 'Artist name', 80) || (id ? id : '') };
      });
      const accounts = await Promise.all(typed.map((p) => (p.artistId ? tx.userByArtistId(p.artistId) : null)));
      typed.forEach((p, i) => {
        if (p.artistId && !accounts[i]) throw new HttpError(400, `No artist has the Artist ID ${p.artistId}.`);
        if (accounts[i]) { p.artistName = accounts[i]!.artistName; p.legalName = p.legalName || accounts[i]!.legalName; }
      });
      const rows = typed.map(rowIn);
      // The plugin sends no addresses: someone with no Artist ID keeps the one the sheet already had for them.
      const had = await tx.peopleOf(w.id);
      for (const r of rows) if (!r.artistId && !r.email) r.email = had.find((p) => !p.artistId && p.artistName === r.artistName)?.email ?? '';
      const sum = (k: 'writerShare' | 'masterShare') => Math.round(rows.reduce((t, r) => t + r[k], 0) * 100) / 100;
      if (sum('writerShare') !== 100) throw new HttpError(400, `Songwriting shares add up to ${sum('writerShare')}%. They must come to 100%.`);
      if (sum('masterShare') !== 100) throw new HttpError(400, `Recording shares add up to ${sum('masterShare')}%. They must come to 100%.`);
      const resolved = await resolveRows(tx, rows);
      await tx.writePeople(w.id, resolved);
      await tx.appendEvent(w.id, 'SPLIT', `${u.artistName} set the split in the plugin (songwriting/recording): ${describeSplit(rows)}`);
    });
    const w = (await store.workById(w0.id))!;
    return { site: await siteState(store, u, w), serverUrl: canonicalUrl(req) };
  }, { auth: 'key' });

  /** The plugin looks up the person being added to a split sheet by their Artist ID. */
  route('GET', /^\/api\/plugin\/artists\/([^/]{1,40})$/, async ({ req, params }) => {
    await requireKeyUser(req);
    return artistCard(decodeURIComponent(params[0]));
  }, { auth: 'key' });

  route('GET', /^\/api\/artists\/([^/]{1,40})$/, async ({ req, params }) => {
    await requireUser(req);
    return artistCard(decodeURIComponent(params[0]));
  });

  const num = (v: unknown, max = 1e15): number => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : 0; };
  const hex64 = (v: unknown): string => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : '');
  const list = (v: unknown, max: number): Json[] => (Array.isArray(v) ? v.slice(0, max).filter((x) => x && typeof x === 'object') : []);
  const short = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  /** A measurement from the plugin: a real number, held within [min, max] and rounded; anything else is null. */
  const measured = (v: unknown, min: number, max: number, places: number): number | null => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    const f = 10 ** places;
    return Math.round(Math.min(max, Math.max(min, v)) * f) / f;
  };
  /** How much a stem was heard in its bounce. All null when the plugin did not measure it (an older plugin). */
  function heardStem(st: Json): Required<HeardStem> {
    const audibleSeconds = measured(st.audibleSeconds, 0, 86_400, 3);
    if (audibleSeconds === null) return { audibleSeconds: null, levelDb: null, peakDb: null, coverage: null, energyShare: null, energy: null };
    const heard = audibleSeconds > 0;
    return {
      audibleSeconds,
      levelDb: heard ? measured(st.levelDb, -200, 60, 1) : null,
      peakDb: measured(st.peakDb, -200, 60, 1),
      coverage: heard ? measured(st.coverage, 0, 1, 3) : 0,
      energyShare: heard ? measured(st.energyShare, 0, 1, 4) : 0,
      // The raw energy, in the same unit as the mix's. Null when the plugin sent none (one that measured but predates it).
      energy: heard ? measured(st.energy, 0, 1e9, 12) : 0,
    };
  }
  /** The same for the full mix; null when absent. */
  function heardMix(v: unknown): HeardMix | null {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const m = v as Json;
    const audibleSeconds = measured(m.audibleSeconds, 0, 86_400, 3);
    if (audibleSeconds === null) return null;
    return { audibleSeconds, levelDb: audibleSeconds > 0 ? measured(m.levelDb, -200, 60, 1) : null, peakDb: measured(m.peakDb, -200, 60, 1), energy: audibleSeconds > 0 ? measured(m.energy, 0, 1e9, 12) ?? 0 : 0 };
  }

  /** Recomputes the plugin's log chain exactly as the plugin does. */
  function pluginLogIntact(projectId: string, log: Json): { ok: boolean; head: string; entries: number } {
    const entries = list(log?.entries, 6000);
    let prev = hex64(log?.baseHash) || sha256(`GENESIS|${projectId}`);
    let ok = true;
    for (const e of entries) {
      const expected = sha256(`${prev}|${short(String(e.time ?? ''), 20)}|${short(e.type, 40)}|${typeof e.text === 'string' ? e.text : ''}`);
      if (e.hash !== expected) ok = false;
      prev = hex64(e.hash) || expected;
    }
    return { ok, head: prev, entries: entries.length };
  }

  // ---------- sources: the separate projects that feed one song ----------

  /** A project feeding a song, with its evidence. */
  interface Loaded { r: SourceRecord; ev: Evidence }

  /** Every project feeding a song, each with the evidence it uploaded. */
  async function loadSources(s: StoreTx, workId: string): Promise<Loaded[]> {
    return Promise.all((await s.sourcesOfWork(workId)).map(async (r): Promise<Loaded> => ({ r, ev: (await s.getSourceEvidence(r.userId, r.projectId) ?? {}) as Evidence })));
  }

  function sourceList(w: WorkRecord, all: Loaded[]): SourceInfo[] {
    return all.map(({ r, ev }) => ({
      artistName: r.via ? r.via : r.uploaderName, isOwner: !r.via && r.userId === w.ownerId, receiptUploadedBy: r.via ? r.uploaderName : undefined, syncedAt: r.syncedAt, logIntact: r.chainOk,
      logEntries: ev.logEntries ?? 0, tracks: ev.tracks?.length ?? 0, takes: ev.takes?.length ?? 0, bounces: ev.bounces?.length ?? 0,
    }));
  }

  /** Every project's record for a song, side by side. Nothing from one project replaces another's:
      each track, take and bounce is labelled with whose project it came from. */
  function evidenceOf(ownerId: number, all: Loaded[]): Evidence | null {
    if (all.length === 0) return null;
    const lead = all.find((x) => x.r.userId === ownerId) ?? all[0];
    const label = (x: Loaded) => (x.r.via ? `${x.r.via}'s offline receipt` : all.length > 1 ? x.r.uploaderName : undefined);
    return {
      syncedAt: Math.max(...all.map((x) => x.ev.syncedAt)),
      logIntact: all.every((x) => x.ev.logIntact),
      logEntries: all.reduce((t, x) => t + x.ev.logEntries, 0),
      chainHead: lead.ev.chainHead, splitsLocked: lead.ev.splitsLocked,
      sessionSeconds: all.reduce((t, x) => t + x.ev.sessionSeconds, 0),
      recordSeconds: all.reduce((t, x) => t + x.ev.recordSeconds, 0),
      playSeconds: all.reduce((t, x) => t + (x.ev.playSeconds ?? 0), 0),
      tracks: all.flatMap((x) => x.ev.tracks.map((t) => ({ ...t, source: label(x) }))),
      takes: all.flatMap((x) => x.ev.takes.map((t) => ({ ...t, source: label(x) }))),
      bounces: all.flatMap((x) => x.ev.bounces.map((b) => ({ ...b, source: label(x) }))),
      project: lead.ev.project ?? all.find((x) => x.ev.project)?.ev.project ?? null,
      projects: all.flatMap((x) => x.ev.projects ?? []),
      computers: all.flatMap((x) => x.ev.computers ?? []),
    };
  }

  /** A song's combined evidence, read from the store. */
  const evidenceOfWork = async (s: StoreTx, w: WorkRecord): Promise<Evidence | null> => evidenceOf(w.ownerId, await loadSources(s, w.id));

  const ownRow = (u: UserRecord): RowIn => ({ artistName: u.artistName, legalName: u.legalName, role: u.role, writerShare: 100, masterShare: 100, email: u.email,
    artistId: u.artistId, pro: u.pro, ipi: u.ipi, publisher: u.publisher, publisherIpi: u.publisherIpi, terms: '', seconds: 0 });

  /** Checks a statement of who owns the song. The current owner may hand the song on; the person who
      started it may name the owner while nobody has yet. The owner must have an account. Reads only:
      returns the account to set as owner, or null when it already is. */
  async function ownerToSet(s: StoreTx, u: UserRecord, w: WorkRecord, rawId: string): Promise<UserRecord | null> {
    const id = normaliseArtistId(rawId);
    if (!id) throw new HttpError(400, "That is not an Artist ID. The owner's ID looks like ST-7K2Q-9FXM.");
    const owner = await s.userByArtistId(id);
    if (!owner) throw new HttpError(404, 'No account has that Artist ID. The owner needs to sign up first.');
    const allowed = w.ownerId === u.id || (w.createdBy === u.id && !w.ownerStated);
    if (!allowed) throw new HttpError(403, w.ownerStated ? 'Only the current owner can hand this song to someone else' : 'Only the person who started this song can name its owner');
    if (w.status === 'signed' && owner.id !== w.ownerId) throw new HttpError(409, 'A signed song cannot change owner');
    if (owner.id === w.ownerId && w.ownerStated) return null;
    return owner;
  }

  /** Writes the owner that `ownerToSet` returned. */
  async function writeOwner(tx: StoreTx, u: UserRecord, w: WorkRecord, owner: UserRecord): Promise<void> {
    await tx.setWorkOwner(w.id, owner.id);
    await tx.appendEvent(w.id, 'OWNER', `${u.artistName} stated that ${owner.artistName} (${owner.legalName}) owns this song`);
  }

  /** What the plugin gets back, so it can show the website's side of the song: its details, status and split. */
  async function siteState(s: StoreTx, u: UserRecord, w: WorkRecord) {
    const [found, sources, people] = await Promise.all([s.userById(w.ownerId), s.sourcesOfWork(w.id), s.peopleOf(w.id)]);
    const owner = found!;
    return {
      songCode: w.songCode, title: w.title, album: w.album, isrc: w.isrc, iswc: w.iswc, status: w.status,
      ownerName: owner.artistName, ownerArtistId: owner.artistId, ownerStated: w.ownerStated,
      youManage: manages(u, w), splitVersion: w.splitVersion,
      projects: sources.length,
      /** When the last person approved, once the sheet is signed; otherwise 0. */
      signedAt: w.status === 'signed' ? Math.max(0, ...people.map((p) => p.decidedAt ?? 0)) : 0,
      rows: people.map((p) => ({ artistId: p.artistId, artistName: p.artistName, legalName: p.legalName, role: p.role, writerShare: p.writerShare,
        masterShare: p.masterShare, pro: p.pro, ipi: p.ipi, publisher: p.publisher, publisherIpi: p.publisherIpi, terms: p.terms,
        status: personStatus(w.status, p.decision, shareOf(p)) })),
    };
  }

  /**
   * The plugin sends what one DAW project recorded.
   *
   * - Songs are made on the website. A project nobody has synced before must carry the Song code of
   *   the song it feeds, and joins that song as a further source. Each source keeps its own record.
   * - The split is never taken from the plugin: the website is where it is set and approved. Only the
   *   session time per person travels up with it.
   * - The reply carries the website's state, so the plugin can show it.
   */
  interface SyncOptions {
    /** Set when the record arrives as an offline receipt file uploaded on the website, not from a plugin. */
    receipt?: { madeBy: string };
  }
  async function syncProject(u: UserRecord, body: Json, opts: SyncOptions = {}) {
    const via = opts.receipt?.madeBy ?? '';
    const actor = opts.receipt ? `An offline receipt from ${via}, uploaded by ${u.artistName},` : `${u.artistName}'s plugin`;
    const projectId = short(body.projectId, 80);
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(projectId)) throw new HttpError(400, 'This project has no valid project id');
    const songCode = normaliseSongCode(short(body.songCode, 20));
    // The Artist ID typed into the plugin must be the one of the account this computer is linked to.
    // (A receipt is uploaded by whoever has the file, so the ID in it may well be someone else's.)
    const typedId = short(body.artistId, 20);
    if (typedId && !opts.receipt && normaliseArtistId(typedId) !== u.artistId)
      throw new HttpError(409, `This computer is linked to ${u.artistName} (${u.artistId}), but the Artist ID typed in the plugin is ${normaliseArtistId(typedId) ?? typedId}. Fix one of them.`);

    const chain = pluginLogIntact(projectId, body.log as Json);
    const evidence: Evidence = {
      syncedAt: Date.now(), logIntact: chain.ok, logEntries: chain.entries, chainHead: chain.head,
      splitsLocked: body.splitsConfirmed === true,
      sessionSeconds: num(body.sessionSeconds), recordSeconds: num(body.recordSeconds), playSeconds: num(body.playSeconds),
      tracks: list(body.tracks, 500).map((t) => ({ trackName: short(t.trackName, 120), person: short(t.person, 80), signalSeconds: num(t.signalSeconds), recordSeconds: num(t.recordSeconds), takes: num(t.takes, 1e6) })),
      takes: list(body.takes, 5000).map((t) => ({ track: short(t.track, 120), person: short(t.person, 80), num: num(t.num, 1e6), time: num(t.time), durationSecs: num(t.durationSecs), songPos: num(t.songPos) })),
      bounces: list(body.bounces, 500).map((b) => ({
        num: num(b.num, 1e6), time: num(b.time), durationSecs: num(b.durationSecs), fpId: hex64(b.fpId), fileSha: hex64(b.fileSha), fileName: short(b.fileName, 200),
        mix: heardMix(b.mix),
        stems: list(b.stems, 200).map((st) => ({ trackName: short(st.trackName, 120), person: short(st.person, 80), fpId: hex64(st.fpId), ...heardStem(st) })),
      })),
      project: body.project && typeof body.project === 'object' && hex64((body.project as Json).sha)
        ? { fileName: short((body.project as Json).fileName, 200), sha: hex64((body.project as Json).sha), daw: short((body.project as Json).daw, 40), time: num((body.project as Json).time) } : null,
      projects: [],
      computers: list(body.machines, 50).map((m) => ({ name: short(m.name, 80), os: short(m.os, 60), firstSeen: num(m.firstSeen), lastSeen: num(m.lastSeen), opens: num(m.opens, 1e6) })),
    };
    // Every signature the log holds, so an older saved version of the project can still be recognised.
    for (const e of list((body.log as Json)?.entries, 6000)) {
      if (e.type !== 'PROJECT' || typeof e.text !== 'string') continue;
      const m = /(?:Signed project file |as last saved: )(.+?)(?: \(([^()]+)\))?: SHA-256 ([0-9a-f]{64})/.exec(e.text);
      if (m) evidence.projects.push({ fileName: m[1].slice(0, 200), daw: m[2] ?? '', sha: m[3], time: num(e.time) });
    }
    // The people the plugin lists are the website's own rows as it last loaded them. Nothing about the
    // sheet is taken from them; only how long each person was in the session.
    const seconds = list(body.contributors, 50).filter((c) => short(c.artistName, 80)).map((c) => ({ artistName: short(c.artistName, 80), seconds: Math.round(num(c.seconds)) }));
    const lines: LogLine[] = list((body.log as Json)?.entries, 6000).map((e) => ({ time: num(e.time), type: short(e.type, 40), text: short(e.text, 2000) }));

    const done = await store.transaction(async (tx) => {
      const now = Date.now();

      // ----- Reads and checks. Nothing is written until every one of them has passed. -----

      const source = await tx.findSource(u.id, projectId);
      let w: WorkRecord;
      if (source) {
        w = (await tx.workById(source.workId))!;
        if (songCode && songCode !== w.songCode)
          throw new HttpError(409, `This project is already connected to "${w.title}". Use its Song code, ${w.songCode}.`);
        // A receipt saved before the latest sync would put older records over newer ones.
        if (opts.receipt && chain.entries < ((await tx.getSourceEvidence(u.id, projectId))?.logEntries ?? 0))
          throw new HttpError(409, `The website already has a newer record of this project (in "${w.title}"). This receipt is older, so nothing was changed.`);
      } else {
        // A project the website has not seen before joins the song whose code it carries.
        if (!songCode) throw new HttpError(409, 'Create the song on the website first, then type its Song code into the plugin.');
        const found = await tx.workBySongCode(songCode);
        if (!found) throw new HttpError(404, 'No song has that Song code. Check it on the song\'s page.');
        w = found;
        if (!manages(u, w) && !await tx.personOnSheet(w.id, u.email, u.artistId)) {
          const owner = (await tx.userById(w.ownerId))!;
          throw new HttpError(403, `You are not on this song's split sheet yet. Ask ${owner.artistName} to add you with your Artist ID ${u.artistId}.`);
        }
      }
      const joined = !source;

      // Receipts of this same project that someone else uploaded to the song; its own plugin's sync replaces them.
      const receipts = !opts.receipt
        ? (await tx.sourcesOfWork(w.id)).filter((s) => s.projectId === projectId && s.userId !== u.id && s.via !== '') : [];
      const chainChanged = (source?.chainHead ?? '') !== chain.head || (source?.chainOk ?? true) !== chain.ok;

      // ----- Writes. -----

      if (joined) await tx.appendEvent(w.id, 'JOIN', opts.receipt ? `${actor} added a separate project to this song` : `${u.artistName}'s project joined this song as a separate source`);
      if (!source) await tx.addSource({ userId: u.id, projectId, workId: w.id, via, at: now });
      if (!opts.receipt) {
        // The project's own plugin is syncing now, so a receipt of the same project is no longer needed.
        if (source?.via) await tx.setSourceVia(u.id, projectId, '');
        for (const r of receipts) await tx.removeSource(r.userId, r.projectId);
        if (receipts.length > 0) await tx.appendEvent(w.id, 'RECEIPT', `${u.artistName}'s plugin now syncs this project itself, so its earlier offline receipt was replaced by the live record`);
      }

      // Session time per person is a fact about the session, not a change to the agreement.
      if (manages(u, w) && seconds.length > 0) await tx.setPeopleSeconds(w.id, seconds);

      await tx.putSourceRecord(u.id, projectId, { evidence, log: lines, chainOk: chain.ok, chainHead: chain.head, syncedAt: evidence.syncedAt });
      if (chainChanged) {
        const stems = evidence.bounces.reduce((t, b) => t + b.stems.length, 0);
        const summaryText = `${evidence.takes.length} takes, ${evidence.bounces.length} bounces, ${stems} stems`;
        await tx.addSyncHistory({ workId: w.id, userId: u.id, projectId, syncedAt: evidence.syncedAt, chainHead: chain.head, chainOk: chain.ok, summary: summaryText });
        await tx.appendEvent(w.id, 'PLUGIN', `${actor} ${opts.receipt ? 'brought' : 'synced'}: ${summaryText}. Plugin log ${chain.ok ? 'intact' : 'ALTERED'}, head ${chain.head.slice(0, 16)}`);
      }
      return { workId: w.id };
    });

    // The reply is read after the transaction, so it shows the song as it now stands.
    const w = (await store.workById(done.workId))!;
    const wanted = new Set(evidence.bounces.flatMap((b) => [b.fpId, ...b.stems.map((st) => st.fpId)]).filter(Boolean));
    const [stored, site] = await Promise.all([store.fingerprintsOf(w.id), siteState(store, u, w)]);
    for (const f of stored) wanted.delete(f.fpId);
    // `created` is always false now that songs are only made on the website; it stays so the reply keeps its shape.
    return { workId: w.id, title: w.title, created: false, logIntact: chain.ok, missingFingerprints: [...wanted],
      account: { artistName: u.artistName, artistId: u.artistId }, site };
  }

  route('POST', /^\/api\/plugin\/sync$/, async ({ req, body }) => ({ ...await syncProject(await requireKeyUser(req), body), serverUrl: canonicalUrl(req) }), { auth: 'key', maxBody: MAX_SYNC_BODY });

  /** Stores one fingerprint file. Its SHA-256 must be its id, and the id must be on a bounce of the song. */
  async function storeFingerprint(workId: string, fpId: string, raw: Buffer): Promise<void> {
    if (sha256(raw) !== fpId) throw new HttpError(400, 'The file does not match its fingerprint id');
    if (raw.length < 18 || raw.subarray(0, 6).toString('latin1') !== 'TBAFP1') throw new HttpError(400, 'Not a Split Tracker fingerprint file');
    const w = await store.workById(workId);
    const ev = w ? await evidenceOfWork(store, w) : null;
    let found: { kind: string; name: string; bounce: number } | null = null;
    for (const b of ev?.bounces ?? []) {
      if (b.fpId === fpId) found = { kind: 'Master', name: 'Master', bounce: b.num };
      for (const s of b.stems) if (s.fpId === fpId) found = { kind: 'Stem', name: s.person ? `${s.trackName} (${s.person})` : s.trackName, bounce: b.num };
    }
    if (!found) throw new HttpError(400, 'This fingerprint is not on any bounce of the song');
    const seconds = raw.readDoubleLE(6) * raw.readInt32LE(14);
    await store.putFingerprint(workId, { fpId, kind: found.kind, name: found.name, bounce: found.bounce, seconds: Number.isFinite(seconds) ? seconds : 0 }, raw);
  }

  /**
   * An offline receipt: the file the plugin saves when it cannot reach the website. It holds exactly
   * what a sync would have sent, plus the fingerprints. A receipt always ends up on a song that exists:
   *
   * - one that carries a Song code goes to that song, if whoever uploads it manages the song or is on its sheet;
   * - one that carries none (or a code no song has) needs mode 'add' and the id of a song the uploader manages.
   *
   * The split is never taken from a receipt.
   */
  route('POST', /^\/api\/receipts$/, async ({ req, body }) => {
    const u = await requireUser(req);
    const r = (body.receipt && typeof body.receipt === 'object' ? body.receipt : {}) as Json;
    if (r.format !== 'split-tracker-receipt' || typeof r.payload !== 'string') throw new HttpError(400, 'That is not a Split Tracker offline receipt. In the plugin: Evidence tab, "Save offline receipt".');
    if (r.version !== 1) throw new HttpError(400, 'This receipt was saved by a newer plugin than this website understands');
    if (sha256(r.payload) !== r.payloadSha256) throw new HttpError(400, 'This receipt file is damaged, or was changed after the plugin saved it. Ask for it to be saved and sent again.');
    let payload: Json;
    try { payload = JSON.parse(r.payload) as Json; } catch { throw new HttpError(400, 'This receipt file cannot be read'); }
    if (!payload || typeof payload !== 'object') throw new HttpError(400, 'This receipt file cannot be read');

    const projectId = short(payload.projectId, 80);
    const code = normaliseSongCode(short(payload.songCode, 20));
    const named = code ? await store.workBySongCode(code) : null;     // the song the receipt says it belongs to
    let target: WorkRecord;
    if (named) {
      if (body.mode === 'add' && short(body.workId, 16) !== named.id) throw new HttpError(409, 'This receipt carries the Song code of another song. Upload it without choosing a song.');
      target = named;
    } else {
      if (body.mode !== 'add') throw new HttpError(400, 'This receipt has no Song code. Choose which of your songs it belongs to.');
      const chosen = await store.workById(short(body.workId, 16));
      if (!chosen || !manages(u, chosen)) throw new HttpError(404, 'Choose one of the songs you manage');
      target = chosen;
    }
    const mine = await store.findSource(u.id, projectId);
    if (mine && mine.workId !== target.id) {
      const other = (await store.workById(mine.workId))!;
      throw new HttpError(409, `This project is already part of "${other.title}". Upload it there.`);
    }
    payload.songCode = target.songCode;

    const madeBy = short(r.madeBy, 80) || short(r.computer, 80) || 'an unnamed computer';
    const out = await syncProject(u, payload, { receipt: { madeBy } });

    let stored = 0;
    const wanted = new Set(out.missingFingerprints);
    const files = (r.fingerprints && typeof r.fingerprints === 'object' ? r.fingerprints : {}) as Record<string, unknown>;
    for (const id of wanted) {
      const b64 = files[id];
      if (typeof b64 !== 'string') continue;
      try { await storeFingerprint(out.workId, id, Buffer.from(b64, 'base64')); stored++; } catch { /* a file that does not verify is left out */ }
    }
    return { workId: out.workId, title: out.title, created: out.created, logIntact: out.logIntact, fingerprints: stored, fingerprintsMissing: wanted.size - stored };
  }, { maxBody: MAX_RECEIPT });

  /** The plugin uploads one fingerprint file the sync reply asked for. Its SHA-256 must be the id on the receipt. */
  route('PUT', /^\/api\/plugin\/works\/([0-9a-f]{16})\/fingerprints\/([0-9a-f]{64})$/, async ({ req, raw, params }) => {
    const u = await requireKeyUser(req);
    const [workId, fpId] = params;
    // Anyone whose project feeds the song may upload that project's fingerprints.
    if (!(await store.sourcesOfWork(workId)).some((s) => s.userId === u.id)) throw new HttpError(404, 'Song not found');
    await storeFingerprint(workId, fpId, raw);
    return { ok: true };
  }, { auth: 'key', raw: true, maxBody: MAX_FINGERPRINT });

  route('GET', /^\/api\/signatures$/, async ({ req }): Promise<Signature[]> => {
    const u = await requireUser(req);
    const out: Signature[] = [];
    for (const w of await store.worksVisibleTo(u)) {
      const ev = await evidenceOfWork(store, w);
      if (!ev) continue;
      const projects = ev.projects ?? [];
      projects.forEach((p, i) => out.push({ workId: w.id, title: w.title, kind: 'Project file', label: p.daw ? `${p.fileName} (${p.daw})` : p.fileName, sha: p.sha, time: p.time, latest: i === projects.length - 1 }));
      for (const b of ev.bounces) if (b.fileSha) out.push({ workId: w.id, title: w.title, kind: 'Sealed export', label: `Bounce ${b.num}`, sha: b.fileSha, time: b.time, latest: true });
    }
    return out;
  });

  route('GET', /^\/api\/fingerprints$/, async ({ req }): Promise<StoredFingerprint[]> => {
    const u = await requireUser(req);
    const out: StoredFingerprint[] = [];
    for (const w of await store.worksVisibleTo(u)) {
      const ev = await evidenceOfWork(store, w);
      if (!ev) continue;
      const stored = new Map((await store.fingerprintsOf(w.id)).map((f) => [f.fpId, f.seconds]));
      // Listed from the plugin's record, so two tracks with identical audio still appear as two stems.
      for (const b of [...ev.bounces].reverse()) {
        if (stored.has(b.fpId)) out.push({ workId: w.id, fpId: b.fpId, title: w.title, kind: 'Master', name: 'Master', track: '', bounce: b.num, seconds: stored.get(b.fpId)! });
        for (const st of b.stems)
          if (stored.has(st.fpId)) out.push({ workId: w.id, fpId: st.fpId, title: w.title, kind: 'Stem', name: st.person ? `${st.trackName} (${st.person})` : st.trackName, track: st.trackName, bounce: b.num, seconds: stored.get(st.fpId)! });
      }
    }
    return out;
  });

  /** One master or stem in full: where it came from, its takes, and only the log lines about it. */
  route('GET', /^\/api\/works\/([0-9a-f]{16})\/fingerprints\/([0-9a-f]{64})\/details$/, async ({ req, params }): Promise<FingerprintDetails> => {
    const w = await visibleWork(store, await requireUser(req), params[0]);
    const fpId = params[1];
    const trackName = new URL(req.url ?? '/', 'http://localhost').searchParams.get('track') ?? '';
    const sources = await loadSources(store, w.id);
    const ev = evidenceOf(w.ownerId, sources);
    const stored = (await store.fingerprintsOf(w.id)).find((f) => f.fpId === fpId);
    const bounce = ev?.bounces.find((b) => (trackName ? b.stems.some((st) => st.fpId === fpId && st.trackName === trackName) : b.fpId === fpId));
    if (!ev || !bounce) throw new HttpError(404, 'Nothing recorded for that fingerprint');
    // The log lines come from the project that made this fingerprint, not from the other collaborators' projects.
    const holder = sources.find((x) => x.ev.bounces?.some((b) => b.fpId === fpId || b.stems.some((st) => st.fpId === fpId)));
    const all = holder ? await store.getSourceLog(holder.r.userId, holder.r.projectId) : [];
    const perTrack = new Set(['TRACK', 'REC', 'TAKE', 'STEM']);
    // The plugin writes track names in quotes, so a stem's lines are the ones naming its track;
    // the master gets everything about the song as a whole.
    const log = trackName ? all.filter((l) => l.text.includes(`"${trackName}"`)) : all.filter((l) => !perTrack.has(l.type));
    const track = trackName ? ev.tracks.find((t) => t.trackName === trackName) ?? null : null;
    const stem = bounce.stems.find((st) => st.fpId === fpId && st.trackName === trackName);
    return {
      kind: trackName ? 'Stem' : 'Master', title: w.title, album: w.album, fpId, seconds: stored?.seconds ?? bounce.durationSecs,
      bounce: { num: bounce.num, time: bounce.time, durationSecs: bounce.durationSecs, fileSha: bounce.fileSha },
      track: trackName ? track ?? { trackName, person: stem?.person ?? '', signalSeconds: 0, recordSeconds: 0, takes: 0 } : null,
      takes: trackName ? ev.takes.filter((t) => t.track === trackName).map(({ track: _t, ...rest }) => rest) : [],
      stems: trackName ? [] : bounce.stems.map((st) => ({ trackName: st.trackName, person: st.person })),
      log,
    };
  });

  route('GET', /^\/api\/works\/([0-9a-f]{16})\/fingerprints\/([0-9a-f]{64})$/, async ({ req, params }) => {
    const w = await visibleWork(store, await requireUser(req), params[0]);
    const data = await store.getFingerprint(w.id, params[1]);
    if (!data) throw new HttpError(404, 'Fingerprint not found');
    return Buffer.from(data);
  });

  // ---------- your data ----------

  /** Everything held about the signed-in person, in one object (the right of access). */
  route('GET', /^\/api\/me\/export$/, async ({ req }) => {
    const u = await requireUser(req);
    const songs: WorkDetail[] = [];
    for (const w of await store.worksVisibleTo(u)) songs.push(await detail(store, u, w));
    return {
      exportedAt: new Date().toISOString(),
      profile: userJson(u),
      pluginKeys: (await keysOf(store, u.id)).map((k) => ({ name: k.name, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt })),
      songs,
      syncHistory: (await store.syncHistoryOf(u.id)).map((h) => ({ work_id: h.workId, project_id: h.projectId, synced_at: h.syncedAt, chain_head: h.chainHead, chain_ok: h.chainOk ? 1 : 0, summary: h.summary })),
    };
  });

  /** Deletes the account. Songs that other people are on are theirs too, so those have to be dealt with first. */
  route('DELETE', /^\/api\/me$/, async ({ req, res, body }) => {
    const u = await requireUser(req);
    const hash = await scryptAsync(typeof body.password === 'string' ? body.password.slice(0, 200) : '', Buffer.from(u.passSalt, 'hex'), 64);
    if (!timingSafeEqual(hash, Buffer.from(u.passHash, 'hex'))) throw new HttpError(401, 'That password is not correct');
    await store.transaction(async (tx) => {
      const owned = await tx.worksOwnedBy(u.id);
      const shared: WorkRecord[] = [];
      for (const w of owned) if (w.status === 'signed' || (await tx.peopleOf(w.id)).some((p) => p.email && p.email !== u.email)) shared.push(w);
      if (shared.length > 0) throw new HttpError(409, `Other people are on these songs, so hand them to another owner or delete them first: ${shared.map((w) => w.title).join(', ')}`);
      await tx.deleteAccount(u.id, owned.map((w) => w.id));
    });
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    return { ok: true };
  });

  // ---------- request handling ----------

  async function readBytes(req: IncomingMessage, max: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > max) throw new HttpError(413, 'Request is too large');
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  async function readBody(req: IncomingMessage, opts: RouteOptions): Promise<{ body: Json; raw: Buffer }> {
    const none = { body: {}, raw: Buffer.alloc(0) };
    if (req.method === 'GET') return none;
    if (opts.auth !== 'key') {
      // A browser always sends Origin on these requests; it must be this site, which blocks cross-site form posts.
      // Plugin routes carry a key instead of a cookie, so another site cannot make the browser call them.
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Request came from another site');
    }
    if (opts.raw) return { body: {}, raw: await readBytes(req, opts.maxBody ?? MAX_BODY) };
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'Send JSON');
    const raw = await readBytes(req, opts.maxBody ?? MAX_BODY);
    if (raw.length === 0) return none;
    try {
      const parsed = JSON.parse(raw.toString('utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      return { body: parsed as Json, raw };
    } catch { throw new HttpError(400, 'Request is not valid JSON'); }
  }

  function send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;

    try {
      if (path.startsWith('/api/')) {
        const match = routes.map((r) => ({ r, m: r.pattern.exec(path) })).find((x) => x.m);
        if (!match) throw new HttpError(404, 'Not found');
        const sameMethod = routes.find((r) => r.method === req.method && r.pattern.test(path));
        if (!sameMethod) throw new HttpError(405, 'Method not allowed');
        const { body, raw } = await readBody(req, sameMethod.opts);
        const out = await sameMethod.handler({ req, res, body, raw, params: sameMethod.pattern.exec(path)!.slice(1) });
        if (Buffer.isBuffer(out)) {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'private, max-age=3600' });
          res.end(out);
          return;
        }
        return send(res, 200, out);
      }
      if (req.method === 'GET' && (path === '/' || path === '/index.html') && options.pagePath) {
        const page = await readFile(options.pagePath, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${page}`);
        return;
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      console.error(e);
      send(res, 500, { error: 'Something went wrong on the server' });
    }
  };
}
