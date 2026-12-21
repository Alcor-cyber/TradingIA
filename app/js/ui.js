// Petits utilitaires d'interface : formats, mini-graphiques SVG, fenêtres, bandeaux.
const nf = (min, max) => new Intl.NumberFormat('fr-FR', { minimumFractionDigits: min, maximumFractionDigits: max });
const n2 = nf(2, 2), n4 = nf(2, 4), n6 = nf(0, 6);

export const eur = (x) => (Number.isFinite(x) ? `${n2.format(x)} €` : '—');
export const signedEur = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : '−'}${n2.format(Math.abs(x))} €` : '—');
export const pctf = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : '−'}${n2.format(Math.abs(x))} %` : '—');
export const qtyf = (x) => (Number.isFinite(x) ? n6.format(x) : '—');
const SYM = { USD: '$', EUR: '€', GBP: '£', GBX: 'p', JPY: '¥', CHF: 'CHF', CAD: 'C$', HKD: 'HK$', AUD: 'A$' };
export const money = (x, cur = 'USD') => (Number.isFinite(x) ? `${(x < 10 ? n4 : n2).format(x)} ${SYM[cur] || cur}` : '—');
export const cls = (x) => (!Number.isFinite(x) || Math.abs(x) < 1e-9 ? 'flat' : x > 0 ? 'up' : 'down');
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const dateFr = (iso, withTime = true) => {
  const d = new Date(iso);
  return d.toLocaleString('fr-FR', withTime ? { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: '2-digit', year: 'numeric' });
};

/** Mini-graphique SVG à partir de valeurs. `ref` = ligne pointillée (prix d'entrée). */
export function sparkline(values, { w = 120, h = 36, ref = null } = {}) {
  const v = values.filter(Number.isFinite);
  if (v.length < 2) return `<svg class="spark" viewBox="0 0 ${w} ${h}" aria-hidden="true"><line x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}" class="spark-empty"/></svg>`;
  let min = Math.min(...v), max = Math.max(...v);
  if (ref != null && Number.isFinite(ref)) { min = Math.min(min, ref); max = Math.max(max, ref); }
  const span = max - min || 1, pad = 3;
  const x = (i) => (i / (v.length - 1)) * w;
  const y = (val) => h - pad - ((val - min) / span) * (h - 2 * pad);
  const pts = v.map((val, i) => `${x(i).toFixed(1)},${y(val).toFixed(1)}`).join(' ');
  const trend = v[v.length - 1] >= v[0] ? 'up' : 'down';
  const area = `0,${h} ${pts} ${w},${h}`;
  const refLine = ref != null && Number.isFinite(ref) ? `<line x1="0" x2="${w}" y1="${y(ref).toFixed(1)}" y2="${y(ref).toFixed(1)}" class="spark-ref"/>` : '';
  return `<svg class="spark ${trend}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <polygon points="${area}" class="spark-area"/>${refLine}<polyline points="${pts}" class="spark-line"/></svg>`;
}

/** Bandeau éphémère. */
export function toast(msg, kind = 'info', ms = 4000) {
  const host = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = msg;
  host.appendChild(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 400);
  el.addEventListener('click', () => el.remove());
}

/** Fenêtre modale ; `onSubmit(formData)` peut retourner false pour rester ouverte. */
export function modal({ title, html, submit = 'Valider', cancel = 'Annuler', danger = false, onSubmit, onOpen }) {
  const host = document.getElementById('modal');
  host.classList.remove('open');
  host.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <form>
      <header><h2>${esc(title)}</h2><button type="button" class="icon-btn" data-close aria-label="Fermer">✕</button></header>
      <div class="sheet-body">${html}</div>
      <footer>
        ${cancel ? `<button type="button" class="btn ghost" data-close>${esc(cancel)}</button>` : ''}
        ${submit ? `<button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(submit)}</button>` : ''}
      </footer>
    </form></div>`;
  host.hidden = false;
  requestAnimationFrame(() => host.classList.add('open'));
  const form = host.querySelector('form');
  const sheet = host.firstElementChild;
  const close = () => {
    if (host.firstElementChild !== sheet) return; // une autre fenêtre a pris la place
    host.classList.remove('open');
    setTimeout(() => { if (host.firstElementChild === sheet) { host.hidden = true; host.innerHTML = ''; } }, 200);
  };
  host.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
  host.onclick = (e) => { if (e.target === host) close(); };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = onSubmit ? await onSubmit(new FormData(form), form) : true;
    if (ok !== false) close();
  });
  onOpen?.(form);
  return { close, form };
}
