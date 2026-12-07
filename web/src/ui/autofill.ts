// "Fill in my details": find the person in public sources, let them say which result is them, show
// every field it would fill with its source (ticked, editable), and save only when they press Save.
// The same card sits on Profile, and on Home straight after sign-up.
import { COUNTRIES, type DetailsResult, type LookupCandidate } from '../core/autofill.ts';
import { ctx } from './context.ts';
import { $, esc, toast } from './dom.ts';
import { onShow } from './router.ts';

interface Card { root: HTMLElement; name: string; country: string; candidates: LookupCandidate[]; details: DetailsResult | null; onDone: () => void }

const head = (extra = '') => `<header><h2>Fill in my details</h2>${extra}</header>`;

function drawForm(c: Card, message = ''): void {
  const u = ctx.user;
  c.root.innerHTML = `${head(c.root.id === 'fillHome' ? '<button class="x" type="button" data-fill="hide">Hide</button>' : '')}
    <div class="pad">
      <p style="color:var(--mute);font-size:14px;max-width:70ch">We look you up in public sources and show what we find, with where it came from. You check it, and nothing is saved until you press Save. Your legal name, email, phone and IPI are never filled in for you.</p>
      <form class="fillform" data-fill="find">
        <label>Your artist name<input name="name" maxlength="80" required value="${esc(c.name || u?.artistName || '')}"></label>
        <label>Country (optional)<select name="country"><option value="">Any country</option>${COUNTRIES.map(([code, label]) => `<option value="${code}"${code === c.country ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
        <button class="btn dark" type="submit">Find me</button>
      </form>
      <div class="status${message ? ' err' : ''}" role="status">${esc(message)}</div>
    </div>`;
}

function drawCandidates(c: Card, note: string): void {
  c.root.innerHTML = `${head()}<div class="pad">
    ${c.candidates.length === 0
      ? `<p>We could not find "${esc(c.name)}" in public sources. You can type your details on your Profile.</p>`
      : `<p style="font-size:14px">${c.candidates.length === 1 ? 'Is this you?' : 'Which one is you?'}</p>
         <div class="cands">${c.candidates.map((x) => `<div class="cand"><p>${esc(x.summary)}</p><button class="btn dark" type="button" data-pick="${esc(x.id)}">This is me</button></div>`).join('')}</div>`}
    ${note ? `<div class="status">${esc(note)}</div>` : ''}
    <div class="fillbtns"><button class="btn line" type="button" data-fill="none">${c.candidates.length ? 'None of these' : 'Back'}</button></div>
  </div>`;
}

function drawFields(c: Card): void {
  const d = c.details!;
  c.root.innerHTML = `${head()}<div class="pad">
    <p style="font-size:14px"><b>${esc(d.candidate.summary)}</b></p>
    ${d.fields.length === 0 ? '<p>Nothing public was found to fill in. You can type your details below.</p>' : `
    <p style="color:var(--mute);font-size:14px">Untick anything that is not right, or change it. Links stay "Not verified yet" until we check them.${d.searched ? ' Some of these were found with an AI web search: check each one against its source.' : ''}</p>
    <div class="fills">${d.fields.map((f, i) => `<div class="fill">
      <input type="checkbox" id="fl-${i}" data-i="${i}" checked aria-label="Save ${esc(f.label)}">
      <label for="fl-${i}">${esc(f.label)}</label>
      <input type="text" data-v="${i}" value="${esc(f.value)}" aria-label="${esc(f.label)}" maxlength="300">
      <span class="src">Found publicly: <a href="${esc(f.source)}" target="_blank" rel="noopener noreferrer">${esc(f.source.replace(/^https?:\/\//, ''))}</a></span>
    </div>`).join('')}</div>`}
    ${d.note ? `<div class="status">${esc(d.note)}</div>` : ''}
    <div class="status err" role="alert" data-err></div>
    <div class="fillbtns"><button class="btn line" type="button" data-fill="none">Cancel</button>${d.fields.length ? '<button class="btn dark" type="button" data-fill="save">Save these details</button>' : ''}</div>
  </div>`;
}

function mount(root: HTMLElement, onDone: () => void): Card {
  const c: Card = { root, name: '', country: '', candidates: [], details: null, onDone };
  root.addEventListener('submit', async (e) => {
    const form = (e.target as HTMLElement).closest<HTMLFormElement>('form[data-fill="find"]');
    if (!form) return;
    e.preventDefault();
    const data = new FormData(form);
    c.name = String(data.get('name') ?? '').trim(); c.country = String(data.get('country') ?? '');
    const button = form.querySelector<HTMLButtonElement>('button')!;
    button.disabled = true; button.textContent = 'Looking...';
    try {
      const r = await ctx.backend.lookupArtist(c.name, c.country);
      c.candidates = r.candidates;
      drawCandidates(c, r.note);
    } catch (err) { drawForm(c, (err as Error).message); }
  });
  root.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement;
    const pick = t.closest<HTMLElement>('[data-pick]')?.dataset.pick;
    const action = t.closest<HTMLElement>('[data-fill]')?.dataset.fill;
    if (pick) {
      const b = t.closest<HTMLButtonElement>('button')!;
      b.disabled = true; b.textContent = 'Looking closer...';
      try { c.details = await ctx.backend.lookupDetails(c.name, c.country, pick); drawFields(c); }
      catch (err) { drawForm(c, (err as Error).message); }
    } else if (action === 'none') {
      c.details = null; drawForm(c);
    } else if (action === 'hide') {
      c.onDone();
    } else if (action === 'save' && c.details) {
      const fields = c.details.fields.map((f, i) => ({ f, on: root.querySelector<HTMLInputElement>(`[data-i="${i}"]`)?.checked, value: root.querySelector<HTMLInputElement>(`[data-v="${i}"]`)?.value ?? f.value }))
        .filter((x) => x.on).map((x) => ({ field: x.f.field, value: x.value.trim() }));
      if (fields.length === 0) { root.querySelector('[data-err]')!.textContent = 'Tick at least one detail to save.'; return; }
      try {
        ctx.user = await ctx.backend.saveAutofill(c.name, c.country, c.details.candidate.id, fields);
        toast('Details saved');
        c.details = null;
        c.onDone();
      } catch (err) { root.querySelector('[data-err]')!.textContent = (err as Error).message; }
    }
  });
  return c;
}

export function startAutofill(): void {
  const profile = mount($('#fillProfile'), () => { drawForm(profile); window.dispatchEvent(new HashChangeEvent('hashchange')); });
  const home = mount($('#fillHome'), () => { ctx.justRegistered = false; $('#fillHome').hidden = true; });
  onShow('profile', () => { if (!profile.details) drawForm(profile); });
  onShow('dashboard', () => {
    // Straight after sign-up, Home offers it first; afterwards it lives on Profile.
    $('#fillHome').hidden = !ctx.justRegistered || ctx.backend.mode === 'preview';
    if (ctx.justRegistered && !home.details) drawForm(home);
  });
}
