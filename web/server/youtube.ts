/**
 * Reads a channel's public figures with the official YouTube Data API v3, using the server's own API
 * key (env YOUTUBE_API_KEY). Public data only: no sign-in, nothing private, nothing scraped.
 * Research: research/norms/split-norms-2026-12-06.md, section B2 ("YouTube"): channels.list gives
 * `subscriberCount` (rounded to three significant figures) and the uploads list; videos.list gives
 * `viewCount`, `likeCount` and `commentCount`; "Public lookups ... do not require user authorisation".
 *
 * This is the only code on the server that calls out to another service, and it only ever calls
 * YOUTUBE_API. The key travels in a header, never in the address.
 */
import { YOUTUBE_KEY_MISSING } from '../src/core/standing.ts';

export const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3';
/** "Recent" means uploads of the last 90 days (the owner's rule; research B3 suggests "the last 90 days"). */
export const RECENT_DAYS = 90;
/** At most this many of the latest uploads are read: one page of the uploads list. */
export const MAX_UPLOADS = 50;
export { YOUTUBE_KEY_MISSING };

export class YouTubeError extends Error {}

export interface YouTubeFigures {
  /** Subscribers, or null when the channel hides them. */
  audience: number | null;
  /** Views across the uploads of the last RECENT_DAYS days. */
  recentViews: number;
  /** Likes + comments on those uploads. */
  recentInteractions: number;
  /** How many uploads that was. */
  uploads: number;
}

/** How a channel link names its channel: by id, by handle or by the older user name. Null for a link that names none (a video, a /c/ address). */
export function channelRef(link: string): { param: 'id' | 'forHandle' | 'forUsername'; value: string } | null {
  let url: URL;
  try { url = new URL(link); } catch { return null; }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'channel' && /^UC[A-Za-z0-9_-]{20,30}$/.test(parts[1] ?? '')) return { param: 'id', value: parts[1] };
  if (parts[0]?.startsWith('@') && /^@[A-Za-z0-9._-]{2,60}$/.test(parts[0])) return { param: 'forHandle', value: parts[0] };
  if (parts[0] === 'user' && /^[A-Za-z0-9._-]{1,60}$/.test(parts[1] ?? '')) return { param: 'forUsername', value: parts[1] };
  return null;
}

const count = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0; };

/** The channel's subscribers and what its uploads of the last RECENT_DAYS days gathered. Throws YouTubeError with a plain sentence when it cannot. */
export async function fetchYouTubeFigures(channelLink: string, apiKey: string, fetchImpl: typeof fetch, now: number): Promise<YouTubeFigures> {
  if (!apiKey) throw new YouTubeError(YOUTUBE_KEY_MISSING);
  const ref = channelRef(channelLink);
  if (!ref) throw new YouTubeError('This YouTube link does not name a channel. It should look like youtube.com/@name or youtube.com/channel/UC...');
  const call = async (path: string, query: Record<string, string>): Promise<{ items?: any[] }> => {
    let r: Response;
    try { r = await fetchImpl(`${YOUTUBE_API}/${path}?${new URLSearchParams(query)}`, { headers: { 'X-Goog-Api-Key': apiKey, accept: 'application/json' } }); }
    catch { throw new YouTubeError('YouTube could not be reached. Try again later.'); }
    if (!r.ok) throw new YouTubeError(r.status === 403 ? 'YouTube refused the request: the API key is not accepted, or its daily quota is used up.' : `YouTube answered with an error (${r.status}). Try again later.`);
    try { return (await r.json()) as { items?: any[] }; } catch { throw new YouTubeError('YouTube sent an answer that could not be read.'); }
  };

  const channel = (await call('channels', { part: 'statistics,contentDetails', [ref.param]: ref.value })).items?.[0];
  if (!channel) throw new YouTubeError('YouTube has no channel at that link.');
  const stats = channel.statistics ?? {};
  const audience = stats.hiddenSubscriberCount === true || stats.subscriberCount === undefined ? null : count(stats.subscriberCount);
  const uploadsList = channel.contentDetails?.relatedPlaylists?.uploads;
  if (typeof uploadsList !== 'string' || !uploadsList) return { audience, recentViews: 0, recentInteractions: 0, uploads: 0 };

  const since = now - RECENT_DAYS * 86_400_000;
  const listed = (await call('playlistItems', { part: 'contentDetails', playlistId: uploadsList, maxResults: String(MAX_UPLOADS) })).items ?? [];
  const recent = listed.map((x) => x?.contentDetails).filter((c) => c && typeof c.videoId === 'string' && /^[A-Za-z0-9_-]{6,20}$/.test(c.videoId) && Date.parse(c.videoPublishedAt) >= since).map((c) => c.videoId as string);
  if (recent.length === 0) return { audience, recentViews: 0, recentInteractions: 0, uploads: 0 };

  const videos = (await call('videos', { part: 'statistics', id: recent.join(','), maxResults: String(MAX_UPLOADS) })).items ?? [];
  let recentViews = 0, recentInteractions = 0;
  for (const v of videos) {
    recentViews += count(v?.statistics?.viewCount);
    recentInteractions += count(v?.statistics?.likeCount) + count(v?.statistics?.commentCount);
  }
  return { audience, recentViews, recentInteractions, uploads: videos.length };
}
