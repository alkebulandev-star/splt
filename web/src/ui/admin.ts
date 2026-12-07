/** The administrator's overview: every account and song. Per account, an administrator can mark profile
    links as verified and enter its audience figures (or fetch YouTube's). The internal measure worked out
    from them is shown here and nowhere else. Shown only to administrators. */
import type { AdminAccount, AdminOverview } from '../core/api.ts';
import { AUDIENCE_LABEL, ENGAGEMENT_PLATFORMS, INTERNAL_LABEL, LINK_PLATFORMS, PLATFORM_LABEL, PLATFORM_RECENT, RECENT_LABEL, YOUTUBE_KEY_MISSING, type LinkPlatform, type Standing } from '../core/standing.ts';
import { ctx, STATUS_TAG, when } from './context.ts';
import { $, esc, toast } from './dom.ts';
import { go, onShow } from './router.ts';

let data: AdminOverview | null = null;
/** The Artist ID of the account whose links and figures are open, if any. */
let openId: string | null = null;

const CAREER_FIELDS: [keyof Standing['career'], string][] = [['firstReleaseYear', 'First release year'], ['studioAlbums', 'Studio albums'], ['eps', 'EPs'],
  ['grammyWins', 'Grammy wins'], ['grammyNominations', 'Grammy nominations'], ['otherAwards', 'Other major awards']];

/** The row under an account: its profile links with the verify control, the internal measure, and the audience figures form. */
function accountPanel(a: AdminAccount): string {
  const links = LINK_PLATFORMS.filter((p) => a.links[p].url);
  const st = a.standing;
  const num = (id: string, label: string, v: number | null | undefined) => `<label>${esc(label)}<input data-f="${id}" inputmode="numeric" value="${v ?? ''}"></label>`;
  const platform = (p: typeof ENGAGEMENT_PLATFORMS[number]): string => {
    const f = st?.platforms[p];
    return `<fieldset class="adplat"><legend>${esc(PLATFORM_LABEL[p])}${a.links[p].status === 'verified' ? '' : ' (link not verified: not counted)'}</legend><div class="adgrid">
      ${num(`p.${p}.audience`, AUDIENCE_LABEL[p], f?.audience)}${PLATFORM_RECENT[p].map((r) => num(`p.${p}.${r}`, RECENT_LABEL[r], f?.[r])).join('')}
      <label>Collected on<input data-f="p.${p}.collectedOn" type="date" value="${esc(f?.collectedOn ?? '')}"></label>
      <label>Source<input data-f="p.${p}.source" maxlength="300" value="${esc(f?.source ?? '')}" placeholder="Web address, or where it came from"></label></div></fieldset>`;
  };
  return `<tr class="adopen"><td colspan="9"><form class="adform" data-standing-for="${esc(a.artistId)}">
    <b>Music profiles</b>
    <div class="adlinks">${links.length === 0 ? '<span style="color:var(--mute)">This account has not added any profile links.</span>' : links.map((p) => `<div><span>${esc(PLATFORM_LABEL[p])}:</span>
      <a href="${esc(a.links[p].url)}" target="_blank" rel="noopener noreferrer">${esc(a.links[p].url)}</a>
      ${a.links[p].status === 'verified' ? '<span class="st ok">Verified</span>' : '<span class="st wait">Unverified</span>'}
      <button type="button" class="btn line" data-verify="${p}" data-to="${a.links[p].status === 'verified' ? '0' : '1'}">${a.links[p].status === 'verified' ? 'Unmark' : 'Mark verified'}</button>
      ${p === 'youtube' && a.links[p].status === 'verified' ? `<button type="button" class="btn line" data-youtube="1">Fetch from YouTube</button>${data?.youtubeFetch ? '' : `<span style="color:var(--mute)">${esc(YOUTUBE_KEY_MISSING)}</span>`}` : ''}</div>`).join('')}</div>
    <b>Audience figures</b>
    <div class="adinternal"><b>${esc(a.internal.lines[0] ?? INTERNAL_LABEL)}</b>${a.internal.lines.slice(1).map((line) => `<span>${esc(line)}</span>`).join('')}</div>
    ${ENGAGEMENT_PLATFORMS.map(platform).join('')}
    <fieldset class="adplat"><legend>Career</legend><div class="adgrid">${CAREER_FIELDS.map(([k, label]) => num(`c.${k}`, label, st ? st.career[k] : null)).join('')}
      <label>All figures last checked on<input data-f="collectedOn" type="date" value="${esc(st?.collectedOn ?? '')}"></label></div></fieldset>
    <label>Sources for the career figures, one web address per line<textarea data-f="sources" rows="3">${esc((st?.sources ?? []).join('\n'))}</textarea></label>
    <div><button class="btn dark" type="submit">Save figures</button></div>
  </form></td></tr>`;
}

function drawAccounts(): void {
  if (!data) return;
  const q = $<HTMLInputElement>('#adFind').value.trim().toLowerCase();
  const rows = data.accounts.filter((a) => !q || [a.artistName, a.legalName, a.email, a.artistId].some((v) => v.toLowerCase().includes(q)));
  $('#adUsers tbody').innerHTML = rows.length === 0
    ? '<tr><td colspan="9" style="color:var(--mute)">No account matches.</td></tr>'
    : rows.map((a) => `<tr><td>${esc(a.artistName)}${a.isAdmin ? ' <span class="st ok">Admin</span>' : ''}</td><td>${esc(a.legalName)}</td><td>${esc(a.email)}</td>
        <td><span class="mono">${esc(a.artistId)}</span></td><td>${esc(a.role)}</td><td class="num">${a.songs}</td><td>${esc(a.joined ? when(a.joined) : '')}</td>
        <td title="${esc(INTERNAL_LABEL)}">${a.internal.measure === null ? 'Not measured' : `${a.internal.measure} (${esc(a.internal.band ?? '')} band)`}</td>
        <td><button type="button" class="x" data-account="${esc(a.artistId)}">${openId === a.artistId ? 'Close' : 'Profiles and figures'}</button></td></tr>${openId === a.artistId ? accountPanel(a) : ''}`).join('');
}

/** Puts an account the server sent back after a change into the list, and redraws. */
function replaceAccount(next: AdminAccount): void {
  if (!data) return;
  data.accounts = data.accounts.map((a) => (a.artistId === next.artistId ? { ...next, joined: a.joined } : a));
  drawAccounts();
}

async function load(): Promise<void> {
  if (!ctx.user?.isAdmin) { go('dashboard'); return; }
  try { data = await ctx.backend.adminOverview(); } catch (err) { toast((err as Error).message); return; }
  const t = data.totals;
  const kpi = (label: string, n: number) => `<div class="kpi"><small>${label}</small><b>${n}</b></div>`;
  $('#adKpis').innerHTML = kpi('Accounts', t.accounts) + kpi('New this week', t.newAccountsThisWeek) + kpi('Songs', t.songs) + kpi('Signed split sheets', t.signed)
    + kpi('Waiting for approval', t.waiting) + kpi('Songs changed today', t.songsChangedToday);
  drawAccounts();
  $('#adSongs tbody').innerHTML = data.songs.length === 0
    ? '<tr><td colspan="8" style="color:var(--mute)">No songs yet.</td></tr>'
    : data.songs.map((s) => { const [cls, label] = STATUS_TAG[s.status]; return `<tr><td>${esc(s.title)}</td><td>${esc(s.album || 'Single')}</td><td>${esc(s.owner)}</td>
        <td><span class="st ${cls}">${label}</span></td><td class="num">${s.people}</td><td class="num">${s.projects}</td><td><span class="mono">${esc(s.songCode)}</span></td><td>${esc(when(s.updated))}</td></tr>`; }).join('');
}

export function startAdmin(): void {
  onShow('admin', load);
  $('#adFind').addEventListener('input', drawAccounts);
  $('#adUsers').addEventListener('click', async (e) => {
    const target = e.target as HTMLElement;
    const account = target.closest<HTMLElement>('[data-account]')?.dataset.account;
    if (account) { openId = openId === account ? null : account; drawAccounts(); return; }
    const verify = target.closest<HTMLElement>('[data-verify]');
    const artistId = target.closest<HTMLElement>('[data-standing-for]')?.dataset.standingFor;
    if (target.closest('[data-youtube]') && artistId) {
      // Without a key on the server the button explains what is missing instead of calling out.
      if (!data?.youtubeFetch) { toast(YOUTUBE_KEY_MISSING); return; }
      try { replaceAccount(await ctx.backend.adminFetchYouTube(artistId)); toast('YouTube figures fetched'); }
      catch (err) { toast((err as Error).message); }
      return;
    }
    if (!verify || !artistId) return;
    try {
      replaceAccount(await ctx.backend.adminVerifyLink(artistId, verify.dataset.verify as LinkPlatform, verify.dataset.to === '1'));
      toast(verify.dataset.to === '1' ? 'Marked verified' : 'Unmarked');
    } catch (err) { toast((err as Error).message); }
  });
  $('#adUsers').addEventListener('submit', async (e) => {
    const form = (e.target as HTMLElement).closest<HTMLFormElement>('form[data-standing-for]');
    if (!form) return;
    e.preventDefault();
    const value = (f: string): string => form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-f="${f}"]`)?.value.trim() ?? '';
    const number = (f: string): number | null => (value(f) === '' ? null : Number(value(f).replace(/[,\s]/g, '')));
    const standing = {
      collectedOn: value('collectedOn'),
      platforms: Object.fromEntries(ENGAGEMENT_PLATFORMS.map((p) => [p, { audience: number(`p.${p}.audience`), ...Object.fromEntries(PLATFORM_RECENT[p].map((r) => [r, number(`p.${p}.${r}`)])),
        collectedOn: value(`p.${p}.collectedOn`), source: value(`p.${p}.source`) }])),
      career: Object.fromEntries(CAREER_FIELDS.map(([k]) => [k, k === 'firstReleaseYear' ? number(`c.${k}`) : number(`c.${k}`) ?? 0])),
      sources: value('sources').split(/\s*\n\s*/).filter(Boolean),
    } as unknown as Standing;
    try {
      replaceAccount(await ctx.backend.adminSaveStanding(form.dataset.standingFor!, standing));
      toast('Figures saved');
    } catch (err) { toast((err as Error).message); }
  });
  // The tab appears only for an administrator, whichever screen they land on after signing in.
  const tab = $('#adminTab');
  for (const view of ['dashboard', 'collaborate', 'identify', 'verify', 'messages', 'profile', 'admin'])
    onShow(view, () => { tab.hidden = !ctx.user?.isAdmin; });
}
