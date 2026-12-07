// Copyright Bradley J Erickson, 2026.
/**
 * Small modal list. Resolves to the chosen item's value, or null if dismissed.
 * @param {string} title
 * @param {Array<{label: string, value: any, current?: boolean}>} items
 */
export function showChoicePopup(title, items) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'choice-popup-overlay';
    const box = document.createElement('div');
    box.className = 'choice-popup';
    const h = document.createElement('div');
    h.className = 'choice-popup-title';
    h.textContent = title;
    box.appendChild(h);

    const done = (v) => { overlay.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') done(null); };
    document.addEventListener('keydown', onKey);

    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'choice-popup-empty';
      empty.textContent = 'Nothing available';
      box.appendChild(empty);
    }
    for (const item of items) {
      const b = document.createElement('button');
      b.className = 'choice-popup-item' + (item.current ? ' current' : '');
      b.textContent = item.label;
      b.addEventListener('click', () => done(item.value));
      box.appendChild(b);
    }
    overlay.appendChild(box);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(null); });
    document.body.appendChild(overlay);
  });
}
