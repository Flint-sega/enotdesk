// Логика плавающего Host Mini-HUD (Волна 2): только UI, без сети и Node.
const hud = window.enotHud;
const $ = (id) => document.getElementById(id);

let collapsed = false;
let startedAt = Date.now();

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function tick() {
  const el = $('hud-timer');
  if (el) el.textContent = formatElapsed(Date.now() - startedAt);
}

setInterval(tick, 1000);

function applyLabels(labels = {}) {
  const map = {
    'hud-pause': labels.pause,
    'hud-audio': labels.audio,
    'hud-chat': labels.chat,
    'hud-end': labels.end,
    'hud-collapse': collapsed ? labels.expand : labels.collapse,
  };
  for (const [id, lbl] of Object.entries(map)) {
    const el = $(id);
    if (el && typeof lbl === 'string' && lbl) {
      el.setAttribute('aria-label', lbl);
      el.setAttribute('title', lbl);
    }
  }
}

let lastLabels = {};

hud?.onState((st) => {
  if (!st || typeof st !== 'object') return;
  if (st.theme === 'light' || st.theme === 'dark') {
    document.documentElement.dataset.theme = st.theme;
  }
  if (typeof st.operator === 'string') {
    $('hud-operator').textContent = st.operator || '—';
  }
  if (Number.isFinite(st.startedAt) && st.startedAt > 0) {
    startedAt = st.startedAt;
    tick();
  }
  const paused = st.paused === true;
  $('hud-dot')?.classList.toggle('paused', paused);
  $('hud-pause')?.classList.toggle('active', paused);
  $('hud-audio')?.classList.toggle('active', st.audioLive === true);
  if (st.labels && typeof st.labels === 'object') {
    lastLabels = st.labels;
    applyLabels(lastLabels);
  }
});

$('hud-collapse')?.addEventListener('click', () => {
  collapsed = !collapsed;
  $('hud-pill')?.classList.toggle('collapsed', collapsed);
  applyLabels(lastLabels);
  hud?.setCollapsed(collapsed);
});
$('hud-pause')?.addEventListener('click', () => hud?.sendAction('toggle-pause'));
$('hud-audio')?.addEventListener('click', () => hud?.sendAction('toggle-audio'));
$('hud-chat')?.addEventListener('click', () => hud?.sendAction('open-chat'));
$('hud-end')?.addEventListener('click', () => hud?.sendAction('end-session'));
