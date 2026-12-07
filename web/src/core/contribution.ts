/**
 * Who has what in the final record (version 2): the tracks in a song's final bounce, as the plugin
 * measured them, each with how long and how prominently it was HEARD, who it is tagged to and who
 * WROTE it. Declared writing that left no track is added as writing credits.
 *
 * Time cannot be gamed here because time is not read: session seconds, signal seconds, record
 * seconds, playback seconds and the number of takes are in no number this file produces. They are
 * passed through as `notCounted`, for showing only.
 *
 * Research: research/norms/split-norms-2026-12-06.md (called "norms" below) and
 * research/norms/recommended-constants-2026-12-06.json (called "constants" below).
 */
import type { Evidence } from './api.ts';
import { formatLength } from './library.ts';
import { DATA_EVENTS, DID_PLACE, TASK_UNITS, partWork, type DidState, type PartWork } from './work.ts';

export type Side = 'words-and-melody' | 'music';
export const SIDES: readonly Side[] = ['words-and-melody', 'music'];
export type Category = Side | 'unclear';
export const SIDE_LABEL: Record<Side, string> = { 'words-and-melody': 'words-and-melody', music: 'music' };

/**
 * Track-name keywords. A track name is cut into words (letters and digits); a word matches a
 * keyword when it starts with it ("Drums" matches "drum"; "Trap" does not match "rap").
 * When a name matches both lists, a voice word wins over an instrument word, and an instrument
 * word wins over the one loose word, "lead" ("Lead Guitar" is music, "Lead Vox" is words and melody).
 */
export const WORDS_KEYWORDS = ['vocal', 'vox', 'lead', 'hook', 'verse', 'chorus', 'adlib', 'harmony', 'bgv', 'rap', 'topline'] as const;
export const MUSIC_KEYWORDS = ['drum', 'kick', 'snare', 'hat', '808', 'bass', 'beat', 'perc', 'keys', 'piano', 'guitar', 'synth', 'pad', 'string', 'melody', 'sample', 'fx', 'instrumental', 'riff', 'organ', 'horn', 'brass', 'sax'] as const;
/** The loose keyword: it only decides when no instrument word is in the name. */
export const LOOSE_WORDS_KEYWORDS = ['lead'] as const;

/**
 * Roles on the sheet (the list in roles.ts), by what they are presumed to have done. Compared without
 * regard to capitals.
 * - WORDS_ROLES and MUSIC_ROLES are writers: a part tagged to them is presumed written by them, and with
 *   no bounce they count on that side.
 * - FEE_ROLES are on neither side: norms A1.5 ("Do non-writers get a composition share? Normally no"),
 *   A2.5 (session musicians and background vocalists: one-off fee) and A4 rows j, k and l. A part tagged to
 *   them is presumed performed, not written, until whoever manages the song says they wrote it.
 * - RESERVED_ROLES are never calculated: norms A1.4 ("Leave this as a user-entered number").
 */
export const WORDS_ROLES = ['Artist', 'Featured Artist', 'Group / Band Member', 'Songwriter', 'Lyricist', 'Topliner', 'Vocalist', 'Rapper'] as const;
export const MUSIC_ROLES = ['Producer', 'Co-Producer', 'Additional Producer', 'Beatmaker', 'Composer', 'Arranger', 'Instrumentalist'] as const;
export const FEE_ROLES = ['Session Musician', 'Background Vocalist', 'Vocal Producer', 'Executive Producer', 'Recording Engineer', 'Mixing Engineer', 'Mastering Engineer', 'A&R', 'Manager'] as const;
export const RESERVED_ROLES = ['Sample / Interpolation Owner', 'Publisher', 'Record Label'] as const;
export const BAND_ROLE = 'Group / Band Member';

const lower = (s: string): string => s.trim().toLowerCase();
export const sameName = (a: string, b: string): boolean => lower(a) === lower(b);
export const inRoles = (list: readonly string[], role: string): boolean => list.some((r) => r.toLowerCase() === lower(role));

/** The side a role is on, or 'unclear'. */
export function roleCategory(role: string): Category {
  return inRoles(WORDS_ROLES, role) ? 'words-and-melody' : inRoles(MUSIC_ROLES, role) ? 'music' : 'unclear';
}

/** The side a track name points to, or null when it says nothing. */
export function keywordCategory(trackName: string): Side | null {
  const words = trackName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hit = (list: readonly string[]) => words.some((w) => list.some((k) => w.startsWith(k)));
  const loose = LOOSE_WORDS_KEYWORDS as readonly string[];
  if (hit(WORDS_KEYWORDS.filter((k) => !loose.includes(k)))) return 'words-and-melody';
  if (hit(MUSIC_KEYWORDS)) return 'music';
  if (hit(loose)) return 'words-and-melody';
  return null;
}

// ---------- how much a part counts ----------

/**
 * Prominence: how loud a part sits against the whole mix, as a number from PROMINENCE_FLOOR to 1.
 * A part at or above the mix's average level counts in full; one PROMINENCE_RANGE_DB or more below it
 * counts a tenth; in between it rises evenly. When either level was not measured it counts half.
 * A part's weight is the seconds it was heard times this.
 * No published standard: provisional (the owner's rule). The idea it serves is norms A1.2: shares
 * "can reflect, pro rata, the relative amounts of their contributions".
 */
export const PROMINENCE_RANGE_DB = 30, PROMINENCE_FLOOR = 0.1, PROMINENCE_UNKNOWN = 0.5;
/**
 * Nobody's total on one side counts for more than the whole song once: four doubled vocal tracks are
 * still one voice through the song. No published standard: provisional (the owner's rule).
 */
export const WHOLE_SONG_CAP = 1;
/**
 * The small-part rule. Someone whose total on a side is under SMALL_PART_THRESHOLD of the largest total
 * there made a small contribution, and is suggested no more than SMALL_PART_CAP of that side.
 * Norms A1.3 (MCSN: a contributor of a riff or small melodic change is "typically 0-10%"); constants
 * `composition.producerShareOfComposition.minorContributorRange` [0, 10].
 */
export const SMALL_PART_THRESHOLD = 0.10, SMALL_PART_CAP = 0.10;

export function prominenceOf(levelDb: number | null | undefined, mixLevelDb: number | null | undefined): number {
  if (typeof levelDb !== 'number' || typeof mixLevelDb !== 'number' || !Number.isFinite(levelDb) || !Number.isFinite(mixLevelDb)) return PROMINENCE_UNKNOWN;
  return Math.max(PROMINENCE_FLOOR, Math.min(1, (levelDb - (mixLevelDb - PROMINENCE_RANGE_DB)) / PROMINENCE_RANGE_DB));
}

// ---------- what whoever manages the song can say ----------

/** Who wrote a part: one or two people on the sheet, or nobody on it. */
export type WrittenBy = { kind: 'people'; names: string[] } | { kind: 'performed-only' };
/** A choice about one part of the final bounce. `person` is who the track is tagged to. */
export interface PartChoice { trackName: string; person: string; side?: Side; writtenBy?: WrittenBy }
export const CREDIT_WHATS = ['words', 'melody', 'music', 'co-wrote'] as const;
export type CreditWhat = typeof CREDIT_WHATS[number];
export const CREDIT_SIZES = ['main', 'shared', 'small'] as const;
export type CreditSize = typeof CREDIT_SIZES[number];
/** Writing that left no track: who, what and how much. */
export interface WritingCredit { artistName: string; what: CreditWhat; size: CreditSize }
export interface Choices { parts: PartChoice[]; credits: WritingCredit[] }

export const CREDIT_WHAT_LABEL: Record<CreditWhat, string> = { words: 'Wrote the words', melody: 'Wrote the melody', music: 'Composed the music', 'co-wrote': 'Co-wrote' };
export const CREDIT_SIZE_LABEL: Record<CreditSize, string> = { main: 'Main writer of that side', shared: 'Shared', small: 'Small contribution' };
export const CREDIT_SIDES: Record<CreditWhat, Side[]> = { words: ['words-and-melody'], melody: ['words-and-melody'], music: ['music'], 'co-wrote': ['words-and-melody', 'music'] };
/**
 * A writing credit's weight, as a fraction of the largest heard total on its side (or of the whole
 * song when nobody is heard there). Main: the same as the most-heard writer. Shared: half of that.
 * Small: at the small-part threshold, and always treated as a small contribution.
 * No published standard: provisional (the owner's rule).
 */
export const CREDIT_SIZE_WEIGHT: Record<CreditSize, number> = { main: 1, shared: 0.5, small: SMALL_PART_THRESHOLD };
export const PERFORMED_ONLY_LABEL = 'Performed only, written by someone not on this sheet';
export const MAX_PART_CHOICES = 200, MAX_CREDITS = 50;
/**
 * The longest PARTS history line that is kept. A store may hold a song's latest history lines on the
 * song's own record (Firestore keeps twelve on a document limited to 1 MiB), so one line stays small.
 */
export const MAX_PARTS_LINE = 30_000;
export const TOO_MANY_CHOICES = 'That is more choices than a song can remember. Leave more parts as they are tagged, or shorten the track names.';

/** Choices as they arrive in a request or come back out of the history: checked piece by piece. Null when they cannot be read at all. */
export function parseChoices(raw: unknown): Choices | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as { parts?: unknown; credits?: unknown };
  if ((r.parts !== undefined && !Array.isArray(r.parts)) || (r.credits !== undefined && !Array.isArray(r.credits))) return null;
  const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null);
  const parts: PartChoice[] = [], credits: WritingCredit[] = [];
  if (((r.parts as unknown[]) ?? []).length > MAX_PART_CHOICES || ((r.credits as unknown[]) ?? []).length > MAX_CREDITS) return null;
  for (const x of (r.parts as unknown[]) ?? []) {
    if (!x || typeof x !== 'object') return null;
    const p = x as { trackName?: unknown; person?: unknown; side?: unknown; writtenBy?: unknown };
    const trackName = str(p.trackName, 120), person = str(p.person, 80);
    if (!trackName || !person) return null;
    const out: PartChoice = { trackName, person };
    if (p.side !== undefined) { if (p.side !== 'words-and-melody' && p.side !== 'music') return null; out.side = p.side; }
    if (p.writtenBy !== undefined) {
      const w = p.writtenBy as { kind?: unknown; names?: unknown } | null;
      if (w && w.kind === 'performed-only') out.writtenBy = { kind: 'performed-only' };
      else if (w && w.kind === 'people' && Array.isArray(w.names) && w.names.length >= 1 && w.names.length <= 2) {
        const names = w.names.map((n) => str(n, 80));
        if (names.some((n) => !n) || (names.length === 2 && sameName(names[0]!, names[1]!))) return null;
        out.writtenBy = { kind: 'people', names: names as string[] };
      } else return null;
    }
    if (out.side !== undefined || out.writtenBy !== undefined) parts.push(out);
  }
  for (const x of (r.credits as unknown[]) ?? []) {
    if (!x || typeof x !== 'object') return null;
    const c = x as { artistName?: unknown; what?: unknown; size?: unknown };
    const artistName = str(c.artistName, 80);
    if (!artistName || !CREDIT_WHATS.includes(c.what as CreditWhat) || !CREDIT_SIZES.includes(c.size as CreditSize)) return null;
    credits.push({ artistName, what: c.what as CreditWhat, size: c.size as CreditSize });
  }
  return { parts, credits };
}
export const noChoices = (): Choices => ({ parts: [], credits: [] });
export const sameChoices = (a: Choices, b: Choices): boolean => JSON.stringify(a) === JSON.stringify(b);

// ---------- remembered in the song's history ----------

/** The history event that remembers the last choices, and where its machine-readable part starts. */
export const PARTS_EVENT = 'PARTS', PARTS_DATA = ' [data: ';
/** The history event for a person confirming the parts tagged to them, and how its line reads after the name. */
export const PARTS_OK_EVENT = 'PARTS_OK', PARTS_OK_SAID = ' confirmed the parts tagged to them in bounce ';

const namesText = (names: string[]): string => names.join(' and ');
/** The history line for a set of choices: plain words first, then the same thing as data so the panel can reopen with it. */
export function partsEventText(actor: string, choices: Choices): string {
  const said: string[] = [];
  for (const p of choices.parts) {
    const bits: string[] = [];
    if (p.writtenBy) bits.push(p.writtenBy.kind === 'performed-only' ? 'performed only, written by someone not on this sheet' : `written by ${namesText(p.writtenBy.names)}`);
    if (p.side) bits.push(`counts as ${p.side === 'music' ? 'music' : 'words and melody'}`);
    said.push(`"${p.trackName}" (tagged to ${p.person}) ${bits.join(', ')}`);
  }
  const credits = choices.credits.map((c) => `${c.artistName}: ${CREDIT_WHAT_LABEL[c.what].toLowerCase()} (${CREDIT_SIZE_LABEL[c.size].toLowerCase()})`);
  const words = said.length === 0 && credits.length === 0 ? `${actor} cleared the choices about who wrote each part`
    : `${actor} set who wrote what${said.length > 0 ? `: ${said.join('; ')}` : ''}${credits.length > 0 ? `${said.length > 0 ? '.' : ':'} Writing credits: ${credits.join('; ')}` : ''}`;
  return `${words}${PARTS_DATA}${JSON.stringify(choices)}]`;
}
/** A history line whose type is not to hand (the activity feed), as people read it. */
export function withoutData(text: string): string {
  const cut = text.indexOf(PARTS_DATA);
  return cut < 0 || !text.endsWith(']') ? text : text.slice(0, cut);
}
/** A history line as people read it: without the data a PARTS line carries at its end. */
export function eventWords(type: string, text: string): string {
  if (type !== PARTS_EVENT && !(DATA_EVENTS as readonly string[]).includes(type)) return text;
  const cut = text.indexOf(PARTS_DATA);
  return cut < 0 ? text : text.slice(0, cut);
}
/** The choices the latest PARTS line holds, or null when there is none or it cannot be read. */
export function choicesFromEvents(events: { type: string; text: string }[]): Choices | null {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type !== PARTS_EVENT) continue;
    const cut = events[i].text.indexOf(PARTS_DATA);
    if (cut < 0 || !events[i].text.endsWith(']')) return null;
    try { return parseChoices(JSON.parse(events[i].text.slice(cut + PARTS_DATA.length, -1))); } catch { return null; }
  }
  return null;
}

// ---------- the parts ----------

export interface ContributionPerson { artistName: string; role: string; artistId?: string }
type Bounce = Evidence['bounces'][number];
export interface Part {
  trackName: string;
  /** The person on the sheet the track is tagged to. */
  taggedTo: string;
  category: Category;
  /** What decided the category. */
  from: 'track name' | 'role' | 'your choice';
  /** Seconds it was heard in the final bounce; null when the plugin did not measure it. */
  audibleSeconds: number | null;
  levelDb: number | null;
  /** The raw energy the plugin measured for it; null when it sent none. Only ever used to break a tie. */
  energy: number | null;
  /** How prominent it was, PROMINENCE_FLOOR to 1; null when it was not measured or not heard. */
  prominence: number | null;
  /** What it counts: audibleSeconds × prominence. 1 per part when the bounce has no measurements. 0 when it was not heard. */
  weight: number;
  /** "2:41 of 3:05 (87%)", "Not heard in the final bounce", or "Not measured". */
  heardFor: string;
  /** Who wrote it, as names on the sheet; empty when nobody on the sheet did. */
  writers: string[];
  /** What decided the writers: the tag, the tagged person's role (paid by fee), or whoever manages the song. */
  writersFrom: 'tagged' | 'fee role' | 'your choice';
}
export interface PersonContribution {
  artistName: string;
  /** The parts tagged to them in the final bounce (empty when there is none). */
  parts: Part[];
  /** Parts tagged to other people that they wrote, by name of track. */
  wroteForOthers: string[];
  /** What they wrote and is heard, per side, after the whole-song cap. From roles when there is no bounce. */
  heard: Record<Side, number>;
  /** `heard` plus their writing credits, per side, after the cap. This is what songwriting is shared by. */
  written: Record<Side, number>;
  /** What they are tagged on (performed or programmed), per side, after the cap. Used for the producers' portion. */
  performed: Record<Side, number>;
  /** Raw energy of what they wrote, per side. Only ever used to break a tie. */
  energy: Record<Side, number>;
  /** True per side when the whole-song cap held their total down. */
  capped: Record<Side, boolean>;
  /** Their writing credits, with the weight each one came to per side. */
  credits: (WritingCredit & { weight: number })[];
  /** True per side when a writing credit of theirs is a small contribution. */
  smallCredit: Record<Side, boolean>;
  /** What they did, confirmed by someone else (work.ts), in the order claimed. Waiting claims are not here. */
  tasks: DidState[];
  /** What their confirmed items added on top of what is heard and credited, per side (they top up, never stack). */
  taskExtra: Record<Side, number>;
  /** True when confirmed vocal production puts them in the producer portion. */
  vocalProduction: boolean;
  /**
   * Work put in, in units, as far as the plugin's log proves it (work.ts): recorded passages and reworked
   * versions of the parts they wrote and recorded that are heard in the final bounce, plus TASK_UNITS for
   * each confirmed item, per songwriting side; and the same for the producer portion from the music parts
   * tagged to them.
   */
  work: { songwriting: Record<Side, number>; producer: number; parts: PartWork[]; tasks: Record<Side, number>; producerTasks: number };
}
export interface Contribution {
  /** 'measured': the final bounce says how much each part was heard. 'unmeasured': it lists parts only (an older plugin). 'roles': there is no bounce. */
  mode: 'measured' | 'unmeasured' | 'roles';
  finalBounce: { num: number; time: number; durationSecs: number } | null;
  /** The most one person's total on one side can be: the bounce's length × WHOLE_SONG_CAP, or 1 when nothing is measured. */
  cap: number;
  /** One entry per person on the sheet, in sheet order. */
  people: PersonContribution[];
  /** Every part of the final bounce tagged to someone on the sheet, in the bounce's order. */
  parts: Part[];
  /** Tagged tracks in the final bounce whose name is nobody on the sheet. */
  unmatched: { person: string; trackName: string; note: string }[];
  /** Tracks in the final bounce with no artist set. They count for nothing. */
  untagged: string[];
  /** The choices that were applied, as they will be remembered. */
  choices: Choices;
  notes: string[];
  /** Shown as context only. None of these is used in any number. */
  notCounted: { label: 'not counted'; sessionSeconds: number; recordSeconds: number; playSeconds: number; takes: number };
  /** Every "What I did" claim on the song, counted or waiting, for showing. Only counted ones are in any number. */
  did: DidState[];
}

export const NO_BOUNCE_NOTE = 'No final bounce from the plugin yet, so this suggestion uses each person\'s role only.';
export const OLD_PLUGIN_NOTE = 'This bounce was made with an older plugin that did not measure how much each part was heard, so every part counts the same.';
export const PARTS_NOTE = 'Parts are taken from the tracks in the final bounce, as the plugin measured them: how long each one is heard and how prominent it is in the mix. Check they are tagged to the right people, and say who wrote each one, before you use this.';
export const NOT_ON_SHEET = 'not on the split sheet';

// ---------- two Split Tags on one track ----------

/** Names the plugin sends when the DAW gave none. Two tracks with one of these are never taken for the same track. */
const NAMELESS = new Set(['', 'untitled track']);
const trackKey = (name: string): string => name.trim().toLowerCase();

/** A track that had two or more Split Tags in one bounce: the tag that counts, and any other people the extra tags named. */
export interface DoubleTag { trackName: string; tags: number; countsFor: string; leftOut: string[] }

/**
 * Tracks with more than one Split Tag in a bounce. That is a mistake: one track is one part. The first tag that
 * names someone is the one counted; the others are left out. A track with no name from the DAW is never matched.
 */
export function doubleTagsOf(stems: readonly { trackName: string; person: string }[]): DoubleTag[] {
  const groups = new Map<string, { trackName: string; person: string }[]>();
  for (const st of stems) {
    const k = trackKey(st.trackName);
    if (NAMELESS.has(k)) continue;
    groups.set(k, [...(groups.get(k) ?? []), st]);
  }
  const out: DoubleTag[] = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const first = list.find((x) => x.person.trim()) ?? list[0];
    const leftOut: string[] = [];
    for (const x of list) if (x !== first && x.person.trim() && !sameName(x.person, first.person) && !leftOut.some((y) => sameName(y, x.person))) leftOut.push(x.person.trim());
    out.push({ trackName: first.trackName, tags: list.length, countsFor: first.person.trim(), leftOut });
  }
  return out;
}

/** The stems that count: every one, except the extra tags on a track that had two or more (the first that names someone stays). */
export function countedStems<T extends { trackName: string; person: string }>(stems: readonly T[]): T[] {
  const first = new Map<string, T>();
  for (const st of stems) {
    const k = trackKey(st.trackName);
    if (NAMELESS.has(k)) continue;
    const had = first.get(k);
    if (!had || (!had.person.trim() && st.person.trim())) first.set(k, st);
  }
  return stems.filter((st) => NAMELESS.has(trackKey(st.trackName)) || first.get(trackKey(st.trackName)) === st);
}

/** The plain sentence for one such track, for the suggestion's notes and the song's evidence. */
export function doubleTagNote(d: DoubleTag): string {
  const n = d.tags === 2 ? 'Two' : String(d.tags);
  return `${n} Split Tags were on the track "${d.trackName}" in the final bounce; it is counted once.`
    + (d.leftOut.length > 0 ? ` It counts for ${d.countsFor}, the first tag; the tag naming ${d.leftOut.join(' and ')} is left out. Remove the extra tag in the DAW and bounce again.` : '');
}
export const NOT_HEARD_LABEL = 'Not heard in the final bounce';
export const NOT_MEASURED_LABEL = 'Not measured';

const hasStems = (b: Bounce): boolean => Array.isArray(b.stems) && b.stems.length > 0;
const isMeasured = (b: Bounce): boolean => hasStems(b) && b.stems.some((s) => typeof s.audibleSeconds === 'number');
const latest = (list: Bounce[]): Bounce | null => {
  let best: Bounce | null = null;
  for (const b of list) if (!best || b.time > best.time || (b.time === best.time && b.num > best.num)) best = b;
  return best;
};

/**
 * The bounce the contribution is read from: the latest (highest `time`) that lists stems carrying
 * measurements; if no bounce carries measurements, the latest that lists stems at all.
 */
export function finalBounceOf(evidence: Pick<Evidence, 'bounces'> | null): Bounce | null {
  const all = evidence?.bounces ?? [];
  return latest(all.filter(isMeasured)) ?? latest(all.filter(hasStems));
}

const heardForLabel = (audible: number | null, duration: number): string => {
  if (audible === null) return NOT_MEASURED_LABEL;
  if (audible <= 0) return NOT_HEARD_LABEL;
  const pct = duration > 0 ? Math.round(Math.min(1, audible / duration) * 100) : 0;
  return `${formatLength(Math.max(1, audible))} of ${formatLength(duration)} (${pct === 0 ? 'under 1%' : `${pct}%`})`;
};

const zero = (): Record<Side, number> => ({ 'words-and-melody': 0, music: 0 });
const no = (): Record<Side, boolean> => ({ 'words-and-melody': false, music: false });
/** A person with nothing yet, in the shape the formula reads. */
export const blankContribution = (artistName: string): PersonContribution => ({ artistName, parts: [], wroteForOthers: [], heard: zero(), written: zero(), performed: zero(), energy: zero(), capped: no(),
  credits: [], smallCredit: no(), tasks: [], taskExtra: zero(), vocalProduction: false, work: { songwriting: zero(), producer: 0, parts: [], tasks: zero(), producerTasks: 0 } });

/**
 * Each person's parts in the final bounce, how much each counts, who wrote it, and the writing
 * credits. `choices` is what whoever manages the song has said about sides, writers and credits.
 */
export function contributionOf(people: ContributionPerson[], evidence: Evidence | null, choices: Choices = noChoices(), did: DidState[] = []): Contribution {
  const takes = evidence?.takes?.length ?? 0;
  const notCounted: Contribution['notCounted'] = { label: 'not counted', sessionSeconds: evidence?.sessionSeconds ?? 0, recordSeconds: evidence?.recordSeconds ?? 0, playSeconds: evidence?.playSeconds ?? 0, takes };
  const final = finalBounceOf(evidence);
  const out: PersonContribution[] = people.map((p) => blankContribution(p.artistName));
  const indexOf = (name: string): number => people.findIndex((p) => sameName(p.artistName, name) || (!!p.artistId && p.artistId.toLowerCase() === lower(name)));
  const notes: string[] = [], parts: Part[] = [], unmatched: Contribution['unmatched'] = [], untagged: string[] = [];
  const applied: Choices = noChoices();
  let mode: Contribution['mode'] = 'roles', cap = 1;

  if (!final) {
    notes.push(NO_BOUNCE_NOTE);
    // With no bounce, each writer's role puts them on a side once.
    people.forEach((p, i) => { const c = roleCategory(p.role); if (c !== 'unclear') out[i].heard[c] = 1; });
  } else {
    mode = isMeasured(final) ? 'measured' : 'unmeasured';
    // The song's length; if the bounce carries none, the longest any part was heard stands in for it.
    const songSeconds = final.durationSecs > 0 ? final.durationSecs : Math.max(0, ...final.stems.map((st) => (typeof st.audibleSeconds === 'number' ? st.audibleSeconds : 0)));
    cap = mode === 'measured' ? songSeconds * WHOLE_SONG_CAP : 1;
    notes.push(PARTS_NOTE);
    if (mode === 'unmeasured') notes.push(OLD_PLUGIN_NOTE);
    const later = (evidence?.bounces ?? []).filter((b) => b.time > final.time);
    if (later.length > 0) {
      const last = later[later.length - 1];
      notes.push(hasStems(last) ? `A later bounce (number ${last.num}) was made with an older plugin that did not measure its parts, so bounce ${final.num} is used.`
        : `A later bounce (number ${last.num}) lists no tracks, so bounce ${final.num} is used.`);
    }
    const mixLevel = final.mix?.levelDb ?? null;
    const raw: Record<Side, number>[] = people.map(zero), rawPerformed: Record<Side, number>[] = people.map(zero);
    const seen = new Set<string>();
    // Two Split Tags on one track: the track counts once, for its first tag that names someone.
    const doubles = doubleTagsOf(final.stems);
    for (const d of doubles) notes.push(doubleTagNote(d));
    for (const stem of countedStems(final.stems)) {
      const tagged = stem.person.trim();
      if (!tagged) { untagged.push(stem.trackName); continue; }
      const i = indexOf(tagged);
      if (i < 0) { unmatched.push({ person: tagged, trackName: stem.trackName, note: NOT_ON_SHEET }); continue; }
      const key = `${i}|${stem.trackName}`;
      if (seen.has(key)) continue;   // one track is one part, however often the bounce lists it
      seen.add(key);
      const choice = choices.parts.find((c) => c.trackName === stem.trackName && sameName(c.person, people[i].artistName));
      const byName = keywordCategory(stem.trackName);
      const [category, from]: [Category, Part['from']] = choice?.side ? [choice.side, 'your choice'] : byName ? [byName, 'track name'] : [roleCategory(people[i].role), 'role'];

      const audible = mode === 'unmeasured' ? null : typeof stem.audibleSeconds === 'number' ? Math.max(0, stem.audibleSeconds) : null;
      const heardNow = mode === 'unmeasured' || (audible !== null && audible > 0);
      const prominence = mode === 'measured' && heardNow ? prominenceOf(stem.levelDb, mixLevel) : null;
      const weight = mode === 'unmeasured' ? 1 : heardNow ? audible! * prominence! : 0;

      // Who wrote it: whoever manages the song says, else the person it is tagged to, unless their role is one paid by fee.
      let writers: number[] = inRoles(FEE_ROLES, people[i].role) || inRoles(RESERVED_ROLES, people[i].role) ? [] : [i];
      let writersFrom: Part['writersFrom'] = writers.length === 0 ? 'fee role' : 'tagged';
      const keep: PartChoice = { trackName: stem.trackName, person: people[i].artistName };
      if (choice?.side) keep.side = choice.side;
      if (choice?.writtenBy?.kind === 'performed-only') { writers = []; writersFrom = 'your choice'; keep.writtenBy = { kind: 'performed-only' }; }
      else if (choice?.writtenBy?.kind === 'people') {
        const found = [...new Set(choice.writtenBy.names.map(indexOf))];
        if (found.some((x) => x < 0)) notes.push(`"${stem.trackName}" was set as written by someone who is ${NOT_ON_SHEET}, so that choice is left out.`);
        else { writers = found; writersFrom = 'your choice'; keep.writtenBy = { kind: 'people', names: found.map((x) => people[x].artistName) }; }
      }
      if (keep.side || keep.writtenBy) applied.parts.push(keep);

      const part: Part = { trackName: stem.trackName, taggedTo: people[i].artistName, category, from, audibleSeconds: audible, levelDb: typeof stem.levelDb === 'number' ? stem.levelDb : null,
        energy: typeof stem.energy === 'number' ? stem.energy : null, prominence, weight,
        heardFor: mode === 'unmeasured' ? NOT_MEASURED_LABEL : heardForLabel(audible, final.durationSecs),
        writers: writers.map((x) => people[x].artistName), writersFrom };
      parts.push(part);
      out[i].parts.push(part);
      if (category === 'unclear') continue;
      rawPerformed[i][category] += weight;
      for (const w of writers) {
        raw[w][category] += weight / writers.length;
        out[w].energy[category] += (part.energy ?? 0) / writers.length;
        if (w !== i) out[w].wroteForOthers.push(stem.trackName);
      }
    }
    people.forEach((_, i) => {
      for (const side of SIDES) {
        out[i].heard[side] = Math.min(raw[i][side], cap);
        out[i].capped[side] = raw[i][side] > cap + 1e-9;
        out[i].performed[side] = Math.min(rawPerformed[i][side], cap);
      }
    });
    // Work put in, from the plugin's log: only parts heard in the final bounce (work.ts says what is and is not proven).
    for (const part of parts) {
      if (part.weight <= 0 || part.category === 'unclear') continue;
      const i = indexOf(part.taggedTo);
      if (i < 0) continue;
      const w = partWork(evidence, final, part.trackName, part.taggedTo);
      if (w.passages + w.revisions === 0) continue;
      const wrote = part.writers.some((x) => sameName(x, part.taggedTo));
      if (wrote) out[i].work.songwriting[part.category] += w.passages + w.revisions;
      if (part.category === 'music') out[i].work.producer += w.passages + w.revisions;
      if (wrote || part.category === 'music') out[i].work.parts.push(w);
    }
    for (const u of unmatched) notes.push(`"${u.person}" is tagged on "${u.trackName}" but is ${NOT_ON_SHEET}, so that track counts for nobody.`);
    if (untagged.length > 0) notes.push(`${untagged.length} ${untagged.length === 1 ? 'track' : 'tracks'} in the final bounce ${untagged.length === 1 ? 'has' : 'have'} no artist set, so ${untagged.length === 1 ? 'it counts' : 'they count'} for nobody.`);
    const unclear = parts.filter((x) => x.category === 'unclear').map((x) => x.trackName);
    if (unclear.length > 0) notes.push(`Could not tell which side ${unclear.map((t) => `"${t}"`).join(', ')} ${unclear.length === 1 ? 'is' : 'are'} on. Choose a side for ${unclear.length === 1 ? 'it' : 'each'} below.`);
    const unmeasuredParts = mode === 'measured' ? parts.filter((x) => x.audibleSeconds === null).map((x) => x.trackName) : [];
    if (unmeasuredParts.length > 0) notes.push(`${unmeasuredParts.map((t) => `"${t}"`).join(', ')} ${unmeasuredParts.length === 1 ? 'was' : 'were'} not measured in this bounce, so ${unmeasuredParts.length === 1 ? 'it counts' : 'they count'} for nothing.`);
  }

  // Writing credits: measured against the largest heard total on their side, or the whole song when nobody is heard there.
  const largest = (side: Side): number => { const m = Math.max(0, ...out.map((p) => p.heard[side])); return m > 0 ? m : cap; };
  const base: Record<Side, number> = { 'words-and-melody': largest('words-and-melody'), music: largest('music') };
  const extra: Record<Side, number>[] = people.map(zero);
  for (const c of choices.credits) {
    const i = indexOf(c.artistName);
    if (i < 0) { notes.push(`A writing credit names "${c.artistName}", who is ${NOT_ON_SHEET}, so it is left out.`); continue; }
    const credit: WritingCredit = { artistName: people[i].artistName, what: c.what, size: c.size };
    applied.credits.push(credit);
    let weight = 0;
    for (const side of CREDIT_SIDES[c.what]) {
      const w = CREDIT_SIZE_WEIGHT[c.size] * base[side];
      extra[i][side] += w; weight += w;
      if (c.size === 'small') out[i].smallCredit[side] = true;
    }
    out[i].credits.push({ ...credit, weight });
  }
  // What each person did, once someone else confirmed it (work.ts). Items on one side add up to at most a
  // main writer's level, and top up what is already heard and credited there instead of adding to it.
  const level: Record<Side, number>[] = people.map(zero);
  for (const c of did) {
    if (c.status !== 'counted') continue;
    const i = indexOf(c.who);
    if (i < 0) continue;
    out[i].tasks.push(c);
    const place = DID_PLACE[c.item];
    if (place === 'producer') { out[i].vocalProduction = true; continue; }
    if (place === 'credit') continue;
    level[i][place] += CREDIT_SIZE_WEIGHT[c.size] * base[place];
  }
  people.forEach((_, i) => {
    for (const side of SIDES) {
      if (level[i][side] <= 0) continue;
      const add = Math.max(0, Math.min(level[i][side], base[side]) - out[i].heard[side] - extra[i][side]);
      out[i].taskExtra[side] = add;
      extra[i][side] += add;
      // Items already covered by what is heard or credited add no weight; they count as work put in instead (work.ts, TASK_UNITS).
      if (add <= 1e-9) {
        const n = out[i].tasks.filter((t) => DID_PLACE[t.item] === side).length;
        out[i].work.tasks[side] += n;
        out[i].work.songwriting[side] += n * TASK_UNITS;
        if (side === 'music') out[i].work.producer += n * TASK_UNITS;
      }
      // Only small items (harmonies or ad-libs are always small) and nothing else on that side: a small contribution.
      const items = out[i].tasks.filter((t) => DID_PLACE[t.item] === side);
      if (add > 0 && out[i].heard[side] === 0 && out[i].credits.every((cr) => cr.size === 'small') && items.every((t) => t.size === 'small')) out[i].smallCredit[side] = true;
    }
  });
  people.forEach((_, i) => {
    for (const side of SIDES) {
      const total = out[i].heard[side] + extra[i][side];
      out[i].written[side] = Math.min(total, cap);
      if (total > cap + 1e-9) out[i].capped[side] = true;
      // A small credit only marks the person as small while it is all they have on that side.
      if (out[i].heard[side] > 0 || extra[i][side] > CREDIT_SIZE_WEIGHT.small * base[side] + 1e-9) out[i].smallCredit[side] = false;
    }
  });

  return { mode, finalBounce: final ? { num: final.num, time: final.time, durationSecs: final.durationSecs } : null, cap, people: out, parts, unmatched, untagged, choices: applied, notes, notCounted, did };
}

// ---------- parts tagged to one person, and their confirmation ----------

export interface TaggedParts {
  bounce: { num: number; time: number; durationSecs: number };
  parts: { trackName: string; heardFor: string; shareOfSong: string }[];
}
/** The parts tagged to one person in the final bounce, or null when there is no bounce or none is theirs. */
export function taggedPartsOf(evidence: Pick<Evidence, 'bounces'> | null, who: { artistName: string; artistId?: string }): TaggedParts | null {
  const final = finalBounceOf(evidence);
  if (!final) return null;
  const mine = countedStems(final.stems).filter((s) => s.person.trim() && (sameName(s.person, who.artistName) || (!!who.artistId && who.artistId.toLowerCase() === lower(s.person))));
  if (mine.length === 0) return null;
  const seen = new Set<string>();
  const parts: TaggedParts['parts'] = [];
  for (const s of mine) {
    if (seen.has(s.trackName)) continue;
    seen.add(s.trackName);
    const a = typeof s.audibleSeconds === 'number' ? Math.max(0, s.audibleSeconds) : null;
    const pct = a !== null && final.durationSecs > 0 ? Math.round(Math.min(1, a / final.durationSecs) * 100) : null;
    parts.push({ trackName: s.trackName, heardFor: a === null ? NOT_MEASURED_LABEL : a <= 0 ? NOT_HEARD_LABEL : formatLength(Math.max(1, a)),
      shareOfSong: a === null || pct === null ? '—' : a <= 0 ? '0%' : pct === 0 ? 'under 1%' : `${pct}%` });
  }
  return { bounce: { num: final.num, time: final.time, durationSecs: final.durationSecs }, parts };
}

/**
 * A bounce's time comes from the studio computer's clock and a confirmation's from the server's. A
 * confirmation made up to this long "before" the bounce still counts, so a clock a few minutes out
 * does not undo it.
 */
export const CONFIRM_CLOCK_SLACK_MS = 10 * 60_000;

/** The history line for a confirmation. */
export const partsOkText = (name: string, bounceNum: number): string => `${name}${PARTS_OK_SAID}${bounceNum}`;

/**
 * Who has confirmed the parts tagged to them in this final bounce, among `names`. A confirmation
 * counts when it names this bounce's number and was not made before the bounce existed: a new final
 * bounce needs a new confirmation.
 */
export function partsConfirmation(events: { type: string; text: string; time: number }[], bounce: { num: number; time: number } | null, names: string[]): { confirmed: string[]; notConfirmed: string[] } {
  const ok = new Set<string>();
  if (bounce) for (const e of events) {
    if (e.type !== PARTS_OK_EVENT || e.time < bounce.time - CONFIRM_CLOCK_SLACK_MS) continue;
    const cut = e.text.lastIndexOf(PARTS_OK_SAID);
    if (cut > 0 && Number(e.text.slice(cut + PARTS_OK_SAID.length)) === bounce.num) ok.add(lower(e.text.slice(0, cut)));
  }
  return { confirmed: names.filter((n) => ok.has(lower(n))), notConfirmed: names.filter((n) => !ok.has(lower(n))) };
}
/** The note a suggestion carries about confirmations, or '' when nobody has a tagged part. */
export function confirmationNote(c: { confirmed: string[]; notConfirmed: string[] }): string {
  if (c.confirmed.length === 0 && c.notConfirmed.length === 0) return '';
  return [c.confirmed.length > 0 ? `Confirmed by: ${c.confirmed.join(', ')}.` : '', c.notConfirmed.length > 0 ? `Not yet confirmed: ${c.notConfirmed.join(', ')}. Ask them to check before you rely on this.` : ''].filter(Boolean).join(' ');
}
