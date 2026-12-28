// Медиа сеанса клиента помощи (host): захват экрана, выбор и смена источника,
// пауза трансляции, персональные pc операторов, адаптивный битрейт.
// Операторская сторона — программа оператора с сервера (ADR 0033, этап 3).

import { $, enot, text, show, hide, setBusyAll, errorText } from './dom.js';
import { state } from './state.js';
import { t } from '../lib/i18n.mjs';
import { wireHostChannel, resetFileReceivers, operatorName, registerMediaControls } from './session-services.js';
import { participantsMessage } from '../lib/input-arbiter.mjs';
import { videoAllowed } from '../lib/multiop-limits.mjs';
import { setVideoEnabled } from '../lib/media-toggle.mjs';
import { summarizeStats } from '../lib/rtc-stats.mjs';
import { nextTarget, TOP_BITRATE } from '../lib/adaptive-bitrate.mjs';
import { supportsSystemAudio, audioStateMessage } from '../lib/audio-policy.mjs';
import { parseVideoProfileCommand, sortCodecPreferences } from '../lib/video-profile.mjs';
// Медиатор смены экрана клиента (CS-2, ADR 0047): регистрируется из app.js,
// чтобы разорвать цикл импортов session-media.js ↔ views/client-view.js.
let clientShow = () => {};
export function registerClientShow(fn) {
  if (typeof fn === 'function') clientShow = fn;
}

// Пауза трансляции: чёрные кадры оператору, явный статус у клиента + синхронное гашение аудио (0C-3).
let streamPaused = false;
let sessionStartedAt = 0;
let hostAudioWanted = false;
let hostAudioMuted = false;
let audioTrack = null;
let audioStatus = 'off';

function syncHud() {
  if (!state.session) return;
  const opName = $('connected-operator')?.textContent?.trim() || state.pendingClaim?.callerDisplay || '—';
  enot.hudUpdate?.({
    operator: opName,
    startedAt: sessionStartedAt || Date.now(),
    paused: streamPaused,
    audioLive: audioStatus === 'live' && !streamPaused && !hostAudioMuted,
  }).catch(() => {});
}

function broadcastAudioState(nextState, reason = '', targetCh = null) {
  audioStatus = nextState;
  const payload = JSON.stringify(audioStateMessage(nextState, reason));
  if (targetCh) {
    if (targetCh.readyState === 'open') { try { targetCh.send(payload); } catch { /* closing */ } }
    return;
  }
  for (const op of state.operators.values()) {
    const ch = op.dcs?.input;
    if (ch?.readyState === 'open') { try { ch.send(payload); } catch { /* closing */ } }
  }
  syncHud();
}

function syncAudioTrackEnabled() {
  if (!audioTrack) return;
  const live = !streamPaused && !hostAudioMuted && hostAudioWanted;
  try { audioTrack.enabled = live; } catch { /* track stopped */ }
  broadcastAudioState(live ? 'live' : (streamPaused || hostAudioMuted ? 'muted-by-host' : 'off'));
}

async function replaceAudioTrackOnAllPeers(nextTrack) {
  for (const op of state.operators.values()) {
    if (op.noVideo) continue;
    try {
      const tr = op.pc.getTransceivers().find((t) => t.sender?.track?.kind === 'audio' || t.receiver?.track?.kind === 'audio');
      if (tr?.sender) await tr.sender.replaceTrack(nextTrack ?? null);
    } catch { /* closing */ }
  }
}

export async function toggleSystemAudio(enabled, { byHost = false } = {}) {
  const want = Boolean(enabled);
  if (byHost) {
    hostAudioMuted = !want;
    if (audioTrack) {
      syncAudioTrackEnabled();
      return { ok: true, state: audioStatus };
    }
    if (!want) {
      broadcastAudioState('muted-by-host');
      return { ok: true, state: 'muted-by-host' };
    }
  }
  hostAudioWanted = want;
  if (!want) {
    try { audioTrack?.stop(); } catch { /* ignore */ }
    audioTrack = null;
    await enot.setAudioCapture?.(false).catch(() => {});
    await replaceAudioTrackOnAllPeers(null);
    broadcastAudioState('off');
    return { ok: true, state: 'off' };
  }
  if (hostAudioMuted && !byHost) {
    broadcastAudioState('muted-by-host');
    return { ok: false, state: 'muted-by-host', reason: 'muted-by-host' };
  }
  const perms = await enot.permissions().catch(() => ({}));
  if (!supportsSystemAudio(perms?.platform)) {
    hostAudioWanted = false;
    broadcastAudioState('unavailable', 'audio-unavailable');
    return { ok: false, state: 'unavailable', reason: 'audio-unavailable' };
  }
  const cap = await enot.setAudioCapture?.(true).catch(() => ({ ok: false }));
  if (!cap?.ok) {
    hostAudioWanted = false;
    broadcastAudioState('unavailable', 'audio-unavailable');
    return { ok: false, state: 'unavailable', reason: 'audio-unavailable' };
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    const nextAudio = stream.getAudioTracks()[0] ?? null;
    // Оставляем только аудиотрек, видео-дубликат сразу останавливаем, чтобы не рвать основной видеопоток
    stream.getVideoTracks().forEach((tr) => tr.stop());
    if (!nextAudio) {
      hostAudioWanted = false;
      await enot.setAudioCapture?.(false).catch(() => {});
      broadcastAudioState('unavailable', 'audio-unavailable');
      return { ok: false, state: 'unavailable', reason: 'audio-unavailable' };
    }
    try { audioTrack?.stop(); } catch { /* ignore */ }
    audioTrack = nextAudio;
    nextAudio.addEventListener?.('ended', () => {
      if (audioTrack === nextAudio) {
        audioTrack = null;
        hostAudioWanted = false;
        void replaceAudioTrackOnAllPeers(null);
        broadcastAudioState('off');
      }
    });
    await replaceAudioTrackOnAllPeers(audioTrack);
    syncAudioTrackEnabled();
    return { ok: true, state: audioStatus };
  } catch {
    hostAudioWanted = false;
    await enot.setAudioCapture?.(false).catch(() => {});
    broadcastAudioState('unavailable', 'audio-unavailable');
    return { ok: false, state: 'unavailable', reason: 'audio-unavailable' };
  }
}

function toggleHostStreamPause() {
  if (!state.localStream) return;
  streamPaused = !streamPaused;
  setVideoEnabled(state.localStream, !streamPaused);
  if (audioTrack) syncAudioTrackEnabled();
  text($('btn-pause-stream'), streamPaused ? t('client.showScreen') : t('client.hideScreen'));
  text($('client-live-note'), streamPaused ? t('client.pausedNote') : '');
  // Помощнику — пояснение вместо немого чёрного поля (приёмка 21.12): тем же
  // статусом, что сбой захвата; снова показывает — running.
  enot.captureStatus(streamPaused ? 'paused' : 'running', streamPaused ? 'host-hidden' : '').catch(() => {});
  if (streamPaused) enot.annotateClear?.().catch(() => {});
  syncHud();
}

$('btn-pause-stream').addEventListener('click', toggleHostStreamPause);

enot.onHudAction?.((action) => {
  if (action === 'toggle-pause') toggleHostStreamPause();
  else if (action === 'toggle-audio') {
    const currentlyLive = audioStatus === 'live' && !hostAudioMuted;
    void toggleSystemAudio(!currentlyLive, { byHost: true });
  } else if (action === 'open-chat') {
    $('client-chat-input')?.focus();
  } else if (action === 'end-session') {
    $('btn-stop')?.click();
  }
});

// Адаптивный битрейт (A3): решение по тем же rtc-stats принимает чистая
// политика (adaptive-bitrate.mjs), применяет — host-сторона, потому что
// sender.setParameters есть только у отправителя видео. Потери своего
// исходящего потока host видит в remote-inbound-rtp (их дополняет
// summarizeStats), rtt — из candidate-pair своей стороны.
let adaptive = { target: TOP_BITRATE, lastChangeAt: 0 };
let adaptiveTimer = null;
// Мультиоператор: per-viewer контроль (у каждого pc свой энкодер и свой REMB/
// TWCC — проще и точнее глобального VIDEO_QOS RustDesk). Ступень по каждому pc
// своя; новая ступень applyVideoCap-ится в свой sender.
// Ручные потолки качества для attended-сеанса (когда оператор явно выбрал пресет).
const MANUAL_QUALITY_BITRATES = {
  high: 2_500_000,
  medium: 1_200_000,
  low: 600_000,
};
let activeSourceId = null;
let cachedWayland = null;
let displaySwitching = false;

function startAdaptiveIfNeeded() {
  if (adaptiveTimer) return;
  adaptiveTimer = setInterval(async () => {
    const now = Date.now();
    for (const op of state.operators.values()) {
      if (op.manualBitrate != null) continue;
      try {
        const summary = summarizeStats(await op.pc.getStats());
        if (!summary) continue;
        const { target, changed } = nextTarget(summary, op.adaptive.target, op.adaptive.lastChangeAt, now);
        if (!changed) continue;
        op.adaptive = { target, lastChangeAt: now };
        applyVideoCap(op.pc, target);
      } catch { /* соединение закрывается — не критично */ }
    }
  }, 2000);
}
function stopAdaptive() {
  clearInterval(adaptiveTimer);
  adaptiveTimer = null;
}

export function cleanupSession() {
  stopMedia();
  enot.chatWidgetEnd?.(); // чат-виджет сессионный — закрываем вместе с сеансом
  enot.hudClose?.().catch(() => {});
  enot.setAudioCapture?.(false).catch(() => {});
  enot.clipWatch?.(false).catch(() => {});
  enot.annotateClear?.().catch(() => {});
  removeCaptureCard(); // карточка ретрая не переживает сеанс (ревью GLM-5.3 v0.3.0)
  removeSourcePicker();
  enot.closeSignal().catch(() => {});
  streamPaused = false;
  sessionStartedAt = 0;
  hostAudioWanted = false;
  hostAudioMuted = false;
  audioStatus = 'off';
  text($('btn-pause-stream'), t('client.hideScreen'));
  text($('client-live-note'), '');
  state.session = null;
  state.pendingClaim = null;
  state.inputActiveClaimId = null; // арбитраж сеанса не протекает в следующий (P3-1)
  activeSourceId = null;
}

export function stopMedia() {
  stopAllOperators(); // персональные pc всех операторов закрываются вместе с сеансом
  try { state.localStream?.getTracks().forEach((track) => track.stop()); } catch { /* треки уже остановлены */ }
  try { audioTrack?.stop(); } catch { /* уже остановлен */ }
  audioTrack = null;
  for (const ch of Object.values(state.dcs ?? {})) { try { ch.close(); } catch { /* уже закрыт */ } }
  state.localStream = null;
  state.dcs = null;
  stopAdaptive();
  adaptive = { target: TOP_BITRATE, lastChangeAt: 0 };
}

// Версия клиента: лениво, для диагностики в текстах ошибок.
let cachedVersion = null;
async function clientVersion() {
  if (!cachedVersion) {
    try { cachedVersion = await enot.appVersion(); } catch { cachedVersion = '?'; }
  }
  return cachedVersion;
}

// Диагностика отказа захвата: fallback-кнопка «Начать показ экрана» — повторная
// попытка без перезапуска сеанса. Карточка живёт модульно: удаляется при успехе,
// новом вызове и в cleanupSession — иначе переживает сеанс и запускает
// «призрачный» захват (ревью GLM-5.3 v0.3.0).
let captureCard = null;
export function removeCaptureCard() {
  captureCard?.remove();
  captureCard = null;
}
function captureFailureUi(opts = {}) {
  removeCaptureCard();
  const card = document.createElement('div');
  card.className = 'card capture-card';
  const btn = document.createElement('button');
  btn.className = 'cta';
  btn.textContent = t('client.retryCapture');
  btn.addEventListener('click', async () => {
    // сеанс мог закончиться, пока карточка висела — призрачный захват не запускаем
    if (!state.session || state.localStream) { removeCaptureCard(); return; }
    btn.disabled = true;
    try {
      removeCaptureCard();
      await startHostRtc();
    } catch { /* ошибка уже показана в статусах сеанса */ }
  });
  const row = document.createElement('div');
  row.className = 'row';
  row.append(btn);
  // macOS: прямая кнопка в Системные настройки Записи экрана + резервный системный picker
  if (opts.platform === 'darwin' && typeof enot.openSystemSettings === 'function') {
    const macBtn = document.createElement('button');
    macBtn.className = 'btn';
    macBtn.textContent = t('client.openScreenSettings');
    macBtn.addEventListener('click', () => { enot.openSystemSettings('screen').catch(() => {}); });
    row.append(macBtn);
  }
  if (opts.platform === 'darwin' && opts.canUseSystemPicker) {
    const pickBtn = document.createElement('button');
    pickBtn.className = 'btn';
    pickBtn.textContent = t('client.useSystemPicker');
    pickBtn.addEventListener('click', async () => {
      if (!state.session || state.localStream) { removeCaptureCard(); return; }
      pickBtn.disabled = true;
      try {
        removeCaptureCard();
        await startHostRtc({ useSystemPicker: true });
      } catch { /* ошибка уже показана */ }
    });
    row.append(pickBtn);
  }
  // Сеанс жив (согласие дано), поэтому «Повторить» экрана ошибки здесь не к месту
  // (CSS прячет его при карточке) — выход из сеанса даёт своя кнопка
  const stop = document.createElement('button');
  stop.className = 'btn danger-ghost';
  stop.textContent = t('client.endSession');
  stop.addEventListener('click', () => { removeCaptureCard(); $('btn-stop').click(); });
  row.append(stop);
  card.appendChild(row);
  $('client-error').after(card);
  captureCard = card;
  clientShow('error');
}

// Отказ ОС в захвате: честный текст про разрешение «Запись экрана» + версия и
// техническая деталь (без префикса IPC-обёртки Electron)
async function showCaptureDenied(err, sel = null) {
  const perms = await enot.permissions().catch(() => ({}));
  const platform = sel?.platform ?? perms.platform ?? '';
  const v = await clientVersion();
  const detail = err && err.name
    ? ` (${err.name}: ${errorText(err)})`
    : (sel?.screenCapture ? ` (${sel.screenCapture})` : '');
  text($('client-error-text'), (platform === 'darwin' ? t('client.permMac') : t('client.permOther')) + ` [${t('client.captureVersionTag', { v })}]` + detail);
  clientShow('error');
  return {
    stream: null,
    reason: 'os',
    platform,
    canUseSystemPicker: Boolean(sel?.canUseSystemPicker || platform === 'darwin'),
  };
}

function captureErrorText(sel) {
  switch (sel?.code) {
    case 'no-displays': return t('client.noDisplays');
    case 'no-capture-sources': return t('client.noCaptureSources');
    case 'source-unavailable': return t('client.sourceUnavailable');
    default: return sel?.error ?? t('client.sourceUnavailable');
  }
}

// Захват основного экрана без вопросов: согласие клиента уже дано — трансляция
// стартует сразу. reason: 'sel' — нет дисплеев/источника (честный текст уже
// показан), 'os' — ОС/Chromium отказал в самом захвате (perm-текст + версия).
async function acquirePrimaryStream(opts = {}) {
  let sel;
  // Wayland (GNOME): список экранов открывает системное окно «поделиться экраном»
  // и ждёт выбора человека — подсказываем ему и честно говорим оператору, что
  // изображения пока нет (стенд 22.10). При ретрае из #client-error обновляем
  // и видимый текст ошибки, чтобы подсказка не оставалась скрытой (ADR 0041).
  const perms = await enot.permissions().catch(() => ({}));
  if (typeof perms.wayland === 'boolean') cachedWayland = perms.wayland;
  if (perms.wayland) {
    portalPending = true;
    text($('client-live-note'), t('client.waylandPick'));
    if (!$('client-error')?.classList.contains('hidden')) {
      text($('client-error-text'), t('client.waylandPick'));
    }
    enot.captureStatus('connecting', 'wayland-portal').catch(() => {});
  }
  try { sel = await enot.selectPrimaryScreen(opts); } catch (err) { captureFailedStatus(); return showCaptureDenied(err); }
  if (!sel?.ok) {
    captureFailedStatus();
    if (sel?.code === 'screen-permission-denied') return showCaptureDenied(null, sel);
    text($('client-error-text'), captureErrorText(sel));
    clientShow('error');
    return { stream: null, reason: 'sel', platform: sel?.platform ?? perms.platform ?? '', canUseSystemPicker: Boolean(sel?.canUseSystemPicker) };
  }
  if (sel.id) activeSourceId = sel.id;
  try {
    return { stream: await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }), reason: null };
  } catch (err) {
    captureFailedStatus();
    return showCaptureDenied(err, sel);
  }
}

// Статус показа экрана операторам (через сервер, как статус видео машины):
// без него сбой захвата у клиента оператор видел как вечное «ожидаем экран»
let portalPending = false;
function captureFailedStatus() {
  portalPending = false;
  enot.captureStatus('error', 'capture-denied').catch(() => {});
}
// «Оператор видит ваш экран» — только когда захват идёт и хотя бы у одного оператора
// с видео соединение установлено. В one-click из хаба claim и согласие проходят раньше,
// чем оператор открыл окно сеанса: до этого — «оператор подключается…» (решение
// владельца 24.10).
export function updateSeenStatus() {
  const seen = !!state.localStream
    && [...state.operators.values()].some((op) => !op.noVideo && op.pc?.connectionState === 'connected');
  if (seen) { show($('connected-intro')); hide($('connecting-intro')); } else { hide($('connected-intro')); show($('connecting-intro')); }
}

function captureStartedStatus() {
  updateSeenStatus();
  if (portalPending) {
    portalPending = false;
    // подсказка «выберите экран в окне GNOME» отработала: не держать её рядом
    // с «оператор видит ваш экран» (стенд 24.10)
    text($('client-live-note'), streamPaused ? t('client.pausedNote') : '');
    enot.captureStatus('running').catch(() => {});
  }
}

// Эпоха сборки host-RTC: invalidateHostRtc() (грейс-сброс из main) инвалидирует
// висящий в await'ах старт — без этого rtc-reset открывает окно двойного старта
// (два pc/два offer/утёкший захват; ревью v0.4.3, подтверждено репро).
let hostRtcEpoch = 0;
let hostRtcStarting = false;
export function invalidateHostRtc() {
  hostRtcEpoch += 1;
  hostRtcStarting = false; // новый старт разрешён немедленно; старый выйдет по эпохе
}

export async function startHostRtc(opts = {}) {
  if (hostRtcStarting) return;
  hostRtcStarting = true;
  const epoch = hostRtcEpoch;
  try {
    const got = await acquirePrimaryStream(opts);
    if (epoch !== hostRtcEpoch) { got.stream?.getTracks().forEach((track) => track.stop()); return; }
    if (!got.stream) {
      // perm-текст для 'os' уже показан в acquirePrimaryStream; для 'sel' — свой текст
      captureFailureUi(got);
      return;
    }
    const stream = got.stream;
    if (epoch !== hostRtcEpoch) { stream.getTracks().forEach((track) => track.stop()); return; }
    state.localStream = stream;
    captureStartedStatus();
    if (!sessionStartedAt) sessionStartedAt = Date.now();
    syncHud();
    // Пауза трансляции переживает грейс-переподключение: новый стрим обязан
    // наследовать «Скрыть экран», иначе после reconnect'а оператор снова видит
    // экран при UI «на паузе» (ревью v0.4.3, приватность).
    setVideoEnabled(stream, !streamPaused);
    // Честный статус нативного ввода (конвенция продукта): клиент и оператор видят,
    // работает ли инъекция — без этого «не двигается мышь» не диагностируется.
    try {
      const perms = await enot.permissions();
      if (epoch !== hostRtcEpoch) return;
      const ni = perms.nativeInput ?? {};
      text($('client-input-status'), ni.available
        ? t('client.inputStatus', { backend: ni.platform })
        : t('client.inputUnavailable', { reason: ni.reason ?? 'native-unavailable' }));
    } catch { /* статус не критичен для трансляции */ }
    // pc больше НЕТ на этом этапе: мультиоператор — хост поднимает ПЕРСОНАЛЬНЫЙ
    // pc на каждого оператора в attachOperator (по operator-joined c claimId)
    flushPendingAttaches();
  } catch (e) {
    // устаревший старт (эпоха сменилась): СВОИ ресурсы не трогаем через stopMedia —
    // там уже состояние нового старта; частичное гасит stale-пути выше
    if (epoch !== hostRtcEpoch) return;
    // сбой после успешного захвата: гасим поток — иначе экран «течёт» без сеанса
    // и без кнопки (ревью GLM-5.3 v0.3.0); 'ended' не затираем (гонка await)
    stopMedia();
    if (state.session) {
      text($('client-error-text'), e?.message ?? t('common.serverError'));
      clientShow('error');
    }
    return;
  } finally {
    // флаг сбрасывает только АКТУАЛЬНЫЙ старт: устаревший (эпоха сменилась)
    // не затирает флаг нового, иначе третий реплей запустит параллельный старт
    if (epoch === hostRtcEpoch) hostRtcStarting = false;
  }
  clientShow('connected');
}

// ---------------------------------------------------------------------------
// Мультиоператор (модель RustDesk, N подписчиков на один поток): захваченный
// track расшаривается в ПЕРСОНАЛЬНЫЙ pc каждого оператора (pc-per-operator).
// offer адресуется (to:claimId), answer/ICE оператора тегируются сервером
// (from) и роутятся сюда по claimId. Ввод обоих операторов идёт в одну
// очередь инъекции — last-write-wins (input-pipeline).
// ---------------------------------------------------------------------------

const pendingAttaches = new Map(); // claimId → имя: operator-joined до готовности захвата (ревью G P3-3: имя не терять)
const reattachTimers = new Map(); // claimId → таймер пере-оффера

function flushPendingAttaches() {
  for (const [claimId, name] of [...pendingAttaches]) attachOperator(claimId, name).catch(() => {});
  pendingAttaches.clear();
}

// Само-восстановление после approved-replay: пере-оффер операторам, чей pc
// не подключён (персональный pc живёт P2P и обычно переживает сигналинг)
export function rehomeOperators() {
  flushPendingAttaches();
  for (const [claimId, op] of state.operators) {
    if (op.pc.connectionState !== 'connected') scheduleReattach(claimId, op.name);
  }
}

// Роутинг op→host сигналов (answer/ICE тегированы сервером from=claimId):
// доставляются в персональный pc этого оператора; чужие/устаревшие — молча.
export function routeOperatorSignal(from, data) {
  const op = from ? state.operators.get(from) : null;
  if (!op) return;
  if (data.description) {
    if (data.description.type !== 'answer') return;
    op.pc.setRemoteDescription({ type: 'answer', sdp: data.description.sdp })
      .then(() => {
        for (const c of op.iceQueue) op.pc.addIceCandidate(c).catch(() => {});
        op.iceQueue.length = 0;
      })
      .catch(() => { /* некорректный answer — pc не портим */ });
    return;
  }
  if (data.candidate) {
    const c = data.candidate;
    if (op.pc.remoteDescription) op.pc.addIceCandidate(c).catch(() => {});
    else op.iceQueue.push(c);
  }
}

// async не для await: все ранние выходы обязаны возвращать Promise —
// вызывающие вешают .catch (живая приёмка v0.6.2: undefined.catch ронял
// startHostRtc в «Не удалось начать» сразу после «Разрешить»)
export async function attachOperator(claimId, name = '', { rejoin = false } = {}) {
  if (!claimId || typeof claimId !== 'string') return;
  // Оператор (пере)подключился при скрытом экране: его страница свежая, статус
  // ушёл раньше её — напоминаем, иначе чёрное поле без пояснения (приёмка 21.12)
  if (streamPaused && state.localStream) enot.captureStatus('paused', 'host-hidden').catch(() => {});
  if (state.operators.has(claimId)) {
    // Повторный operator-joined того же claim (WS оператора (пере)подключился):
    // живой pc не трогаем; pc без ответа или упавший — пересоздаём с новым offer.
    // Живая находка 22.10: при join сервер шлёт operator-joined и при claim, и
    // при WS-аутентификации; offer на первый уходил, пока WS оператора ещё нет,
    // сервер его отбрасывал, а второй operator-joined игнорировался — у оператора
    // навсегда чёрный экран (повторный вход в живой сеанс, перезагрузка страницы).
    const pc = state.operators.get(claimId).pc;
    const alive = pc && pc.remoteDescription && ['connected', 'connecting'].includes(pc.connectionState);
    if (!rejoin || alive) return;
    dropOperator(claimId);
  }
  if (!state.localStream || !state.session) {
    pendingAttaches.set(claimId, name); // захват ещё не готов — доиграем после (с именем)
    return;
  }
  try {
    await attachOperatorNow(claimId, name);
  } catch {
    // пере-оффер по таймеру: операторский WS жив — сервер доставит
    scheduleReattach(claimId, name);
  }
}

function scheduleReattach(claimId, name = '') {
  if (!state.session || reattachTimers.has(claimId)) return;
  reattachTimers.set(claimId, setTimeout(() => {
    reattachTimers.delete(claimId);
    if (state.session && !state.operators.has(claimId)) {
      attachOperator(claimId, name).catch(() => {});
    }
  }, 3000));
}

async function attachOperatorNow(claimId, name) {
  const cfg = await enot.request('rtc.config', { asHost: true });
  if (!state.localStream || !state.session || state.operators.has(claimId)) return;
  if (cfg.status !== 200) throw new Error('rtc-config');
  const pc = makePcOperator(claimId, cfg.body?.iceServers ?? [], cfg.body?.iceTransportPolicy);
  // Cap видеослотов (W-C5): сверх MULTIOP_VIDEO_CAP pc строится БЕЗ видео —
  // чат/файлы/терминал работают, оператор получит честный session-info.
  const grantVideo = videoAllowed(videoOperatorCount());
  if (grantVideo) {
    for (const track of state.localStream.getTracks()) pc.addTrack(track, state.localStream);
    // Волна 2: резервируем sendonly аудио-трансивер, чтобы включать/выключать системный
    // звук через replaceTrack без разрыва P2P и без ренегоциации.
    if (typeof pc.addTransceiver === 'function') {
      try {
        const at = pc.addTransceiver('audio', { direction: 'sendonly' });
        if (audioTrack && at?.sender) await at.sender.replaceTrack(audioTrack);
      } catch { /* фейковый pc без addTransceiver */ }
    }
    applyVideoCap(pc);
  }
  const op = { pc, iceQueue: [], dcs: {}, name, noVideo: !grantVideo, manualBitrate: null, adaptive: { target: adaptive.target, lastChangeAt: Date.now() } };
  state.operators.set(claimId, op);
  enot.inputAttach(claimId).catch(() => {}); // арбитраж (W-C4): одинокий получит ввод сам
  startAdaptiveIfNeeded(); // первый подписчик — цикл per-viewer ступеней
  // Каналы создаёт офферер (ADR 0014 + Волна 3): per-operator набор input/chat/clip/file/fm
  for (const label of ['input', 'chat', 'clip', 'file', 'fm']) {
    const ch = pc.createDataChannel(label);
    if (label === 'file' || label === 'fm') ch.binaryType = 'arraybuffer';
    wireHostChannel(ch, claimId);
  }
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await enot.sendSignal({ type: 'signal', to: claimId, data: { description: { type: 'offer', sdp: pc.localDescription.sdp } } });
}

function makePcOperator(claimId, iceServers, iceTransportPolicy = 'all') {
  const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy });
  pc.onicecandidate = (e) => {
    if (e.candidate) {
      enot.sendSignal({ type: 'signal', to: claimId, data: { candidate: e.candidate.toJSON() } }).catch(() => {});
    }
  };
  pc.ondatachannel = (e) => wireHostChannel(e.channel, claimId);
  // Персональный pc: его смерть ≠ смерть сеанса (другие операторы не трогаются).
  // Оператор перезапустится: host пере-офферит по таймеру (answerChain у
  // оператора пересобирает pc на каждый новый offer — само-восстановление).
  let opGrace = null;
  pc.onconnectionstatechange = () => {
    const op = state.operators.get(claimId);
    if (!op || op.pc !== pc) return; // оператор уже заменён/удалён — таймер чужой
    updateSeenStatus();
    if (pc.connectionState === 'connected') {
      if (opGrace) { clearTimeout(opGrace); opGrace = null; }
      return;
    }
    if (pc.connectionState === 'disconnected') {
      opGrace ??= setTimeout(() => {
        opGrace = null;
        const cur = state.operators.get(claimId);
        if (!cur || cur.pc !== pc || pc.connectionState === 'connected') return;
        dropOperator(claimId);
        scheduleReattach(claimId);
      }, 10_000);
      return;
    }
    if (['failed', 'closed'].includes(pc.connectionState)) {
      if (opGrace) { clearTimeout(opGrace); opGrace = null; }
      dropOperator(claimId);
      scheduleReattach(claimId);
    }
  };
  return pc;
}

export function dropOperator(claimId) {
  // Сначала снимаем отложенные очереди (ревью P0-1): иначе отклонённый/ушедший
  // до захвата оператор оставался в pendingAttaches и перехватывал ввод у следующего
  pendingAttaches.delete(claimId);
  const timer = reattachTimers.get(claimId);
  if (timer) { clearTimeout(timer); reattachTimers.delete(claimId); }
  const op = state.operators.get(claimId);
  if (!op) return;
  enot.inputDrop(claimId).catch(() => {}); // арбитраж (W-C4): ввод ушедшего освобождается
  try { op.pc.close(); } catch { /* уже закрыт */ }
  for (const ch of Object.values(op.dcs)) { try { ch.close(); } catch { /* уже закрыт */ } }
  state.operators.delete(claimId);
  updateSeenStatus();
  resetFileReceivers(claimId); // недокачанный файл этого оператора — вместе с каналом
  if (!state.operators.size) {
    stopAdaptive(); // подписчиков нет — захват не крутится вхолостую (аналог has_subscribes у RustDesk)
    enot.clipWatch?.(false).catch(() => {});
  }
}

export function clearPendingOperators() {
  for (const timer of reattachTimers.values()) clearTimeout(timer);
  reattachTimers.clear();
  pendingAttaches.clear();
}

// Живые операторы с видео (для cap'а W-C5): деградированные (noVideo) слот не занимают.
function videoOperatorCount() {
  let n = 0;
  for (const op of state.operators.values()) if (!op.noVideo) n += 1;
  return n;
}

// Арбитраж (W-C4): main сменил активного вводчика — grants уходят всем
// операторам по их input-каналам, клиенту честный бейдж «кто управляет».
enot.onInputActive?.(({ claimId, participants } = {}) => {
  state.inputActiveClaimId = claimId ?? null; // кэш для начального гранта (P3-1)
  state.inputParticipants = Array.isArray(participants) ? participants : null;
  for (const [opId, op] of state.operators) {
    const ch = op.dcs?.input;
    if (!ch || ch.readyState !== 'open') continue;
    try { ch.send(JSON.stringify({ type: 'input-grant', granted: opId === claimId })); } catch { /* канал закрывается */ }
    // ADR 0035: каждому — список участников с отметкой «вы»
    if (state.inputParticipants) {
      try { ch.send(JSON.stringify(participantsMessage(state.inputParticipants, opId, operatorName))); } catch { /* канал закрывается */ }
    }
  }
  const note = $('client-control-note');
  if (!note) return;
  if (claimId) text(note, t('client.controlBy', { name: state.operators.get(claimId)?.name || claimId }));
  else text(note, state.operators.size ? t('client.controlFree') : '');
});

function stopAllOperators() {
  for (const claimId of [...state.operators.keys()]) dropOperator(claimId);
  for (const t of reattachTimers.values()) clearTimeout(t);
  reattachTimers.clear();
  pendingAttaches.clear();
}

let activeSourcePicker = null;
function removeSourcePicker() {
  activeSourcePicker?.remove();
  activeSourcePicker = null;
}

// Выбор источника: экраны отдельно, окна — по одному; onChoose решает, стартовать
// трансляцию или заменить трек на ходу (replaceTrack, без ренегоциации).
async function showSourcePicker(onChoose) {
  removeSourcePicker();
  const srcs = await enot.sources();
  if (!srcs.items?.length) throw new Error(t('client.noSources'));
  // Wayland: человек уже выбрал экран или окно в окне GNOME — второй список
  // с одним «(без названия)» не показываем (стенд 24.10)
  if (srcs.systemPicked && srcs.items.length === 1) return onChoose(srcs.items[0].id, document.createElement('div'));
  const pick = document.createElement('div');
  pick.className = 'card';
  pick.innerHTML = '<h2></h2><p class="muted"></p>';
  pick.querySelector('h2').textContent = t('client.pickTitle');
  pick.querySelector('p').textContent = t('client.pickSubtitle');
  const list = document.createElement('div');
  list.className = 'list';
  for (const s of srcs.items) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'btn wide';
    item.textContent = s.name || t('common.untitled');
    item.addEventListener('click', async () => {
      setBusyAll(list, true);
      try { await onChoose(s.id, pick); } catch { /* ошибка уже показана в статусах сеанса */ }
      setBusyAll(list, false);
    });
    list.appendChild(item);
  }
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn ghost-btn';
  cancelBtn.textContent = t('common.cancel');
  cancelBtn.addEventListener('click', () => removeSourcePicker());
  pick.append(list, cancelBtn);
  activeSourcePicker = pick;
  // Вставляем в видимый #client-connected (в активном сеансе #desktop-grid скрыт, ревью P1-4)
  ($('client-connected')?.classList.contains('hidden') ? $('view-client') : $('client-connected')).appendChild(pick);
}

async function acquireStream(id, pickEl) {
  // Вызов идёт в ЖИВОМ сеансе (смена источника): при отказе не роняем клиента
  // в фатальный error-экран — сеанс и старый поток продолжаются (ревью GLM-5.3 v0.3.0)
  const sel = await enot.selectSource(id);
  if (!sel.ok) {
    text($('client-live-note'), captureErrorText(sel));
    pickEl.remove();
    if (activeSourcePicker === pickEl) activeSourcePicker = null;
    return null;
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    pickEl.remove();
    if (activeSourcePicker === pickEl) activeSourcePicker = null;
    return stream;
  } catch {
    const perms = await enot.permissions();
    text($('client-live-note'), perms.platform === 'darwin' ? t('client.permMac') : t('client.permOther'));
    pickEl.remove();
    if (activeSourcePicker === pickEl) activeSourcePicker = null;
    return null;
  }
}

// Потолок качества и видеопрофиль исходящего видео (Волна 2: auto/crisp/smooth/low).
function applyVideoCap(pc, maxBitrate = adaptive.target, profile = null) {
  try {
    if (profile?.contentHint && state.localStream) {
      for (const vt of state.localStream.getVideoTracks()) {
        try { vt.contentHint = profile.contentHint; } catch { /* ignore */ }
      }
    }
    if (profile?.preferredCodecs?.length && typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function') {
      const caps = RTCRtpSender.getCapabilities('video');
      const sorted = sortCodecPreferences(caps?.codecs ?? [], profile.preferredCodecs);
      const vTrans = pc.getTransceivers?.().find((tr) => tr.sender?.track?.kind === 'video');
      if (sorted.length && typeof vTrans?.setCodecPreferences === 'function') {
        try { vTrans.setCodecPreferences(sorted); } catch { /* ignore */ }
      }
    }
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== 'video') continue;
      const p = sender.getParameters();
      p.encodings = p.encodings?.length ? p.encodings : [{}];
      p.encodings[0].maxBitrate = maxBitrate;
      if (profile?.maxFramerate) p.encodings[0].maxFramerate = profile.maxFramerate;
      else delete p.encodings[0].maxFramerate;
      if (profile?.degradationPreference) p.degradationPreference = profile.degradationPreference;
      sender.setParameters(p).catch(() => { /* не применилось — не критично */ });
    }
  } catch { /* не критично */ }
}

// Полный сброс host-RTC при грейс-переподключении (main шлёт 'rtc-reset' только
// host-роли). Мультиоператор: pc операторов — P2P, смерть сигналинга хоста их
// НЕ убивает; захваченный трек тоже живёт (его остановка = обрыв видео всем).
// Сбрасываем только стартовые флаги и карточку ретрая; операторы пере-офферятся
// по необходимости (сервер реплеит operator-joined, attachOperator доцепит).
export function resetHostRtcState() {
  invalidateHostRtc();
  removeCaptureCard();
}

async function isWaylandHost() {
  if (cachedWayland !== null) return cachedWayland;
  try {
    const perms = await enot.permissions?.();
    cachedWayland = perms?.wayland === true;
  } catch {
    cachedWayland = false;
  }
  return cachedWayland;
}

function sendDisplaysPayload(payload, targetCh) {
  if (targetCh) {
    if (targetCh.readyState === 'open') {
      try { targetCh.send(payload); } catch { /* канал закрывается */ }
    }
    return;
  }
  for (const op of state.operators.values()) {
    const ch = op.dcs?.input;
    if (ch?.readyState === 'open') {
      try { ch.send(payload); } catch { /* канал закрывается */ }
    }
  }
}

// Список экранов хоста для переключателя мониторов у оператора (attended).
// На Wayland desktopCapturer.getSources открывает системный портал GNOME — не зовём его;
// при шаринге одного окна прячем переключатель экранов, чтобы оператор не обошёл приватность.
export async function broadcastDisplaysList(targetCh = null) {
  if (await isWaylandHost()) return;
  if (typeof activeSourceId === 'string' && activeSourceId.startsWith('window:')) {
    sendDisplaysPayload(JSON.stringify({ type: 'displays-list', displays: [], activeId: activeSourceId }), targetCh);
    return;
  }
  if (typeof enot.sources !== 'function') return;
  let srcs;
  try { srcs = await enot.sources(); } catch { return; }
  if (srcs?.systemPicked) return;
  const screens = (srcs?.items ?? []).filter((s) => typeof s?.id === 'string' && s.id.startsWith('screen:'));
  if (!screens.length) return;
  if (!activeSourceId || !screens.some((s) => s.id === activeSourceId)) {
    const primary = screens.find((s) => s.primary) ?? screens[0];
    activeSourceId = primary.id;
  }
  const payload = JSON.stringify({
    type: 'displays-list',
    displays: screens.map((s, idx) => ({
      id: s.id,
      name: s.name || String(idx + 1),
      ...(Number.isFinite(s.width) && Number.isFinite(s.height) ? { width: s.width, height: s.height } : {}),
      ...(s.primary ? { primary: true } : {}),
      active: s.id === activeSourceId,
    })),
    activeId: activeSourceId,
  });
  sendDisplaysPayload(payload, targetCh);
}

enot.onDisplaysChanged?.(() => {
  if (state.session && state.localStream && state.operators.size) {
    broadcastDisplaysList().catch(() => {});
  }
});

// Запрос оператора переключить экран в attended-сеансе (только активный вводчик,
// сериализованно, с откатом selectedSource при сбое и запретом при шаринге окна/Wayland).
export async function switchToDisplayId(id, requesterOpKey) {
  if (!state.localStream || !state.session) return { ok: false, reason: 'no-stream' };
  if (await isWaylandHost()) return { ok: false, reason: 'wayland-unsupported' };
  if (typeof activeSourceId === 'string' && activeSourceId.startsWith('window:')) {
    return { ok: false, reason: 'window-shared' };
  }
  if (state.inputActiveClaimId !== requesterOpKey) return { ok: false, reason: 'not-active-operator' };
  if (typeof id !== 'string' || !id.startsWith('screen:')) return { ok: false, reason: 'bad-display-id' };
  if (displaySwitching) return { ok: false, reason: 'switch-busy' };
  displaySwitching = true;
  const prevSourceId = activeSourceId;
  try {
    const sel = await enot.selectSource(id);
    if (!sel?.ok) return { ok: false, reason: 'source-unavailable' };
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    } catch {
      if (prevSourceId) enot.selectSource(prevSourceId).catch(() => {});
      return { ok: false, reason: 'capture-denied' };
    }
    if (!state.session || !state.localStream) {
      stream.getTracks().forEach((track) => track.stop());
      return { ok: false, reason: 'session-ended' };
    }
    const old = state.localStream;
    state.localStream = stream;
    activeSourceId = id;
    setVideoEnabled(stream, !streamPaused);
    for (const op of state.operators.values()) {
      if (op.noVideo) continue;
      try {
        const videoSender = op.pc.getSenders().find((s) => s.track?.kind === 'video');
        if (videoSender) await videoSender.replaceTrack(stream.getVideoTracks()[0]);
        else for (const track of stream.getTracks()) op.pc.addTrack(track, stream);
        applyVideoCap(op.pc, op.manualBitrate ?? op.adaptive.target);
      } catch { /* pc оператора закрывается — остальных не блокируем */ }
    }
    old?.getTracks().forEach((track) => track.stop());
    broadcastDisplaysList().catch(() => {});
    return { ok: true };
  } finally {
    displaySwitching = false;
  }
}

// Ручной видеопрофиль / пресет качества для конкретного оператора (Волна 2).
export function setOperatorQuality(claimId, cmdOrPreset) {
  const op = state.operators.get(claimId);
  if (!op || op.noVideo) return false;
  const spec = typeof cmdOrPreset === 'string'
    ? parseVideoProfileCommand({ quality: cmdOrPreset })
    : parseVideoProfileCommand(cmdOrPreset);
  if (!spec) return false;
  if (spec.adaptive) {
    op.manualBitrate = null;
    op.videoProfile = spec;
    applyVideoCap(op.pc, op.adaptive.target, spec);
    return true;
  }
  const cap = spec.maxBitrate ?? MANUAL_QUALITY_BITRATES[spec.id];
  if (!cap) return false;
  op.manualBitrate = cap;
  op.videoProfile = spec;
  applyVideoCap(op.pc, cap, spec);
  return true;
}

registerMediaControls({
  broadcastDisplaysList,
  switchToDisplayId,
  setOperatorQuality,
  toggleSystemAudio: (enabled) => toggleSystemAudio(enabled, { byHost: false }),
  sendAudioState: (ch) => broadcastAudioState(audioStatus, audioStatus === 'unavailable' ? 'audio-unavailable' : '', ch),
});

// Смена источника трансляции на ходу (без ренегоциации).
$('btn-switch-source').addEventListener('click', () => {
  if (!state.localStream) return;
  showSourcePicker(async (id, pickEl) => {
    const stream = await acquireStream(id, pickEl);
    if (!stream) {
      // отказ смены источника не роняет живой сеанс: остаёмся в connected с note
      clientShow('connected');
      return;
    }
    pickEl.remove();
    const old = state.localStream;
    state.localStream = stream;
    activeSourceId = id;
    // На паузе новый источник тоже гасим: иначе «Сменить экран» при «Скрыть экран»
    // показал бы помощнику новую картинку под подписью «оператор не видит экран»
    // (приёмка 21.12, приватность)
    setVideoEnabled(stream, !streamPaused);
    // Смена источника: track подменяется в КАЖДОМ персональном pc (мультиоператор)
    for (const op of state.operators.values()) {
      const videoSender = op.pc.getSenders().find((s) => s.track?.kind === 'video');
      if (videoSender) await videoSender.replaceTrack(stream.getVideoTracks()[0]);
      else for (const track of stream.getTracks()) op.pc.addTrack(track, stream);
      // Смена источника: держим текущую адаптивную ступень, не сбрасывая наверх.
      applyVideoCap(op.pc, op.manualBitrate ?? op.adaptive.target);
    }
    old?.getTracks().forEach((track) => track.stop());
    broadcastDisplaysList().catch(() => {});
  }).catch((e) => text($('client-live-note'), e.message));
});
