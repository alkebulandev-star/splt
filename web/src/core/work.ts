/**
 * Everyone's input (auto split version 3): what each person did that is not, or not only, heard on a
 * track of their own, the producers' own agreement on how they share the producer portion, and the
 * work put in as far as the plugin's tamper-evident log can prove it.
 *
 * - "What I did": a person says what they did on a song, or whoever manages the song says it for them.
 *   It counts only once SOMEONE ELSE vouches for it: whoever manages the song, or another person on the
 *   sheet. Nobody can confirm their own. Until then it is "waiting for confirmation" and counts for nothing.
 * - The producers' agreement: the producers (or whoever manages the song) propose how the producer
 *   portion is shared between them. It counts once every producer named in it has agreed, and only while
 *   the producers on the sheet are exactly the ones it names.
 * - Work put in: kept to what the plugin log can prove. See `workEvidenceOf`.
 *
 * Everything is kept in the song's hash-chained history (as PARTS lines are), so nothing can be changed
 * quietly afterwards: a claim, each confirmation, each withdrawal and each agreement is its own line.
 * Every function here is pure: same history, same answer.
 *
 * Research: research/norms/split-norms-2026-12-06.md ("norms").
 */
import type { Evidence } from './api.ts';
import { sameName, type Side } from './contribution.ts';

// ---------- what someone did ----------

export const DID_ITEMS = ['lyrics', 'hook', 'melody', 'beat', 'beat-idea', 'arrangement', 'harmonies', 'programming', 'vocal-production', 'comping'] as const;
export type DidItem = typeof DID_ITEMS[number];
export const DID_SIZES = ['main', 'shared', 'small'] as const;
export type DidSize = typeof DID_SIZES[number];

export const DID_LABEL: Record<DidItem, string> = {
  lyrics: 'Wrote lyrics', hook: 'Wrote the hook', melody: 'Wrote the melody or topline', beat: 'Made the beat or instrumental',
  'beat-idea': 'Beat idea used while the song was made (later replaced)', arrangement: 'Chords or arrangement', harmonies: 'Wrote harmonies or ad-libs',
  programming: 'Beat programming or sound design', 'vocal-production': 'Vocal production', comping: 'Comping or editing',
};
/** The same thing, read after a name: "Lil Vanta wrote the hook". */
export const DID_VERB: Record<DidItem, string> = {
  lyrics: 'wrote lyrics', hook: 'wrote the hook', melody: 'wrote the melody or topline', beat: 'made the beat or instrumental',
  'beat-idea': 'brought a beat idea that was used while the song was made', arrangement: 'did chords or arrangement', harmonies: 'wrote harmonies or ad-libs',
  programming: 'did beat programming or sound design', 'vocal-production': 'did vocal production', comping: 'did comping or editing',
};
export const DID_SIZE_LABEL: Record<DidSize, string> = { main: 'Main', shared: 'Shared', small: 'Small' };

/**
 * Where an item counts.
 * - Songwriting, words-and-melody side: lyrics, hook, melody or topline, harmonies or ad-libs they made up.
 * - Songwriting, music side: beat or instrumental, a beat idea used in development, chords or arrangement,
 *   beat programming or sound design. Norms A1.3 (MCSN: "lyricist and producer-composer 50/50"; a riff or
 *   small melodic change "typically 0-10%").
 * - Recording, the producer portion: vocal production, at half a producer's part (as PRODUCER_ROLE_WEIGHT
 *   counts a Vocal Producer).
 * - Credit only: comping or editing. Norms A4 rows j and k: engineering work is paid by fee.
 */
export const DID_PLACE: Record<DidItem, Side | 'producer' | 'credit'> = {
  lyrics: 'words-and-melody', hook: 'words-and-melody', melody: 'words-and-melody', harmonies: 'words-and-melody',
  beat: 'music', 'beat-idea': 'music', arrangement: 'music', programming: 'music',
  'vocal-production': 'producer', comping: 'credit',
};
/**
 * The most an item can count as, whatever size it is given.
 * - A beat idea that was later replaced, and chords or arrangement: at most "shared". What the final record
 *   carries outweighs what shaped it. No published standard: provisional (the owner's rule), in line with
 *   norms A1.3 (a riff or small melodic change "typically 0-10%" when small).
 * - Beat programming or sound design: at most "shared"; the beat itself is the "beat" item. Provisional.
 * - Harmonies or ad-libs: always "small", so the small-part rule (at most 10% of that side) applies.
 *   Norms A1.3, A2.5 (background vocalists are usually paid a fee). Provisional as to the exact cap.
 */
export const DID_MAX_SIZE: Record<DidItem, DidSize> = {
  lyrics: 'main', hook: 'main', melody: 'main', beat: 'main', 'beat-idea': 'shared', arrangement: 'shared', harmonies: 'small',
  programming: 'shared', 'vocal-production': 'main', comping: 'main',
};
const SIZE_ORDER: Record<DidSize, number> = { small: 0, shared: 1, main: 2 };
export const capSize = (item: DidItem, size: DidSize): DidSize => (SIZE_ORDER[size] > SIZE_ORDER[DID_MAX_SIZE[item]] ? DID_MAX_SIZE[item] : size);

/** The most claims one song keeps. */
export const MAX_DID = 100;

export const DID_EVENT = 'DID', DID_OK_EVENT = 'DID_OK', DID_OFF_EVENT = 'DID_OFF';
export const PRODUCERS_EVENT = 'PRODUCERS', PRODUCERS_OK_EVENT = 'PRODUCERS_OK';
/** Where the machine-readable part of these history lines starts (the same marker as PARTS lines). */
export const DATA = ' [data: ';
/** History lines that end in data, which people read without it. */
export const DATA_EVENTS = [DID_EVENT, DID_OK_EVENT, DID_OFF_EVENT, PRODUCERS_EVENT, PRODUCERS_OK_EVENT] as const;

export interface DidClaim { id: string; who: string; item: DidItem; size: DidSize; by: string; time: number }
export interface DidState extends DidClaim {
  /** People other than `who` who vouched for it: whoever claimed it for them, and everyone who confirmed it. */
  confirmedBy: string[];
  /** 'counted' once someone other than `who` vouched for it; 'waiting' until then. */
  status: 'counted' | 'waiting';
}

const data = (text: string): Record<string, unknown> | null => {
  const cut = text.lastIndexOf(DATA);
  if (cut < 0 || !text.endsWith(']')) return null;
  try { const v = JSON.parse(text.slice(cut + DATA.length, -1)); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
};
const str = (v: unknown, max = 80): string | null => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null);

/** The history line for a claim. `by` is who says it; `who` is who did it. */
export function didText(c: Omit<DidClaim, 'time'>): string {
  const words = sameName(c.by, c.who) ? `${c.who} says they ${DID_VERB[c.item]} (${DID_SIZE_LABEL[c.size].toLowerCase()})` : `${c.by} says ${c.who} ${DID_VERB[c.item]} (${DID_SIZE_LABEL[c.size].toLowerCase()})`;
  return `${words}${DATA}${JSON.stringify({ id: c.id, who: c.who, item: c.item, size: c.size, by: c.by })}]`;
}
export const didOkText = (id: string, by: string, claim: Pick<DidClaim, 'who' | 'item'>): string =>
  `${by} confirmed that ${claim.who} ${DID_VERB[claim.item]}${DATA}${JSON.stringify({ id, by })}]`;
export const didOffText = (id: string, by: string, claim: Pick<DidClaim, 'who' | 'item'>): string =>
  `${by} withdrew "${claim.who} ${DID_VERB[claim.item]}"${DATA}${JSON.stringify({ id, by })}]`;

/**
 * Every claim in the history, withdrawn ones left out, with who vouched for it. `onSheet` is the names on
 * the sheet now: a claim about someone no longer on it is left out, and only confirmations by people on the
 * sheet, or by `managers` (the names of whoever manages the song), count.
 */
export function didFromEvents(events: { type: string; text: string; time: number }[], onSheet: string[], managers: string[] = []): DidState[] {
  const claims = new Map<string, DidClaim>(), oks = new Map<string, string[]>();
  for (const e of events) {
    if (e.type !== DID_EVENT && e.type !== DID_OK_EVENT && e.type !== DID_OFF_EVENT) continue;
    const d = data(e.text);
    const id = str(d?.id, 40), by = str(d?.by);
    if (!id || !by) continue;
    if (e.type === DID_EVENT) {
      const who = str(d?.who), item = d?.item as DidItem, size = d?.size as DidSize;
      if (!who || !DID_ITEMS.includes(item) || !DID_SIZES.includes(size) || claims.has(id)) continue;
      claims.set(id, { id, who, item, size: capSize(item, size), by, time: e.time });
    } else if (e.type === DID_OK_EVENT) {
      if (claims.has(id)) oks.set(id, [...(oks.get(id) ?? []), by]);
    } else claims.delete(id);
  }
  const allowed = (name: string): boolean => onSheet.some((n) => sameName(n, name)) || managers.some((n) => sameName(n, name));
  const out: DidState[] = [];
  for (const c of claims.values()) {
    if (!onSheet.some((n) => sameName(n, c.who))) continue;
    const vouchers: string[] = [];
    for (const v of [c.by, ...(oks.get(c.id) ?? [])]) if (!sameName(v, c.who) && allowed(v) && !vouchers.some((x) => sameName(x, v))) vouchers.push(v);
    out.push({ ...c, confirmedBy: vouchers, status: vouchers.length > 0 ? 'counted' : 'waiting' });
  }
  return out;
}

// ---------- the producers' agreement ----------

export interface ProducerShare { name: string; share: number }
export interface Agreement {
  id: string; by: string; time: number;
  shares: ProducerShare[];
  agreed: string[];
  waiting: string[];
  /** 'agreed': every producer named has agreed and they are the producers on the sheet now, so it is used.
      'waiting': not everyone has agreed yet. 'out of date': the producers on the sheet are no longer the ones it names. */
  status: 'agreed' | 'waiting' | 'out of date';
}
export const MAX_PRODUCERS = 10;

/** Shares as they arrive: one to MAX_PRODUCERS names, each share 0 to 100 with at most two decimals, adding up to exactly 100. A string says what is wrong. */
export function readShares(raw: unknown): ProducerShare[] | string {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_PRODUCERS) return `Give between 2 and ${MAX_PRODUCERS} producers`;
  const out: ProducerShare[] = [];
  for (const x of raw) {
    const name = str((x as { name?: unknown })?.name), share = (x as { share?: unknown })?.share;
    if (!name || typeof share !== 'number' || !Number.isFinite(share) || share < 0 || share > 100) return 'Each producer needs a name and a share from 0 to 100';
    if (out.some((o) => sameName(o.name, name))) return `${name} is named twice`;
    out.push({ name, share: Math.round(share * 100) / 100 });
  }
  const sum = Math.round(out.reduce((t, s) => t + s.share, 0) * 100) / 100;
  return sum === 100 ? out : `The producers' shares add up to ${sum}%. They must come to 100%.`;
}
export function producersText(id: string, by: string, shares: ProducerShare[]): string {
  return `${by} proposed how the producers share the producer portion: ${shares.map((s) => `${s.name} ${s.share}%`).join(', ')}${DATA}${JSON.stringify({ id, by, shares })}]`;
}
export const producersOkText = (id: string, by: string): string => `${by} agreed to the producers' split${DATA}${JSON.stringify({ id, by })}]`;

/** The latest proposal and who has agreed to it, against `producers`, the names in the producer portion now. Null when there is none. */
export function agreementFromEvents(events: { type: string; text: string; time: number }[], producers: string[]): Agreement | null {
  let latest: { id: string; by: string; time: number; shares: ProducerShare[] } | null = null;
  const oks: { id: string; by: string }[] = [];
  for (const e of events) {
    if (e.type !== PRODUCERS_EVENT && e.type !== PRODUCERS_OK_EVENT) continue;
    const d = data(e.text);
    const id = str(d?.id, 40), by = str(d?.by);
    if (!id || !by) continue;
    if (e.type === PRODUCERS_EVENT) {
      const shares = readShares(d?.shares);
      if (typeof shares !== 'string') latest = { id, by, time: e.time, shares };
    } else oks.push({ id, by });
  }
  if (!latest) return null;
  const named = latest.shares.map((s) => s.name);
  const agreed = named.filter((n) => sameName(n, latest!.by) || oks.some((o) => o.id === latest!.id && sameName(o.by, n)));
  const waiting = named.filter((n) => !agreed.some((a) => sameName(a, n)));
  const same = producers.length === named.length && producers.every((p) => named.some((n) => sameName(n, p)));
  return { ...latest, agreed, waiting, status: !same ? 'out of date' : waiting.length === 0 ? 'agreed' : 'waiting' };
}

// ---------- work put in, as far as the plugin's log proves it ----------

/**
 * What can be proven from the plugin's log, and what cannot:
 * - PROVEN: which takes were recorded on which tagged track, where in the song (song position and
 *   length), and the fingerprint of each tagged track's audio in every bounce. All of it is in the
 *   hash-chained log, so it cannot be changed afterwards without the chain showing it.
 * - NOT PROVEN: which take a comp finally used. The log does not say which take is in the final bounce.
 *   So takes are not counted one by one: each stretch of the song that was recorded on a part counts once,
 *   however many times it was retaken (RECORDED PASSAGES). Recording the same hook twenty times is still
 *   one passage, so take spam moves nothing.
 * - REWORKED VERSIONS: how many earlier versions of a part's audio there were before the version in the
 *   final bounce (different fingerprints in earlier bounces of the same project). The final version is
 *   not counted; going back to an earlier version does not count twice.
 * - Only parts HEARD in the final bounce count, and only for whoever wrote them (songwriting) or, for the
 *   producer portion, whoever it is tagged to. Discarded tracks, silent parts, time with the project open,
 *   playback time and the number of takes are never counted.
 *
 * The limits below keep one part from counting without end. No published standard: provisional (the
 * owner's rule).
 */
export const MIN_PASSAGE_SECS = 2;
/** Takes closer than this are one passage. */
export const PASSAGE_GAP_SECS = 1;
export const MAX_PASSAGES_PER_PART = 8;
export const MAX_REVISIONS_PER_PART = 3;
/**
 * A confirmed item counts as this many units of work, against a passage or a reworked version at 1, but
 * only when it adds no weight of its own (what is heard or credited already covers it). When it does add
 * weight, that weight is its reward, so nothing counts twice. Provisional.
 */
export const TASK_UNITS = 2;

export interface PartWork { trackName: string; taggedTo: string; passages: number; revisions: number }

type Bounce = Evidence['bounces'][number];

/** The recorded passages and reworked versions of one tagged part, up to and including the final bounce. */
export function partWork(evidence: Evidence | null, final: Pick<Bounce, 'num' | 'time' | 'source'> | null, trackName: string, taggedTo: string): PartWork {
  const none = { trackName, taggedTo, passages: 0, revisions: 0 };
  if (!evidence || !final) return none;
  const sameSource = (s: string | undefined): boolean => (s ?? '') === (final.source ?? '');
  // Recorded passages: the stretches of the song covered by takes on this track, overlapping takes merged.
  const spans = (evidence.takes ?? [])
    .filter((t) => t.track === trackName && sameName(t.person, taggedTo) && sameSource(t.source) && t.time <= final.time + 1 && t.durationSecs > 0 && Number.isFinite(t.songPos))
    .map((t) => [t.songPos, t.songPos + t.durationSecs] as [number, number]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s[0] <= last[1] + PASSAGE_GAP_SECS) last[1] = Math.max(last[1], s[1]); else merged.push([s[0], s[1]]);
  }
  const passages = Math.min(MAX_PASSAGES_PER_PART, merged.filter(([a, b]) => b - a >= MIN_PASSAGE_SECS).length);
  // Reworked versions: distinct earlier fingerprints of this part in bounces of the same project, before the final one.
  const ordered = (evidence.bounces ?? []).filter((b) => sameSource(b.source) && (b.time < final.time || (b.time === final.time && b.num <= final.num)))
    .sort((a, b) => a.time - b.time || a.num - b.num);
  const fpOf = (b: Bounce): string => b.stems.find((s) => s.trackName === trackName && sameName(s.person, taggedTo))?.fpId ?? '';
  const finalB = ordered.find((b) => b.num === final.num && b.time === final.time);
  const finalFp = finalB ? fpOf(finalB) : '';
  const earlier = new Set<string>();
  for (const b of ordered) { if (b === finalB) continue; const fp = fpOf(b); if (fp && fp !== finalFp) earlier.add(fp); }
  return { trackName, taggedTo, passages, revisions: finalFp ? Math.min(MAX_REVISIONS_PER_PART, earlier.size) : 0 };
}

// ---------- how work moves a share ----------

export const WORK_OPTIONS = [0, 10, 20] as const;
export type WorkOption = typeof WORK_OPTIONS[number];
/**
 * How strongly work moves a share before the limit: someone with twice the average work of the others on
 * that side would gain half of their share again, were it not for the limit (the option, 10% or 20%).
 * No published standard: provisional (the owner's rule). The limit is the option the person chooses.
 */
export const WORK_SENSITIVITY = 0.5;

/**
 * Moves shares by work, keeping their total exactly as it was and each share within ±limit of itself.
 * `shares` are the shares by what is heard and credited; `work` the units of work of each, or 0 when the
 * plugin's log proves nothing either way (a part recorded elsewhere and brought in, a writer who was not in
 * the session): those people are left exactly where they are, and nobody gains or loses against them.
 * Among the others the change is centred on their share-weighted average work, so it only moves shares
 * between them and never creates any. Fewer than two people with proven work, or the same work: nothing moves.
 */
export function moveByWork(shares: number[], work: number[], limit: number): { shares: number[]; change: number[] } {
  const zero = shares.map(() => 0);
  if (!(limit > 0)) return { shares: [...shares], change: zero };
  const known = shares.map((x, i) => x > 0 && (work[i] ?? 0) > 0);
  if (known.filter(Boolean).length < 2) return { shares: [...shares], change: zero };
  const weight = shares.reduce((t, x, i) => t + (known[i] ? x : 0), 0);
  const mean = shares.reduce((t, x, i) => t + (known[i] ? x * work[i] : 0), 0) / weight;
  const d = shares.map((_, i) => (known[i] ? work[i] / mean - 1 : 0));
  const most = Math.max(...d.map(Math.abs));
  if (!(most > 1e-12)) return { shares: [...shares], change: zero };
  const c = Math.min(WORK_SENSITIVITY, limit / most);
  const change = d.map((x) => x * c);
  return { shares: shares.map((x, i) => x * (1 + change[i])), change };
}
