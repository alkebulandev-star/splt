/**
 * The suggested split (version 2): a fixed, published formula. Same inputs, same output; nothing
 * here is random, reads a clock or calls anything outside this file's arguments. No AI is involved.
 *
 * It only suggests. Whoever manages the song decides whether to use it, and everyone on the sheet
 * still approves the split as before.
 *
 * - Songwriting follows who WROTE what is heard in the final bounce (contribution.ts), plus declared
 *   writing credits. Performing is not writing. A person's audience never changes it.
 * - Recording is standardised: the song's owner and the main artists hold it; producers take a
 *   portion of its income (or points); featured artists are paid a fee (or a share); everyone else
 *   is paid a fee. A person's audience may move those terms inside their usual range, never outside.
 * - Session time, playback time and the number of takes have no weight anywhere.
 * - Nobody's audience is ever stated as a number, rank or label in anything this file returns.
 *
 * Research: research/norms/split-norms-2026-12-06.md ("norms") and
 * research/norms/recommended-constants-2026-12-06.json ("constants").
 */
import {
  BAND_ROLE, CREDIT_SIZE_LABEL, CREDIT_WHAT_LABEL, FEE_ROLES, RESERVED_ROLES, SIDES, SMALL_PART_CAP, SMALL_PART_THRESHOLD, blankContribution, confirmationNote, inRoles, sameName,
  type Contribution, type Part, type Side, type WritingCredit,
} from './contribution.ts';
import type { Band } from './standing.ts';
import { DID_PLACE, DID_SIZE_LABEL, DID_VERB, TASK_UNITS, WORK_OPTIONS, moveByWork, type Agreement, type DidState, type WorkOption } from './work.ts';

// ---------- the options whoever manages the song chooses ----------

export const SIDES_OPTIONS = ['halves', 'one-pot'] as const;
export const WITHIN_OPTIONS = ['heard', 'equal'] as const;
export const GROUP_OPTIONS = ['equal', 'writers'] as const;
export const PRODUCER_OPTIONS = ['share', 'points'] as const;
export const FEATURED_OPTIONS = ['fee', 'share'] as const;
export interface SuggestOptions {
  /** Songwriting: half for words and melody and half for the music, or one pot for everyone who wrote. */
  sides: typeof SIDES_OPTIONS[number];
  /** Within a side: by how much of each person's writing is heard, or equally. */
  within: typeof WITHIN_OPTIONS[number];
  /**
   * When two or more people have the role Group / Band Member: equal between them, or writers only.
   * Called `groupMembers`, never `band`: that word is kept for the internal audience measure. `band` is still
   * read in requests, for older pages.
   */
  groupMembers: typeof GROUP_OPTIONS[number];
  /** Producers: a share of the recording's income, or points on a label deal. */
  producer: typeof PRODUCER_OPTIONS[number];
  /** The producers' share of the recording's income, in percent. */
  producerShare: number;
  /** Points per producer on a label deal. */
  producerPoints: number;
  /** Featured artists: paid by fee, or a share of the recording. */
  featured: typeof FEATURED_OPTIONS[number];
  /** A featured artist's share of the recording, in percent. */
  featuredShare: number;
  /** Let each person's audience adjust the recording side. */
  useEngagement: boolean;
  /**
   * How much the work put in may move a share, in percent of that share: 0 (not counted), 10 or 20.
   * Work is what the plugin's log proves (work.ts) plus confirmed items. Default 10: enough to tell real
   * effort apart without letting effort outweigh what is on the record. No published standard:
   * provisional (the owner's rule); norms A1.2 ("shares can reflect, pro rata, the relative amounts of
   * their contributions") is the idea it serves.
   */
  work: WorkOption;
}

/**
 * Songwriting, default: half for words and melody, half for the music.
 * Norms A1.3: MCSN (Nigeria's approved music society) publishes "lyricist and producer-composer 50/50",
 * and APRA AMCOS documents "50% ... whoever wrote the music; and 50% ... whoever wrote the lyrics".
 * Constants `composition.wordsMusicConvention` {words: 50, music: 50}. It is a convention, not a rule
 * (norms A1.3: "There are no set rules"), so the one-pot alternative is offered (norms, "no single standard" 3).
 */
export const HALVES: Record<Side, number> = { 'words-and-melody': 50, music: 50 };
/**
 * A producer's share of the recording's income on an independent release: 15% to 25%, starting at 20%.
 * Norms A2.2: "Independent releases ...: 15-25% of net royalties"; MCSN: "up to 25% on an independent
 * release". Constants `recording.producerPoints.independentReleaseEquivalent.range` [15, 25]. The starting
 * point of 20 is the middle of that range (the owner's decision).
 */
export const PRODUCER_SHARE = { default: 20, min: 15, max: 25 } as const;
/**
 * Points on a label deal: 2 to 5 each, starting at 3. Norms A2.2: "A common producer royalty is 3-4%";
 * "3 for newer producers, 4-5 for recognised names"; MCSN: "2-10% on a label release". Constants
 * `recording.producerPoints.typicalRange` [3, 5], `observedRange` [2, 10], `byStature.newer` 3.
 * The 2-to-5 range is the owner's decision inside what those sources report.
 */
export const PRODUCER_POINTS = { default: 3, min: 2, max: 5 } as const;
export const POINT_SENTENCE = "A point is 1% of the artist's royalty, not ownership of the recording.";
/**
 * A featured artist's share of the recording, when it is not a fee: 10% to 30%, starting at 20%.
 * No published standard: provisional. Norms A2.3: "A typical numeric range for a featured artist's master
 * royalty is not verified"; the data points are a flat fee, half of the main artist's remaining royalty, and
 * a Nigerian example of 25% of net profit. Constants `recording.featuredArtist.typicalRoyaltyRange` null,
 * `feeIsTypicalDefault` true: so the default is a fee.
 */
export const FEATURED_SHARE = { default: 20, min: 10, max: 30 } as const;
export const FEATURED_NOTE = 'There is no published standard for a featured artist\'s share; this is a starting point to negotiate from.';
export const FEATURED_FEE_SENTENCE = 'Featured artists are usually paid a fee. Note the fee in Deal / notes.';

export const DEFAULT_OPTIONS: SuggestOptions = {
  sides: 'halves', within: 'heard', groupMembers: 'equal', producer: 'share', producerShare: PRODUCER_SHARE.default, producerPoints: PRODUCER_POINTS.default,
  featured: 'fee', featuredShare: FEATURED_SHARE.default, useEngagement: true, work: 10,
};
export const OPTION_LABEL = {
  sides: { halves: 'Half for words and melody, half for the music', 'one-pot': 'One pot shared by everyone who wrote' },
  within: { heard: "By how much of each person's writing is heard", equal: 'Equally between the writers on that side' },
  groupMembers: { equal: 'Equal between group members', writers: 'Writers only' },
  producer: { share: "A share of the recording's income", points: 'Points on a label deal' },
  featured: { fee: 'Paid by fee', share: 'A share of the recording' },
  useEngagement: "Let each person's audience adjust the recording side",
  work: { 0: 'Not counted', 10: 'Up to 10% of a share', 20: 'Up to 20% of a share' },
} as const;

/** Options as they arrive in a request: anything left out takes its default. A string says what is wrong. */
export function readOptions(raw: unknown): SuggestOptions | string {
  if (raw === undefined || raw === null) return { ...DEFAULT_OPTIONS };
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'The options cannot be read';
  const r = raw as Record<string, unknown>;
  const pick = <T extends string>(key: string, list: readonly T[], fallback: T, what: string): T | string =>
    r[key] === undefined ? fallback : list.includes(r[key] as T) ? (r[key] as T) : `Choose how ${what}`;
  const amount = (key: string, range: { default: number; min: number; max: number }, what: string): number | string => {
    if (r[key] === undefined) return range.default;
    const n = r[key];
    return typeof n === 'number' && Number.isFinite(n) && n >= range.min && n <= range.max ? Math.round(n * 100) / 100 : `${what} must be between ${range.min} and ${range.max}`;
  };
  if (r.useEngagement !== undefined && typeof r.useEngagement !== 'boolean') return "Say whether each person's audience adjusts the recording side";
  if (r.work !== undefined && !(WORK_OPTIONS as readonly unknown[]).includes(r.work)) return 'Choose how much the work put in counts: 0, 10 or 20';
  const out = {
    sides: pick('sides', SIDES_OPTIONS, DEFAULT_OPTIONS.sides, 'the songwriting is divided'), within: pick('within', WITHIN_OPTIONS, DEFAULT_OPTIONS.within, 'each side is shared'),
    groupMembers: pick(r.groupMembers === undefined && r.band !== undefined ? 'band' : 'groupMembers', GROUP_OPTIONS, DEFAULT_OPTIONS.groupMembers, 'group members share'), producer: pick('producer', PRODUCER_OPTIONS, DEFAULT_OPTIONS.producer, 'producers are paid'),
    producerShare: amount('producerShare', PRODUCER_SHARE, "The producers' share"), producerPoints: amount('producerPoints', PRODUCER_POINTS, 'Producer points'),
    featured: pick('featured', FEATURED_OPTIONS, DEFAULT_OPTIONS.featured, 'featured artists are paid'), featuredShare: amount('featuredShare', FEATURED_SHARE, "A featured artist's share"),
    useEngagement: r.useEngagement !== false,
    work: (r.work === undefined ? DEFAULT_OPTIONS.work : r.work) as WorkOption,
  };
  for (const v of Object.values(out)) if (typeof v === 'string' && !([...SIDES_OPTIONS, ...WITHIN_OPTIONS, ...GROUP_OPTIONS, ...PRODUCER_OPTIONS, ...FEATURED_OPTIONS] as string[]).includes(v)) return v;
  return out as SuggestOptions;
}

/** The options in plain words, for the history. */
export function optionsInWords(o: SuggestOptions): string {
  return [
    `songwriting: ${o.sides === 'halves' ? 'half for words and melody, half for the music' : 'one pot shared by everyone who wrote'}`,
    o.within === 'heard' ? "by how much of each person's writing is heard" : 'equally between the writers on each side',
    `group members: ${o.groupMembers === 'equal' ? 'equal between them' : 'writers only'}`,
    `producers: ${o.producer === 'share' ? `a ${o.producerShare}% share of the recording's income` : `${o.producerPoints} points on a label deal`}`,
    `featured artists: ${o.featured === 'fee' ? 'paid by fee' : `a ${o.featuredShare}% share of the recording`}`,
    `audience adjustment ${o.useEngagement ? 'on' : 'off'}`,
    o.work > 0 ? `work put in: up to ${o.work}% of a share` : 'work put in: not counted',
  ].join('; ');
}

// ---------- recording: who is what ----------

/**
 * The owner of the recording is the song's owner on the website: the person who made the arrangements
 * for it. Norms A2.1 and A5: Nigeria, Copyright Act 2022 s.108(1) ("the person by whom the arrangements for
 * the making of the sound recording were made"); Ghana, Act 690 s.76 (the same test); UK ("the person who
 * arranges the recording"). Constants `recording.ownership.byJurisdiction`. (The United States differs.)
 * Main artists are the owner, whatever their role, and everyone with one of these roles.
 */
export const MAIN_ARTIST_ROLES = ['Artist', BAND_ROLE] as const;
/**
 * Who shares the producer portion, and at what weight. Additional and Vocal Producers count at half a
 * producer's part: no published standard: provisional (the owner's rule; norms A4 row k has vocal
 * producers on a fee, with "around 1%" reported for mixers).
 */
/** Confirmed vocal production by someone whose role is not a producer role: half a producer's part, as a Vocal Producer counts. Provisional (as above). */
export const VOCAL_PRODUCTION_WEIGHT = 0.5;
export const PRODUCER_ROLE_WEIGHT: { roles: string[]; weight: number }[] = [
  { roles: ['Producer', 'Co-Producer', 'Beatmaker'], weight: 1 },
  { roles: ['Additional Producer', 'Vocal Producer'], weight: 0.5 },
];
export const FEATURED_ROLE = 'Featured Artist';
/** Roles that write but do not perform: paid through songwriting, not the recording (norms A4 row b: "The top-liner gets no master share unless they also perform"). */
export const WRITER_ONLY_ROLES = ['Songwriter', 'Lyricist', 'Composer', 'Topliner', 'Arranger'] as const;

/**
 * The audience adjustment. Each measured person is in one of three internal bands (standing.ts), never
 * named to anyone. A term with a usual range moves ENGAGEMENT_REACH of the way from its starting point
 * towards the top of the range for the upper band and towards the bottom for the lower band, so it lands
 * in the upper or lower third and can never leave the range; the middle band and anyone not measured keep
 * the starting point. Between several main artists the rest of the recording is weighted by
 * MAIN_ARTIST_WEIGHT. Norms A3: stature moves "producer points" ("3 newer ... 4-5 recognised") and
 * "featured artist pay", and "should not change the composition split"; constants
 * `bargainingPower.applyStatureWeightingTo` ["recording"]. The sizes of the moves: no published
 * standard: provisional (the owner's rule).
 */
export const ENGAGEMENT_REACH = 2 / 3;
export const MAIN_ARTIST_WEIGHT: Record<Band, number> = { lower: 1.0, middle: 1.15, upper: 1.3 };
/** A main artist whose audience is not measured is weighted like the lower band, so nothing is gained by staying unmeasured. */
export const MAIN_ARTIST_UNMEASURED_WEIGHT = 1.0;

export function withinRange(base: number, range: { min: number; max: number }, band: Band | null, on: boolean): number {
  if (!on || band === null || band === 'middle') return base;
  return band === 'upper' ? base + (range.max - base) * ENGAGEMENT_REACH : base - (base - range.min) * ENGAGEMENT_REACH;
}
/** The sentence that explains where in the range a figure sits. Words only: nothing about the person is a number. */
export function engagementSentence(what: string, band: Band | null, on: boolean): string {
  if (!on) return `The usual starting point for ${what} is used.`;
  if (band === null) return 'Audience not yet measured, so the usual starting point is used.';
  if (band === 'upper') return `Suggested towards the upper end of the usual range for ${what}, reflecting a large and active audience.`;
  if (band === 'lower') return `Suggested towards the lower end of the usual range for ${what}, reflecting an audience that is still growing.`;
  return `Suggested at the usual starting point for ${what}.`;
}

// ---------- types ----------

export interface SuggestPerson {
  artistName: string;
  role: string;
  /** True for the row of the account that owns the song. */
  isOwner: boolean;
  /** INTERNAL: their audience band, or null when it is not measured. Never returned in a suggestion. */
  band: Band | null;
  /** The shares typed on the sheet now. Only read for rows whose role is in RESERVED_ROLES. */
  writerShare: number;
  masterShare: number;
}
export interface SuggestedRow {
  artistName: string;
  songwriting: number;
  recording: number;
  /** Points on a label deal, when that option is chosen and they are a producer; otherwise null. */
  points: number | null;
  /** True when the row's shares were already set on the sheet and are kept as they are. */
  kept: boolean;
  reasons: string[];
}
export interface Suggestion {
  rows: SuggestedRow[];
  notes: string[];
  /** Everything the numbers were worked out from. Nothing here is about anyone's audience. */
  inputs: {
    options: SuggestOptions;
    mode: Contribution['mode'];
    finalBounce: Contribution['finalBounce'];
    /** The people on the sheet, for the "Written by" choices. */
    people: string[];
    parts: Part[];
    credits: WritingCredit[];
    unmatched: Contribution['unmatched'];
    confirmation: { confirmed: string[]; notConfirmed: string[] };
    notCounted: Contribution['notCounted'];
    /** Every "What I did" claim on the song, counted or waiting. */
    did: DidState[];
    /** The producers' latest agreement, or null. Used only when its status is 'agreed'. */
    agreement: Agreement | null;
  };
}

// ---------- rounding ----------

/**
 * Turns weights into percentages with two decimals that add up to exactly `total` (100.00 unless some
 * of the column is kept for rows whose share was already set). Largest remainder; a tie goes to whoever
 * has more in `tieBreak` (the raw energy heard), then to whoever is higher on the sheet. All zero stays all zero.
 */
export function shareOut(weights: number[], total = 100, tieBreak: number[] = []): number[] {
  const sum = weights.reduce((t, w) => t + w, 0), all = Math.round(total * 100);
  if (!(sum > 0) || all <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (w / sum) * all);                 // hundredths of a percent
  const units = exact.map((x) => Math.floor(x + 1e-7));
  let left = all - units.reduce((t, u) => t + u, 0);
  const tie = (i: number): number => tieBreak[i] ?? 0;
  const order = exact.map((x, i) => ({ i, rest: x - units[i] })).sort((a, b) => (Math.abs(b.rest - a.rest) > 1e-7 ? b.rest - a.rest : tie(b.i) !== tie(a.i) ? tie(b.i) - tie(a.i) : a.i - b.i));
  for (let k = 0; left > 0; k = (k + 1) % order.length) {
    if (weights[order[k].i] > 0) { units[order[k].i]++; left--; }
  }
  return units.map((u) => u / 100);
}

// ---------- wording ----------

const ROLE_PLURAL: Record<string, string> = {
  'session musician': 'Session musicians', 'background vocalist': 'Background vocalists', 'vocal producer': 'Vocal producers', 'executive producer': 'Executive producers',
  'recording engineer': 'Recording engineers', 'mixing engineer': 'Mixing engineers', 'mastering engineer': 'Mastering engineers', 'a&r': 'A&R people', manager: 'Managers',
  'record label': 'Record labels', publisher: 'Publishers', songwriter: 'Songwriters', lyricist: 'Lyricists', composer: 'Composers', topliner: 'Topliners', arranger: 'Arrangers',
};
const plural = (role: string): string => ROLE_PLURAL[role.trim().toLowerCase()] ?? `People with the role ${role.trim() || 'Other'}`;
const others = (n: number, what: string): string => `${n} other ${what}${n === 1 ? '' : 's'}`;
const sideName = (side: Side): string => (side === 'music' ? 'music' : 'words-and-melody');
const round2 = (n: number): number => Math.round(n * 100) / 100;
/**
 * The note every suggestion carries about work put in, in plain words. The plugin shows a suggestion's
 * notes as they are, so this is what a person reads there too.
 */
export function workNote(work: WorkOption): string {
  return work > 0
    ? `Work put in counts for up to ${work}% of a share: each part of the song someone recorded that is heard in the final bounce (once, however often it was retaken), each time they reworked it, and what others on the song confirmed they did. Time spent does not count.`
    : 'Work put in is switched off: only what is heard in the final bounce, and what others on the song confirmed each person did, is counted. Time spent does not count.';
}
const capitalise = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);
const pct = (x: number): string => `${Math.round(x * 1000) / 10}%`;
const count = (n: number, one: string, many: string): string => `${n === 1 ? 'one' : n === 2 ? 'two' : n === 3 ? 'three' : String(n)} ${n === 1 ? one : many}`;
/** The work of one person on a pot, in words: "three recorded passages, two reworked versions and one confirmed item". '' when there is none. */
function workWords(c: Contribution['people'][number], pot: Side[]): string {
  const parts = c.work.parts.filter((w) => c.parts.some((x) => x.trackName === w.trackName && pot.includes(x.category as Side) && x.writers.some((n) => sameName(n, c.artistName))));
  return listWork(parts.reduce((t, w) => t + w.passages, 0), parts.reduce((t, w) => t + w.revisions, 0), pot.reduce((t, s) => t + c.work.tasks[s], 0));
}
function producerWorkWords(c: Contribution['people'][number]): string {
  const parts = c.work.parts.filter((w) => c.parts.some((x) => x.trackName === w.trackName && x.category === 'music'));
  return listWork(parts.reduce((t, w) => t + w.passages, 0), parts.reduce((t, w) => t + w.revisions, 0), c.work.tasks.music + (c.vocalProduction ? 1 : 0));
}
function listWork(passages: number, revisions: number, tasks: number): string {
  const bits = [passages > 0 ? count(passages, 'recorded passage', 'recorded passages') : '', revisions > 0 ? count(revisions, 'reworked version', 'reworked versions') : '', tasks > 0 ? count(tasks, 'confirmed item', 'confirmed items') : ''].filter(Boolean);
  if (bits.length === 0) return '';
  const where = passages + revisions > 0 ? ' of parts heard in the final bounce' : '';
  return (bits.length === 1 ? bits[0] : `${bits.slice(0, -1).join(', ')} and ${bits[bits.length - 1]}`) + (tasks > 0 && passages + revisions > 0 ? '' : where);
}

/** The suggestion for the people on a sheet (in sheet order) and their contribution (same order). */
export function suggestSplit(people: SuggestPerson[], contribution: Contribution, options: SuggestOptions,
  confirmation: { confirmed: string[]; notConfirmed: string[] } = { confirmed: [], notConfirmed: [] }, agreement: Agreement | null = null): Suggestion {
  const con = people.map((p, i) => contribution.people[i] ?? blankContribution(p.artistName));
  const workLimit = (options.work ?? 0) / 100;
  const reserved = people.map((p) => inRoles(RESERVED_ROLES, p.role));
  const reasonsW: string[][] = people.map(() => []), reasonsR: string[][] = people.map(() => []);
  const notes = [...contribution.notes];
  const conf = confirmationNote(confirmation);
  if (conf) notes.push(conf);

  // ----- rows whose share was already set: kept, never calculated (norms A1.4) -----
  const keptW = people.map((p, i) => (reserved[i] ? Math.max(0, Math.min(100, p.writerShare || 0)) : 0)), keptR = people.map((p, i) => (reserved[i] ? Math.max(0, Math.min(100, p.masterShare || 0)) : 0));
  const leftW = Math.max(0, round2(100 - keptW.reduce((t, x) => t + x, 0))), leftR = Math.max(0, round2(100 - keptR.reduce((t, x) => t + x, 0)));
  people.forEach((p, i) => {
    if (!reserved[i]) return;
    const sample = sameName(p.role, 'Sample / Interpolation Owner');
    if (keptW[i] > 0 || keptR[i] > 0) {
      const line = sample ? `${p.artistName}'s share was already set and is kept. There is no standard figure for a sample; it is whatever was agreed with its owner.`
        : `${p.artistName}'s share was already set and is kept. A ${p.role.trim().toLowerCase()}'s share is whatever was agreed with them; it is not calculated.`;
      notes.push(line); reasonsW[i].push(line);
    } else {
      const line = sample ? `Set ${p.artistName}'s share first: a sample's share is agreed with its owner, not calculated.`
        : `${p.artistName} has no share typed, so none is kept. A ${p.role.trim().toLowerCase()}'s share is agreed with them, not calculated; type it in first if there is one.`;
      notes.push(line); reasonsW[i].push(line);
    }
  });
  if (keptW.reduce((t, x) => t + x, 0) > 100.005 || keptR.reduce((t, x) => t + x, 0) > 100.005) notes.push('The shares already set add up to more than 100%. Correct them on the sheet first.');

  // ----- songwriting: who wrote what is heard, plus writing credits -----
  const pots: Side[][] = options.sides === 'halves' ? [['words-and-melody'], ['music']] : [['words-and-melody', 'music']];
  const totalIn = (i: number, pot: Side[]): number => (reserved[i] ? 0 : pot.reduce((t, s) => t + con[i].written[s], 0));
  const live = pots.filter((pot) => people.some((_, i) => totalIn(i, pot) > 0));
  const fraction = people.map(() => 0);
  const sideInfo: { pot: Side[]; potShare: number; writers: number; small: boolean[]; emptyOther: boolean; workChange: number[] }[] = [];
  for (const pot of live) {
    // An empty side leaves everything to the other one.
    const potShare = options.sides === 'halves' ? (live.length === 1 ? 1 : HALVES[pot[0]] / 100) : 1;
    const totals = people.map((_, i) => totalIn(i, pot)), sum = totals.reduce((t, x) => t + x, 0), top = Math.max(...totals);
    const writers = totals.filter((x) => x > 0).length;
    const byRecord = totals.map((x) => (x > 0 ? (options.within === 'heard' ? x / sum : 1 / writers) : 0));
    // Work put in moves each writer's part of this side by at most the option, between the writers only.
    const moved = moveByWork(byRecord, people.map((_, i) => (reserved[i] ? 0 : pot.reduce((t, side) => t + con[i].work.songwriting[side], 0))), workLimit);
    const natural = moved.shares;
    // The small-part rule: under a tenth of the largest total, or holding only a small writing credit.
    let small = totals.map((x, i) => x > 0 && (x < SMALL_PART_THRESHOLD * top - 1e-9 || pot.every((s) => con[i].written[s] === 0 || con[i].smallCredit[s])));
    if (!totals.some((x, i) => x > 0 && !small[i])) small = small.map(() => false);   // nobody to be small beside
    const capped = natural.map((x, i) => (small[i] ? Math.min(x, SMALL_PART_CAP) : x));
    const freed = natural.reduce((t, x, i) => t + (x - capped[i]), 0), rest = natural.reduce((t, x, i) => t + (small[i] ? 0 : x), 0);
    people.forEach((_, i) => { fraction[i] += potShare * (small[i] ? capped[i] : rest > 0 ? natural[i] + freed * (natural[i] / rest) : 0); });
    sideInfo.push({ pot, potShare, writers, small, emptyOther: options.sides === 'halves' && live.length === 1, workChange: moved.change });
  }

  // The band rule (norms A4 row h: "Equal split between members is common ..., or writers only"; Nigeria s.67 divides group performers' pay equally).
  const band = people.map((p, i) => !reserved[i] && sameName(p.role, BAND_ROLE));
  const bandSize = band.filter(Boolean).length, bandEqual = bandSize >= 2 && options.groupMembers === 'equal';
  if (bandEqual) {
    const pooled = fraction.reduce((t, x, i) => t + (band[i] ? x : 0), 0);
    people.forEach((_, i) => { if (band[i]) fraction[i] = pooled / bandSize; });
  }
  const anyWriter = fraction.some((x) => x > 0);
  const energy = con.map((c) => c.energy['words-and-melody'] + c.energy.music);
  const shared = shareOut(fraction, leftW, energy);
  const songwriting = people.map((_, i) => (reserved[i] ? keptW[i] : shared[i]));

  people.forEach((p, i) => {
    if (reserved[i]) return;
    const c = con[i], r = reasonsW[i];
    for (const side of SIDES) {
      const wrote = contribution.parts.filter((x) => x.category === side && x.writers.some((w) => sameName(w, p.artistName)));
      const heard = wrote.filter((x) => x.weight > 0), silent = wrote.filter((x) => x.weight === 0);
      const label = (x: Part): string => `"${x.trackName}"${contribution.mode === 'measured' ? `, heard for ${x.heardFor}` : ''}${sameName(x.taggedTo, p.artistName) ? '' : `, performed by ${x.taggedTo}`}${x.writers.length > 1 ? `, written with ${x.writers.filter((w) => !sameName(w, p.artistName)).join(' and ')}` : ''}`;
      if (heard.length > 0) r.push(`Wrote ${heard.length} ${heard.length === 1 ? 'part' : 'parts'} ${contribution.mode === 'measured' ? 'heard ' : ''}in the final bounce on the ${sideName(side)} side: ${heard.map(label).join('; ')}.`);
      for (const x of silent) r.push(`"${x.trackName}": ${x.heardFor}, so it counts for nothing.`);
      if (c.capped[side]) r.push(`Counted once for the whole song on the ${sideName(side)} side, however many tracks carry the part.`);
    }
    const performedOnly = c.parts.filter((x) => !x.writers.some((w) => sameName(w, p.artistName)));
    for (const x of performedOnly) {
      if (x.category === 'unclear') continue;
      r.push(x.writers.length > 0 ? `Performed "${x.trackName}", which ${x.writers.join(' and ')} wrote. Performing is not writing, so it earns no songwriting share.`
        : x.writersFrom === 'fee role' ? `Performed "${x.trackName}". ${plural(p.role)} are presumed to have performed, not written, their parts; set "Written by" if they wrote it.`
        : `Performed "${x.trackName}", written by someone not on this sheet. Performing is not writing, so it earns no songwriting share.`);
    }
    const unclear = c.parts.filter((x) => x.category === 'unclear');
    if (unclear.length > 0) r.push(`${unclear.length} ${unclear.length === 1 ? 'part' : 'parts'} in the final bounce could not be placed on either side: ${unclear.map((x) => `"${x.trackName}"`).join(', ')}.`);
    for (const credit of c.credits) r.push(`Writing credit: ${CREDIT_WHAT_LABEL[credit.what].toLowerCase()} (${CREDIT_SIZE_LABEL[credit.size].toLowerCase()}).`);
    for (const t of c.tasks) {
      const place = DID_PLACE[t.item];
      if (place !== 'words-and-melody' && place !== 'music') continue;
      r.push(`${capitalise(DID_VERB[t.item])} (${DID_SIZE_LABEL[t.size].toLowerCase()}), confirmed by ${t.confirmedBy.join(' and ')}${t.item === 'harmonies' ? '. Harmonies and ad-libs count as a small contribution' : ''}.`);
      if (c.taskExtra[place] <= 0) r.push(`That is already covered by what of theirs is heard or credited on the ${sideName(place)} side, so it adds nothing more there.`);
    }
    if (contribution.mode === 'roles' && (c.heard['words-and-melody'] > 0 || c.heard.music > 0)) r.push(`Counted on the ${c.heard['words-and-melody'] > 0 ? 'words-and-melody' : 'music'} side as ${p.role.trim()}.`);

    const wroteAnything = c.written['words-and-melody'] > 0 || c.written.music > 0;
    if (!wroteAnything) {
      if (bandEqual && band[i] && fraction[i] > 0) { /* explained by the group rule below */ }
      else if (inRoles(FEE_ROLES, p.role)) r.push(`Listed for credit. ${plural(p.role)} are normally paid a fee rather than a share of the songwriting.`);
      else if (contribution.mode === 'roles') r.push(`The role ${p.role.trim() || 'Other'} is on neither the words-and-melody side nor the music side, so no songwriting share is suggested. Add a writing credit if they wrote part of the song.`);
      else if (unclear.length > 0) r.push('No part placed on either side yet, so no songwriting share is suggested.');
      else r.push(`No writing by ${p.artistName} is heard in the final bounce and no writing credit is set, so no songwriting share is suggested.`);
    } else {
      for (const info of sideInfo) {
        if (totalIn(i, info.pot) <= 0) continue;
        const where = options.sides === 'one-pot' ? 'the songwriting' : info.emptyOther ? 'it' : `the ${sideName(info.pot[0])} half`;
        if (info.emptyOther) r.push(`Nobody on the sheet wrote on the ${info.pot[0] === 'music' ? 'words-and-melody' : 'music'} side, so all of the songwriting goes to the ${sideName(info.pot[0])} side.`);
        if (info.small[i]) r.push(`A small contribution${options.sides === 'one-pot' ? '' : ` on the ${sideName(info.pot[0])} side`}, so no more than ${SMALL_PART_CAP * 100}% of ${options.sides === 'one-pot' ? 'the songwriting' : 'that side'} is suggested.`);
        else if (info.writers === 1) r.push(options.sides === 'one-pot' ? 'Has the songwriting, as the only writer.' : `Has ${where} alone.`);
        else r.push(`Shares ${where} with ${others(info.writers - 1, 'writer')}, ${options.within === 'heard' ? (contribution.mode === 'measured' ? "by how much of each person's writing is heard" : 'each writer counting the same') : 'equally'}.`);
        const w = workWords(c, info.pot), change = info.workChange[i] ?? 0, area = where === 'it' ? 'this side' : where;
        if (workLimit > 0 && info.writers > 1 && Math.abs(change) >= 0.0005) r.push(change > 0
          ? `Work put in${w ? `: ${w}` : ''}. That is more than the other writers sharing ${area} put in on average, so their part of it is ${pct(change)} more than by what is heard and credited alone (the limit is ${options.work}%).`
          : `The other writers sharing ${area} put in more work on average${w ? ` (theirs: ${w})` : ''}, so their part of it is ${pct(-change)} less than by what is heard and credited alone (the limit is ${options.work}%).`);
      }
    }
    if (bandEqual && band[i]) r.push(fraction[i] > 0 ? `Group members pool what they wrote and share it equally: one of ${bandSize} members.` : 'Group members share their songwriting equally, but no group member has writing recorded on this song.');
  });
  if (!anyWriter) notes.push(contribution.mode === 'roles' ? 'Nobody on the sheet has a writing role or a writing credit, so no songwriting shares are suggested. Add writing credits or type them in.'
    : 'Nobody on the sheet wrote a part that is heard in the final bounce, and no writing credit is set, so no songwriting shares are suggested. Add writing credits or type them in.');

  // ----- recording: owner and main artists, producers, featured artists; everyone else by fee -----
  const main = people.map((p, i) => !reserved[i] && (p.isOwner || inRoles(MAIN_ARTIST_ROLES, p.role)));
  // Confirmed vocal production puts someone in the producer portion at half a part, like the role Vocal Producer.
  const producerWeight = people.map((p, i) => PRODUCER_ROLE_WEIGHT.find((g) => inRoles(g.roles, p.role))?.weight ?? (con[i].vocalProduction ? VOCAL_PRODUCTION_WEIGHT : 0));
  const producer = people.map((_, i) => !reserved[i] && !main[i] && producerWeight[i] > 0);
  const featured = people.map((p, i) => !reserved[i] && !main[i] && sameName(p.role, FEATURED_ROLE));
  const anyMain = main.some(Boolean);
  const recFraction = people.map(() => 0);     // percent of what is left of the recording
  const points: (number | null)[] = people.map(() => null);

  // The producer portion: shared by role (half a part for Additional and Vocal Producers); between the
  // producers whose music is heard, their parts are shared by how much of each one's music is heard.
  const units = people.map((_, i) => (producer[i] ? producerWeight[i] : 0));
  const heardMusic = people.map((_, i) => (producer[i] ? producerWeight[i] * con[i].performed.music : 0));
  const heardUnits = units.reduce((t, u, i) => t + (heardMusic[i] > 0 ? u : 0), 0), heardSum = heardMusic.reduce((t, x) => t + x, 0);
  const byHeard = units.map((u, i) => (heardMusic[i] > 0 ? heardUnits * (heardMusic[i] / heardSum) : u));
  // The producers' own agreement replaces the heard split between them, once every producer named has agreed
  // and they are exactly the producers here.
  const agreed = agreement?.status === 'agreed' ? agreement : null;
  const agreedShare = (i: number): number => agreed?.shares.find((x) => sameName(x.name, people[i].artistName))?.share ?? 0;
  // Producer work: their music parts' passages and reworked versions, covered music items, and vocal production by someone already in the portion by role.
  const vocalByRole = (i: number): number => (con[i].vocalProduction && PRODUCER_ROLE_WEIGHT.some((g) => inRoles(g.roles, people[i].role)) ? TASK_UNITS : 0);
  const producerWork = options.producer === 'share' && !agreed ? moveByWork(byHeard, people.map((_, i) => (producer[i] ? con[i].work.producer + vocalByRole(i) : 0)), workLimit) : { shares: byHeard, change: byHeard.map(() => 0) };
  const producerUnits = agreed ? people.map((_, i) => (producer[i] ? agreedShare(i) : 0)) : producerWork.shares;
  const unitSum = producerUnits.reduce((t, u) => t + u, 0), producers = producer.filter(Boolean).length, heardProducers = heardMusic.filter((x) => x > 0).length;
  const featuredCount = featured.filter(Boolean).length;
  if (anyMain) {
    people.forEach((p, i) => {
      if (producer[i]) {
        if (options.producer === 'share') recFraction[i] = unitSum > 0 ? (producerUnits[i] / unitSum) * withinRange(options.producerShare, PRODUCER_SHARE, p.band, options.useEngagement) : 0;
        else if (agreed) {
          // Points on a label deal, by the producers' agreement: the points they would have between them, shared as they agreed.
          const pool = people.reduce((t, q, j) => t + (producer[j] ? withinRange(options.producerPoints, PRODUCER_POINTS, q.band, options.useEngagement) * producerWeight[j] : 0), 0);
          points[i] = Math.round(pool * (agreedShare(i) / 100) * 10) / 10;
        } else points[i] = Math.round(withinRange(options.producerPoints, PRODUCER_POINTS, p.band, options.useEngagement) * producerWeight[i] * 10) / 10;
      }
      if (featured[i] && options.featured === 'share') recFraction[i] = withinRange(options.featuredShare, FEATURED_SHARE, p.band, options.useEngagement) / featuredCount;
    });
    const taken = recFraction.reduce((t, x) => t + x, 0);
    const weight = people.map((p, i) => (main[i] ? (options.useEngagement ? (p.band ? MAIN_ARTIST_WEIGHT[p.band] : MAIN_ARTIST_UNMEASURED_WEIGHT) : 1) : 0));
    const weightSum = weight.reduce((t, x) => t + x, 0);
    people.forEach((_, i) => { if (main[i]) recFraction[i] = (100 - taken) * (weight[i] / weightSum); });
  }
  const sharedR = shareOut(recFraction, leftR, con.map((c) => c.energy['words-and-melody'] + c.energy.music));
  const recording = people.map((_, i) => (reserved[i] ? keptR[i] : sharedR[i]));
  const mains = main.filter(Boolean).length;
  const mainWeights = new Set(people.filter((_, i) => main[i]).map((p) => (p.band ? MAIN_ARTIST_WEIGHT[p.band] : MAIN_ARTIST_UNMEASURED_WEIGHT)));
  const leaning = options.useEngagement && mains > 1 && mainWeights.size > 1;
  const afterKept = leftR < 100 ? ' Here it is taken from what is left after the shares already set.' : '';

  people.forEach((p, i) => {
    if (reserved[i]) return;
    const r = reasonsR[i];
    for (const t of con[i].tasks.filter((x) => x.item === 'comping')) r.push(`${capitalise(DID_VERB[t.item])}, confirmed by ${t.confirmedBy.join(' and ')}. Credited; engineering work like this is usually paid a fee.`);
    if (main[i] && con[i].vocalProduction) r.push('Did vocal production, confirmed; as a main artist they hold the recording already, so no separate producer portion is added.');
    if (!anyMain) { r.push('No recording share is suggested, because nobody on the sheet is the song\'s owner or a main artist.'); return; }
    if (main[i]) {
      r.push(p.isOwner ? `Owner of the recording, as the song's owner here: the recording belongs to whoever arranged and paid for it${inRoles(MAIN_ARTIST_ROLES, p.role) ? '' : `, whatever their role (${p.role.trim() || 'Other'})`}.` : `Main artist on the recording as ${p.role.trim()}.`);
      if (producerWeight[i] > 0) r.push(`Also ${p.role.trim()}, but counted as a main artist, so no separate producer portion is suggested.`);
      const rest = `the rest of the recording, after ${leftR < 100 ? 'the shares already set and ' : ''}any producer portion or featured artist's share`;
      if (mains === 1) r.push(`Takes ${rest}.`);
      else if (!leaning) r.push(`Shares ${rest}, equally with ${others(mains - 1, 'main artist')}.`);
      else {
        const mine = p.band ? MAIN_ARTIST_WEIGHT[p.band] : MAIN_ARTIST_UNMEASURED_WEIGHT, top = Math.max(...mainWeights);
        r.push(`Shares ${rest}, with ${others(mains - 1, 'main artist')}.`);
        r.push(mine === top ? 'The split between main artists leans a little towards the larger and more active audience, which is on this side.'
          : p.band === null ? 'Audience not yet measured, so the usual starting point is used; the split between main artists leans a little towards the larger and more active audience.'
          : 'The split between main artists leans a little towards the larger and more active audience. Switch the audience adjustment off to share it equally.');
      }
      return;
    }
    if (producer[i]) {
      const half = producerWeight[i] < 1 ? ` ${plural(p.role)} count at half a producer's part.` : '';
      if (options.producer === 'points') {
        r.push(`Suggested ${points[i]} ${points[i] === 1 ? 'point' : 'points'} on a label deal, the usual range being ${PRODUCER_POINTS.min} to ${PRODUCER_POINTS.max} for a producer. ${POINT_SENTENCE} Note it in Deal / notes.${half}`);
        r.push(engagementSentence('a producer', p.band, options.useEngagement));
        return;
      }
      r.push(`Producer portion: a share of the recording's income, the usual range being ${PRODUCER_SHARE.min}% to ${PRODUCER_SHARE.max}% for the producers together.${afterKept}${half}`);
      if (con[i].vocalProduction && PRODUCER_ROLE_WEIGHT.every((g) => !inRoles(g.roles, p.role))) r.push(`In the producer portion at half a part for vocal production, confirmed by ${con[i].tasks.filter((t) => t.item === 'vocal-production').flatMap((t) => t.confirmedBy).join(' and ')}.`);
      r.push(engagementSentence('a producer', p.band, options.useEngagement));
      if (agreed) r.push(`The producers agreed how they share the producer portion: ${agreedShare(i)}% of it is ${p.artistName}'s (agreed by ${agreed.agreed.join(', ')}).`);
      else if (producers > 1) {
        r.push(heardMusic[i] > 0 && heardProducers > 1 ? `Shares the producer portion with ${others(producers - 1, 'producer')}, by how much of each one's music is heard in the final bounce.`
          : `Shares the producer portion with ${others(producers - 1, 'producer')}${heardProducers > 1 ? '; no music part of theirs is tagged in the final bounce, so their part goes by role' : heardProducers === 0 ? ', equally by role' : ', by role'}.`);
        const change = producerWork.change[i] ?? 0, w = producerWorkWords(con[i]);
        if (workLimit > 0 && Math.abs(change) >= 0.0005) r.push(change > 0
          ? `Work put in${w ? `: ${w}` : ''}. That is more than the other producers put in on average, so their part of the producer portion is ${pct(change)} more (the limit is ${options.work}%).`
          : `The other producers put in more work on average${w ? ` (theirs: ${w})` : ''}, so their part of the producer portion is ${pct(-change)} less (the limit is ${options.work}%).`);
      }
      return;
    }
    if (featured[i]) {
      if (options.featured === 'fee') { r.push(FEATURED_FEE_SENTENCE); return; }
      r.push(`A share of the recording as featured artist, taken from the main artists' part${featuredCount > 1 ? ` and divided between the ${featuredCount} featured artists` : ''}, the usual range being ${FEATURED_SHARE.min}% to ${FEATURED_SHARE.max}%.`);
      r.push(engagementSentence('a featured artist', p.band, options.useEngagement));
      r.push(FEATURED_NOTE);
      return;
    }
    if (inRoles(WRITER_ONLY_ROLES, p.role)) r.push(`${plural(p.role)} are paid through the songwriting share, not the recording, unless they also perform on it.`);
    else if (inRoles(FEE_ROLES, p.role)) r.push(`${plural(p.role)} are usually paid a fee. Note the fee in Deal / notes.`);
    else r.push(`No recording share is suggested for the role ${p.role.trim() || 'Other'}. If a fee or a share was agreed, note it in Deal / notes or type it in.`);
  });

  if (!anyMain) notes.push('Nobody on the sheet is the song\'s owner or a main artist, so no recording shares are suggested. Add the owner to the sheet, or type them in.');
  else notes.push("The recording is suggested as belonging to the song's owner here, as the person who arranged it. A producer's or featured artist's Recording % is a share of what the recording earns; if ownership is to stay with the owner alone, say so in Deal / notes.");
  if (anyMain && options.producer === 'points' && producers > 0) notes.push(`${POINT_SENTENCE} Points are noted beside each producer and are not part of the Recording % column.`);
  if (anyMain && options.featured === 'share' && featuredCount > 0) notes.push(FEATURED_NOTE);
  notes.push(options.useEngagement ? "Each person's audience can move recording-side terms within their usual range. It never changes songwriting."
    : 'The audience adjustment is switched off, so the recording side uses the usual starting points. Songwriting is never adjusted.');
  notes.push('Session time, playback time and the number of takes are not counted.');
  notes.push(workNote(options.work));
  const waiting = contribution.did.filter((d) => d.status === 'waiting');
  if (waiting.length > 0) notes.push(`${waiting.length} ${waiting.length === 1 ? 'item' : 'items'} under "What each person did" ${waiting.length === 1 ? 'is' : 'are'} waiting for someone else on the song to confirm ${waiting.length === 1 ? 'it' : 'them'}, so ${waiting.length === 1 ? 'it counts' : 'they count'} for nothing yet.`);
  if (agreement && agreement.status === 'waiting') notes.push(`The producers' split is waiting for ${agreement.waiting.join(', ')} to agree, so the producer portion is shared by what is heard until then.`);
  if (agreement && agreement.status === 'out of date') notes.push("The producers on the sheet are no longer the ones the producers' split names, so it is not used. Propose it again.");
  notes.push('This is a suggestion. Nothing changes until you use it and save, and everyone still approves the split.');

  return {
    rows: people.map((p, i) => ({ artistName: p.artistName, songwriting: songwriting[i], recording: recording[i], points: points[i], kept: reserved[i], reasons: [...reasonsW[i], ...reasonsR[i]] })),
    notes,
    inputs: { options, mode: contribution.mode, finalBounce: contribution.finalBounce, people: people.map((p) => p.artistName), parts: contribution.parts, credits: contribution.choices.credits,
      unmatched: contribution.unmatched, confirmation, notCounted: contribution.notCounted, did: contribution.did, agreement },
  };
}

/** What a save that started from a suggestion sends along, so the history can say so. */
export interface FromSuggestion { options: SuggestOptions; rows: { artistName: string; songwriting: number; recording: number }[] }

/** The history line for a save that started from a suggestion: the options in words, what was saved, and whose numbers were changed. */
export function suggestionEventText(actor: string, from: FromSuggestion, saved: { artistName: string; writerShare: number; masterShare: number }[]): string {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.005;
  const changed: string[] = [];
  for (const s of saved) {
    const was = from.rows.find((r) => sameName(r.artistName, s.artistName));
    if (!was || !near(was.songwriting, s.writerShare) || !near(was.recording, s.masterShare)) changed.push(s.artistName);
  }
  // Someone the suggestion gave a share to who is no longer on the sheet is a change as well.
  for (const r of from.rows) if ((r.songwriting > 0 || r.recording > 0) && !saved.some((s) => sameName(s.artistName, r.artistName))) changed.push(r.artistName);
  return `${actor} started from the suggested split (${optionsInWords(from.options)}) and saved: ${saved.map((s) => `${s.artistName} ${s.writerShare}/${s.masterShare}`).join(', ')}`
    + (changed.length > 0 ? ` with changes to: ${[...new Set(changed)].join(', ')}` : '');
}

/**
 * The names in the producer portion: everyone who is not the owner, a main artist or a row whose share
 * is agreed outside the formula, and who has a producer role or confirmed vocal production. The producers'
 * agreement (work.ts) must name exactly these.
 */
export function producerPoolOf(people: Pick<SuggestPerson, 'artistName' | 'role' | 'isOwner'>[], did: DidState[]): string[] {
  return people.filter((p) => !inRoles(RESERVED_ROLES, p.role) && !p.isOwner && !inRoles(MAIN_ARTIST_ROLES, p.role)
    && (PRODUCER_ROLE_WEIGHT.some((g) => inRoles(g.roles, p.role)) || did.some((d) => d.status === 'counted' && d.item === 'vocal-production' && sameName(d.who, p.artistName))))
    .map((p) => p.artistName);
}
