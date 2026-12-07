/**
 * Uploading an offline receipt: the file the plugin saves when it cannot reach this website.
 * The file is read and checked in the browser, shown to the person, and only then sent.
 */
import type { ReceiptFile, ReceiptOptions, WorkSummary } from '../core/api.ts';
import { normaliseSongCode } from '../core/artistId.ts';
import { sha256Hex } from '../core/hash.ts';
import { ctx, STATUS_TAG, when } from './context.ts';
import { $, esc, toast } from './dom.ts';
import { go, onShow } from './router.ts';

interface Payload {
  title?: string; songCode?: string; artistId?: string;
  takes?: unknown[]; bounces?: { stems?: unknown[] }[]; log?: { entries?: unknown[] };
}

let chosen: { receipt: ReceiptFile; payload: Payload } | null = null;
/** True when the receipt names its song by Song code; false when the person has to choose one of theirs. */
let byCode = false;

/** Reads a receipt file and checks it is whole. Throws with a plain reason if it is not. */
export async function readReceipt(text: string): Promise<{ receipt: ReceiptFile; payload: Payload }> {
  let receipt: ReceiptFile;
  try { receipt = JSON.parse(text) as ReceiptFile; } catch { throw new Error('That file is not an offline receipt. In the plugin: Evidence tab, "Save offline receipt".'); }
  if (receipt?.format !== 'split-tracker-receipt' || typeof receipt.payload !== 'string')
    throw new Error('That file is not an offline receipt. In the plugin: Evidence tab, "Save offline receipt".');
  if ((await sha256Hex(new TextEncoder().encode(receipt.payload))) !== receipt.payloadSha256)
    throw new Error('This receipt is damaged, or was changed after the plugin saved it. Ask for it to be saved and sent again.');
  return { receipt, payload: JSON.parse(receipt.payload) as Payload };
}

/** Shows where the receipt will go: the song its code names, or a choice among the songs this person manages. */
function target(code: string | null, works: WorkSummary[]): void {
  byCode = !!code;
  const mine = works.filter((w) => w.isOwner);
  const named = works.find((w) => w.songCode === code);
  $('#rcTarget').innerHTML = code
    ? `This receipt belongs to ${named ? `<b>${esc(named.title)}</b> (Song code ${esc(code)})` : `the song with Song code <b>${esc(code)}</b>`}. It will be added there.`
    : 'This receipt has no Song code. Choose which of your songs it belongs to.';
  $<HTMLSelectElement>('#rcWork').innerHTML = mine.map((w) => `<option value="${esc(w.id)}">${esc(w.title)}${w.status === 'draft' ? '' : ` (${esc(STATUS_TAG[w.status][1])})`}</option>`).join('');
  $('#rcPickWrap').hidden = byCode || mine.length === 0;
  $('#rcNoSongs').hidden = byCode || mine.length > 0;
  $<HTMLButtonElement>('#rcGo').disabled = !byCode && mine.length === 0;
}

async function show(file: File): Promise<void> {
  const box = $('#rcPreview');
  try {
    chosen = await readReceipt(await file.text());
  } catch (err) { chosen = null; box.hidden = true; toast((err as Error).message); return; }
  const { receipt, payload } = chosen;
  const stems = (payload.bounces ?? []).reduce((t, b) => t + (b.stems?.length ?? 0), 0);

  $('#rcSummary').innerHTML = `
    <div><b>${esc(payload.title || 'Untitled')}</b> <span class="st ok">File is whole</span></div>
    <div style="color:var(--mute);font-size:13px;margin:4px 0 10px">Saved ${esc(when(receipt.madeAt))} on ${esc(receipt.computer || 'an unnamed computer')}${receipt.madeBy ? `, linked as ${esc(receipt.madeBy)}` : payload.artistId ? `, by Artist ID ${esc(payload.artistId)}` : ', not linked to an account'}.
      ${(payload.takes ?? []).length} takes, ${(payload.bounces ?? []).length} bounces, ${stems} stems, ${Object.keys(receipt.fingerprints ?? {}).length} fingerprints, ${(payload.log?.entries ?? []).length} log entries. No audio.</div>`;
  target(normaliseSongCode(payload.songCode ?? ''), await ctx.backend.works());
  box.hidden = false;
}

export function startReceipt(): void {
  onShow('dashboard', () => { $('#rcOffline').hidden = ctx.backend.mode !== 'preview'; });
  const input = $<HTMLInputElement>('#rcFile');
  input.addEventListener('change', () => { const f = input.files?.[0]; input.value = ''; if (f) void show(f); });
  $('#rcPick').addEventListener('click', () => input.click());
  const zone = $('#rcZone');
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); const f = e.dataTransfer?.files?.[0]; if (f) void show(f); });
  $('#rcCancel').addEventListener('click', () => { chosen = null; $('#rcPreview').hidden = true; });

  $('#rcGo').addEventListener('click', async () => {
    if (!chosen) return;
    const options: ReceiptOptions = byCode ? { mode: 'new' } : { mode: 'add', workId: $<HTMLSelectElement>('#rcWork').value };
    const button = $<HTMLButtonElement>('#rcGo');
    button.disabled = true;
    try {
      const r = await ctx.backend.uploadReceipt(chosen.receipt, options);
      chosen = null;
      $('#rcPreview').hidden = true;
      toast(`Added to "${r.title}". ${r.fingerprints} fingerprints stored${r.fingerprintsMissing ? `, ${r.fingerprintsMissing} were not in the file` : ''}.${r.logIntact ? '' : ' Warning: the plugin log in this receipt does not match its own chain.'}`);
      ctx.workId = r.workId;
      go('collaborate');
    } catch (err) {
      const message = (err as Error).message;
      toast(message);
      // The code in the file is for a song that is no longer on the website: let them choose one of theirs instead.
      if (byCode && message.startsWith('This receipt has no Song code')) target(null, await ctx.backend.works().catch(() => []));
    }
    button.disabled = !byCode && $<HTMLSelectElement>('#rcWork').options.length === 0;
  });
}
