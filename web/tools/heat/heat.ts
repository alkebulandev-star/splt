/**
 * Pure parts of the heat tool: identity matching, period maths, the derived "heat" block and the
 * plain-words summary. Nothing here touches the network or the disk, so all of it is unit tested.
 *
 * The tool measures how much is happening around an artist RIGHT NOW. It deliberately does not produce
 * one number: momentum, current activity and audience are kept apart and each is explained.
 */

export type Confidence = 'high' | 'medium' | 'low' | 'none';

export interface Signal {
  value: number | null;
  /** The day the figure describes (YYYY-MM-DD), or null. */
  asOf: string | null;
  /** The URL called, without any key; null when nothing was called. */
  source: string | null;
  note: string;
}

export interface Identity {
  id: string | null;
  name: string | null;
  confidence: Confidence;
  /** How the match was made, in plain words. */
  matchedBy: string;
  /** True when a person should check this match before trusting the figures built on it. */
  flagged: boolean;
  /** Other things that carried the same name, when there were any. */
  alternatives?: { id: string; name: string; why: string }[];
  crossChecks?: string[];
}

export interface Candidate { id: string; name: string; titles?: string[]; detail?: string }

export const signal = (value: number | null, asOf: string | null, source: string | null, note = ''): Signal => ({ value, asOf, source, note });
export const noIdentity = (why: string): Identity => ({ id: null, name: null, confidence: 'none', matchedBy: why, flagged: true });

/* ---------- names and titles ---------- */

export function normName(s: string): string {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\$/g, 's').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** "Escaladizzy (feat. WAVE$TAR) - Single" -> "Escaladizzy". */
export function cleanTitle(title: string): string {
  return title.replace(/\s+-\s+(Single|EP)\s*$/i, '').replace(/\s*[([][^)\]]*[)\]]/g, '').trim();
}

/** Catalogue titles that are also written in a text (the artist's Wikipedia article). Short or self-titled ones do not count. */
export function titlesNamedIn(titles: string[], text: string, artistName: string): string[] {
  const hay = ` ${normName(text)} `;
  const self = normName(artistName);
  const found = new Map<string, string>();
  for (const t of titles) {
    const clean = cleanTitle(t);
    const n = normName(clean);
    if (n.length < 5 || n === self || found.has(n)) continue;
    if (hay.includes(` ${n} `)) found.set(n, clean);
  }
  return [...found.values()];
}

/**
 * Chooses among search results that carry the artist's name. A result is only accepted on its name alone
 * when nothing else is on offer, and then it is flagged. Evidence is catalogue titles that the artist's
 * own Wikipedia article also names.
 */
export function pickByEvidence(name: string, candidates: Candidate[], articleText: string | null, what = 'artist'): Identity {
  const want = normName(name);
  const exact = candidates.filter((c) => normName(c.name) === want);
  if (exact.length === 0) {
    return { ...noIdentity(candidates.length ? `no ${what} with exactly this name among ${candidates.length} search result(s); none used` : 'search returned nothing'),
      alternatives: candidates.slice(0, 5).map((c) => ({ id: c.id, name: c.name, why: 'name is not an exact match' })) };
  }
  const scored = exact.map((c, order) => ({ c, order, hits: articleText && c.titles ? titlesNamedIn(c.titles, articleText, name) : [] }))
    .sort((a, b) => b.hits.length - a.hits.length || a.order - b.order);
  const [best, second] = scored;
  const others = scored.slice(1).map((s) => ({ id: s.c.id, name: s.c.name, why: `${s.hits.length} catalogue title(s) named in the Wikipedia article${s.c.detail ? `; ${s.c.detail}` : ''}` }));
  const shared = exact.length > 1 ? ` ${exact.length} ${what}s share this name.` : '';
  if (best.hits.length > 0 && (!second || best.hits.length > second.hits.length)) {
    return { id: best.c.id, name: best.c.name, confidence: 'medium', flagged: false,
      matchedBy: `exact name, and ${best.hits.length} of its catalogue titles are named in the artist's Wikipedia article (e.g. "${best.hits[0]}").${shared}`, alternatives: others };
  }
  if (exact.length === 1) {
    return { id: best.c.id, name: best.c.name, confidence: 'low', flagged: true,
      matchedBy: `name only: one ${what} has exactly this name, but nothing else confirmed it is the same person`, alternatives: others };
  }
  return { id: best.c.id, name: best.c.name, confidence: 'low', flagged: true,
    matchedBy: `ambiguous: ${exact.length} ${what}s have exactly this name and nothing told them apart; the first search result was used and must be checked`, alternatives: others };
}

const MUSIC_WORDS = /\b(singer|rapper|musician|songwriter|vocalist|record producer|disc jockey|DJ|band|duo|musical (group|artist)|recording artist|music (group|artist))\b/i;

/** Chooses a Wikipedia article for a name. A page with the right title about something else is refused. */
export function pickWikipediaPage(name: string, pages: { title: string; description: string | null }[]): Identity {
  const want = normName(name);
  const sameTitle = pages.filter((p) => normName(p.title.replace(/\s*\([^)]*\)\s*$/, '')) === want);
  const musical = sameTitle.filter((p) => MUSIC_WORDS.test(p.description ?? '') || /\((musician|singer|rapper|band|group)\)$/i.test(p.title));
  const elsewhere = sameTitle.filter((p) => !musical.includes(p)).map((p) => ({ id: p.title, name: p.title, why: `about something else: ${p.description ?? 'no description'}` }));
  if (musical.length === 1) {
    return { id: musical[0].title, name: musical[0].title, confidence: 'medium', flagged: false,
      matchedBy: `article title matches the name and its description is "${musical[0].description ?? ''}"`, alternatives: elsewhere };
  }
  if (musical.length > 1) {
    return { id: musical[0].title, name: musical[0].title, confidence: 'low', flagged: true,
      matchedBy: `ambiguous: ${musical.length} music articles carry this name; the first was used and must be checked`,
      alternatives: [...musical.slice(1).map((p) => ({ id: p.title, name: p.title, why: p.description ?? '' })), ...elsewhere] };
  }
  return { ...noIdentity(sameTitle.length ? 'an article with this title exists but it is not about a music act; none used' : 'no article with this title'), alternatives: elsewhere };
}

/* ---------- dates and periods ---------- */

export const ymd = (d: Date | number): string => new Date(d).toISOString().slice(0, 10);
export const addDays = (day: string, n: number): string => ymd(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000);
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);

export interface DayValue { date: string; value: number }

/** Sum of the `days` days ending on `end` (inclusive). Null when the series has nothing at all in that window. */
export function sumWindow(series: DayValue[], end: string, days: number): number | null {
  const start = addDays(end, -(days - 1));
  let total = 0; let seen = false;
  for (const p of series) if (p.date >= start && p.date <= end) { total += p.value; seen = true; }
  return seen ? total : null;
}

export interface Ratio {
  /** Recent period divided by the previous one, 2 decimals. Null when it cannot be worked out honestly. */
  ratio: number | null;
  recent: number | null;
  previous: number | null;
  explain: string;
}

/** Recent over previous. Never divides by zero and never invents a figure for a missing period. */
export function ratioOf(recent: number | null | undefined, previous: number | null | undefined, what: string): Ratio {
  const r = recent ?? null; const p = previous ?? null;
  if (r === null) return { ratio: null, recent: r, previous: p, explain: `No ${what} figure for the recent period.` };
  if (p === null) return { ratio: null, recent: r, previous: p, explain: `No ${what} figure for the previous period, so no comparison is made.` };
  if (p === 0 && r === 0) return { ratio: null, recent: r, previous: p, explain: `No ${what} in either period.` };
  if (p === 0) return { ratio: null, recent: r, previous: p, explain: `There was no ${what} in the previous period and some in the recent one: new activity, with no ratio to give.` };
  const ratio = Math.round((r / p) * 100) / 100;
  return { ratio, recent: r, previous: p, explain: `${what}: the recent period is ${ratio} times the previous one.` };
}

/* ---------- charts and catalogue ---------- */

export interface ChartEntry { position: number; title: string; artistName: string; match: 'artist id' | 'credited by name'; /** Release date Apple gives for the song or album. */ releaseDate: string | null }
export interface ChartResult { country: string; feed: 'songs' | 'albums'; entries: number; bestPosition: number | null; /** Entries released in the last 180 days: what is being played because it is new. */ recentEntries: number; bestRecentPosition: number | null; items: ChartEntry[]; asOf: string | null; source: string; note: string }

export const COUNTRY_NAMES: Record<string, string> = { ng: 'Nigeria', gh: 'Ghana', gb: 'the UK', us: 'the US' };

/** Splits "Nova Kane & Lil Vanta" or "A, B feat. C" into the credited names. */
export function creditedNames(artistName: string, title = ''): string[] {
  const feat = [...title.matchAll(/[([](?:feat\.?|ft\.?|with)\s+([^)\]]+)[)\]]/gi)].map((m) => m[1]);
  return [artistName, ...feat].join(',').split(/\s*(?:,|&|\bx\b|\bfeat\.?|\bft\.?|\bwith\b|\band\b)\s*/i).map(normName).filter(Boolean);
}

export const RECENT_RELEASE_DAYS = 180;
/** Entries whose song or album came out in the last 180 days. */
export function recentOnly(items: ChartEntry[], today: string): ChartEntry[] {
  return items.filter((i) => i.releaseDate !== null && daysBetween(i.releaseDate, today) <= RECENT_RELEASE_DAYS);
}

/** Finds an artist in one chart feed: by their id as the lead artist, else by their name in the credits. */
export function chartEntriesFor(results: any[], name: string, appleId: string | null): ChartEntry[] {
  const want = normName(name);
  const out: ChartEntry[] = [];
  results.forEach((r, i) => {
    const byId = appleId !== null && String(r.artistId ?? '') === appleId;
    const byName = !byId && creditedNames(String(r.artistName ?? ''), String(r.name ?? '')).includes(want);
    if (byId || byName) out.push({ position: i + 1, title: String(r.name ?? ''), artistName: String(r.artistName ?? ''), match: byId ? 'artist id' : 'credited by name', releaseDate: /^\d{4}-\d{2}-\d{2}/.test(String(r.releaseDate ?? '')) ? String(r.releaseDate).slice(0, 10) : null });
  });
  return out;
}

export interface Catalogue {
  albums: number | null;
  eps: number | null;
  singles: number | null;
  firstReleaseDate: string | null;
  latestReleaseDate: string | null;
  latestReleaseTitle: string | null;
  upcoming: { title: string; date: string }[];
  /** Newest release on which the artist is joint or guest, not lead (Apple only). */
  latestJointReleaseDate: string | null;
  latestJointReleaseTitle: string | null;
  source: string | null;
  note: string;
}

export const emptyCatalogue = (note: string): Catalogue => ({ albums: null, eps: null, singles: null, firstReleaseDate: null, latestReleaseDate: null, latestReleaseTitle: null, upcoming: [], latestJointReleaseDate: null, latestJointReleaseTitle: null, source: null, note });

/** Counts an artist's own releases from an iTunes "lookup ... entity=album" answer. */
export function catalogueFromItunes(results: any[], appleId: string, today: string, source: string): Catalogue {
  const seen = new Map<string, { title: string; date: string; kind: 'album' | 'ep' | 'single' }>();
  let appearances = 0;
  let joint: { title: string; date: string } | null = null;
  for (const r of results) {
    if (r.wrapperType !== 'collection') continue;
    if (String(r.artistId) !== appleId) {
      appearances++;
      const d = String(r.releaseDate ?? '').slice(0, 10);
      if (d && d <= today && (!joint || d > joint.date)) joint = { title: `${r.collectionName} (${r.artistName})`, date: d };
      continue;
    }
    const title = String(r.collectionName ?? '');
    const kind = /\s-\sSingle$/i.test(title) ? 'single' : /\s-\sEP$/i.test(title) ? 'ep' : 'album';
    const key = `${kind}:${normName(cleanTitle(title))}`;
    const date = String(r.releaseDate ?? '').slice(0, 10);
    const prev = seen.get(key);
    if (!prev || (date && date < prev.date)) seen.set(key, { title, date, kind });
  }
  const all = [...seen.values()].filter((x) => x.date);
  const out = all.filter((x) => x.date <= today).sort((a, b) => a.date.localeCompare(b.date));
  const count = (k: string) => [...seen.values()].filter((x) => x.kind === k && (!x.date || x.date <= today)).length;
  const collections = results.filter((r) => r.wrapperType === 'collection').length;
  return {
    albums: count('album'), eps: count('ep'), singles: count('single'),
    firstReleaseDate: out[0]?.date ?? null,
    latestReleaseDate: out.at(-1)?.date ?? null,
    latestReleaseTitle: out.at(-1)?.title ?? null,
    upcoming: all.filter((x) => x.date > today).map((x) => ({ title: x.title, date: x.date })),
    latestJointReleaseDate: joint?.date ?? null, latestJointReleaseTitle: joint?.title ?? null,
    source,
    note: `Apple's store listing for this artist as lead artist; clean/explicit duplicates merged. "albums" is everything not marked Single or EP, so it includes deluxe editions, live sets, mixtapes and compilations: it is NOT a studio-album count. ${appearances} listing(s) where the artist is joint or guest were left out of the counts.${collections >= 200 ? ' The answer hit the 200-item limit and is not in date order, so releases (including the latest) may be missing.' : ''}`,
  };
}

/* ---------- the derived block ---------- */

export interface HeatInput {
  today: string;
  pageviews: { last30: Signal; previous30: Signal; last365: Signal; /** Days the 365-day figure really covers (fewer for a young article). */ yearDays?: number } | null;
  news: { last30: Signal; previous30: Signal; shareLast30: number | null; sharePrevious30: number | null } | null;
  charts: ChartResult[];
  catalogue: Catalogue;
  youtubeRecentViews: Signal | null;
  youtubeSubscribers: Signal | null;
  deezerFans: Signal | null;
  lastfmListeners: Signal | null;
}

export interface Heat {
  momentum: {
    explain: string;
    pageviews: Ratio;
    pageviewsAgainstOwnYear: Ratio;
    news: Ratio;
  };
  currentActivity: {
    explain: string;
    chartPresence: { countries: string[]; entries: number; bestPosition: number | null; recentReleaseEntries: number; recentReleaseCountries: string[]; bestRecentReleasePosition: number | null; olderReleaseEntries: number; explain: string };
    recentRelease: { within90Days: boolean | null; within180Days: boolean | null; daysSinceLatest: number | null; latestTitle: string | null; latestDate: string | null; jointOrGuestWithin90Days: boolean | null; latestJointDate: string | null; latestJointTitle: string | null; explain: string };
    youtubeRecentViews: { value: number | null; explain: string };
  };
  audience: {
    explain: string;
    wikipediaViews365: { value: number | null; explain: string };
    deezerFans: { value: number | null; explain: string };
    lastfmListeners: { value: number | null; explain: string };
    youtubeSubscribers: { value: number | null; explain: string };
  };
  summary: string;
}

const unavailable = (s: Signal | null, what: string) => (s && s.value !== null ? `${what}.` : `Not available: ${s?.note || 'source not used in this run'}.`);

export function deriveHeat(input: HeatInput): Heat {
  const pv = input.pageviews;
  const pageviews = ratioOf(pv?.last30.value, pv?.previous30.value, 'Wikipedia article views, last 30 days against the 30 before');
  const yearMonthly = pv?.last365.value != null ? Math.round((pv.last365.value / Math.max(30, Math.min(365, pv.yearDays ?? 365))) * 30) : null;
  const againstYear = ratioOf(pv?.last30.value, yearMonthly, "Wikipedia article views, last 30 days against the artist's own average 30 days over the last year");
  const n = input.news;
  // News uses the share of all monitored articles, so a day when the news index itself collected less does not look like a fall.
  const news = n && n.shareLast30 !== null && n.sharePrevious30 !== null
    ? { ...ratioOf(n.shareLast30, n.sharePrevious30, 'Share of monitored news articles naming the artist, last 30 days against the 30 before'), recent: n.last30.value, previous: n.previous30.value }
    : ratioOf(n?.last30.value, n?.previous30.value, 'News articles naming the artist, last 30 days against the 30 before');

  if (news.ratio !== null && Math.min(news.recent ?? 0, news.previous ?? 0) < NEWS_MIN_ARTICLES) {
    news.explain += ` Fewer than ${NEWS_MIN_ARTICLES} articles in one of the periods: too few to read a trend from, so the summary leaves news out.`;
  }

  const charting = input.charts.filter((c) => c.entries > 0);
  const countries = [...new Set(charting.map((c) => c.country))];
  const entries = charting.reduce((a, c) => a + c.entries, 0);
  const best = charting.length ? Math.min(...charting.map((c) => c.bestPosition!)) : null;
  const chartsRead = input.charts.length;
  const fresh = input.charts.filter((c) => c.recentEntries > 0);
  const recentEntries = fresh.reduce((a, c) => a + c.recentEntries, 0);

  const latest = input.catalogue.latestReleaseDate;
  const since = latest ? daysBetween(latest, input.today) : null;
  const jointDate = input.catalogue.latestJointReleaseDate;
  const jointSince = jointDate ? daysBetween(jointDate, input.today) : null;

  const heat: Heat = {
    momentum: {
      explain: 'Is attention growing or shrinking? Each figure is a recent period divided by the one before it: above 1 means growing, below 1 shrinking. A ratio says nothing about size.',
      pageviews, pageviewsAgainstOwnYear: againstYear, news,
    },
    currentActivity: {
      explain: 'Is something happening this week or this season? Chart places are today\'s; a release counts as recent for 90 and for 180 days.',
      chartPresence: {
        countries, entries, bestPosition: best,
        recentReleaseEntries: recentEntries, recentReleaseCountries: [...new Set(fresh.map((c) => c.country))], bestRecentReleasePosition: fresh.length ? Math.min(...fresh.map((c) => c.bestRecentPosition!)) : null,
        olderReleaseEntries: entries - recentEntries,
        explain: chartsRead === 0 ? 'No chart feed could be read.' : entries
          ? `On ${charting.length} of the ${chartsRead} Apple most-played feeds read today. ${recentEntries} of the ${entries} entries are songs or albums released in the last ${RECENT_RELEASE_DAYS} days; the rest are older catalogue, which shows lasting size rather than heat.`
          : `On none of the ${chartsRead} Apple most-played feeds read today.`,
      },
      recentRelease: {
        within90Days: since === null ? null : since <= 90, within180Days: since === null ? null : since <= 180, daysSinceLatest: since, latestTitle: input.catalogue.latestReleaseTitle, latestDate: latest,
        jointOrGuestWithin90Days: since === null ? null : jointSince !== null && jointSince <= 90, latestJointDate: jointDate, latestJointTitle: input.catalogue.latestJointReleaseTitle,
        explain: since === null ? `No release date available: ${input.catalogue.note}` : `Latest release as lead artist was ${since} day(s) ago${jointSince !== null ? `; latest release as joint or guest artist was ${jointSince} day(s) ago` : ''}. The 90 and 180 day tests use lead releases only.${/200-item limit/.test(input.catalogue.note) ? ' Apple cut the list at 200 items, so a newer release may be missing.' : ''}`,
      },
      youtubeRecentViews: { value: input.youtubeRecentViews?.value ?? null, explain: unavailable(input.youtubeRecentViews, 'Views on videos the channel uploaded in the last 90 days') },
    },
    audience: {
      explain: 'How large is the audience built up over time? These figures grow slowly and never fall much, so they describe "big for a long time", not "hot now".',
      wikipediaViews365: { value: pv?.last365.value ?? null, explain: pv?.last365.value != null ? 'Wikipedia article views over the last 365 days: a slow-moving stand-in for general public attention.' : 'Not available.' },
      deezerFans: { value: input.deezerFans?.value ?? null, explain: unavailable(input.deezerFans, 'People who marked the artist as a favourite on Deezer') },
      lastfmListeners: { value: input.lastfmListeners?.value ?? null, explain: unavailable(input.lastfmListeners, 'Last.fm accounts that have ever played the artist') },
      youtubeSubscribers: { value: input.youtubeSubscribers?.value ?? null, explain: unavailable(input.youtubeSubscribers, 'YouTube channel subscribers (rounded by YouTube)') },
    },
    summary: '',
  };
  heat.summary = summarise(heat);
  return heat;
}

const listWords = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
/** Below this many articles in either period, the news ratio is reported but not put into words. */
export const NEWS_MIN_ARTICLES = 20;
export const GROWING = 1.25;
export const SHRINKING = 0.8;

/**
 * One sentence in plain words. It carries no figures, no chart places and no label for the artist:
 * it says what is happening, not what the artist "is".
 */
export function summarise(heat: Heat): string {
  const parts: string[] = [];
  const cp = heat.currentActivity.chartPresence;
  const names = cp.countries.map((c) => COUNTRY_NAMES[c] ?? c.toUpperCase());
  parts.push(cp.entries > 0 ? `On Apple's most-played charts in ${listWords(names)} today ${cp.recentReleaseEntries > 0 ? (cp.olderReleaseEntries > 0 ? 'with both new and older music' : 'with new music') : 'with older music only'}` : /No chart feed/.test(cp.explain) ? 'Chart presence could not be checked' : "Not on Apple's most-played charts in the countries checked today");

  const rr = heat.currentActivity.recentRelease;
  const d = rr.daysSinceLatest;
  const guest = rr.jointOrGuestWithin90Days ? ' but a recent joint or guest release' : '';
  parts.push(d === null ? 'release dates could not be checked'
    : d <= 31 ? 'with a release of their own in the last month' : d <= 62 ? 'with a release of their own in the last two months' : d <= 90 ? 'with a release of their own in the last three months'
    : d <= 180 ? `with a release of their own in the last six months${guest ? ' and a more recent joint or guest release' : ''}`
    : d <= 365 ? `with no release of their own in the last six months${guest}` : `with no release of their own in the last year${guest}`);

  const pv = heat.momentum.pageviews.ratio;
  const interest = pv === null ? 'no comparison of Wikipedia interest available' : pv >= GROWING ? 'growing interest on Wikipedia' : pv <= SHRINKING ? 'falling interest on Wikipedia' : 'steady interest on Wikipedia';
  const thin = Math.min(heat.momentum.news.recent ?? 0, heat.momentum.news.previous ?? 0) < NEWS_MIN_ARTICLES;
  const nw = thin ? null : heat.momentum.news.ratio;
  const news = nw === null ? '' : nw >= GROWING ? 'more news coverage than the month before' : nw <= SHRINKING ? 'less news coverage than the month before' : 'about the same news coverage as the month before';
  parts.push(news ? `${interest} and ${news}` : interest);

  return `${parts[0]}, ${parts[1]}, and ${parts[2]}.`;
}
