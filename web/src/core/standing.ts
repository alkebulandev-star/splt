/**
 * Audience: how large and, above all, how ACTIVE a person's public audience is, worked out from stored
 * figures by a fixed, published formula. Pure functions, no network and nothing random: the same
 * figures always give the same result.
 *
 * The result is INTERNAL. It is a number from 0 to 100 and one of three bands, and neither is ever
 * shown to an artist or collaborator, in any screen, reason, history line or API reply. Only an
 * administrator sees them, marked "Internal. Never shown to artists."
 *
 * It never touches songwriting shares. It only moves recording-side terms within their usual range
 * (see suggest.ts), and only figures whose profile link has been checked count.
 * Research: research/norms/split-norms-2026-12-06.md, section A3 ("stature ... can legitimately weight
 * the master-side money terms ... It should not change the composition split") and Part B.
 */

// ---------- profile links ----------

export const LINK_PLATFORMS = ['spotify', 'appleMusic', 'youtube', 'audiomack', 'boomplay', 'instagram', 'tiktok', 'x'] as const;
export type LinkPlatform = typeof LINK_PLATFORMS[number];
export type LinkStatus = 'unverified' | 'verified';
export interface ProfileLink { url: string; status: LinkStatus }
export type ProfileLinks = Record<LinkPlatform, ProfileLink>;

export const PLATFORM_LABEL: Record<LinkPlatform, string> = {
  spotify: 'Spotify', appleMusic: 'Apple Music', youtube: 'YouTube', audiomack: 'Audiomack', boomplay: 'Boomplay', instagram: 'Instagram', tiktok: 'TikTok', x: 'X',
};
/** The domains a link to each platform may be on (the domain itself or any name under it). */
export const PLATFORM_DOMAINS: Record<LinkPlatform, string[]> = {
  spotify: ['spotify.com'], appleMusic: ['music.apple.com'], youtube: ['youtube.com', 'youtu.be'], audiomack: ['audiomack.com'],
  boomplay: ['boomplay.com'], instagram: ['instagram.com'], tiktok: ['tiktok.com'], x: ['x.com', 'twitter.com'],
};
export const MAX_LINK_LENGTH = 300;

/** Why a profile link cannot be saved, or '' when it is fine. An empty link is fine. */
export function linkProblem(platform: LinkPlatform, url: string): string {
  const u = url.trim();
  if (!u) return '';
  const wanted = `${PLATFORM_LABEL[platform]} link must be an https address on ${PLATFORM_DOMAINS[platform].join(' or ')}`;
  if (u.length > MAX_LINK_LENGTH) return `${PLATFORM_LABEL[platform]} link is too long`;
  let parsed: URL;
  try { parsed = new URL(u); } catch { return wanted; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return wanted;
  const host = parsed.hostname.toLowerCase();
  return PLATFORM_DOMAINS[platform].some((d) => host === d || host.endsWith(`.${d}`)) ? '' : wanted;
}

export const emptyLinks = (): ProfileLinks =>
  Object.fromEntries(LINK_PLATFORMS.map((p) => [p, { url: '', status: 'unverified' }])) as ProfileLinks;

/** Stored links in their full shape: every platform present, and a link with no address is never verified. */
export function normaliseLinks(raw: unknown): ProfileLinks {
  const out = emptyLinks();
  if (!raw || typeof raw !== 'object') return out;
  for (const p of LINK_PLATFORMS) {
    const v = (raw as Record<string, unknown>)[p] as { url?: unknown; status?: unknown } | undefined;
    const url = v && typeof v.url === 'string' ? v.url : '';
    out[p] = { url, status: url && v?.status === 'verified' ? 'verified' : 'unverified' };
  }
  return out;
}

/** The links after their owner saved new addresses: a link that changed goes back to unverified. */
export function changeLinks(before: ProfileLinks, urls: Partial<Record<LinkPlatform, string>>): ProfileLinks {
  const out = emptyLinks();
  for (const p of LINK_PLATFORMS) {
    const url = (urls[p] ?? before[p].url).trim();
    out[p] = { url, status: url && url === before[p].url ? before[p].status : 'unverified' };
  }
  return out;
}

// ---------- the figures ----------

/** The platforms figures are kept for. (Apple Music has a link but no public figures: research B2.) */
export const ENGAGEMENT_PLATFORMS = ['spotify', 'youtube', 'instagram', 'tiktok', 'audiomack', 'boomplay', 'x'] as const;
export type EngagementPlatform = typeof ENGAGEMENT_PLATFORMS[number];
/**
 * Recent-activity figures, per platform (research B2 lists what each platform exposes):
 * - spotify `monthlyListeners`: listeners in the last 28 days. Artist-supplied: no official API returns it.
 * - youtube `recentViews`: views across the uploads of the last 90 days; `recentInteractions`: likes + comments on them.
 * - instagram `avgInteractionsPerPost`: likes + comments per post, averaged over the last 12 posts.
 * - tiktok `avgViewsPerVideo`: views per video, averaged over the last 12 videos.
 * Audiomack, Boomplay and X keep `audience` only.
 */
export const RECENT_SIGNALS = ['monthlyListeners', 'recentViews', 'recentInteractions', 'avgInteractionsPerPost', 'avgViewsPerVideo'] as const;
export type RecentSignal = typeof RECENT_SIGNALS[number];
export const PLATFORM_RECENT: Record<EngagementPlatform, readonly RecentSignal[]> = {
  spotify: ['monthlyListeners'], youtube: ['recentViews', 'recentInteractions'], instagram: ['avgInteractionsPerPost'], tiktok: ['avgViewsPerVideo'],
  audiomack: [], boomplay: [], x: [],
};
export type PlatformFigures = {
  /** Followers or subscribers: the audience built up over time. */
  audience: number | null;
  /** The day these figures were collected, YYYY-MM-DD, or ''. */
  collectedOn: string;
  /** Where they came from: a web address, or a few words such as "YouTube Data API". */
  source: string;
} & Partial<Record<RecentSignal, number | null>>;
export interface Career { firstReleaseYear: number | null; studioAlbums: number; eps: number; grammyWins: number; grammyNominations: number;
  /** Wins at other major award shows. (Stored as `otherAwards`: no stored field or reply to an artist carries a word that could read as a label.) */
  otherAwards: number }
/** The stored figures of one account. (The name is kept from version 1; what users are told about is their audience.) */
export interface Standing {
  /** The day the figures as a whole were last checked, YYYY-MM-DD, or ''. */
  collectedOn: string;
  platforms: Record<EngagementPlatform, PlatformFigures>;
  career: Career;
  /** Where the career figures came from: one address each. */
  sources: string[];
}

export const AUDIENCE_LABEL: Record<EngagementPlatform, string> = {
  spotify: 'Spotify followers', youtube: 'YouTube subscribers', instagram: 'Instagram followers', tiktok: 'TikTok followers',
  audiomack: 'Audiomack followers', boomplay: 'Boomplay followers', x: 'X followers',
};
export const RECENT_LABEL: Record<RecentSignal, string> = {
  monthlyListeners: 'Spotify monthly listeners (supplied by the artist)',
  recentViews: 'YouTube views on uploads of the last 90 days',
  recentInteractions: 'YouTube likes + comments on those uploads',
  avgInteractionsPerPost: 'Instagram likes + comments per post (last 12 posts)',
  avgViewsPerVideo: 'TikTok views per video (last 12 videos)',
};

// ---------- the formula's constants ----------
// "Seven artists" below are the ones in research/standing/artists-2026-12-05.json. That file has audience
// figures and Spotify monthly listeners only, so every recent-activity scale except Spotify's is marked
// provisional: no published standard, and no measured figures yet to set it against.

export interface Scale { floor: number; cap: number }
/**
 * Every figure is marked on a log scale between a floor and a cap: at or below the floor it marks 0, at
 * the cap it marks 1. (A log scale because audiences differ by factors of ten, not by fixed amounts.)
 *
 * Audience floors are 1,000: Spotify asks for 1K followers before it will verify an artist (research B2,
 * "Verified by Spotify"); the same floor is used on every platform. No published standard: provisional.
 * Audience caps sit at or just above the largest of the seven artists on that platform, so the global
 * headliners mark close to 1: Spotify 18.7M -> 20M; YouTube 7.6M -> 10M; Instagram 31M -> 30M;
 * TikTok 10.5M -> 10M; X 14.8M -> 15M; Audiomack 9.2M -> 10M. Boomplay has no figure for any of the
 * seven (research/standing/NOTES.md): 5M is provisional.
 */
export const AUDIENCE_SCALE: Record<EngagementPlatform, Scale> = {
  spotify: { floor: 1_000, cap: 20_000_000 }, youtube: { floor: 1_000, cap: 10_000_000 }, instagram: { floor: 1_000, cap: 30_000_000 },
  tiktok: { floor: 1_000, cap: 10_000_000 }, x: { floor: 1_000, cap: 15_000_000 }, audiomack: { floor: 1_000, cap: 10_000_000 }, boomplay: { floor: 1_000, cap: 5_000_000 },
};
/**
 * - monthlyListeners 10,000 to 40,000,000. Floor: Spotify's own bar for a sustained audience is 10K monthly
 *   active listeners (research B2). Cap: the largest of the seven has 41.3M.
 * - recentViews 10,000 to 100,000,000 in 90 days; recentInteractions 500 to 3,000,000 (about 3% of the views
 *   scale: research B1 gives 1% to 5% as the general engagement range). No published standard: provisional.
 * - avgInteractionsPerPost 50 to 500,000. Floor: about 5% of a 1,000-follower account, the median for the
 *   smallest accounts (research B1, Buffer table). Cap: under 2% of the Instagram audience cap. Provisional.
 * - avgViewsPerVideo 1,000 to 5,000,000. No published standard: provisional.
 */
export const RECENT_SCALE: Record<RecentSignal, Scale> = {
  monthlyListeners: { floor: 10_000, cap: 40_000_000 },
  recentViews: { floor: 10_000, cap: 100_000_000 }, recentInteractions: { floor: 500, cap: 3_000_000 },
  avgInteractionsPerPost: { floor: 50, cap: 500_000 },
  avgViewsPerVideo: { floor: 1_000, cap: 5_000_000 },
};
/** Where a platform has two recent figures, how they combine into one recent mark. Views lead; interactions confirm them. No published standard: provisional. */
export const RECENT_SIGNAL_WEIGHT: Record<RecentSignal, number> = { monthlyListeners: 1, recentViews: 3, recentInteractions: 1, avgInteractionsPerPost: 1, avgViewsPerVideo: 1 };
/**
 * Recent activity counts above audience size. Research B3, method 2: Chartmetric keeps the accumulated
 * "Fan Base" apart from recent "Engagement" because follower counts never decay. The 70/30 division itself
 * is a product decision (research: "No published weights were found ... Any weights are a product decision").
 */
export const RECENT_SHARE = 0.7, AUDIENCE_SHARE = 0.3;
/** A platform with an audience figure but no recent figure counts at half its weight (the owner's rule). */
export const AUDIENCE_ONLY_FACTOR = 0.5;
/**
 * "Large audience, very little happening": when a platform's first recent figure is under this fraction of
 * its audience, the platform counts for no more than its recent-activity mark, so old or bought followers do
 * not help (research B1, "a large following with little interaction may indicate an inactive or low-quality
 * audience"; B3 design suggestions, "penalise imbalance"). The lowest listeners-to-followers ratio among the
 * seven artists is 0.77, far above 0.1. The other three have no measured figures yet. All four: no published
 * standard: provisional.
 */
export const LOW_ACTIVITY_RATIO: Partial<Record<EngagementPlatform, number>> = { spotify: 0.1, youtube: 0.25, instagram: 0.002, tiktok: 0.01 };
/**
 * How much each platform weighs. Streaming first, then video, then social, as in v1; research finds no
 * published weights, so these are a product decision. The total is divided by CORE_WEIGHT, the weight of a
 * fixed core set: Spotify, YouTube and the better of Instagram or TikTok. A missing core platform therefore
 * counts as nothing instead of being left out of the average, so leaving out a weak platform cannot help.
 * The other platforms add a little on top (EXTRA_WEIGHT each), and the total is held at 1.
 */
export const CORE_PLATFORM_WEIGHT = { spotify: 3, youtube: 2, social: 1.5 } as const;
export const SOCIAL_PLATFORMS: readonly EngagementPlatform[] = ['instagram', 'tiktok'];
export const EXTRA_WEIGHT = 0.5;
export const CORE_WEIGHT = CORE_PLATFORM_WEIGHT.spotify + CORE_PLATFORM_WEIGHT.youtube + CORE_PLATFORM_WEIGHT.social;
/** At least this many platforms with a verified link and a figure, or the audience is "not measured" (research B3: "Need at least two platforms before any stature adjustment is applied"). */
export const MIN_PLATFORMS = 2;
export const CAREER_RULES = {
  yearsCap: 15, yearsPoints: 40,
  /** Releases = studio albums + epWeight × EPs. */
  epWeight: 0.5, releasesCap: 8, releasesPoints: 30,
  /** Awards = wins × grammyWin + nominations × grammyNomination + other major awards × otherAward, capped at awardsPoints. */
  grammyWin: 10, grammyNomination: 3, otherAward: 1, awardsPoints: 30,
} as const;
/** measure = round(activity × ACTIVITY_SHARE + career × CAREER_SHARE). Career is the smaller part (v1 had it at 0.25). Product decision. */
export const ACTIVITY_SHARE = 0.8, CAREER_SHARE = 0.2;

/** The three internal bands. Never named to users. */
export type Band = 'upper' | 'middle' | 'lower';
/**
 * The lowest internal measure of each band. Chosen on the seven research artists, whose figures give
 * 87, 82 and 81 for the three global headliners, 66 and 55 for the two established acts, and 52 and 45
 * for the two newest: the headliners are in the upper band and the newest in the middle and lower ones.
 * (Run `npm run seed:standing` on a throwaway database to print the table.) No published standard: provisional.
 */
export const BAND_CUTOFFS: { band: Band; min: number }[] = [{ band: 'upper', min: 75 }, { band: 'middle', min: 50 }, { band: 'lower', min: 0 }];
/** What the administrator's "Fetch from YouTube" button says when the server has no API key. */
export const YOUTUBE_KEY_MISSING = 'Set YOUTUBE_API_KEY on the server to fetch YouTube figures automatically.';
/** How administrators' screens mark anything worked out here. */
export const INTERNAL_LABEL = 'Internal. Never shown to artists.';

// ---------- the formula ----------

const present = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const count = (v: unknown): number => (present(v) ? v : 0);
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isDate = (v: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

export const emptyFigures = (platform: EngagementPlatform): PlatformFigures =>
  ({ audience: null, ...Object.fromEntries(PLATFORM_RECENT[platform].map((r) => [r, null])), collectedOn: '', source: '' }) as PlatformFigures;
export const emptyPlatforms = (): Standing['platforms'] => Object.fromEntries(ENGAGEMENT_PLATFORMS.map((p) => [p, emptyFigures(p)])) as Standing['platforms'];
export const emptyCareer = (): Career => ({ firstReleaseYear: null, studioAlbums: 0, eps: 0, grammyWins: 0, grammyNominations: 0, otherAwards: 0 });
export const emptyStanding = (): Standing => ({ collectedOn: '', platforms: emptyPlatforms(), career: emptyCareer(), sources: [] });

/** A figure's mark, 0 to 1, on its log scale. */
export const scaleMark = (scale: Scale, value: number): number => {
  const floor = Math.log10(scale.floor);
  return Math.max(0, Math.min(1, (Math.log10(Math.max(value, 1)) - floor) / (Math.log10(scale.cap) - floor)));
};

export interface PlatformMark {
  platform: EngagementPlatform;
  /** Mark of the audience figure, 0 to 1; null when there is none. */
  audience: number | null;
  /** Mark of the recent-activity figures, 0 to 1; null when there are none. */
  recent: number | null;
  /** True when the audience is large but recent activity is under LOW_ACTIVITY_RATIO of it. */
  lowActivity: boolean;
  /** What the platform is worth, 0 to 1. */
  mark: number;
  /** 1, or AUDIENCE_ONLY_FACTOR when there is no recent figure. */
  factor: number;
}

/** One platform's mark from its figures, or null when it has no figure at all. */
export function platformMark(platform: EngagementPlatform, f: PlatformFigures): PlatformMark | null {
  const audience = present(f.audience) ? scaleMark(AUDIENCE_SCALE[platform], f.audience) : null;
  let sum = 0, weight = 0;
  for (const signal of PLATFORM_RECENT[platform]) {
    const v = f[signal];
    if (!present(v)) continue;
    sum += RECENT_SIGNAL_WEIGHT[signal] * scaleMark(RECENT_SCALE[signal], v);
    weight += RECENT_SIGNAL_WEIGHT[signal];
  }
  const recent = weight > 0 ? sum / weight : null;
  if (recent === null && audience === null) return null;
  if (recent === null) return { platform, audience, recent, lowActivity: false, mark: audience!, factor: AUDIENCE_ONLY_FACTOR };
  // A missing audience figure counts as nothing: leaving a figure out never raises the mark.
  let mark = RECENT_SHARE * recent + AUDIENCE_SHARE * (audience ?? 0);
  const first = PLATFORM_RECENT[platform].map((s) => f[s]).find(present), ratio = LOW_ACTIVITY_RATIO[platform];
  const lowActivity = ratio !== undefined && present(f.audience) && f.audience > 0 && first !== undefined && first / f.audience < ratio;
  if (lowActivity) mark = Math.min(mark, recent);
  return { platform, audience, recent, lowActivity, mark, factor: 1 };
}

/** Audience activity, 0 to 100, from the platforms' marks; null when fewer than MIN_PLATFORMS have one. */
export function activityScore(marks: PlatformMark[]): number | null {
  if (marks.length < MIN_PLATFORMS) return null;
  const worth = (p: EngagementPlatform, weight: number): number => { const m = marks.find((x) => x.platform === p); return m ? weight * m.factor * m.mark : 0; };
  // The better of Instagram and TikTok is the core social platform; the other one is an extra.
  const social = SOCIAL_PLATFORMS.map((p) => worth(p, 1)), best = social.indexOf(Math.max(...social));
  let sum = worth('spotify', CORE_PLATFORM_WEIGHT.spotify) + worth('youtube', CORE_PLATFORM_WEIGHT.youtube);
  SOCIAL_PLATFORMS.forEach((p, i) => { sum += worth(p, i === best ? CORE_PLATFORM_WEIGHT.social : EXTRA_WEIGHT); });
  for (const p of ENGAGEMENT_PLATFORMS) if (p !== 'spotify' && p !== 'youtube' && !SOCIAL_PLATFORMS.includes(p)) sum += worth(p, EXTRA_WEIGHT);
  return Math.min(1, sum / CORE_WEIGHT) * 100;
}

/** Career, 0 to 100: years active, releases and awards, as they stand in `year`. */
export function careerScore(career: Partial<Career>, year: number): number {
  const r = CAREER_RULES;
  const years = present(career.firstReleaseYear) ? Math.max(0, year - career.firstReleaseYear) : 0;
  const releases = count(career.studioAlbums) + r.epWeight * count(career.eps);
  const awards = count(career.grammyWins) * r.grammyWin + count(career.grammyNominations) * r.grammyNomination + count(career.otherAwards) * r.otherAward;
  return (Math.min(years, r.yearsCap) / r.yearsCap) * r.yearsPoints + (Math.min(releases, r.releasesCap) / r.releasesCap) * r.releasesPoints + Math.min(awards, r.awardsPoints);
}

/** The internal measure, 0 to 100, or null when activity has no score. */
export const internalMeasure = (activity: number | null, career: number): number | null =>
  activity === null ? null : Math.round(ACTIVITY_SHARE * activity + CAREER_SHARE * career);

export function bandOf(measure: number | null): Band | null {
  if (measure === null) return null;
  return (BAND_CUTOFFS.find((b) => measure >= b.min) ?? BAND_CUTOFFS[BAND_CUTOFFS.length - 1]).band;
}

/**
 * Stored figures in their full shape, or null when there are none. Figures stored by version 1
 * (`metrics`: followers per platform plus Spotify monthly listeners) are read into the new shape.
 */
export function normaliseStanding(raw: unknown): Standing | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as { collectedOn?: unknown; platforms?: Record<string, unknown>; metrics?: Record<string, unknown>; career?: Record<string, unknown>; sources?: unknown };
  const collectedOn = text(s.collectedOn, 10);
  const platforms = emptyPlatforms();
  const old = s.metrics && typeof s.metrics === 'object' ? s.metrics : null;
  if (old && !s.platforms) {
    const from: Record<EngagementPlatform, string> = { spotify: 'spotifyFollowers', youtube: 'youtubeSubscribers', instagram: 'instagramFollowers', tiktok: 'tiktokFollowers', x: 'xFollowers', audiomack: 'audiomackFollowers', boomplay: 'boomplayFollowers' };
    for (const p of ENGAGEMENT_PLATFORMS) if (present(old[from[p]])) platforms[p] = { ...platforms[p], audience: old[from[p]] as number, collectedOn };
    if (present(old.spotifyMonthlyListeners)) platforms.spotify = { ...platforms.spotify, monthlyListeners: old.spotifyMonthlyListeners, collectedOn };
  }
  for (const p of ENGAGEMENT_PLATFORMS) {
    const v = s.platforms?.[p];
    if (!v || typeof v !== 'object') continue;
    const f = v as Record<string, unknown>, out = emptyFigures(p);
    out.audience = present(f.audience) ? f.audience : null;
    for (const signal of PLATFORM_RECENT[p]) out[signal] = present(f[signal]) ? (f[signal] as number) : null;
    out.collectedOn = text(f.collectedOn, 10); out.source = text(f.source, 300);
    platforms[p] = out;
  }
  const c = s.career ?? {};
  return {
    collectedOn, platforms,
    career: { firstReleaseYear: present(c.firstReleaseYear) ? c.firstReleaseYear : null, studioAlbums: count(c.studioAlbums), eps: count(c.eps),
      grammyWins: count(c.grammyWins), grammyNominations: count(c.grammyNominations),
      // Version 1, and the research file, call this otherMajorAwards.
      otherAwards: count(c.otherAwards ?? c.otherMajorAwards) },
    sources: Array.isArray(s.sources) ? s.sources.filter((x): x is string => typeof x === 'string') : [],
  };
}

/** The latest day any counted figure was collected, or ''. */
const checkedOn = (standing: Standing, platforms: EngagementPlatform[]): string =>
  [standing.collectedOn, ...platforms.map((p) => standing.platforms[p].collectedOn)].filter(isDate).sort().pop() ?? '';

/** The year career is measured in: the year the figures were collected, so the measure does not move by itself. */
export function standingYear(standing: Standing, fallbackYear: number): number {
  const y = Number(/^(\d{4})-\d{2}-\d{2}$/.exec(checkedOn(standing, [...ENGAGEMENT_PLATFORMS]))?.[1]);
  return y >= 1900 && y <= 2200 ? y : fallbackYear;
}

/** Everything worked out about an account's audience. INTERNAL: `measure`, `band`, `activity`, `career` and `marks` go to administrators only. */
export interface AudienceResult {
  activity: number | null;
  career: number;
  measure: number | null;
  band: Band | null;
  /** The platforms that counted (verified link and at least one figure), with their marks. */
  marks: PlatformMark[];
  /** Platforms with figures on file whose profile link is not verified, so they were left out. */
  unverified: EngagementPlatform[];
  /** Platforms nobody has entered a figure for. */
  missing: EngagementPlatform[];
  /** The latest day a counted figure was collected, or ''. */
  checkedOn: string;
}

/** An account's audience from its figures and links. Only platforms whose profile link is verified count. */
export function audienceOf(links: ProfileLinks, standing: Standing | null, fallbackYear: number): AudienceResult {
  const marks: PlatformMark[] = [], unverified: EngagementPlatform[] = [], missing: EngagementPlatform[] = [];
  for (const p of ENGAGEMENT_PLATFORMS) {
    const m = standing ? platformMark(p, standing.platforms[p]) : null;
    if (!m) missing.push(p);
    else if (links[p].status !== 'verified') unverified.push(p);
    else marks.push(m);
  }
  const activity = activityScore(marks);
  const career = standing ? careerScore(standing.career, standingYear(standing, fallbackYear)) : 0;
  const measure = internalMeasure(activity, career);
  return { activity, career, measure, band: bandOf(measure), marks, unverified, missing, checkedOn: standing ? checkedOn(standing, marks.map((m) => m.platform)) : '' };
}
/** The band alone: what a suggestion is given about each person. */
export const bandOfAccount = (links: ProfileLinks, standing: Standing | null, fallbackYear: number): Band | null => audienceOf(links, standing, fallbackYear).band;

const listed = (names: string[]): string => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

export const AUDIENCE_EFFECT = 'This can adjust the recording side of a suggested split within the usual range. It never changes songwriting, and nobody else sees your figures.';

/**
 * What a person reads about their own audience on their Profile. Words only: no measure, no band,
 * no rank and no label.
 */
export function describeAudience(links: ProfileLinks, standing: Standing | null, fallbackYear: number): string[] {
  const r = audienceOf(links, standing, fallbackYear);
  const lines: string[] = [];
  if (r.measure === null) lines.push(`Your audience: not measured yet. Figures from at least ${MIN_PLATFORMS} of your verified music profiles are needed.`);
  else lines.push(`Your audience: based on ${listed(r.marks.map((m) => PLATFORM_LABEL[m.platform]))}${r.checkedOn ? `, checked on ${r.checkedOn}` : ''}.`);
  const verified = LINK_PLATFORMS.filter((p) => links[p].url && links[p].status === 'verified'), waiting = LINK_PLATFORMS.filter((p) => links[p].url && links[p].status !== 'verified');
  lines.push(verified.length > 0 ? `Verified links: ${listed(verified.map((p) => PLATFORM_LABEL[p]))}.` : 'None of your music profile links is verified yet.');
  if (waiting.length > 0) lines.push(`Not verified yet, so not counted: ${listed(waiting.map((p) => PLATFORM_LABEL[p]))}.`);
  lines.push(AUDIENCE_EFFECT);
  return lines;
}

const whole = (n: number): string => Math.round(n).toLocaleString('en-GB');

/** What an administrator reads about an account: the internal measure and how it was reached. The first line is always INTERNAL_LABEL. */
export function describeInternal(r: AudienceResult): string[] {
  const lines = [INTERNAL_LABEL];
  lines.push(r.measure === null ? `Internal measure: none. Fewer than ${MIN_PLATFORMS} platforms have a verified link and a figure.`
    : `Internal measure ${r.measure} of 100 (${r.band} band): audience activity ${whole(r.activity!)} counts for ${ACTIVITY_SHARE * 100}% and career ${whole(r.career)} for ${CAREER_SHARE * 100}%.`);
  for (const m of r.marks)
    lines.push(`${PLATFORM_LABEL[m.platform]}: ${m.recent === null ? 'no recent figure, so audience only at half weight' : `recent activity ${whole(m.recent * 100)}`}${m.audience === null ? '' : `, audience ${whole(m.audience * 100)}`}, counted as ${whole(m.mark * 100)}${m.lowActivity ? ' (large audience with very little recent activity: held to the recent-activity mark)' : ''}.`);
  if (r.unverified.length > 0) lines.push(`Not counted until the profile link is verified: ${listed(r.unverified.map((p) => PLATFORM_LABEL[p]))}.`);
  return lines;
}
