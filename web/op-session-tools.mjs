// Инструменты окна сеанса оператора (CS-5): интерактивная указка/рисование,
// сочетания клавиш, печать текста, виртуальная клавиатура, скриншот, запись WebM
// и детальная статистика WebRTC. Вынесено из web/operator.mjs без изменения поведения.

import { ANNOTATE_DEFAULT_COLOR, parseAnnotateMessage } from '../client/lib/annotate.mjs';
import {
  comboToKeyEvents, textToKeyEvents, extractDetailedStats,
  makeCaptureFilename, SOFT_KEY_GROUPS,
} from './remote-tools.mjs';

export function createAnnotateController({ $, show, hide, t, store, sendInputObject, onToast }) {
  let mode = 'off'; // off | laser | draw
  let color = ANNOTATE_DEFAULT_COLOR;
  let rafId = 0;
  let drawingId = null;
  let lastPt = null;
  let strokeSeq = 0;
  let lastSentAt = 0;

  function videoContentRect(video) {
    const r = video.getBoundingClientRect();
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh || !r.width || !r.height) {
      return { left: r.left, top: r.top, ox: 0, oy: 0, dw: r.width || 1, dh: r.height || 1 };
    }
    const scale = video.classList.contains('fit-cover')
      ? Math.max(r.width / vw, r.height / vh)
      : Math.min(r.width / vw, r.height / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const ox = (r.width - dw) / 2;
    const oy = (r.height - dh) / 2;
    return { left: r.left, top: r.top, ox, oy, dw, dh };
  }

  function normVideoPoint(e) {
    const video = $('remote-video');
    if (!video) return { x: 0, y: 0 };
    const m = videoContentRect(video);
    return {
      x: Math.min(1, Math.max(0, (e.clientX - m.left - m.ox) / m.dw)),
      y: Math.min(1, Math.max(0, (e.clientY - m.top - m.oy) / m.dh)),
    };
  }

  function renderFrame() {
    rafId = 0;
    const canvas = $('annotate-canvas');
    const video = $('remote-video');
    if (!canvas || !video) return;
    const box = $('video-box');
    const rect = (box || video).getBoundingClientRect();
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const cw = Math.max(1, Math.round(rect.width));
    const ch = Math.max(1, Math.round(rect.height));
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);

    const m = videoContentRect(video);
    const offX = (m.left - rect.left) + m.ox;
    const offY = (m.top - rect.top) + m.oy;
    const { strokes, lasers } = store.snapshot(Date.now());

    for (const s of strokes) {
      if (!s.points.length) continue;
      ctx.save();
      ctx.globalAlpha = s.alpha;
      ctx.strokeStyle = s.hex;
      ctx.fillStyle = s.hex;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 4;
      ctx.shadowColor = s.hex;
      ctx.shadowBlur = 12;
      if (s.points.length === 1) {
        ctx.beginPath();
        ctx.arc(offX + s.points[0].x * m.dw, offY + s.points[0].y * m.dh, 4, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(offX + s.points[0].x * m.dw, offY + s.points[0].y * m.dh);
        for (let i = 1; i < s.points.length; i += 1) {
          ctx.lineTo(offX + s.points[i].x * m.dw, offY + s.points[i].y * m.dh);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    for (const l of lasers) {
      const px = offX + l.x * m.dw;
      const py = offY + l.y * m.dh;
      ctx.save();
      ctx.globalAlpha = l.alpha;
      ctx.beginPath();
      ctx.arc(px, py, 14, 0, Math.PI * 2);
      ctx.strokeStyle = l.hex;
      ctx.lineWidth = 2.2;
      ctx.shadowColor = l.hex;
      ctx.shadowBlur = 16;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(px, py, 5, 0, Math.PI * 2);
      ctx.fillStyle = l.hex;
      ctx.fill();
      ctx.restore();
    }

    if (strokes.length || lasers.length) {
      rafId = window.requestAnimationFrame(renderFrame);
    } else if (mode === 'off') {
      hide(canvas);
    }
  }

  function scheduleRender() {
    const canvas = $('annotate-canvas');
    if (canvas) show(canvas);
    if (!rafId) rafId = window.requestAnimationFrame(renderFrame);
  }

  function emit(payload, { force = false } = {}) {
    const parsed = parseAnnotateMessage(payload);
    if (!parsed) return;
    const now = Date.now();
    if (!force && now - lastSentAt < 35) return;
    lastSentAt = now;
    store.apply(parsed, { sender: 'self', now });
    scheduleRender();
    sendInputObject(parsed);
  }

  function setMode(nextMode) {
    mode = ['off', 'laser', 'draw'].includes(nextMode) ? nextMode : 'off';
    drawingId = null;
    lastPt = null;
    const active = mode !== 'off';
    const btn = $('btn-annotate');
    if (btn) {
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    $('btn-annotate-off')?.classList.toggle('active', mode === 'off');
    $('btn-annotate-laser')?.classList.toggle('active', mode === 'laser');
    $('btn-annotate-draw')?.classList.toggle('active', mode === 'draw');
    const canvas = $('annotate-canvas');
    if (canvas) {
      canvas.classList.toggle('active', active);
      if (active) show(canvas);
      else if (!store.prune(Date.now())) hide(canvas);
    }
    if (active) onToast(t(mode === 'laser' ? 'web.tools.annotateLaserOn' : 'web.tools.annotateDrawOn'));
  }

  function setColor(nextColor) {
    color = ['emerald', 'amber', 'coral', 'sky'].includes(nextColor) ? nextColor : ANNOTATE_DEFAULT_COLOR;
    const box = $('annotate-colors');
    if (!box) return;
    for (const sw of box.querySelectorAll('.color-swatch')) {
      sw.classList.toggle('active', sw.dataset.color === color);
    }
  }

  function clear() {
    store.clear();
    drawingId = null;
    sendInputObject({ type: 'annotate', action: 'clear' });
    scheduleRender();
  }

  function reset() {
    mode = 'off';
    drawingId = null;
    lastPt = null;
    store.clear();
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    const canvas = $('annotate-canvas');
    if (canvas) {
      canvas.classList.remove('active');
      hide(canvas);
      const ctx = canvas.getContext('2d');
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
    const btn = $('btn-annotate');
    if (btn) {
      btn.classList.remove('active');
      btn.setAttribute('aria-pressed', 'false');
    }
    $('btn-annotate-off')?.classList.add('active');
    $('btn-annotate-laser')?.classList.remove('active');
    $('btn-annotate-draw')?.classList.remove('active');
  }

  function handleEscape(e) {
    if (e.key !== 'Escape' || mode === 'off') return false;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (drawingId) {
      const id = drawingId;
      const pt = lastPt;
      drawingId = null;
      lastPt = null;
      if (pt) {
        emit({ type: 'annotate', action: 'draw', strokeId: id, phase: 'end', x: pt.x, y: pt.y, color }, { force: true });
      }
    }
    setMode('off');
    return true;
  }

  function wire({ closeAllPopovers }) {
    $('btn-annotate-off')?.addEventListener('click', () => { setMode('off'); closeAllPopovers(); });
    $('btn-annotate-laser')?.addEventListener('click', () => { setMode('laser'); closeAllPopovers(); });
    $('btn-annotate-draw')?.addEventListener('click', () => { setMode('draw'); closeAllPopovers(); });
    $('btn-annotate-clear')?.addEventListener('click', () => { clear(); closeAllPopovers(); });
    $('annotate-colors')?.addEventListener('click', (e) => {
      const sw = e.target instanceof Element ? e.target.closest('.color-swatch[data-color]') : null;
      if (sw) setColor(sw.dataset.color);
    });

    const annCanvas = $('annotate-canvas');
    annCanvas?.addEventListener('pointerdown', (e) => {
      if (mode === 'off') return;
      e.preventDefault();
      const { x, y } = normVideoPoint(e);
      try { annCanvas.setPointerCapture?.(e.pointerId); } catch { /* ok */ }
      if (mode === 'laser') {
        emit({ type: 'annotate', action: 'laser', x, y, color }, { force: true });
        return;
      }
      strokeSeq += 1;
      drawingId = `s${strokeSeq}`;
      lastPt = { x, y };
      emit({ type: 'annotate', action: 'draw', strokeId: drawingId, phase: 'start', x, y, color }, { force: true });
    });
    annCanvas?.addEventListener('pointermove', (e) => {
      if (mode === 'off') return;
      const { x, y } = normVideoPoint(e);
      if (mode === 'laser') {
        emit({ type: 'annotate', action: 'laser', x, y, color });
      } else if (mode === 'draw' && drawingId) {
        lastPt = { x, y };
        emit({ type: 'annotate', action: 'draw', strokeId: drawingId, phase: 'point', x, y, color });
      }
    });
    const finishStroke = (e) => {
      if (!drawingId) return;
      const { x, y } = normVideoPoint(e);
      const id = drawingId;
      drawingId = null;
      lastPt = null;
      emit({ type: 'annotate', action: 'draw', strokeId: id, phase: 'end', x, y, color }, { force: true });
    };
    annCanvas?.addEventListener('pointerup', finishStroke);
    annCanvas?.addEventListener('pointercancel', finishStroke);
  }

  return { setMode, setColor, clear, reset, handleEscape, wire };
}

export function createSessionMediaTools({
  $, text, show, hide, t, state, sendInputObject, closeAllPopovers, onToast, getTargetLabel,
}) {
  let prevStatsSample = null;
  let activeRecorder = null;
  let recordingTimer = null;
  let recordingStartedAt = 0;
  let typeTextEpoch = 0;
  let typeTextRunning = false;
  const latchedModifiers = new Set();

  function runNamedCombo(comboId) {
    const spec = comboToKeyEvents(comboId);
    if (!spec) return;
    closeAllPopovers();
    if (spec.kind === 'sas') {
      if (!sendInputObject(spec.command)) onToast(t('web.tools.actionUnsupported', { reason: 'no-channel' }));
      return;
    }
    let ok = true;
    for (const ev of spec.events) ok = sendInputObject(ev) && ok;
    if (ok) onToast(t('web.tools.actionSent'));
  }

  async function runTypeText() {
    if (typeTextRunning) return;
    const input = $('type-text-input');
    const raw = input?.value ?? '';
    if (!raw) return;
    const dc = state.dcs?.input;
    if (!dc || dc.readyState !== 'open') {
      onToast(t('web.tools.actionUnsupported', { reason: 'no-channel' }));
      return;
    }
    const { events, skipped } = textToKeyEvents(raw);
    if (!events.length) {
      onToast(t('web.tools.typeTextEmpty'));
      return;
    }
    input.value = '';
    closeAllPopovers();
    const myEpoch = typeTextEpoch;
    typeTextRunning = true;
    let sentAll = true;
    try {
      for (const ev of events) {
        if (myEpoch !== typeTextEpoch || dc.readyState !== 'open') { sentAll = false; break; }
        try { dc.send(JSON.stringify(ev)); } catch { sentAll = false; break; }
        await new Promise((resolve) => setTimeout(resolve, 8));
      }
    } finally {
      if (myEpoch === typeTextEpoch) typeTextRunning = false;
    }
    if (myEpoch !== typeTextEpoch) return;
    if (!sentAll) {
      onToast(t('web.tools.actionUnsupported', { reason: 'channel-closed' }));
      return;
    }
    onToast(skipped > 0 ? t('web.tools.typeTextPartial', { skipped }) : t('web.tools.typeTextSent'));
  }

  function releaseAllSoftModifiers() {
    for (const key of [...latchedModifiers]) {
      sendInputObject({ type: 'key', key, down: false });
      latchedModifiers.delete(key);
    }
    for (const el of document.querySelectorAll('.soft-key.latched')) el.classList.remove('latched');
  }

  function buildSoftKeysDock() {
    const modBox = $('soft-keys-mod');
    const sysBox = $('soft-keys-sys');
    const fnBox = $('soft-keys-fn');
    if (!modBox || !sysBox || !fnBox) return;
    const makeKey = (item, isMod) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'soft-key';
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        if (isMod) {
          const latched = latchedModifiers.has(item.key);
          if (latched) {
            latchedModifiers.delete(item.key);
            btn.classList.remove('latched');
            sendInputObject({ type: 'key', key: item.key, down: false });
          } else if (sendInputObject({ type: 'key', key: item.key, down: true })) {
            latchedModifiers.add(item.key);
            btn.classList.add('latched');
          }
          return;
        }
        sendInputObject({ type: 'key', key: item.key, down: true });
        sendInputObject({ type: 'key', key: item.key, down: false });
        releaseAllSoftModifiers();
      });
      return btn;
    };
    modBox.replaceChildren(...SOFT_KEY_GROUPS.modifiers.map((k) => makeKey(k, true)));
    sysBox.replaceChildren(...SOFT_KEY_GROUPS.system.map((k) => makeKey(k, false)));
    fnBox.replaceChildren(...SOFT_KEY_GROUPS.fn.map((k) => makeKey(k, false)));
  }

  function triggerDownloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  function takeScreenshot() {
    const video = $('remote-video');
    if (!video || !video.videoWidth || !video.videoHeight) {
      onToast(t('web.tools.screenshotNoFrame'));
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((blob) => {
      if (!blob) return;
      triggerDownloadBlob(blob, makeCaptureFilename(getTargetLabel(), 'png'));
      onToast(t('web.tools.screenshotSaved'));
    }, 'image/png');
  }

  function clearRecordingUi(rec = null) {
    if (rec && activeRecorder && activeRecorder !== rec) return;
    if (recordingTimer) { clearInterval(recordingTimer); recordingTimer = null; }
    hide($('op-rec-badge'));
    $('btn-record')?.classList.remove('tb-recording');
    text($('record-btn-label'), t('web.tools.recordStart'));
    activeRecorder = null;
  }

  function stopRecordingIfActive() {
    const rec = activeRecorder;
    clearRecordingUi(rec);
    if (rec && rec.state !== 'inactive') {
      try { rec.stop(); } catch { /* уже остановлена */ }
    }
  }

  function toggleRecording() {
    if (activeRecorder && activeRecorder.state !== 'inactive') {
      stopRecordingIfActive();
      return;
    }
    const video = $('remote-video');
    const stream = video?.srcObject;
    if (typeof MediaRecorder === 'undefined' || !stream) {
      onToast(t('web.tools.recordUnsupported'));
      return;
    }
    const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      .find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
    try {
      const chunks = [];
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      rec.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
      rec.onerror = () => clearRecordingUi(rec);
      rec.onstop = () => {
        clearRecordingUi(rec);
        if (!chunks.length) return;
        const blob = new Blob(chunks, { type: mime || 'video/webm' });
        triggerDownloadBlob(blob, makeCaptureFilename(getTargetLabel(), 'webm'));
        onToast(t('web.tools.recordSaved'));
      };
      rec.start(1000);
      activeRecorder = rec;
      recordingStartedAt = Date.now();
      $('btn-record')?.classList.add('tb-recording');
      text($('record-btn-label'), t('web.tools.recordStop'));
      text($('op-rec-time'), 'REC 00:00');
      show($('op-rec-badge'));
      recordingTimer = setInterval(() => {
        const sec = Math.floor((Date.now() - recordingStartedAt) / 1000);
        text($('op-rec-time'), `REC ${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`);
      }, 1000);
    } catch {
      onToast(t('web.tools.recordUnsupported'));
    }
  }

  function resetDetailedStats() {
    prevStatsSample = null;
    for (const id of ['stat-res', 'stat-fps', 'stat-bitrate', 'stat-rtt', 'stat-loss', 'stat-transport', 'stat-codec']) {
      text($(id), '—');
    }
  }

  function updateDetailedStats(report) {
    const { stats, sample } = extractDetailedStats(report, prevStatsSample);
    prevStatsSample = sample;
    if (!stats) return;
    text($('stat-res'), stats.width && stats.height ? `${stats.width}×${stats.height}` : '—');
    text($('stat-fps'), stats.fps !== null ? String(stats.fps) : '—');
    text($('stat-bitrate'), stats.bitrateKbps !== null ? `${stats.bitrateKbps} kbps` : '—');
    text($('stat-rtt'), stats.rttMs !== null ? `${stats.rttMs} ms` : '—');
    text($('stat-loss'), stats.lossPct !== null ? `${stats.lossPct}%` : '—');
    text($('stat-transport'), stats.candidateType ?? '—');
    text($('stat-codec'), stats.codec ?? '—');
  }

  function isRecording() {
    return Boolean(activeRecorder && activeRecorder.state !== 'inactive');
  }

  function reset() {
    typeTextEpoch += 1;
    typeTextRunning = false;
    stopRecordingIfActive();
    releaseAllSoftModifiers();
    resetDetailedStats();
  }

  function wire() {
    $('combo-list')?.addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest('button[data-combo]') : null;
      if (btn) runNamedCombo(btn.dataset.combo);
    });
    $('btn-type-text')?.addEventListener('click', () => void runTypeText());
    $('type-text-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); void runTypeText(); }
    });

    buildSoftKeysDock();
    $('btn-soft-keys')?.addEventListener('click', () => {
      const bar = $('soft-keys-bar');
      if (!bar) return;
      const willOpen = bar.classList.contains('hidden');
      (willOpen ? show : hide)(bar);
      $('btn-soft-keys')?.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      $('btn-soft-keys')?.classList.toggle('active', willOpen);
      if (!willOpen) releaseAllSoftModifiers();
    });
    $('btn-soft-keys-close')?.addEventListener('click', () => {
      hide($('soft-keys-bar'));
      $('btn-soft-keys')?.setAttribute('aria-expanded', 'false');
      $('btn-soft-keys')?.classList.remove('active');
      releaseAllSoftModifiers();
    });

    $('btn-screenshot')?.addEventListener('click', () => takeScreenshot());
    $('btn-record')?.addEventListener('click', () => toggleRecording());
  }

  return { isRecording, reset, updateDetailedStats, wire };
}
