// "Link this computer": the page the plugin opens in the browser. The person checks that the code
// matches the one in the plugin and approves; the plugin then collects its own key.
import { ctx, pendingLink } from './context.ts';
import { $ } from './dom.ts';
import { onShow } from './router.ts';

const spaced = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;

function state(title: string, text: string, opts: { code?: string; ask?: boolean; error?: string } = {}): void {
  $('#linkTitle').textContent = title;
  $('#linkText').textContent = text;
  $('#linkCode').textContent = opts.code ? spaced(opts.code) : '';
  $('#linkCode').hidden = !opts.code;
  $('#linkButtons').hidden = !opts.ask;
  $('#linkError').textContent = opts.error ?? '';
  $('#linkHome').hidden = !!opts.ask;
}

async function load(): Promise<void> {
  const code = pendingLink.get();
  if (!code) { state('No computer is waiting', 'In your DAW, put Split Tracker on the master and press Link this computer. This page opens by itself.'); return; }
  state('Link this computer', 'Checking the code...', { code });
  try {
    const r = await ctx.backend.linkRequest(code);
    if (r.status !== 'pending') {
      pendingLink.clear();
      state(r.status === 'approved' ? 'Already linked' : 'Turned down', r.status === 'approved' ? 'This computer is already linked. Go back to your DAW.' : 'Nothing was linked. In your DAW, press Link this computer again.');
      return;
    }
    state(`Link "${r.computerName}" to your account?`,
      `Check that the plugin shows the same code. Once linked, it saves to ${ctx.user?.artistName ?? 'your account'} and lists your songs.`, { code, ask: true });
  } catch (err) {
    pendingLink.clear();
    state('This code has expired', '', { error: (err as Error).message });
  }
}

async function decide(approve: boolean): Promise<void> {
  const code = pendingLink.get();
  for (const b of [$<HTMLButtonElement>('#linkYes'), $<HTMLButtonElement>('#linkNo')]) b.disabled = true;
  try {
    await ctx.backend.decideLink(code, approve);
    pendingLink.clear();
    if (approve) state('Done. Go back to your DAW.', 'The plugin is linked to your account. Pick your song there; it is listed for you.');
    else state('Not linked', 'Nothing was linked. If someone else pressed Link this computer, they will see it was turned down.');
  } catch (err) {
    $('#linkError').textContent = (err as Error).message;
  } finally {
    for (const b of [$<HTMLButtonElement>('#linkYes'), $<HTMLButtonElement>('#linkNo')]) b.disabled = false;
  }
}

export function startLink(): void {
  onShow('link', load);
  $('#linkYes').addEventListener('click', () => void decide(true));
  $('#linkNo').addEventListener('click', () => void decide(false));
}
