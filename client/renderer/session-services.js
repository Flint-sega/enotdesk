// Сессионные сервисы клиента помощи (host) поверх DataChannel (ADR 0014):
// чат, буфер обмена, передача файлов операторам. Вся сетевая логика — через
// window.enot и state. Операторская сторона — программа оператора с сервера.

import { $, enot, text, show, hide } from './dom.js';
import { state } from './state.js';
import { t } from '../lib/i18n.mjs';
import { parseChatMessage, chatMessage } from '../lib/chat.mjs';
import { participantsMessage, parseControlMessage } from '../lib/input-arbiter.mjs';
// Чистый модуль без node-импортов: lib/term.mjs тянет node:child_process,
// который в sandbox-рендерере блокируется CSP и роняет весь модульный граф.
import { rejectTermChannel } from '../lib/term-protocol.mjs';
import { parseClipMessage, clipMessage } from '../lib/clipboard-sync.mjs';
import { parseAnnotateMessage, createAnnotateRateLimiter } from '../lib/annotate.mjs';
import { parseAudioCommand } from '../lib/audio-policy.mjs';
import { parseVideoProfileCommand } from '../lib/video-profile.mjs';
import {
  parseFileControl, createFileReceiver, createFileSender,
  fileMeta, fileAccept, fileReject, makeFileId,
} from '../lib/file-transfer.mjs';

// Хуки медиа-слоя (регистрирует session-media.js, чтобы session-services.js не
// зависел от session-media/client-view и оставался тестируемым в изоляции).
let mediaControls = {
  broadcastDisplaysList: () => Promise.resolve(),
  switchToDisplayId: () => Promise.resolve({ ok: false, reason: 'switch-unavailable' }),
  setOperatorQuality: () => false,
  toggleSystemAudio: () => Promise.resolve({ ok: false, state: 'unavailable', reason: 'audio-unavailable' }),
  sendAudioState: () => {},
};
export function registerMediaControls(hooks) {
  mediaControls = { ...mediaControls, ...hooks };
}

const rendererAnnotateLimiter = createAnnotateRateLimiter();

function handleHostInputAction(ch, raw, opKey) {
  if (typeof raw !== 'string') return false;
  let ev = null;
  try { ev = JSON.parse(raw); } catch { return false; }
  if (!ev || typeof ev !== 'object') return false;
  const reply = (obj) => {
    try { if (ch.readyState === 'open') ch.send(JSON.stringify(obj)); } catch { /* канал закрывается */ }
  };
  if (ev.type === 'annotate') {
    if (typeof enot.annotate !== 'function') {
      reply({ type: 'action-result', action: 'annotate', ok: false, reason: 'annotate-unsupported' });
      return true;
    }
    const parsed = parseAnnotateMessage(ev);
    if (!parsed) return true;
    if (!rendererAnnotateLimiter.allow(opKey, parsed)) return true;
    enot.annotate(parsed, { sender: opKey, author: operatorName(opKey) })
      .then((r) => {
        if (r && !r.ok && r.reason) {
          reply({ type: 'action-result', action: 'annotate', ok: false, reason: r.reason });
        }
      })
      .catch(() => {});
    return true;
  }
  if (ev.type === 'select-display' && typeof ev.id === 'string') {
    mediaControls.switchToDisplayId(ev.id, opKey)
      .then((r) => reply({ type: 'action-result', action: 'select-display', ok: !!r?.ok, ...(r?.ok ? { id: ev.id } : { reason: r?.reason || 'switch-failed' }) }))
      .catch(() => reply({ type: 'action-result', action: 'select-display', ok: false, reason: 'switch-failed' }));
    return true;
  }
  const audioCmd = parseAudioCommand(ev);
  if (audioCmd) {
    mediaControls.toggleSystemAudio(audioCmd.enabled)
      .then((r) => reply({ type: 'action-result', action: 'audio-toggle', ok: !!r?.ok, state: r?.state ?? 'unavailable', ...(r?.reason ? { reason: r.reason } : {}) }))
      .catch(() => reply({ type: 'action-result', action: 'audio-toggle', ok: false, state: 'unavailable', reason: 'audio-unavailable' }));
    return true;
  }
  const profileCmd = parseVideoProfileCommand(ev);
  if (profileCmd) {
    const ok = mediaControls.setOperatorQuality(opKey, ev);
    reply({ type: 'action-result', action: 'quality', ok, quality: profileCmd.id });
    return true;
  }
  if (ev.cmd === 'sas' || ev.cmd === 'lock') {
    reply({ type: 'action-result', action: ev.cmd, ok: false, reason: 'attended-unsupported' });
    return true;
  }
  if (typeof ev.blockInput === 'boolean') {
    reply({ type: 'action-result', action: 'block-input', ok: false, reason: 'attended-unsupported' });
    return true;
  }
  if (ev.display === 'off' || ev.display === 'on') {
    reply({ type: 'action-result', action: 'display', ok: false, reason: 'attended-unsupported' });
    return true;
  }
  return false;
}

// whoKey: 'you' | 'operator' | 'system' — подпись берётся из словаря,
// а класс строки (me/them) определяется ключом, не переведённым текстом.
// opName (G2): имя автора для сообщений операторов («Оператор {name}»); без
// имени (старый сервер не прислал) — прежний ключ chat.operator.
export function appendChat(logId, whoKey, value, opName) {
  const log = $(logId);
  const line = document.createElement('p');
  line.className = `chat-line chat-${whoKey === 'you' ? 'me' : 'them'}`;
  const name = document.createElement('strong');
  const label = whoKey === 'operator' && opName ? t('op.messageBy', { name: opName }) : t(`chat.${whoKey}`);
  name.textContent = `${label}: `;
  line.appendChild(name);
  line.appendChild(document.createTextNode(value));
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}

function sendChat() {
  const input = $('client-chat-input');
  const value = input.value.trim();
  if (!value) return;
  // G2: исходящие хоста помечаются from:'host' — операторы-получатели отличают
  // его от сообщений других операторов (старые клиенты поле молча игнорируют)
  const wire = chatMessage(value, { from: 'host' });
  if (!wire) { input.value = ''; return; }
  // Мультиоператор: сообщение клиента уходит ВСЕМ присоединённым операторам
  let sent = false;
  for (const dc of hostOperatorChannels('chat')) {
    try { dc.send(wire); sent = true; } catch { /* канал закрывается */ }
  }
  if (!sent) return;
  appendChat('client-chat-log', 'you', value);
  input.value = '';
}
$('client-chat-send').addEventListener('click', sendChat);
$('client-chat-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); sendChat(); }
});

// Имя оператора для списка участников (ADR 0035): из operator-joined.
export const operatorName = (id) => state.operators.get(id)?.name ?? '';

const ALLOWED_HOST_CHANNELS = new Set(['input', 'chat', 'clip', 'file', 'fm', 'term']);
let hostFmAllowed = false;

function broadcastFmConsentState(allowed, reason = '') {
  const payload = JSON.stringify({ type: 'fm-consent-state', allowed: Boolean(allowed), ...(reason ? { reason } : {}) });
  for (const dc of hostOperatorChannels('fm')) {
    try { dc.send(payload); } catch { /* closing */ }
  }
}

enot.onFmOut?.((msg) => {
  if (!msg || typeof msg.opKey !== 'string') return;
  const ch = state.operators.get(msg.opKey)?.dcs?.fm;
  if (!ch || ch.readyState !== 'open') return;
  try { ch.send(msg.data); } catch { /* closing */ }
});

enot.onFmConsentReq?.(() => {
  if (!state.session) return;
  show($('client-fm-consent'));
});

$('btn-fm-allow')?.addEventListener('click', () => {
  hide($('client-fm-consent'));
  enot.fmConsent?.(true)
    .then((r) => {
      hostFmAllowed = Boolean(r?.allowed);
      broadcastFmConsentState(hostFmAllowed, hostFmAllowed ? '' : (r?.reason || 'denied'));
    })
    .catch(() => {
      hostFmAllowed = false;
      broadcastFmConsentState(false, 'denied');
    });
});

$('btn-fm-deny')?.addEventListener('click', () => {
  hide($('client-fm-consent'));
  hostFmAllowed = false;
  enot.fmConsent?.(false).catch(() => {});
  broadcastFmConsentState(false, 'denied');
});

// Host-сторона: приём каналов оператора. opKey (claimId) различает операторов —
// каналы keyed `${label}:${opKey}`; ввод ЛЮБОГО оператора идёт в одну очередь
// инъекции (last-write-wins, модель RustDesk).
export function wireHostChannel(ch, opKey = 'primary') {
  if (!ch || !ALLOWED_HOST_CHANNELS.has(ch.label)) return;
  state.dcs ??= {};
  state.dcs[`${ch.label}:${opKey}`] = ch;
  // Зеркало в персональную карту оператора: fan-out (чат/буфер) и дроп
  // читают op.dcs, keyed-запись в state.dcs — плоский индекс.
  const op = state.operators.get(opKey);
  if (op) { op.dcs ??= {}; op.dcs[ch.label] = ch; }
  if (ch.label === 'input') {
    // Арбитраж ввода (W-C4): служебные claim/release перехватываются до событий
    // ввода; события уходят в main с opKey — не-активного оператора main отбросит
    // до инъекции (idle-таймер считает только разрешённые).
    ch.onmessage = (m) => {
      const svc = parseControlMessage(m.data);
      if (svc) {
        if (svc.type === 'claim-input') enot.inputClaim(opKey).catch(() => {});
        else if (svc.type === 'release-input') enot.inputRelease(opKey).catch(() => {});
        else if (svc.type === 'pass-input') enot.inputPass?.(opKey, svc.to).catch(() => {});
        else if (svc.type === 'view-only') enot.inputViewOnly?.(opKey, svc.on).catch(() => {});
        return; // служебное (и битое служебное) в инъекцию не идёт
      }
      if (handleHostInputAction(ch, m.data, opKey)) return;
      enot.input(m.data, opKey).catch(() => {});
    };
    // Начальный input-grant (P3-1 ревью Рината, приёмка C+D): событие
    // input-active может прийти до открытия канала (inputAttach уходит раньше
    // createOffer) и потеряться на ещё не открытом канале — сливаем текущее
    // состояние арбитража оператору в момент готовности его канала.
    const sendInitialGrant = () => {
      try { ch.send(JSON.stringify({ type: 'input-grant', granted: state.inputActiveClaimId === opKey })); } catch { /* канал закрывается */ }
      // ADR 0035: и текущий состав сеанса — список мог разойтись до открытия канала
      if (state.inputParticipants) {
        try { ch.send(JSON.stringify(participantsMessage(state.inputParticipants, opKey, operatorName))); } catch { /* канал закрывается */ }
      }
      // Список мониторов хоста и текущий статус системного звука (Волна 2)
      mediaControls.broadcastDisplaysList(ch).catch(() => {});
      mediaControls.sendAudioState(ch);
    };
    // W-C5: деградация без видео — честный статус по input-каналу оператора,
    // как только канал открыт (каналы открываются после answer)
    if (op && op.noVideo) {
      const info = JSON.stringify({ type: 'session-info', video: false, reason: 'video-slots-full' });
      const sendInfo = () => { sendInitialGrant(); try { ch.send(info); } catch { /* канал закрывается */ } };
      if (ch.readyState === 'open') sendInfo();
      else ch.onopen = sendInfo;
    } else if (ch.readyState !== 'open') {
      ch.onopen = sendInitialGrant;
    } else {
      sendInitialGrant();
    }
  } else if (ch.label === 'chat') {
    ch.onmessage = (m) => {
      const msg = parseChatMessage(m.data);
      if (!msg) return;
      const opName = state.operators.get(opKey)?.name ?? '';
      appendChat('client-chat-log', 'operator', msg.text, opName);
      // чат-виджет в углу (спека владельца 02.10): показываем сообщение оператора
      enot.chatWidgetMsg?.(msg.text);
      // Мультиоператор: хост — точка fan-out и для операторов: сообщение
      // одного оператора релеется чат-каналам остальных (исходящие хоста уже
      // уходят всем — sendChat/sendWidgetChat). Приёмка C+D (16.10): раньше
      // сообщения операторов видел только хост, операторы — друг друга нет.
      // G2 (16.10): релей подписан автором (from:'operator', name) — хост
      // единственный, кто может ставить метку, оператор не подделает «хоста»;
      // старые клиенты (≤0.6.20) лишние поля игнорируют и видят текст как раньше.
      const wire = chatMessage(msg.text, { from: 'operator', ...(opName ? { name: opName } : {}) });
      if (!wire) return;
      for (const dc of hostOperatorChannels('chat')) {
        if (dc === ch) continue; // отправителю не эхаем
        try { dc.send(wire); } catch { /* канал закрывается */ }
      }
    };
  } else if (ch.label === 'clip') {
    ch.onopen = () => {
      if (state.role === 'client' && state.clip.client) enot.clipWatch?.(true).catch(() => {});
    };
    ch.onmessage = (m) => {
      const msg = parseClipMessage(m.data);
      if (msg && state.clip.client) enot.copy(msg.text, { fromRemote: true }).catch(() => { /* буфер недоступен */ });
    };
  } else if (ch.label === 'file') {
    ch.binaryType = 'arraybuffer';
    ch.onmessage = (m) => hostFileMessage(ch, m.data, opKey);
  } else if (ch.label === 'fm') {
    ch.binaryType = 'arraybuffer';
    const sendState = () => {
      try { ch.send(JSON.stringify({ type: 'fm-consent-state', allowed: hostFmAllowed })); } catch { /* closing */ }
    };
    if (ch.readyState === 'open') sendState();
    else ch.onopen = sendState;
    ch.onmessage = (m) => {
      enot.fmSend?.(opKey, m.data).catch(() => {});
    };
  } else if (ch.label === 'term') {
    // Терминал — только machine-сеанс (R09): человек-хост честно отказывает.
    rejectTermChannel(ch);
  }
}

// Открытые каналы `label` всех присоединённых операторов (fan-out клиентских
// сообщений: чат/буфер/файл).
function hostOperatorChannels(label) {
  const out = [];
  for (const op of state.operators.values()) {
    const ch = op.dcs?.[label];
    if (ch?.readyState === 'open') out.push(ch);
  }
  return out;
}

// Ответ клиента из чат-виджета: отправка в DC чата + лог основного окна
// (маршрут: виджет → main → onChatWidgetOut). Вызывается из session-media.
// G2: исходящие хоста — from:'host' (паритет с sendChat клиентской стороны).
export function sendWidgetChat(text) {
  const wire = chatMessage(text, { from: 'host' });
  if (!wire) return;
  let sent = false;
  for (const dc of hostOperatorChannels('chat')) {
    try { dc.send(wire); sent = true; } catch { /* канал закрывается */ }
  }
  if (!sent) return;
  appendChat('client-chat-log', 'you', text);
}

export function listenChatWidgetOut() {
  enot.onChatWidgetOut?.((text) => sendWidgetChat(String(text ?? '').slice(0, 2000)));
}

function pushHostClipboard(rawText) {
  if (state.role !== 'client' || !state.clip.client) return;
  const wire = clipMessage(rawText);
  if (!wire) return;
  for (const dc of hostOperatorChannels('clip')) {
    try { dc.send(wire); } catch { /* канал закрывается */ }
  }
}

// Исходящий буфер: событие copy на вкладке клиента и системный OS-наблюдатель
// (ADR 0044) уходят всем присоединённым операторам, только если синхронизация включена.
document.addEventListener('copy', () => {
  pushHostClipboard(String(document.getSelection?.() ?? ''));
});
enot.onClipChanged?.((txt) => {
  pushHostClipboard(String(txt ?? ''));
});
$('clip-client-toggle').addEventListener('change', (e) => {
  state.clip.client = e.target.checked;
  enot.clipWatch?.(state.clip.client && state.operators.size > 0).catch(() => {});
});

// Приём файлов per-оператор (key = claimId): файловые каналы независимы.
const fileRxs = new Map(); // opKey → {rx, dc, prog}

// Уборка при дропе оператора (конец сеанса / смерть его pc): недокачанный
// приёмник не должен переживать канал.
export function resetFileReceivers(opKey) {
  const box = $('client-file-prompt');
  if (opKey === undefined) {
    rendererAnnotateLimiter.reset();
    fileRxs.clear();
    hostFmAllowed = false;
    hide($('client-fm-consent'));
    if (box) box.textContent = '';
  } else {
    rendererAnnotateLimiter.drop(opKey);
    fileRxs.delete(opKey);
    if (box && Array.isArray(box.children) || box?.children?.length) {
      const slot = [...box.children].find((el) => el.dataset?.opKey === String(opKey));
      slot?.remove?.();
    }
  }
}

function showFileProgress(rx) {
  return () => {
    if (!rx || !rx.prog) return;
    rx.prog.textContent = t('files.progress', {
      got: (rx.received / 1048576).toFixed(1),
      total: (rx.meta.size / 1048576).toFixed(1),
    });
  };
}

function saveReceivedBlob(blob, name, box) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.textContent = t('files.saveLink', { name, size: (blob.size / 1048576).toFixed(1) });
  box.textContent = '';
  box.appendChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Клиент: оператор отправляет файл — явное «Принять/Отклонить» обязательно.
// До «Принять» куски не берутся (решение владельца 25.10): новый оператор и не
// шлёт их раньше, старый — получит «передача прервана».
// Приём per-оператор (key = claimId): файловые каналы независимы.
function hostFileMessage(ch, data, opKey) {
  if (typeof data === 'string') {
    const ctl = parseFileControl(data);
    if (!ctl) return;
    const box = $('client-file-prompt');
    const getSlot = () => {
      let slot = [...box.children].find((el) => el.dataset?.opKey === String(opKey));
      if (!slot) {
        slot = document.createElement('div');
        slot.dataset.opKey = String(opKey);
        box.appendChild(slot);
      }
      return slot;
    };
    const removeSlot = () => {
      const slot = [...box.children].find((el) => el.dataset?.opKey === String(opKey));
      slot?.remove();
    };
    if (ctl.kind === 'meta') {
      const rx = createFileReceiver(ctl, { requireAccept: true });
      const prog = document.createElement('p');
      prog.className = 'note';
      fileRxs.set(opKey, { rx, dc: ch, prog });
      const slot = getSlot();
      slot.textContent = '';
      const label = document.createElement('p');
      label.textContent = t('files.fromOperator', { name: ctl.name, size: (ctl.size / 1048576).toFixed(1) });
      const accept = document.createElement('button');
      accept.className = 'btn';
      accept.textContent = t('files.accept');
      accept.addEventListener('click', () => {
        rx.accept();
        try { ch.send(fileAccept(ctl.id)); } catch { /* канал закрыт */ }
        slot.textContent = '';
        slot.appendChild(prog);
      });
      const reject = document.createElement('button');
      reject.className = 'btn danger-ghost';
      reject.textContent = t('files.reject');
      reject.addEventListener('click', () => {
        fileRxs.delete(opKey);
        removeSlot();
        try { ch.send(fileReject(ctl.id)); } catch { /* канал закрыт */ }
      });
      slot.append(label, accept, reject);
    } else if (ctl.kind === 'done') {
      const entry = fileRxs.get(opKey);
      const { rx } = entry ?? {};
      if (!rx) return;
      const blob = rx.complete();
      const name = rx.meta.name;
      fileRxs.delete(opKey);
      if (!blob) {
        if (!rx.accepted) removeSlot(); // кнопки «Принять» больше не к чему
        appendChat('client-chat-log', 'system', t('files.broken'));
        return;
      }
      saveReceivedBlob(blob, name, getSlot());
    }
    return;
  }
  const { rx } = fileRxs.get(opKey) ?? {};
  if (rx?.push(data)) showFileProgress(rx)();
}

// Отправка файла оператору: meta + чанки через file-канал. Файл приходит и из
// input, и из drag&drop — общий путь один; получатель видит прогресс/ссылку.
export async function sendFileFrom(file) {
  if (!file) return;
  // Мультиоператор: файловые каналы keyed `file:<claimId>`. Волна 1 шлёт
  // первому открытому каналу (адресная передача нескольким — волна 2).
  let dc = null;
  for (const key of Object.keys(state.dcs ?? {})) {
    if (key.startsWith('file:') && state.dcs[key]?.readyState === 'open') { dc = state.dcs[key]; break; }
  }
  if (!dc || dc.readyState !== 'open') {
    // Фолбэк: резервный релей сервера (TTL 3 суток) — файл уходит ссылкой получателю
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const up = await enot.relayUpload(file.name, buf);
      await enot.sendFileLink({ name: up.name, size: up.size, url: up.url });
      text($('client-live-note'), t('files.relayLink', { name: up.name }));
    } catch { /* релей недоступен — честно молчим, канал всё равно мёртв */ }
    return;
  }
  const id = makeFileId();
  try {
    dc.send(fileMeta(id, file.name, file.size));
    createFileSender({ file, dc, id }).start();
  } catch { /* канал закрыт */ return; }
  text($('client-live-note'), t('files.sending', { name: file.name }));
}
$('btn-client-file').addEventListener('click', () => $('client-file-input').click());
$('client-file-input').addEventListener('change', () => {
  const input = $('client-file-input');
  const file = input.files?.[0];
  input.value = '';
  sendFileFrom(file);
});

// Drag&drop файла на карточку живого сеанса клиента.
function wireFileDrop(zone) {
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('drop-hover');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drop-hover'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drop-hover');
    sendFileFrom(e.dataTransfer?.files?.[0]);
  });
}
wireFileDrop($('client-connected'));
