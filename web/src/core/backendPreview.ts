/**
 * Stand-in for the server when the page is opened on its own (for example as a shared
 * preview). It follows the same rules but keeps everything in memory with example
 * people, so nothing is saved and nothing is sent to anyone.
 */
import type { Activity, Backend, Evidence, PersonInput, User, WorkDetail, WorkEvent } from './api.ts';
import { MAX_PARTS_LINE, PARTS_EVENT, PARTS_OK_EVENT, TOO_MANY_CHOICES, choicesFromEvents, contributionOf, noChoices, parseChoices, partsConfirmation, partsEventText, partsOkText, sameChoices, taggedPartsOf } from './contribution.ts';
import { fullyApproved, hasShare, personStatus, sendProblem, type Decision, type WorkStatus } from './splits.ts';
import { LINK_PLATFORMS, bandOfAccount, changeLinks, emptyCareer, emptyLinks, emptyStanding, linkProblem, type Band } from './standing.ts';
import { producerPoolOf, readOptions, suggestSplit, suggestionEventText } from './suggest.ts';
import { sameName } from './contribution.ts';
import { DID_EVENT, DID_ITEMS, DID_OFF_EVENT, DID_OK_EVENT, DID_SIZES, PRODUCERS_EVENT, PRODUCERS_OK_EVENT, agreementFromEvents, capSize, didFromEvents, didOffText, didOkText, didText,
  producersOkText, producersText, readShares } from './work.ts';

interface Row extends PersonInput { decision: Decision }
interface Work { id: string; title: string; album: string; status: WorkStatus; owner: string; rows: Row[]; messages: { author: string; email: string; body: string; time: number }[]; events: WorkEvent[]; updatedAt: number }

const HOUR = 3_600_000;
const t0 = Date.now();
let user: User = { id: 1, email: 'nova@example.com', artistId: 'ST-7K2Q-9FX8', artistName: 'Nova Kane', legalName: 'Naomi K. Ellison', role: 'Artist', pro: 'ASCAP', ipi: '00512 34 67 89', publisher: 'Kane Songs', publisherIpi: '00698 11 20 45', isni: '', phone: '+1 555 0142',
  // Example links and figures, so the Profile page has something to describe.
  links: { ...emptyLinks(), spotify: { url: 'https://open.spotify.com/artist/example-nova-kane', status: 'verified' }, youtube: { url: 'https://www.youtube.com/@example-nova-kane', status: 'verified' },
    instagram: { url: 'https://www.instagram.com/example.nova.kane', status: 'unverified' } },
  standing: { ...emptyStanding(), collectedOn: '2026-12-01', platforms: { ...emptyStanding().platforms,
      spotify: { audience: 310_000, monthlyListeners: 1_200_000, collectedOn: '2026-12-01', source: 'Supplied by the artist' },
      youtube: { audience: 240_000, recentViews: 900_000, recentInteractions: 31_000, collectedOn: '2026-12-01', source: 'YouTube Data API' },
      instagram: { audience: 450_000, avgInteractionsPerPost: 9_000, collectedOn: '2026-12-01', source: 'Typed in' } },
    career: { ...emptyCareer(), firstReleaseYear: 2021, studioAlbums: 1, eps: 2 } } };
/** Example audience bands of the other example people. Internal: used by the formula, never shown. */
const EXAMPLE_BANDS: Record<string, Band> = { 'halcyon@example.com': 'upper' };
const bandFor = (email: string): Band | null => (email === user.email ? bandOfAccount(user.links, user.standing, 2026) : EXAMPLE_BANDS[email] ?? null);
let signedIn = false;

const row = (artistName: string, legalName: string, role: string, writerShare: number, masterShare: number, email: string, decision: Decision): Row =>
  ({ artistName, legalName, role, writerShare, masterShare, email, decision });
const ev = (hoursAgo: number, type: string, text: string): WorkEvent => ({ time: t0 - hoursAgo * HOUR, type, text, hash: 'example' });

const works: Work[] = [
  { id: 'night-signal', title: 'Night Signal', album: 'Afterglow', status: 'sent', owner: user.email, updatedAt: t0 - HOUR,
    rows: [row('Nova Kane', 'Naomi K. Ellison', 'Artist', 40, 50, 'nova@example.com', 'approved'), row('Lil Vanta', 'Devon A. Marsh', 'Featured Artist', 25, 20, 'vanta@example.com', 'approved'),
      row('DJ Halcyon', 'Halvard Lindqvist', 'Producer', 20, 30, 'halcyon@example.com', 'approved'), row('Riko Santos', 'Ricardo Santos', 'Songwriter', 15, 0, 'riko@example.com', 'none')],
    messages: [{ author: 'Nova Kane', email: 'nova@example.com', body: 'Splits for Night Signal are ready. Please check your share and legal name, then approve.', time: t0 - 20 * HOUR },
      { author: 'Riko Santos', email: 'riko@example.com', body: 'Change request: The log shows four guitar takes on my side. 20% on songwriting, please.', time: t0 - 2 * HOUR }],
    events: [ev(30, 'CREATE', 'Nova Kane created "Night Signal" on "Afterglow"'), ev(21, 'SEND', 'Nova Kane sent the split sheet for approval'), ev(5, 'APPROVE', 'DJ Halcyon (Halvard Lindqvist) approved the split: writer 20%, master 30%'),
      ev(2, 'REQUEST', 'Riko Santos asked for a change: The log shows four guitar takes on my side. 20% on songwriting, please.')] },
  { id: 'low-orbit', title: 'Low Orbit', album: 'Afterglow', status: 'signed', owner: user.email, updatedAt: t0 - 50 * HOUR,
    rows: [row('Nova Kane', 'Naomi K. Ellison', 'Artist', 50, 60, 'nova@example.com', 'approved'), row('DJ Halcyon', 'Halvard Lindqvist', 'Producer', 50, 40, 'halcyon@example.com', 'approved')],
    messages: [], events: [ev(90, 'CREATE', 'Nova Kane created "Low Orbit" on "Afterglow"'), ev(50, 'SIGNED', 'Everyone with a share approved. The split sheet is signed.')] },
  { id: 'glass-hours', title: 'Glass Hours', album: '', status: 'sent', owner: 'mara@example.com', updatedAt: t0 - 8 * HOUR,
    rows: [row('Mara Voss', 'Mara E. Voss', 'Artist', 60, 70, 'mara@example.com', 'approved'), row('Nova Kane', 'Naomi K. Ellison', 'Featured Artist', 40, 30, 'nova@example.com', 'none')],
    messages: [{ author: 'Mara Voss', email: 'mara@example.com', body: 'Sent you the Glass Hours split. Shout if anything looks off.', time: t0 - 8 * HOUR }],
    events: [ev(9, 'CREATE', 'Mara Voss created "Glass Hours"'), ev(8, 'SEND', 'Mara Voss sent the split sheet for approval')] },
  // A draft with everyone added and no shares yet: the place to try "Suggest a split".
  { id: 'first-light', title: 'First Light', album: '', status: 'draft', owner: user.email, updatedAt: t0 - 4 * HOUR,
    rows: [row('Nova Kane', 'Naomi K. Ellison', 'Artist', 0, 0, 'nova@example.com', 'none'), row('DJ Halcyon', 'Halvard Lindqvist', 'Producer', 0, 0, 'halcyon@example.com', 'none'),
      row('Riko Santos', 'Ricardo Santos', 'Songwriter', 0, 0, 'riko@example.com', 'none')],
    messages: [], events: [ev(6, 'CREATE', 'Nova Kane created "First Light"'), ev(4, 'SPLIT', 'Nova Kane set the split (songwriting/recording): Nova Kane 0/0, DJ Halcyon 0/0, Riko Santos 0/0'),
      // "What each person did": one confirmed, one waiting for someone else to confirm it.
      ev(3, 'DID', didText({ id: 'a1a1a1a1a1a1', who: 'DJ Halcyon', item: 'beat', size: 'main', by: 'DJ Halcyon' })), ev(2.5, 'DID_OK', didOkText('a1a1a1a1a1a1', 'Nova Kane', { who: 'DJ Halcyon', item: 'beat' })),
      ev(2, 'DID', didText({ id: 'b2b2b2b2b2b2', who: 'Riko Santos', item: 'hook', size: 'main', by: 'Riko Santos' }))] },
  { id: 'paper-planes', title: 'Paper Planes II', album: '', status: 'draft', owner: user.email, updatedAt: t0 - 100 * HOUR,
    rows: [row('Nova Kane', 'Naomi K. Ellison', 'Artist', 100, 100, 'nova@example.com', 'none')], messages: [], events: [ev(100, 'CREATE', 'Nova Kane created "Paper Planes II"')] },
];

/** Example of what the plugin uploads, shown on Night Signal only. */
const exampleEvidence: Evidence = {
  syncedAt: t0 - HOUR, logIntact: true, logEntries: 64, chainHead: 'c6e07b9a41b803d5d13f52c477aae8100be49c268a401f3b2c9db06e9f2ca71e',
  splitsLocked: true, sessionSeconds: 14_760, recordSeconds: 2_004,
  tracks: [
    { trackName: 'Lead Vox', person: 'Nova Kane', signalSeconds: 3120, recordSeconds: 860, takes: 3 },
    { trackName: 'Feature', person: 'Lil Vanta', signalSeconds: 1410, recordSeconds: 365, takes: 2 },
    { trackName: '808 Drums', person: 'DJ Halcyon', signalSeconds: 5200, recordSeconds: 192, takes: 1 },
    { trackName: 'Guitar', person: 'Riko Santos', signalSeconds: 2230, recordSeconds: 587, takes: 4 },
  ],
  projects: [], takes: [], project: { fileName: 'Night Signal.logicx', sha: '0be49c26d13f52c477aae810c6e07b9a41b803d58a401f3b2c9db06e9f2ca71e', daw: 'Logic Pro', time: t0 - 2 * HOUR },
  bounces: [{ num: 1, time: t0 - 3 * HOUR, durationSecs: 192, fpId: 'c6e07b9a'.padEnd(64, '0'), fileSha: '', stems: [
    { trackName: 'Lead Vox', person: 'Nova Kane', fpId: 'd13f52c4'.padEnd(64, '0') }, { trackName: 'Feature', person: 'Lil Vanta', fpId: '8a401f3b'.padEnd(64, '0') },
    { trackName: '808 Drums', person: 'DJ Halcyon', fpId: '77aae810'.padEnd(64, '0') }, { trackName: 'Guitar', person: 'Riko Santos', fpId: '2c9db06e'.padEnd(64, '0') }] }],
};

/** What the plugin uploaded for First Light: two bounces; only the last one counts towards a suggestion. */
const firstLightEvidence: Evidence = {
  syncedAt: t0 - 4 * HOUR, logIntact: true, logEntries: 41, chainHead: '5d13f52c477aae8100be49c268a401f3b2c9db06e9f2ca71ec6e07b9a41b803d', splitsLocked: false, sessionSeconds: 9_840, recordSeconds: 1_310,
  tracks: [
    { trackName: 'Lead Vox', person: 'Nova Kane', signalSeconds: 2100, recordSeconds: 640, takes: 5 },
    { trackName: '808 + Drums', person: 'DJ Halcyon', signalSeconds: 4100, recordSeconds: 0, takes: 0 },
    { trackName: 'Keys', person: 'DJ Halcyon', signalSeconds: 3900, recordSeconds: 210, takes: 2 },
    { trackName: 'Hook', person: 'Riko Santos', signalSeconds: 900, recordSeconds: 260, takes: 3 },
    { trackName: 'Scratch Guitar', person: 'Riko Santos', signalSeconds: 700, recordSeconds: 200, takes: 6 },
  ],
  projects: [], takes: [], project: null,
  bounces: [
    { num: 1, time: t0 - 9 * HOUR, durationSecs: 171, fpId: 'a1'.padEnd(64, '0'), fileSha: '', stems: [
      { trackName: 'Lead Vox', person: 'Nova Kane', fpId: 'a2'.padEnd(64, '0') }, { trackName: 'Scratch Guitar', person: 'Riko Santos', fpId: 'a3'.padEnd(64, '0') }] },
    { num: 2, time: t0 - 5 * HOUR, durationSecs: 184, fpId: 'b1'.padEnd(64, '0'), fileSha: '', mix: { audibleSeconds: 183.4, levelDb: -13.8, peakDb: -0.4, energy: 7.62 }, stems: [
      { trackName: 'Lead Vox', person: 'Nova Kane', fpId: 'b2'.padEnd(64, '0'), audibleSeconds: 141.2, levelDb: -16.1, peakDb: -2.3, coverage: 0.767, energyShare: 0.3311, energy: 3.4662 },
      { trackName: '808 + Drums', person: 'DJ Halcyon', fpId: 'b3'.padEnd(64, '0'), audibleSeconds: 176.5, levelDb: -15.2, peakDb: -1.1, coverage: 0.959, energyShare: 0.5092, energy: 5.3302 },
      { trackName: 'Keys', person: 'DJ Halcyon', fpId: 'b4'.padEnd(64, '0'), audibleSeconds: 122.4, levelDb: -21.6, peakDb: -9.8, coverage: 0.665, energyShare: 0.0809, energy: 0.8468 },
      { trackName: 'Hook', person: 'Riko Santos', fpId: 'b5'.padEnd(64, '0'), audibleSeconds: 48.6, levelDb: -17.9, peakDb: -4.0, coverage: 0.264, energyShare: 0.0753, energy: 0.7882 },
      { trackName: 'Scratch Guitar', person: 'Riko Santos', fpId: '', audibleSeconds: 0, levelDb: null, peakDb: null, coverage: 0, energyShare: 0, energy: 0 }] }],
};
const evidenceFor = (id: string): Evidence | null => (id === 'night-signal' ? exampleEvidence : id === 'first-light' ? firstLightEvidence : null);

/** The example people's Artist IDs, so the split sheet can show them and a song can be handed over. */
const ARTIST_IDS: Record<string, string> = { 'mara@example.com': 'ST-MARA-V0S5', 'vanta@example.com': 'ST-V4NT-A00W', 'halcyon@example.com': 'ST-HA1C-Y0N1', 'riko@example.com': 'ST-R1K0-S4NV' };
const artistIdOf = (email: string): string => (email === user.email ? user.artistId : ARTIST_IDS[email] ?? '');

function find(id: string): Work {
  const w = works.find((x) => x.id === id);
  if (!w) throw new Error('Song not found');
  return w;
}
function log(w: Work, type: string, text: string): void {
  w.events.push({ time: Date.now(), type, text, hash: 'example' });
  w.updatedAt = Date.now();
}
/** Everyone's input on a song, as the server reads it from the history (work.ts). */
function inputOf(w: Work) {
  const ownerName = w.owner === user.email ? user.artistName : w.rows.find((r) => r.email === w.owner)?.artistName ?? '';
  const did = didFromEvents(w.events, w.rows.map((r) => r.artistName), [ownerName].filter(Boolean));
  const pool = producerPoolOf(w.rows.map((r) => ({ artistName: r.artistName, role: r.role, isOwner: r.email === w.owner })), did);
  return { did, pool, agreement: agreementFromEvents(w.events, pool) };
}
const youAre = (w: Work): string => w.rows.find((r) => r.email === user.email)?.artistName ?? (w.owner === user.email ? user.artistName : '');
const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
function draftOnly(w: Work): void { if (w.status !== 'draft') throw new Error('This can only be changed while the split is a draft'); }

function detail(w: Work): WorkDetail {
  const mine = w.rows.find((r) => r.email === user.email);
  const sent = w.status === 'sent';
  const input = inputOf(w);
  return {
    did: input.did, producerAgreement: input.agreement, producerPool: input.pool, youAre: youAre(w),
    id: w.id, title: w.title, album: w.album, status: w.status, isOwner: w.owner === user.email,
    songCode: 'SG-4MPT-2K7M', ownerName: w.owner === user.email ? user.artistName : w.rows.find((r) => r.email === w.owner)?.artistName ?? 'Mara Voss', ownerArtistId: artistIdOf(w.owner),
    ownerStated: true, youOwn: w.owner === user.email, isrc: '', iswc: '', splitVersion: 1,
    sources: w.id === 'night-signal' ? [{ artistName: 'Nova Kane', isOwner: true, syncedAt: t0 - HOUR, logIntact: true, logEntries: 64, tracks: 4, takes: 10, bounces: 1 }]
      : w.id === 'first-light' ? [{ artistName: 'Nova Kane', isOwner: true, syncedAt: t0 - 4 * HOUR, logIntact: true, logEntries: 41, tracks: 5, takes: 16, bounces: 2 }] : [],
    people: w.rows.map((r) => r.artistName), yourWriterShare: mine ? mine.writerShare : null,
    awaiting: sent ? w.rows.filter((r) => hasShare(r) && r.decision !== 'approved').length : 0,
    needsYou: sent && !!mine && mine.decision === 'none' && hasShare(mine), updatedAt: w.updatedAt,
    rows: w.rows.map(({ decision, ...r }) => ({ ...r, artistId: r.artistId || artistIdOf(r.email), status: personStatus(w.status, decision, hasShare(r)), hasAccount: true })),
    yourDecision: mine ? mine.decision : null,
    openRequest: openRequest(w),
    messages: w.messages.map((m, i) => ({ id: i, author: m.author, mine: m.email === user.email, body: m.body, time: m.time })),
    events: w.events, chainIntact: true, evidence: evidenceFor(w.id),
  };
}
/** The latest change request not yet marked as handled, as the server works it out from the history. */
function openRequest(w: Work): WorkDetail['openRequest'] {
  for (let i = w.events.length - 1; i >= 0; i--) {
    const e = w.events[i], cut = e.text.indexOf(' asked for a change: ');
    if (e.type === 'REQUEST_DONE') return null;
    if (e.type === 'REQUEST') return cut < 0 ? null : { artistName: e.text.slice(0, cut), text: e.text.slice(cut + 21), time: e.time };
  }
  return null;
}
function signIfComplete(w: Work): void {
  if (fullyApproved(w.rows.map((r) => ({ share: hasShare(r), decision: r.decision })))) {
    w.status = 'signed';
    log(w, 'SIGNED', 'Everyone with a share approved. The split sheet is signed.');
  }
}

export const previewBackend: Backend = {
  mode: 'preview',
  me: async () => (signedIn ? user : null),
  register: async () => { signedIn = true; return user; },
  login: async () => { signedIn = true; return user; },
  logout: async () => { signedIn = false; },
  saveProfile: async (profile) => (user = { ...user, ...profile }),
  works: async () => [...works].sort((a, b) => b.updatedAt - a.updatedAt).map(detail),
  activity: async (): Promise<Activity[]> =>
    works.flatMap((w) => w.events.map((e) => ({ work: w.title, time: e.time, text: e.text }))).sort((a, b) => b.time - a.time).slice(0, 12),
  createWork: async ({ title, album, copyFrom }) => {
    if (!title.trim()) throw new Error('Title is required');
    const source = copyFrom ? find(copyFrom) : null;
    const w: Work = { id: `w${Date.now()}`, title: title.trim(), album: album.trim(), status: 'draft', owner: user.email, messages: [], events: [], updatedAt: Date.now(),
      rows: source ? source.rows.map((r) => ({ ...r, decision: 'none' as Decision })) : [row(user.artistName, user.legalName, user.role, 100, 100, user.email, 'none')] };
    log(w, 'CREATE', `${user.artistName} created "${w.title}"${w.album ? ` on "${w.album}"` : ''}`);
    works.push(w);
    return detail(w);
  },
  updateWork: async (id, { title, album }) => {
    const w = find(id);
    if (!title.trim()) throw new Error('Title is required');
    w.title = title.trim(); w.album = album.trim();
    log(w, 'FILE', `${user.artistName} filed this as "${w.title}"${w.album ? ` on "${w.album}"` : ' (single)'}`);
    return detail(w);
  },
  work: async (id) => detail(find(id)),
  setOwner: async (id, artistId) => {
    const w = find(id);
    const next = w.rows.find((r) => (r.artistId || artistIdOf(r.email)) === artistId);
    if (!next) throw new Error('No account has that Artist ID. The owner needs to sign up first.');
    w.owner = next.email;
    log(w, 'OWNER', `${user.artistName} stated that ${next.artistName} (${next.legalName}) owns this song`);
    return detail(w);
  },
  deleteWork: async (id) => { const i = works.findIndex((x) => x.id === id); if (i >= 0) works.splice(i, 1); },
  exportMyData: async () => ({ profile: user, songs: works.map(detail) }),
  deleteAccount: async () => { throw new Error('Deleting an account needs the server. This is the preview.'); },
  savePeople: async (id, people, fromSuggestion) => {
    const w = find(id);
    if (w.status === 'signed') throw new Error('This split sheet is signed and can no longer be changed');
    w.rows = people.map((p) => ({ ...p, email: p.email.trim().toLowerCase(), decision: 'none' as Decision }));
    w.status = 'draft';
    log(w, 'SPLIT', `${user.artistName} set the split (songwriting/recording): ${people.map((p) => `${p.artistName} ${p.writerShare}/${p.masterShare}`).join(', ')}`);
    if (fromSuggestion) log(w, 'SUGGEST', suggestionEventText(user.artistName, fromSuggestion, people));
    return detail(w);
  },
  suggestSplit: async (id, request) => {
    const w = find(id);
    if (w.owner !== user.email) throw new Error('Only the owner, or the person who started this song, can ask for a suggested split');
    if (w.status !== 'draft') throw new Error('A split can only be suggested while the sheet is a draft');
    const options = readOptions(request.options);
    if (typeof options === 'string') throw new Error(options);
    const given = request.parts !== undefined || request.credits !== undefined;
    const sent = given ? parseChoices({ parts: request.parts ?? [], credits: request.credits ?? [] }) : null;
    if (given && !sent) throw new Error('The choices about who wrote each part cannot be read');
    const sheet = w.rows.map((r) => ({ artistName: r.artistName, role: r.role, artistId: r.artistId || artistIdOf(r.email), isOwner: r.email === w.owner, band: bandFor(r.email), writerShare: r.writerShare, masterShare: r.masterShare }));
    const remembered = choicesFromEvents(w.events) ?? noChoices();
    const input = inputOf(w);
    const contribution = contributionOf(sheet, evidenceFor(w.id), sent ?? remembered, input.did);
    const events = [...w.events];
    if (sent && !sameChoices(contribution.choices, remembered)) {
      const line = partsEventText(user.artistName, contribution.choices);
      if (line.length > MAX_PARTS_LINE) throw new Error(TOO_MANY_CHOICES);
      log(w, PARTS_EVENT, line);
    }
    return suggestSplit(sheet, contribution, options, partsConfirmation(events, contribution.finalBounce, contribution.people.filter((p) => p.parts.length > 0).map((p) => p.artistName)), input.agreement);
  },
  claimDid: async (id, claim) => {
    const w = find(id); draftOnly(w);
    const me = youAre(w);
    if (!me) throw new Error('You are not on this split sheet');
    const who = w.rows.find((r) => sameName(r.artistName, claim.who))?.artistName;
    if (!who) throw new Error('Choose someone on the split sheet');
    if (!sameName(who, me) && w.owner !== user.email) throw new Error('You can say what you did yourself. Ask whoever manages the song to add it for someone else.');
    if (!DID_ITEMS.includes(claim.item) || !DID_SIZES.includes(claim.size)) throw new Error('Choose what they did, and how much');
    if (inputOf(w).did.some((d) => sameName(d.who, who) && d.item === claim.item)) throw new Error(`That is already there for ${who}. Confirm or withdraw it instead.`);
    log(w, DID_EVENT, didText({ id: newId(), who, item: claim.item, size: capSize(claim.item, claim.size), by: me }));
    return detail(w);
  },
  confirmDid: async (id, claimId) => {
    const w = find(id); draftOnly(w);
    const me = youAre(w), claim = inputOf(w).did.find((d) => d.id === claimId);
    if (!claim) throw new Error('That is no longer there');
    if (sameName(claim.who, me)) throw new Error('Someone else on the song has to confirm what you did.');
    if (claim.confirmedBy.some((n) => sameName(n, me))) throw new Error('You have already confirmed this.');
    log(w, DID_OK_EVENT, didOkText(claim.id, me, claim));
    return detail(w);
  },
  withdrawDid: async (id, claimId) => {
    const w = find(id); draftOnly(w);
    const claim = inputOf(w).did.find((d) => d.id === claimId);
    if (!claim) throw new Error('That is no longer there');
    log(w, DID_OFF_EVENT, didOffText(claim.id, youAre(w), claim));
    return detail(w);
  },
  proposeProducers: async (id, raw) => {
    const w = find(id); draftOnly(w);
    const { pool } = inputOf(w), shares = readShares(raw);
    if (typeof shares === 'string') throw new Error(shares);
    if (shares.length !== pool.length || shares.some((x) => !pool.some((n) => sameName(n, x.name)))) throw new Error(`Name every producer in the producer portion, and only them: ${pool.join(', ')}`);
    log(w, PRODUCERS_EVENT, producersText(newId(), youAre(w), shares));
    return detail(w);
  },
  agreeProducers: async (id, proposalId) => {
    const w = find(id); draftOnly(w);
    const { agreement } = inputOf(w), me = youAre(w);
    if (!agreement || agreement.id !== proposalId) throw new Error("That proposal has been replaced.");
    if (!agreement.shares.some((x) => sameName(x.name, me))) throw new Error('Only a producer it names can agree to it');
    log(w, PRODUCERS_OK_EVENT, producersOkText(agreement.id, me));
    return detail(w);
  },
  confirmParts: async (id) => {
    const w = find(id), mine = w.rows.find((r) => r.email === user.email);
    if (!mine) throw new Error('You are not on this split sheet');
    const tagged = taggedPartsOf(evidenceFor(w.id), { artistName: mine.artistName });
    if (!tagged) throw new Error('No part is tagged to you in the final bounce.');
    if (partsConfirmation(w.events, tagged.bounce, [mine.artistName]).confirmed.length > 0) throw new Error('You have already confirmed the parts tagged to you in this bounce.');
    log(w, PARTS_OK_EVENT, partsOkText(mine.artistName, tagged.bounce.num));
    return detail(w);
  },
  saveLinks: async (urls) => {
    for (const p of LINK_PLATFORMS) { const problem = linkProblem(p, urls[p] ?? ''); if (problem) throw new Error(problem); }
    return (user = { ...user, links: changeLinks(user.links, urls) });
  },
  adminVerifyLink: async () => { throw new Error('The admin screen needs the server. This is the preview.'); },
  adminSaveStanding: async () => { throw new Error('The admin screen needs the server. This is the preview.'); },
  adminFetchYouTube: async () => { throw new Error('The admin screen needs the server. This is the preview.'); },
  send: async (id) => {
    const w = find(id);
    const problem = sendProblem(detail(w).rows);
    if (problem) throw new Error(problem);
    w.status = 'sent';
    for (const r of w.rows) if (r.email === user.email) r.decision = 'approved';
    log(w, 'SEND', `${user.artistName} sent the split sheet for approval`);
    signIfComplete(w);
    return detail(w);
  },
  decide: async (id, decision) => {
    const w = find(id), mine = w.rows.find((r) => r.email === user.email);
    if (!mine || w.status !== 'sent') throw new Error('This split sheet is not waiting for you');
    mine.decision = decision;
    log(w, decision === 'approved' ? 'APPROVE' : 'DECLINE', `${user.artistName} (${user.legalName}) ${decision} the split: writer ${mine.writerShare}%, master ${mine.masterShare}%`);
    signIfComplete(w);
    return detail(w);
  },
  pluginKeys: async () => [],
  createPluginKey: async () => { throw new Error('Plugin keys need the server. This is the preview.'); },
  revokePluginKey: async () => [],
  fingerprints: async () => [],
  signatures: async () => [],
  pairCode: async () => { throw new Error('Linking a computer needs the server. This is the preview.'); },
  linkRequest: async () => { throw new Error('Linking a computer needs the server. This is the preview.'); },
  decideLink: async () => { throw new Error('Linking a computer needs the server. This is the preview.'); },
  lookupArtist: async () => { throw new Error('Finding your details needs the server. This is the preview.'); },
  lookupDetails: async () => { throw new Error('Finding your details needs the server. This is the preview.'); },
  saveAutofill: async () => { throw new Error('Finding your details needs the server. This is the preview.'); },
  adminOverview: async () => { throw new Error('The admin screen needs the server. This is the preview.'); },
  uploadReceipt: async () => { throw new Error('Uploading a receipt needs the server. This is the preview.'); },
  artist: async () => { throw new Error('Looking up an Artist ID needs the server. This is the preview.'); },
  fingerprintDetails: async () => { throw new Error('Details need the server. This is the preview.'); },
  fingerprintData: async () => new ArrayBuffer(0),
  requestChange: async (id, text) => {
    const w = find(id);
    if (w.owner === user.email) throw new Error('You can change the split yourself.');
    if (!text.trim()) throw new Error('Say what should change.');
    w.messages.push({ author: user.artistName, email: user.email, body: `Change request: ${text.trim()}`, time: Date.now() });
    log(w, 'REQUEST', `${user.artistName} asked for a change: ${text.trim()}`);
    return detail(w);
  },
  markRequestHandled: async (id) => {
    const w = find(id);
    log(w, 'REQUEST_DONE', `${user.artistName} marked the change request as handled`);
    return detail(w);
  },
  postMessage: async (id, body) => {
    const w = find(id);
    w.messages.push({ author: user.artistName, email: user.email, body, time: Date.now() });
    w.updatedAt = Date.now();
    return detail(w);
  },
};
