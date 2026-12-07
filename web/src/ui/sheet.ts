import type { Evidence, PersonInput, WorkDetail } from '../core/api.ts';
import { CREDIT_SIZES, CREDIT_SIZE_LABEL, CREDIT_WHATS, CREDIT_WHAT_LABEL, PERFORMED_ONLY_LABEL, doubleTagNote, doubleTagsOf, eventWords, finalBounceOf, partsConfirmation, sameName, taggedPartsOf,
  type Choices, type CreditSize, type CreditWhat, type Part, type Side, type WrittenBy } from '../core/contribution.ts';
import { DEFAULT_OPTIONS, type FromSuggestion, type SuggestOptions, type Suggestion } from '../core/suggest.ts';
import { DID_ITEMS, DID_LABEL, DID_MAX_SIZE, DID_SIZES, DID_SIZE_LABEL, DID_VERB, type DidItem, type DidSize, type WorkOption } from '../core/work.ts';
import { formatLength } from '../core/library.ts';
import { heardInFinalBounce } from '../core/heard.ts';
import { ROLES } from '../core/roles.ts';
import { hasShare, sendProblem, total, type Person, type PersonStatus } from '../core/splits.ts';
import { COLOURS, ctx, initials, STATUS_TAG, when } from './context.ts';
import { byAlbum, NEEDS_ACCOUNT, shareText, signUpLink } from './dashboard.ts';
import { normaliseArtistId } from '../core/artistId.ts';
import { $, esc, toast } from './dom.ts';
import { go, onShow } from './router.ts';

const PERSON_TAG: Record<PersonStatus, [string, string]> = {
  approved: ['ok', 'Approved'], pending: ['wait', 'Pending'], declined: ['bad', 'Declined'], draft: ['idle', 'Not sent'], credit: ['idle', 'Credit only'],
};

let work: WorkDetail | null = null;
let rows: Person[] = [];
let dirty = false;

/** The suggestion panel: the options asked for, and the suggestion that came back (which carries who wrote each part and the writing credits). */
const suggest: { options: SuggestOptions; result: Suggestion | null } = { options: { ...DEFAULT_OPTIONS }, result: null };
/** Set once "Use this split" has filled the sheet, and sent with the next save so the history says where the numbers started. */
let usedSuggestion: FromSuggestion | null = null;

const NOT_SET = 'Shares not set yet.';
const NOT_SET_MANAGER = 'Shares not set yet. Add everyone first, then press "Suggest a split" or type them in.';
const canSuggest = (): boolean => !!work && work.isOwner && work.status === 'draft';

const canEdit = (): boolean => !!work && work.isOwner && work.status !== 'signed';
// Everything a row carries goes back with it (registration details, deal notes), so a website edit keeps them.
const inputs = (): PersonInput[] => rows.map(({ status: _s, hasAccount: _h, ...r }) => r);

function drawRows(): void {
  const off = canEdit() ? '' : ' disabled';
  $('#sheet tbody').innerHTML = rows.map((p, i) => `
    <tr>
      <td><span class="name"><span class="av" style="background:var(${COLOURS[i % COLOURS.length]})">${esc(initials(p.artistName))}</span>
        <input id="sa${i}" data-i="${i}" data-k="artistName" value="${esc(p.artistName)}" aria-label="Artist name" maxlength="80"${off}></span></td>
      <td><input id="sl${i}" data-i="${i}" data-k="legalName" value="${esc(p.legalName)}" placeholder="Add legal name" aria-label="Legal name" maxlength="120"${off}></td>
      <td><input id="se${i}" data-i="${i}" data-k="email" type="email" value="${esc(p.email)}" placeholder="Their email" aria-label="Email" maxlength="254"${off}></td>
      <td><select id="sr${i}" data-i="${i}" data-k="role" aria-label="Role"${off}>${[...new Set([...ROLES, p.role])].map((r) => `<option${r === p.role ? ' selected' : ''}>${esc(r)}</option>`).join('')}</select></td>
      <td class="num"><input id="sw${i}" class="share" data-i="${i}" data-k="writerShare" inputmode="decimal" value="${p.writerShare}" aria-label="Songwriting share percent"${off}></td>
      <td class="num"><input id="sm${i}" class="share" data-i="${i}" data-k="masterShare" inputmode="decimal" value="${p.masterShare}" aria-label="Recording share percent"${off}></td>
      <td><span class="st ${PERSON_TAG[p.status][0]}">${PERSON_TAG[p.status][1]}</span>${p.hasAccount === false && (p.writerShare > 0 || p.masterShare > 0) ? ' <span class="st bad">No account yet: they sign up first</span>' : ''}</td>
      <td>${canEdit() && rows.length > 1 ? `<button type="button" class="x" data-drop="${i}">Remove</button>` : ''}</td>
    </tr>`).join('');
}

function drawActions(): void {
  if (!work) return;
  $('#sumW').textContent = String(total(rows, 'writerShare'));
  $('#sumM').textContent = String(total(rows, 'masterShare'));
  const problem = canEdit() ? sendProblem(rows) : '';
  // A sheet can be saved with nobody's share set; it only has to add up before it is sent.
  const notSet = rows.length > 0 && work.status !== 'signed' && !rows.some(hasShare);
  $('#why').textContent = notSet ? (canSuggest() ? NOT_SET_MANAGER : NOT_SET) : problem;

  const box = $('#sheetActions');
  const hint = (t: string) => `<span class="hint">${t}</span>`;
  if (work.status === 'signed') {
    box.innerHTML = `<button class="btn dark" type="button" data-act="print">Download signed sheet (PDF)</button>${hint('Signed by everyone with a share. This sheet can no longer be changed.')}`;
  } else if (work.isOwner && work.status === 'draft') {
    box.innerHTML = `<button class="btn line" type="button" data-act="save"${dirty ? '' : ' disabled'}>Save</button>
      <button class="btn dark" type="button" data-act="send"${problem ? ' disabled' : ''}>Send for approval</button>
      ${hint('Everyone with a share then approves it from their Home page. Nothing is emailed yet, so you tell them yourself after sending.')}`;
  } else if (work.isOwner) {
    const waiting = rows.filter((p) => p.status === 'pending').map((p) => p.artistName);
    box.innerHTML = (dirty ? '<button class="btn line" type="button" data-act="save">Save changes</button>' : '') +
      `<span class="sendvia"><b>Send them the link to approve:</b>
        <button class="btn dark" type="button" data-act="via-whatsapp">WhatsApp</button><button class="btn line" type="button" data-act="via-text">Text</button>
        <button class="btn line" type="button" data-act="via-email">Email</button><button class="btn line" type="button" data-act="via-copy">Copy link</button></span>` +
      hint(`Sent. Waiting on: ${esc(waiting.join(', ') || `${work.awaiting} ${work.awaiting === 1 ? 'person' : 'people'}`)}. Changing anything withdraws the approvals given so far.`);
  } else if (work.status === 'sent' && work.yourDecision === 'none') {
    box.innerHTML = `<button class="btn ok" type="button" data-act="approved">I agree to this split</button>
      <button class="btn no" type="button" data-act="declined">Decline</button>${REQUEST_BUTTON}${hint('You are agreeing to the whole split, not only your line. Check your legal name and every share first.')}`;
  } else if (work.status === 'sent') {
    box.innerHTML = REQUEST_BUTTON + hint(work.yourDecision === 'approved' ? 'You approved this split. Waiting for the others.' : work.yourDecision === 'declined' ? 'You declined this split. Ask for the change you want.' : 'Waiting for the people with a share to approve.');
  } else {
    box.innerHTML = REQUEST_BUTTON + hint(`${esc(work.ownerName)} is still working on this split.`);
  }
}

const REQUEST_BUTTON = '<button class="btn line" type="button" data-act="request">Request a change</button>';

/** Who can change the split, the latest request waiting for whoever manages it, and the owner section. */
function drawWho(): void {
  if (!work) return;
  const signed = work.status === 'signed';
  // People who cannot edit are told who can, in one line.
  $('#whoEdits').hidden = work.isOwner || signed;
  $('#whoEdits').textContent = `Only ${work.ownerName} can change this split. Ask for a change below.`;
  $('#requestForm').hidden = true;

  const open = work.isOwner ? work.openRequest : null;
  $('#requestBar').hidden = !open;
  if (open) $('#requestText').textContent = `${open.artistName} asked for a change: "${open.text}"`;

  // Owner, and handing the song to someone else on the sheet who has an account.
  $('#ownerName').textContent = `${work.ownerName} · ${work.ownerArtistId}${work.youOwn ? ' (you)' : ''}`;
  const others = work.rows.filter((p) => p.hasAccount && p.artistId && p.artistId !== work!.ownerArtistId);
  const people = [...new Map(others.map((p) => [p.artistId, p])).values()];
  const canHand = work.youOwn && !signed;
  $('#ownerHelp').textContent = signed ? 'This song is signed, so its owner can no longer change.'
    : work.youOwn ? (people.length > 0 ? 'You own this song and manage its split. You can hand it to someone else on the split sheet; they then own it and manage the split.'
        : 'You own this song and manage its split. To hand it to someone else, add them to the split sheet first; they need an account.')
    : work.isOwner ? `${work.ownerName} owns this song now. You started it, so you can still change the split and send it for approval. Only ${work.ownerName} can hand it on or delete it.`
    : `${work.ownerName} owns this song and manages its split.`;
  $('#ownerForm').hidden = !canHand || people.length === 0;
  $('#ownerConfirm').hidden = true;
  $<HTMLSelectElement>('#ownerPick').innerHTML = people.map((p) => `<option value="${esc(p.artistId)}">${esc(p.artistName)}${p.legalName ? ` (${esc(p.legalName)})` : ''}</option>`).join('');
}

function draw(): void {
  if (!work) return;
  $('#workTitle').textContent = work.title;
  const [cls, label] = STATUS_TAG[work.status];
  $('#sheetState').innerHTML = `<span class="st ${cls}">${label}</span>`;
  $('#addRow').hidden = !canEdit();
  $('#suggestOpen').hidden = !canSuggest();
  if (!canEdit()) $('#addById').hidden = true;
  // What prints as the signed sheet: one page with everything a manager or label files.
  const status = work.status === 'signed' ? 'Signed by everyone with a share' : work.status === 'sent' ? 'Sent, not yet signed by everyone' : 'Draft, not sent';
  $('#printSheet').innerHTML = `<h1>Split sheet: ${esc(work.title)}</h1>
    <p>${esc(status)}. Song code ${esc(work.songCode)}. Owner: ${esc(work.ownerName)} (${esc(work.ownerArtistId)}).${work.album ? ` Album: ${esc(work.album)}.` : ''}${work.isrc ? ` ISRC ${esc(work.isrc)}.` : ''}</p>
    <table><thead><tr><th>Artist name</th><th>Legal name</th><th>Artist ID</th><th>Role</th><th>Songwriting %</th><th>Recording %</th><th>Decision</th></tr></thead>
    <tbody>${work.rows.map((p) => `<tr><td>${esc(p.artistName)}</td><td>${esc(p.legalName)}</td><td>${esc(p.artistId || 'no account')}</td><td>${esc(p.role)}</td><td>${p.writerShare}</td><td>${p.masterShare}</td><td>${esc(PERSON_TAG[p.status][1])}</td></tr>`).join('')}</tbody></table>
    <h2>History</h2><ol>${work.events.map((ev) => `<li>${esc(when(ev.time))}: ${esc(eventWords(ev.type, ev.text))}</li>`).join('')}</ol>
    <p>History ${work.chainIntact ? 'intact' : 'ALTERED'}. Last entry seal: ${esc(work.events[work.events.length - 1]?.hash ?? '')}</p>
    <p>Printed from Split Tracker, ${esc(location.origin)}, ${esc(when(Date.now()))}.</p>`;
  drawRows();
  drawActions();

  $<HTMLInputElement>('#ffTitle').value = work.title;
  $<HTMLInputElement>('#ffAlbum').value = work.album;
  $<HTMLInputElement>('#ffIsrc').value = work.isrc;
  $<HTMLInputElement>('#ffIswc').value = work.iswc;
  for (const id of ['#ffTitle', '#ffAlbum', '#ffIsrc', '#ffIswc', '#ffSave']) $<HTMLInputElement>(id).disabled = !work.isOwner;

  $('#songCode').textContent = work.songCode;
  drawWho();

  // Registration details, from each person's profile; session time comes from the plugin
  const hrs = (sec: number) => (sec > 0 ? `${Math.floor(sec / 3600)}h ${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}m` : '—');
  $('#regTable tbody').innerHTML = work.rows.map((p) => `<tr><td>${esc(p.artistName)}</td><td class="mono">${esc(p.artistId || '—')}</td><td>${esc(p.pro || '—')}</td><td>${esc(p.ipi || '—')}</td>
    <td>${esc(p.publisher || '—')}</td><td>${esc(p.publisherIpi || '—')}</td><td>${esc(p.terms || '—')}</td><td class="num">${hrs(p.seconds ?? 0)}</td></tr>`).join('');

  $('#deleteForm').hidden = !work.youOwn || work.status === 'signed';
  $<HTMLInputElement>('#deleteTitle').value = '';

  $('#chain').innerHTML = ctx.backend.mode === 'preview' ? '' : work.chainIntact
    ? '<span class="st ok">History intact</span>' : '<span class="st bad">History has been altered</span>';
  drawEvidence(work.evidence, work.sources);
  $('#history').innerHTML = [...work.events].reverse().map((e) => `<div><span class="ty">${esc(e.type)}</span>${esc(eventWords(e.type, e.text))}<time>${esc(when(e.time))}</time></div>`).join('');
  drawMyParts();
  drawDid();
}

/** "What each person did", and how the producers share the producer portion. Claims count once someone else confirms them. */
function drawDid(): void {
  const card = $('#didCard');
  if (!work) { card.hidden = true; return; }
  const w = work, me = w.youAre, draft = w.status === 'draft';
  card.hidden = !(draft && me) && w.did.length === 0;
  if (card.hidden) return;
  const counted = w.did.filter((d) => d.status === 'counted').length, waiting = w.did.length - counted;
  $('#didState').innerHTML = waiting > 0 ? `<span class="st wait">${waiting} waiting</span>` : counted > 0 ? `<span class="st ok">${counted} confirmed</span>` : '';
  $('#didList').innerHTML = w.did.length === 0 ? '<li class="empty">Nothing added yet.</li>' : w.did.map((d) => {
    const canConfirm = draft && !!me && !sameName(d.who, me) && !d.confirmedBy.some((n) => sameName(n, me));
    const canWithdraw = draft && (w.isOwner || (!!me && (sameName(d.who, me) || sameName(d.by, me))));
    return `<li><span><b>${esc(d.who)}</b> ${esc(DID_VERB[d.item])} (${esc(DID_SIZE_LABEL[d.size].toLowerCase())})
      <small>${d.status === 'counted' ? `Confirmed by ${esc(d.confirmedBy.join(', '))}.` : 'Waiting for someone else on the song to confirm it. Until then it counts for nothing.'}${sameName(d.by, d.who) ? '' : ` Added by ${esc(d.by)}.`}</small></span>
      <span class="st ${d.status === 'counted' ? 'ok' : 'wait'}">${d.status === 'counted' ? 'Counts' : 'Waiting'}</span>
      <span class="acts">${canConfirm ? `<button type="button" class="btn line" data-did-ok="${esc(d.id)}">Confirm</button>` : ''}${canWithdraw ? `<button type="button" class="x" data-did-off="${esc(d.id)}">Withdraw</button>` : ''}</span></li>`;
  }).join('');
  const form = $('#didForm');
  form.hidden = !(draft && me);
  if (!form.hidden) {
    const who = w.isOwner ? w.rows.map((r) => r.artistName) : [me];
    $<HTMLSelectElement>('#didWho').innerHTML = who.map((n) => `<option value="${esc(n)}"${sameName(n, me) ? ' selected' : ''}>${esc(sameName(n, me) ? `${n} (you)` : n)}</option>`).join('');
    const item = $<HTMLSelectElement>('#didItem');
    if (!item.options.length) item.innerHTML = DID_ITEMS.map((i) => `<option value="${i}">${esc(DID_LABEL[i])}</option>`).join('');
    drawDidSizes();
  }
  // The producers' split: only when two or more people are in the producer portion.
  const pool = w.producerPool, ag = w.producerAgreement, box = $('#prodBox');
  box.hidden = pool.length < 2 && !ag;
  if (box.hidden) return;
  $('#prodState').innerHTML = !ag ? '<span>No split proposed yet.</span>'
    : `<span>${esc(ag.shares.map((x) => `${x.name} ${x.share}%`).join(', '))}, proposed by ${esc(ag.by)}.</span>
       <span>${ag.status === 'agreed' ? '<span class="st ok">Agreed by every producer: used</span>' : ag.status === 'out of date' ? '<span class="st bad">The producers have changed since: propose it again</span>'
         : `<span class="st wait">Waiting for ${esc(ag.waiting.join(', '))}</span>`}</span>
       ${draft && ag.status === 'waiting' && me && ag.waiting.some((n) => sameName(n, me)) ? `<span><button type="button" class="btn dark" id="prodAgree" data-id="${esc(ag.id)}">I agree</button></span>` : ''}`;
  const pform = $('#prodForm');
  pform.hidden = !(draft && pool.length >= 2 && (w.isOwner || pool.some((n) => sameName(n, me))));
  if (!pform.hidden) {
    const even = Math.floor(10000 / pool.length) / 100;
    const start = (n: string, i: number): number => (ag && ag.status !== 'out of date' ? ag.shares.find((x) => sameName(x.name, n))?.share ?? 0 : i === 0 ? Math.round((100 - even * (pool.length - 1)) * 100) / 100 : even);
    $('#prodInputs').innerHTML = pool.map((n, i) => `<label>${esc(n)} <input type="number" min="0" max="100" step="0.01" data-prod="${esc(n)}" value="${start(n, i)}"> %</label>`).join('');
    prodSum();
  }
}
function drawDidSizes(): void {
  const item = $<HTMLSelectElement>('#didItem').value as DidItem, size = $<HTMLSelectElement>('#didSize'), was = size.value;
  const allowed = DID_SIZES.filter((z) => DID_SIZES.indexOf(z) >= DID_SIZES.indexOf(DID_MAX_SIZE[item] ?? 'main'));
  size.innerHTML = allowed.map((z) => `<option value="${z}"${z === was ? ' selected' : ''}>${esc(DID_SIZE_LABEL[z])}</option>`).join('');
}
function prodSum(): void {
  const sum = Math.round([...document.querySelectorAll<HTMLInputElement>('#prodInputs input')].reduce((t, x) => t + (Number(x.value) || 0), 0) * 100) / 100;
  $('#prodSum').textContent = `Total ${sum}%${sum === 100 ? '' : ' (must be 100%)'}`;
}

/** The row of the sheet that is the signed-in person, if they are on it. */
const myRow = (): Person | undefined => work?.rows.find((r) => (!!r.email && r.email === ctx.user?.email) || (!!r.artistId && r.artistId === ctx.user?.artistId));

/** "Parts tagged to you in the final bounce": what the plugin measured for the signed-in person, and whether they have confirmed it. */
function drawMyParts(): void {
  const card = $('#myPartsCard');
  const me = myRow(), tagged = work && me ? taggedPartsOf(work.evidence, me) : null;
  card.hidden = !work || !tagged;
  if (!work || !me || !tagged) return;
  const done = partsConfirmation(work.events, tagged.bounce, [me.artistName]).confirmed.length > 0;
  $('#myPartsState').innerHTML = done ? '<span class="st ok">Confirmed</span>' : '<span class="st wait">Not confirmed yet</span>';
  $('#myParts tbody').innerHTML = tagged.parts.map((x) => `<tr><td>${esc(x.trackName)}</td><td>${esc(x.heardFor)}</td><td class="num">${esc(x.shareOfSong)}</td></tr>`).join('');
  $('#myPartsOk').hidden = done;
  // Whoever manages the song changes it themselves; everyone else asks.
  $('#myPartsWrong').hidden = work.isOwner || work.status === 'signed';
  $('#myPartsHint').textContent = done ? `You confirmed these parts for bounce ${tagged.bounce.num}. A new final bounce will ask again.`
    : `From bounce ${tagged.bounce.num}, as the plugin measured it. A suggested split counts what is heard here, so check it is right.`;
}

const hours = (s: number): string => `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;

function drawEvidence(ev: Evidence | null, sources: WorkDetail['sources'] = []): void {
  if (!ev) {
    $('#evState').innerHTML = '<span class="st idle">Not synced</span>';
    $('#evBody').innerHTML = `<div class="pad" style="color:var(--mute);font-size:14px">Nothing from the plugin yet. In the plugin, type your Artist ID and this song's code. Then link the computer: on Profile, press "Get a code for the plugin" and type that code into the plugin. Takes, stems and bounces for this song will appear here.</div>`;
    return;
  }
  $('#evState').innerHTML = ev.logIntact ? '<span class="st ok">Plugin log intact</span>' : '<span class="st bad">Plugin log has been altered</span>';
  // A track that was not heard in a bounce is listed there without a fingerprint.
  const stems = ev.bounces.flatMap((b) => b.stems.filter((s) => s.fpId).map((s) => ({ ...s, bounce: b.num })));
  const stemOf = (track: string) => stems.filter((s) => s.trackName === track).pop();
  const doubles = doubleTagsOf(finalBounceOf(ev)?.stems ?? []);
  $('#evBody').innerHTML = `
    <div class="evgrid">
      <div><small>Session time</small><b>${hours(ev.sessionSeconds)}</b></div>
      <div><small>Bounces</small><b>${ev.bounces.length}</b></div>
      <div><small>Split sheet</small><b>${work ? STATUS_TAG[work.status][1] : ''}</b></div>
      <div><small>Last synced</small><b>${esc(when(ev.syncedAt))}</b></div>
    </div>
    ${sources.length > 1 || sources.some((x) => x.receiptUploadedBy) ? `<div class="pad" style="border-bottom:1px solid var(--rule);font-size:14px"><b>${sources.length === 1 ? 'One project feeds this song, from an offline receipt.' : `${sources.length} separate projects feed this song.`}</b> Each keeps its own record; none replaces another.<div class="feed" style="margin-top:8px">${sources.map((x) => `<div>${x.receiptUploadedBy ? `Offline receipt from ${esc(x.artistName)}, uploaded by ${esc(x.receiptUploadedBy)}` : `${esc(x.artistName)}'s project${x.isOwner ? ' (owner)' : ''}`}: ${x.tracks} tracks, ${x.takes} takes, ${x.bounces} bounces, log ${x.logIntact ? 'intact' : 'ALTERED'}<time>${x.receiptUploadedBy ? 'uploaded' : 'synced'} ${esc(when(x.syncedAt))}</time></div>`).join('')}</div></div>` : ''}
    ${ev.tracks.some((t) => !t.person) ? `<div class="pad" style="border-bottom:1px solid var(--rule);font-size:14px;color:var(--wait)"><b>${ev.tracks.filter((t) => !t.person).length} of ${ev.tracks.length} tracks have no artist set.</b> In the DAW, open Split Tag on each of those tracks and choose who performed it, then bounce again. Stems and takes are only credited to an artist when the track is tagged.</div>` : ''}
    ${doubles.length ? `<div class="pad" style="border-bottom:1px solid var(--rule);font-size:14px;color:var(--wait)">${doubles.map((d) => `<div><b>${esc(doubleTagNote(d))}</b></div>`).join('')}</div>` : ''}
    <div class="scroll"><table>
      <thead><tr><th>Track</th><th>Artist</th><th>From</th><th class="num">Takes</th><th class="num">Recorded</th><th>Heard in the final bounce</th><th>Stem fingerprint</th></tr></thead>
      <tbody>${ev.tracks.length === 0 ? '<tr><td colspan="7" style="color:var(--mute)">No tagged tracks yet. Put Split Tag on every track and choose who performed it, so stems and takes are credited to the right artist.</td></tr>' : ev.tracks.map((t) => {
        const st = stemOf(t.trackName);
        return `<tr><td>${esc(t.trackName)}</td><td>${esc(t.person || 'No one set')}</td><td>${esc(t.source ? (t.source.endsWith('receipt') ? t.source : `${t.source}'s project`) : 'This project')}</td><td class="num">${t.takes}</td><td class="num">${formatLength(t.recordSeconds)}</td>
          <td>${esc(heardInFinalBounce(ev, t))}</td>
          <td class="mono">${st ? `${esc(st.fpId.slice(0, 16))}… · bounce ${st.bounce}` : '—'}</td></tr>`;
      }).join('')}</tbody>
    </table></div>
    <div class="pad mono" style="border-top:1px solid var(--rule)">
      ${ev.project ? `Project file ${esc(ev.project.fileName)}${ev.project.daw ? ` (${esc(ev.project.daw)})` : ''}, signed ${esc(when(ev.project.time))}${(ev.projects?.length ?? 0) > 1 ? `, ${ev.projects.length} versions signed so far` : ''}: ${esc(ev.project.sha)}<br>` : 'Project file: not signed yet<br>'}
      ${ev.bounces.map((b) => `Bounce ${b.num}, ${formatLength(b.durationSecs)}: ${esc(b.fpId.slice(0, 32))}…`).join('<br>')}
      ${ev.bounces.length ? '<br>' : ''}Plugin log: ${ev.logEntries} entries, head ${esc(ev.chainHead.slice(0, 32))}…
    </div>`;
}

function adopt(next: WorkDetail): void {
  work = next;
  rows = next.rows.map((r) => ({ ...r }));
  dirty = false;
  usedSuggestion = null;
  suggest.result = null;
  $('#suggestPanel').hidden = true;
  $('#suggestNote').hidden = true;
  draw();
}

const SIDE_NAME: Record<Side, string> = { 'words-and-melody': 'Words and melody', music: 'Music' };
const PERFORMED_ONLY = '__performed_only__';
const radio = (name: string): string => document.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value ?? '';

/** How a part counts, in a few words: how prominent it was against the mix. */
function strength(x: Part): string {
  if (x.prominence === null) return '';
  return x.prominence >= 0.995 ? 'Counts in full: as loud as the mix' : x.levelDb === null ? 'Level not measured: counts half' : `Quieter than the mix: counts ${Math.round(x.prominence * 100)}%`;
}

/** The choices now in force, read back from the last suggestion: only what whoever manages the song chose. */
function currentChoices(): Choices {
  const s = suggest.result;
  if (!s) return { parts: [], credits: [] };
  return {
    parts: s.inputs.parts.filter((x) => x.from === 'your choice' || x.writersFrom === 'your choice').map((x) => ({
      trackName: x.trackName, person: x.taggedTo,
      ...(x.from === 'your choice' && x.category !== 'unclear' ? { side: x.category } : {}),
      ...(x.writersFrom === 'your choice' ? { writtenBy: (x.writers.length > 0 ? { kind: 'people', names: x.writers } : { kind: 'performed-only' }) as WrittenBy } : {}),
    })),
    credits: s.inputs.credits.map((c) => ({ ...c })),
  };
}

/** Draws the suggestion: the parts, the writing credits, the numbers with each person's reasons, and the notes. */
function drawSuggestion(): void {
  const s = suggest.result, o = suggest.options;
  for (const [name, value] of [['sgSides', o.sides], ['sgWithin', o.within], ['sgGroup', o.groupMembers], ['sgProducer', o.producer], ['sgFeatured', o.featured], ['sgWork', String(o.work)]] as const)
    for (const r of document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`)) r.checked = r.value === value;
  $<HTMLInputElement>('#sgProducerShare').value = String(o.producerShare);
  $<HTMLInputElement>('#sgProducerPoints').value = String(o.producerPoints);
  $<HTMLInputElement>('#sgFeaturedShare').value = String(o.featuredShare);
  $<HTMLInputElement>('#sgEngagement').checked = o.useEngagement;
  if (!s) { $('#sgBody').innerHTML = ''; return; }
  const n = s.inputs.notCounted, people = s.inputs.people;
  const sumW = Math.round(s.rows.reduce((t, r) => t + r.songwriting, 0) * 100) / 100, sumM = Math.round(s.rows.reduce((t, r) => t + r.recording, 0) * 100) / 100;
  const names = (selected: string, extra: string): string => extra + people.map((p) => `<option value="${esc(p)}"${sameName(p, selected) ? ' selected' : ''}>${esc(p)}</option>`).join('');
  const partRow = (x: Part, i: number): string => `<tr><td>${esc(x.trackName)}</td><td>${esc(x.taggedTo)}</td>
    <td><span class="wb"><select data-part="${i}" data-wb="1" aria-label="Who wrote ${esc(x.trackName)}">${names(x.writers[0] ?? '', `<option value="${PERFORMED_ONLY}"${x.writers.length === 0 ? ' selected' : ''}>${esc(PERFORMED_ONLY_LABEL)}</option>`)}</select>
      <select data-part="${i}" data-wb="2" aria-label="Second writer of ${esc(x.trackName)}"${x.writers.length === 0 ? ' disabled' : ''}>${names(x.writers[1] ?? '', `<option value=""${x.writers.length < 2 ? ' selected' : ''}>and nobody else</option>`)}</select></span>
      ${x.writersFrom === 'fee role' ? '<small>Their role is normally paid a fee, so this part is taken as performed, not written, until you say otherwise.</small>' : ''}</td>
    <td>${esc(x.heardFor)}</td>
    <td><select data-part="${i}" data-side="1" aria-label="Side of ${esc(x.trackName)}">${x.category === 'unclear' ? '<option value="" selected>Not clear: choose</option>' : ''}${(['words-and-melody', 'music'] as const).map((c) => `<option value="${c}"${x.category === c ? ' selected' : ''}>${SIDE_NAME[c]}</option>`).join('')}</select>
      <small>${esc([x.category === 'unclear' ? '' : `from ${x.from === 'track name' ? 'the track name' : x.from === 'role' ? 'their role' : 'your choice'}`, strength(x)].filter(Boolean).join('. '))}</small></td></tr>`;
  $('#sgBody').innerHTML = `
    <h4>${s.inputs.mode === 'roles' ? 'Parts in the final bounce' : `Parts in the final bounce (bounce ${s.inputs.finalBounce?.num ?? ''}, ${esc(when(s.inputs.finalBounce?.time ?? 0))})`}</h4>
    ${s.inputs.parts.length === 0 && s.inputs.unmatched.length === 0 ? `<p style="color:var(--mute);margin:0">${s.inputs.mode === 'roles' ? 'None: there is no final bounce from the plugin yet.' : 'None of the tracks in the final bounce is tagged to someone on this sheet.'}</p>` : `<div class="scroll"><table>
      <thead><tr><th>Track</th><th>Tagged to</th><th>Written by</th><th>Heard for</th><th>Counts as</th></tr></thead>
      <tbody>${s.inputs.parts.map(partRow).join('')}
        ${s.inputs.unmatched.map((x) => `<tr><td>${esc(x.trackName)}</td><td>${esc(x.person)}</td><td><span class="st bad">${esc(x.note)}</span></td><td></td><td></td></tr>`).join('')}</tbody>
    </table></div>`}
    <h4>Writing credits</h4>
    <div class="sgcredits">
      <p style="color:var(--mute);margin:0">For writing that left no track of its own: someone who wrote the words, the melody or the music but does not perform on the recording.</p>
      ${s.inputs.credits.map((c, i) => `<div class="row"><span><b>${esc(c.artistName)}</b>: ${esc(CREDIT_WHAT_LABEL[c.what])} (${esc(CREDIT_SIZE_LABEL[c.size])})</span><button type="button" class="x" data-credit-drop="${i}">Remove</button></div>`).join('')}
      <div class="row"><select id="sgCreditWho" aria-label="Who wrote">${names('', '')}</select>
        <select id="sgCreditWhat" aria-label="What they wrote">${CREDIT_WHATS.map((w) => `<option value="${w}">${esc(CREDIT_WHAT_LABEL[w])}</option>`).join('')}</select>
        <select id="sgCreditSize" aria-label="How much">${CREDIT_SIZES.map((z) => `<option value="${z}">${esc(CREDIT_SIZE_LABEL[z])}</option>`).join('')}</select>
        <button type="button" class="btn line" id="sgCreditAdd">Add writing credit</button></div>
    </div>
    <h4>Suggested split</h4>
    <div class="scroll"><table>
      <thead><tr><th>Artist name</th><th class="num">Songwriting %</th><th class="num">Recording %</th></tr></thead>
      <tbody>${s.rows.map((r) => `<tr><td><b>${esc(r.artistName)}</b>${r.kept ? ' <span class="sgkept">already set, kept</span>' : ''}</td><td class="num">${r.songwriting}</td><td class="num">${r.recording}${r.points !== null ? ` <span class="sgkept">+ ${r.points} ${r.points === 1 ? 'point' : 'points'}</span>` : ''}</td></tr>
        <tr class="why"><td colspan="3"><ul>${r.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></td></tr>`).join('')}
        <tr><td><b>Total</b></td><td class="num">${sumW}</td><td class="num">${sumM}</td></tr></tbody>
    </table></div>
    <ul class="sgnotes">${s.notes.map((x) => `<li>${esc(x)}</li>`).join('')}
      <li>For context only, ${esc(n.label)}: session time ${hours(n.sessionSeconds)}, ${n.takes} ${n.takes === 1 ? 'take' : 'takes'}.</li></ul>`;
}

/** Asks for a suggestion with the current options and shows it. `choices` is sent only when whoever manages the song has just changed one. */
async function loadSuggestion(choices?: Choices): Promise<void> {
  if (!work) return;
  try {
    suggest.result = await ctx.backend.suggestSplit(work.id, choices ? { options: suggest.options, parts: choices.parts, credits: choices.credits } : { options: suggest.options });
    drawSuggestion();
  } catch (err) { toast((err as Error).message); drawSuggestion(); }
}

async function load(): Promise<void> {
  const works = await ctx.backend.works();
  $('#noWork').hidden = works.length > 0;
  $('#workBody').hidden = works.length === 0;
  $('#workPick').hidden = works.length === 0;
  if (works.length === 0) { work = null; $('#workTitle').textContent = 'Split sheets'; $('#sheetState').innerHTML = ''; return; }
  if (!ctx.workId || !works.some((w) => w.id === ctx.workId)) ctx.workId = works[0].id;

  $('#workPick').innerHTML = byAlbum(works).map(([album, list]) =>
    `<optgroup label="${esc(album || 'Singles')}">${list.map((w) => `<option value="${esc(w.id)}"${w.id === ctx.workId ? ' selected' : ''}>${esc(w.title)}</option>`).join('')}</optgroup>`).join('');
  $('#albumList').innerHTML = [...new Set(works.map((w) => w.album).filter(Boolean))].map((a) => `<option value="${esc(a)}">`).join('');
  adopt(await ctx.backend.work(ctx.workId));
}

async function act(name: string): Promise<void> {
  if (!work) return;
  try {
    if (name === 'save') { adopt(await ctx.backend.savePeople(work.id, inputs(), usedSuggestion ?? undefined)); toast('Saved'); }
    if (name === 'send') {
      // Save first and show what the server says about each person (signed up or not), then send.
      if (dirty) adopt(await ctx.backend.savePeople(work.id, inputs(), usedSuggestion ?? undefined));
      adopt(await ctx.backend.send(work.id));
      toast(work.status === 'signed' ? 'Signed' : 'Sent for approval');
    }
    if (name.startsWith('via-')) {
      // The same link whichever way it travels. It opens this song; they sign in and agree on the website.
      const link = `${location.origin}/?song=${work.id}#collaborate`;
      const message = `I've sent you the split for "${work.title}" on Split Tracker. Open this, sign in, and tap "I agree to this split": ${link}`;
      const emails = rows.filter((p) => p.status === 'pending' && p.email).map((p) => p.email);
      if (name === 'via-whatsapp') window.open(`https://wa.me/?text=${encodeURIComponent(message)}`, '_blank', 'noopener');
      if (name === 'via-text') location.href = `sms:?&body=${encodeURIComponent(message)}`;
      if (name === 'via-email') location.href = `mailto:${emails.map(encodeURIComponent).join(',')}?subject=${encodeURIComponent(`Split sheet for "${work.title}"`)}&body=${encodeURIComponent(message)}`;
      if (name === 'via-copy') { try { await navigator.clipboard.writeText(link); toast('Link copied. Send it any way you like.'); } catch { toast(link); } }
      return;
    }
    if (name === 'print') { window.print(); return; }
    if (name === 'request') {
      const form = $('#requestForm');
      form.hidden = !form.hidden;
      if (!form.hidden) $<HTMLTextAreaElement>('#rqText').focus();
      return;
    }
    if (name === 'approved' || name === 'declined') {
      if (name === 'declined') {
        // The owner needs to know what to change, so the reason goes on the song's messages.
        const reason = window.prompt(`What should change? ${work.ownerName} sees your answer.`);
        if (reason === null) return;
        if (reason.trim()) await ctx.backend.postMessage(work.id, `Declined: ${reason.trim().slice(0, 500)}`);
      }
      adopt(await ctx.backend.decide(work.id, name));
      toast(name === 'approved' ? 'Approved' : 'Declined');
    }
  } catch (err) { toast((err as Error).message); }
}

export function startSheet(): void {
  onShow('collaborate', load);

  const onEdit = (e: Event) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const i = Number(t.dataset.i), key = t.dataset.k as 'artistName' | 'legalName' | 'email' | 'role' | 'writerShare' | 'masterShare' | undefined;
    if (!key || !rows[i] || !canEdit()) return;
    if (key === 'writerShare' || key === 'masterShare') rows[i][key] = parseFloat(t.value) || 0;
    else rows[i][key] = t.value;
    if (key === 'email') rows[i].hasAccount = undefined; // unknown until saved
    dirty = true;
    drawActions();
  };
  $('#sheet').addEventListener('input', onEdit);
  $('#sheet').addEventListener('change', onEdit);
  $('#sheet').addEventListener('click', (e) => {
    const drop = (e.target as HTMLElement).closest<HTMLElement>('[data-drop]')?.dataset.drop;
    if (drop === undefined || !canEdit()) return;
    rows.splice(Number(drop), 1);
    dirty = true;
    drawRows(); drawActions();
  });
  // Adding someone is always by their Artist ID: their names and account come with it, so nothing is mistyped.
  $('#addRow').addEventListener('click', () => {
    const form = $('#addById');
    form.hidden = !form.hidden;
    if (!form.hidden) $<HTMLInputElement>('#abId').focus();
  });
  $('#addById').addEventListener('submit', async (e) => {
    e.preventDefault();
    const box = $<HTMLInputElement>('#abId');
    const id = normaliseArtistId(box.value);
    if (!id) { toast(NEEDS_ACCOUNT); return; }
    if (rows.some((r) => r.artistId === id)) { toast('That person is already on this song'); return; }
    try {
      const card = await ctx.backend.artist(id);
      if (rows.some((r) => r.email && r.email.toLowerCase() === card.email.toLowerCase())) { toast('That person is already on this song'); return; }
      rows.push({ artistName: card.artistName, legalName: card.legalName, role: card.role || 'Songwriter', writerShare: 0, masterShare: 0, email: card.email, artistId: card.artistId, status: 'draft', hasAccount: true });
      dirty = true;
      box.value = '';
      $('#addById').hidden = true;
      drawRows(); drawActions();
      toast(`${card.artistName} added. Now set the shares.`);
    } catch (err) { toast((err as Error).message); }
  });
  // Suggested split: only for whoever manages a draft. The suggestion is made from the saved sheet,
  // so people added a moment ago are saved first (shares may still be empty).
  $('#suggestOpen').addEventListener('click', async () => {
    if (!work || !canSuggest()) return;
    const panel = $('#suggestPanel');
    if (!panel.hidden) { panel.hidden = true; return; }
    try {
      if (dirty) adopt(await ctx.backend.savePeople(work.id, inputs()));
      // Opened without choices, so the ones remembered on the song are used.
      await loadSuggestion();
      if (suggest.result) { panel.hidden = false; panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
    } catch (err) { toast((err as Error).message); }
  });
  $('#suggestPanel').addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const amount = (id: string, range: { min: number; max: number }, fallback: number): number => {
      const v = Number($<HTMLInputElement>(id).value);
      return Number.isFinite(v) ? Math.min(range.max, Math.max(range.min, v)) : fallback;
    };
    if (t.closest('.sgopts')) {
      const o = suggest.options;
      suggest.options = {
        sides: (radio('sgSides') || o.sides) as SuggestOptions['sides'], within: (radio('sgWithin') || o.within) as SuggestOptions['within'], groupMembers: (radio('sgGroup') || o.groupMembers) as SuggestOptions['groupMembers'],
        producer: (radio('sgProducer') || o.producer) as SuggestOptions['producer'], featured: (radio('sgFeatured') || o.featured) as SuggestOptions['featured'],
        producerShare: amount('#sgProducerShare', { min: 15, max: 25 }, o.producerShare), producerPoints: amount('#sgProducerPoints', { min: 2, max: 5 }, o.producerPoints),
        featuredShare: amount('#sgFeaturedShare', { min: 10, max: 30 }, o.featuredShare), useEngagement: $<HTMLInputElement>('#sgEngagement').checked,
        work: (radio('sgWork') ? Number(radio('sgWork')) : o.work) as WorkOption,
      };
      void loadSuggestion();
      return;
    }
    // A choice about one part: who wrote it, or which side it is on.
    const part = suggest.result?.inputs.parts[Number(t.dataset.part)];
    if (!part || t.dataset.part === undefined) return;
    const choices = currentChoices();
    let mine = choices.parts.find((c) => c.trackName === part.trackName && sameName(c.person, part.taggedTo));
    if (!mine) { mine = { trackName: part.trackName, person: part.taggedTo }; choices.parts.push(mine); }
    if (t.dataset.side) {
      if (t.value !== 'words-and-melody' && t.value !== 'music') return;
      mine.side = t.value;
    } else {
      const cell = t.closest('td')!;
      const first = cell.querySelector<HTMLSelectElement>('[data-wb="1"]')!.value, second = cell.querySelector<HTMLSelectElement>('[data-wb="2"]')!.value;
      mine.writtenBy = first === PERFORMED_ONLY ? { kind: 'performed-only' } : { kind: 'people', names: second && !sameName(first, second) ? [first, second] : [first] };
    }
    void loadSuggestion(choices);
  });
  $('#suggestPanel').addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const drop = target.closest<HTMLElement>('[data-credit-drop]')?.dataset.creditDrop;
    if (drop !== undefined) {
      const choices = currentChoices();
      choices.credits.splice(Number(drop), 1);
      void loadSuggestion(choices);
      return;
    }
    if (target.id !== 'sgCreditAdd') return;
    const who = $<HTMLSelectElement>('#sgCreditWho').value;
    if (!who) return;
    const choices = currentChoices();
    if (choices.credits.length >= 50) { toast('That is the most writing credits a song can have here.'); return; }
    choices.credits.push({ artistName: who, what: $<HTMLSelectElement>('#sgCreditWhat').value as CreditWhat, size: $<HTMLSelectElement>('#sgCreditSize').value as CreditSize });
    void loadSuggestion(choices);
  });
  $('#sgCancel').addEventListener('click', () => { $('#suggestPanel').hidden = true; });
  $('#sgUse').addEventListener('click', () => {
    const s = suggest.result;
    if (!s || !canSuggest()) return;
    // The numbers go into the sheet's boxes, still editable; nothing is saved until Save is pressed.
    rows.forEach((row, i) => {
      const found = s.rows[i]?.artistName === row.artistName ? s.rows[i] : s.rows.find((r) => r.artistName === row.artistName);
      if (!found) return;
      row.writerShare = found.songwriting; row.masterShare = found.recording;
      // Points are not a share of the recording, so they go in Deal / notes, where there is nothing yet.
      if (found.points !== null && !row.terms) row.terms = `${found.points} ${found.points === 1 ? 'point' : 'points'} on a label deal`;
    });
    usedSuggestion = { options: s.inputs.options, rows: s.rows.map((r) => ({ artistName: r.artistName, songwriting: r.songwriting, recording: r.recording })) };
    dirty = true;
    $('#suggestPanel').hidden = true;
    $('#suggestNote').hidden = false;
    drawRows(); drawActions();
    toast('Suggested split filled in. Change anything you disagree with, then Save.');
  });
  // Parts tagged to the signed-in person: confirm them, or ask whoever manages the song to put one right.
  $('#myPartsOk').addEventListener('click', async () => {
    if (!work) return;
    try { adopt(await ctx.backend.confirmParts(work.id)); toast('Confirmed'); }
    catch (err) { toast((err as Error).message); }
  });
  $('#myPartsWrong').addEventListener('click', () => {
    const form = $('#requestForm'), box = $<HTMLTextAreaElement>('#rqText');
    form.hidden = false;
    if (!box.value.trim()) box.value = 'A part tagged to me is wrong: ';
    form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
  });
  // What each person did: add, confirm, withdraw; and the producers' split.
  $('#didItem').addEventListener('change', drawDidSizes);
  $('#didForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!work) return;
    try {
      adopt(await ctx.backend.claimDid(work.id, { who: $<HTMLSelectElement>('#didWho').value, item: $<HTMLSelectElement>('#didItem').value as DidItem, size: $<HTMLSelectElement>('#didSize').value as DidSize }));
      toast('Added. It counts once someone else on the song confirms it.');
    } catch (err) { toast((err as Error).message); }
  });
  $('#didCard').addEventListener('click', async (e) => {
    const t = e.target as HTMLElement;
    if (!work) return;
    const ok = t.closest<HTMLElement>('[data-did-ok]')?.dataset.didOk, off = t.closest<HTMLElement>('[data-did-off]')?.dataset.didOff;
    try {
      if (ok) { adopt(await ctx.backend.confirmDid(work.id, ok)); toast('Confirmed'); }
      else if (off) { adopt(await ctx.backend.withdrawDid(work.id, off)); toast('Withdrawn'); }
      else if (t.id === 'prodAgree') { adopt(await ctx.backend.agreeProducers(work.id, t.dataset.id ?? '')); toast('Agreed'); }
    } catch (err) { toast((err as Error).message); }
  });
  $('#prodInputs').addEventListener('input', prodSum);
  $('#prodForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!work) return;
    const shares = [...document.querySelectorAll<HTMLInputElement>('#prodInputs input')].map((x) => ({ name: x.dataset.prod ?? '', share: Number(x.value) || 0 }));
    try { adopt(await ctx.backend.proposeProducers(work.id, shares)); toast('Proposed. Every producer named has to agree before it is used.'); }
    catch (err) { toast((err as Error).message); }
  });
  $('#splitInfo').addEventListener('click', () => {
    const help = $('#splitHelp');
    help.hidden = !help.hidden;
    $('#splitInfo').setAttribute('aria-expanded', String(!help.hidden));
  });
  $('#abInvite').addEventListener('click', () => void shareText(`Join me on Split Tracker so I can add you to the song. Sign up, then send me your Artist ID: ${signUpLink()}`, 'Copied a sign-up message. Paste it into WhatsApp.'));
  $('#sheetActions').addEventListener('click', (e) => {
    const name = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    if (name) void act(name);
  });
  $('#workPick').addEventListener('change', (e) => { ctx.workId = (e.target as HTMLSelectElement).value; void load(); });
  $('#fileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!work) return;
    try {
      await ctx.backend.updateWork(work.id, { title: $<HTMLInputElement>('#ffTitle').value, album: $<HTMLInputElement>('#ffAlbum').value, isrc: $<HTMLInputElement>('#ffIsrc').value, iswc: $<HTMLInputElement>('#ffIswc').value });
      toast('Saved');
      await load();
    } catch (err) { toast((err as Error).message); }
  });

  // Hand-over: pick someone on the sheet, then confirm with their name in front of you.
  $('#ownerForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const pick = $<HTMLSelectElement>('#ownerPick');
    const person = work?.rows.find((p) => p.artistId === pick.value);
    if (!work || !person) return;
    $('#ownerConfirmText').textContent = `Hand "${work.title}" to ${person.artistName}? They will own it and manage the split.`;
    $('#ownerConfirm').hidden = false;
  });
  $('#ownerNo').addEventListener('click', () => { $('#ownerConfirm').hidden = true; });
  $('#ownerYes').addEventListener('click', async () => {
    if (!work) return;
    const artistId = $<HTMLSelectElement>('#ownerPick').value;
    const name = work.rows.find((p) => p.artistId === artistId)?.artistName ?? 'the new owner';
    try {
      const next = await ctx.backend.setOwner(work.id, artistId);
      // Handing a song to someone else can take it out of your own list.
      if (!next || (next as unknown as { handedOver?: boolean }).handedOver) { toast(`Handed over to ${name}`); ctx.workId = null; go('dashboard'); return; }
      adopt(next);
      toast(`Handed over to ${name}`);
    } catch (err) { toast((err as Error).message); }
  });

  // Change requests: asked by someone who cannot edit, answered by whoever manages the song.
  $('#rqCancel').addEventListener('click', () => { $('#requestForm').hidden = true; });
  $('#requestForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const box = $<HTMLTextAreaElement>('#rqText');
    if (!work || !box.value.trim()) return;
    try {
      adopt(await ctx.backend.requestChange(work.id, box.value.trim()));
      box.value = '';
      toast(`Sent to ${work.ownerName}`);
    } catch (err) { toast((err as Error).message); }
  });
  $('#requestDone').addEventListener('click', async () => {
    if (!work) return;
    try { adopt(await ctx.backend.markRequestHandled(work.id)); toast('Marked as handled'); }
    catch (err) { toast((err as Error).message); }
  });
  $('#songCodeCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('#songCode').textContent ?? ''); toast('Song code copied'); } catch { toast('Select the code and copy it'); }
  });
  $('#deleteForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!work) return;
    try { await ctx.backend.deleteWork(work.id, $<HTMLInputElement>('#deleteTitle').value); toast('Song deleted'); ctx.workId = null; go('dashboard'); }
    catch (err) { toast((err as Error).message); }
  });
}
