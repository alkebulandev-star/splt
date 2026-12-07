// How much a tagged track was heard in the final bounce, as the plugin measured it. Words only: nothing
// here feeds a suggestion.
import type { Evidence } from './api.ts';
import { formatLength } from './library.ts';

type Bounce = Evidence['bounces'][number];
type Stem = Bounce['stems'][number];

export const NOT_HEARD = 'Not heard';
/** The plugin did not measure it: an older plugin, or the track was not in that bounce. */
export const NOT_MEASURED = '—';

/** The latest bounce (highest `time`, then `num`) that came from the given project. */
export function latestBounceOf(evidence: Pick<Evidence, 'bounces'> | null, source?: string): Bounce | null {
  let best: Bounce | null = null;
  for (const b of evidence?.bounces ?? []) {
    if (b.source !== source) continue;
    if (!best || b.time > best.time || (b.time === best.time && b.num > best.num)) best = b;
  }
  return best;
}

/** A track's stem in a bounce: the one with the same name and artist, else the same name. */
export function stemOfTrack(bounce: Bounce | null, trackName: string, person?: string): Stem | null {
  const named = (bounce?.stems ?? []).filter((s) => s.trackName === trackName);
  return named.find((s) => s.person === person) ?? named[0] ?? null;
}

/** "2:41 of 3:05 (87%)", "Not heard" when it measured as nothing, "—" when it was not measured. */
export function heardLabel(stem: Stem | null, bounce: Bounce | null): string {
  const audible = stem?.audibleSeconds;
  if (!stem || !bounce || typeof audible !== 'number') return NOT_MEASURED;
  if (audible <= 0) return NOT_HEARD;
  const share = typeof stem.coverage === 'number' ? stem.coverage : bounce.durationSecs > 0 ? Math.min(1, audible / bounce.durationSecs) : 0;
  const pct = Math.round(share * 100);
  // Anything heard at all shows as at least one second, and never as 0%.
  return `${formatLength(Math.max(1, audible))} of ${formatLength(bounce.durationSecs)} (${pct === 0 ? 'under 1%' : `${pct}%`})`;
}

/** The "Heard in the final bounce" cell for a row of the tracks table. */
export function heardInFinalBounce(evidence: Pick<Evidence, 'bounces'> | null, track: { trackName: string; person?: string; source?: string }): string {
  const bounce = latestBounceOf(evidence, track.source);
  return heardLabel(stemOfTrack(bounce, track.trackName, track.person), bounce);
}
