import { httpBackend, serverAvailable } from './core/backendHttp.ts';
import { startAdmin } from './ui/admin.ts';
import { startAuth } from './ui/auth.ts';
import { ctx, pendingLink } from './ui/context.ts';
import { startDashboard } from './ui/dashboard.ts';
import { $ } from './ui/dom.ts';
import { startIdentify } from './ui/identify.ts';
import { startLink } from './ui/link.ts';
import { startAutofill } from './ui/autofill.ts';
import { startMessages } from './ui/messages.ts';
import { startMisc } from './ui/misc.ts';
import { startProfile } from './ui/profile.ts';
import { startReceipt } from './ui/receipt.ts';
import { startRouter } from './ui/router.ts';
import { startSheet } from './ui/sheet.ts';
import { startVerify } from './ui/verify.ts';

async function boot(): Promise<void> {
  // Served by the Split Tracker server: real accounts. Opened on its own: the in-page preview.
  if (await serverAvailable()) {
    ctx.backend = httpBackend;
    ctx.user = await httpBackend.me();
  }
  $('#previewBanner').hidden = ctx.backend.mode !== 'preview';

  // A link someone was sent (WhatsApp, text, email) names the song to open: /?song=<id>
  const song = new URLSearchParams(location.search).get('song');
  if (song && /^[0-9a-f]{16}$/.test(song)) {
    ctx.workId = song;
    if (ctx.user) location.hash = 'collaborate';
    else if (!location.hash || location.hash === '#home') location.hash = 'sign-in';
  }

  // The plugin's "Link this computer" opens /?link=<code>#link. The code is kept for this tab across
  // sign-in and sign-up, and taken out of the address bar.
  const link = (new URLSearchParams(location.search).get('link') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (link.length === 6) {
    pendingLink.set(link);
    history.replaceState(null, '', `${location.pathname}${location.hash || '#link'}`);
    location.hash = ctx.user ? 'link' : 'sign-in';
  }

  startMisc();
  startLink();
  startAutofill();
  startAuth();
  startDashboard();
  startAdmin();
  startReceipt();
  startSheet();
  startMessages();
  startProfile();
  startVerify();
  void startIdentify();
  startRouter();
}

/**
 * On a phone every table is drawn as a stack of cards (see the max-width:640px rules in styles.css),
 * and each cell shows its column's heading beside it. This copies the headings onto the cells,
 * whenever a screen redraws a table.
 */
function labelTables(): void {
  for (const table of document.querySelectorAll('table')) {
    const heads = Array.from(table.querySelectorAll('thead th')).map((th) => th.textContent?.trim() ?? '');
    if (heads.length === 0) continue;
    for (const row of table.querySelectorAll('tbody tr')) {
      let col = 0;
      for (const cell of row.children) {
        const td = cell as HTMLTableCellElement;
        if (td.colSpan === 1 && td.dataset.label !== heads[col]) td.dataset.label = heads[col] ?? '';
        col += td.colSpan;
      }
    }
  }
}
let labelling = false;
new MutationObserver(() => {
  if (labelling) return;
  labelling = true;
  requestAnimationFrame(() => { labelTables(); labelling = false; });
}).observe(document.body, { childList: true, subtree: true });

void boot();
