import { $ } from './dom.ts';

/** Landing page: the button under the hero rows, which shows a sheet going from draft to signed as it does on the website. */
export function startMisc(): void {
  const lock = $('#heroLock'), chip = $('#heroChip');
  lock.addEventListener('click', () => {
    const locked = lock.dataset.on !== '1';
    lock.dataset.on = locked ? '1' : '0';
    lock.textContent = locked ? 'Back to draft' : 'Send for approval';
    lock.className = `pill ${locked ? 'ghost' : 'white'}`;
    chip.textContent = locked ? 'Signed by everyone' : 'Draft';
    chip.className = `chip${locked ? ' on' : ''}`;
  });
}
