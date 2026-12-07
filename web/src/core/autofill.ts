/**
 * "Fill in my details": what a public look-up may fill on someone's own profile, and what it never may.
 * Shared by the server (server/lookup.ts, app.ts) and the page (ui/autofill.ts). No network here.
 *
 * Rules:
 * - Only public, professional facts: the main role, the collecting society and publisher when they are
 *   published, the music profile links, and the career facts the audience figures keep (first release
 *   year, albums, EPs, awards).
 * - Never the legal name, email, phone, IPI, publisher IPI or ISNI. Those are for the person to type.
 * - Every filled value carries the public address it was found at. A value with no address is dropped.
 * - Nothing is saved until the person presses "Save these details"; links stay unverified.
 */
import { ROLES } from './roles.ts';
import { LINK_PLATFORMS, PLATFORM_LABEL, linkProblem, type LinkPlatform } from './standing.ts';

export const CAREER_FIELDS = ['firstReleaseYear', 'studioAlbums', 'eps', 'grammyWins', 'grammyNominations', 'otherAwards'] as const;
export type CareerField = typeof CAREER_FIELDS[number];

/** Every field a look-up may fill. Links are "link.<platform>", career facts "career.<name>". */
export const FILL_FIELDS = ['role', 'pro', 'publisher', ...LINK_PLATFORMS.map((p) => `link.${p}` as const), ...CAREER_FIELDS.map((c) => `career.${c}` as const)] as const;
export type FillField = typeof FILL_FIELDS[number];

/** Never filled from public data, whatever a source says. */
export const NEVER_FILLED = ['legalName', 'email', 'phone', 'ipi', 'publisherIpi', 'isni'] as const;

const CAREER_LABEL: Record<CareerField, string> = {
  firstReleaseYear: 'First release (year)', studioAlbums: 'Albums', eps: 'EPs',
  grammyWins: 'Grammy wins', grammyNominations: 'Grammy nominations', otherAwards: 'Other major awards won',
};

export function fieldLabel(f: FillField): string {
  if (f === 'role') return 'Main role';
  if (f === 'pro') return 'Collecting society (PRO)';
  if (f === 'publisher') return 'Publisher';
  if (f.startsWith('link.')) return `${PLATFORM_LABEL[f.slice(5) as LinkPlatform]} profile`;
  return CAREER_LABEL[f.slice(7) as CareerField];
}

export const isFillField = (f: unknown): f is FillField => typeof f === 'string' && (FILL_FIELDS as readonly string[]).includes(f);

/** One value a look-up found, with where it was found. `via` says which pass found it (official sources, or a web search). */
export interface FoundField { field: FillField; label: string; value: string; source: string; via: 'official' | 'search' }

/** One person the name might belong to. */
export interface LookupCandidate { id: string; name: string; summary: string; country: string }

export interface LookupResult { candidates: LookupCandidate[] }
export interface DetailsResult {
  candidate: LookupCandidate;
  fields: FoundField[];
  /** True when some of the fields came from an AI web search (only possible when the server has a key for it). */
  searched: boolean;
  /** A short sentence when a step could not be done (a service was busy, the daily limit was reached). */
  note: string;
}

/** What one "Save these details" stored, kept on the account: when, which look-up, and each field with its source. */
export interface AutofillEntry {
  at: number;
  candidate: string;
  fields: { field: FillField; value: string; source: string;
    /** 'public' when saved exactly as found; 'edited' when the person changed the value before saving. */
    origin: 'public' | 'edited' }[];
}

/** A web address that may be shown and stored as a source: http(s), no credentials, not too long. */
export function cleanSource(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s || s.length > 500) return '';
  try {
    const u = new URL(s);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return '';
    u.hash = '';
    return u.toString();
  } catch { return ''; }
}

/** The same address written two ways (trailing slash, http/https, "www.") compares equal. */
export function sameAddress(a: string, b: string): boolean {
  const key = (s: string): string => {
    try {
      const u = new URL(s);
      return `${u.hostname.replace(/^www\./, '').toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    } catch { return s; }
  };
  return key(a) === key(b);
}

/**
 * Checks one value for a field and returns it tidied, or null when it cannot be stored.
 * The same rules as the profile forms: links on the platform's own https domain, roles from the list,
 * numbers within sense.
 */
export function cleanValue(field: FillField, raw: unknown, year = new Date().getUTCFullYear()): string | null {
  const v = typeof raw === 'number' && Number.isFinite(raw) ? String(Math.round(raw)) : typeof raw === 'string' ? raw.trim() : '';
  if (!v) return null;
  if (field === 'role') {
    const hit = ROLES.find((r) => r.toLowerCase() === v.toLowerCase());
    return hit ?? null;
  }
  if (field === 'pro' || field === 'publisher') return v.length <= (field === 'pro' ? 60 : 120) && !/[<>]/.test(v) ? v : null;
  if (field.startsWith('link.')) return linkProblem(field.slice(5) as LinkPlatform, v) === '' ? v : null;
  if (!/^\d{1,4}$/.test(v)) return null;
  const n = Number(v);
  if (field === 'career.firstReleaseYear') return n >= 1900 && n <= year ? v : null;
  return n <= 1000 ? v : null;
}

/** Countries offered in the look-up form: the two-letter code (also Apple's store) and the name. */
export const COUNTRIES: [string, string][] = [
  ['gh', 'Ghana'], ['ng', 'Nigeria'], ['za', 'South Africa'], ['ke', 'Kenya'], ['tz', 'Tanzania'], ['ug', 'Uganda'],
  ['ci', "Côte d'Ivoire"], ['sn', 'Senegal'], ['cm', 'Cameroon'], ['gb', 'United Kingdom'], ['us', 'United States'],
  ['ca', 'Canada'], ['fr', 'France'], ['de', 'Germany'], ['jm', 'Jamaica'],
];
export const countryName = (code: string): string => COUNTRIES.find(([c]) => c === code)?.[1] ?? '';

/** A stored record in its full shape; anything unreadable is left out. At most the latest 20 saves are kept. */
export function normaliseAutofill(raw: unknown): AutofillEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AutofillEntry[] = [];
  for (const e of raw) {
    if (!e || typeof e !== 'object' || typeof (e as AutofillEntry).at !== 'number') continue;
    const fields = Array.isArray((e as AutofillEntry).fields) ? (e as AutofillEntry).fields : [];
    out.push({
      at: (e as AutofillEntry).at, candidate: typeof (e as AutofillEntry).candidate === 'string' ? (e as AutofillEntry).candidate.slice(0, 200) : '',
      fields: fields.filter((f) => f && isFillField(f.field) && typeof f.value === 'string' && typeof f.source === 'string')
        .map((f) => ({ field: f.field, value: f.value, source: f.source, origin: f.origin === 'edited' ? 'edited' : 'public' })),
    });
  }
  return out.slice(-20);
}
