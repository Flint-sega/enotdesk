// Ввод оператора в machine-сеансе без Windows-хелпера (Linux-агент, v0.6.4):
// DataChannel 'input' → dispatch нативного адаптера. Отдельных ворот нет —
// канал создаётся оператором только внутри утверждённого сеанса (тот же
// принцип, что у Windows-хелпера: комментарий в agent.mjs ondatachannel).
// Масштабирование нормализованных координат делает dispatch (bounds из
// размера X-дисплея адаптера), валидация и throttle — тоже внутри dispatch.
export function createAgentInputSink({ nativeInput, getBounds, onSelectDisplay = null, onVideoProfile = null, log } = {}) {
  return {
    handleChannel(ch) {
      ch.onmessage = (m) => {
        if (typeof m?.data !== 'string') return;
        let ev;
        try { ev = JSON.parse(m.data); } catch { return; } // мусор не роняет канал
        const reply = (obj) => {
          try { if (typeof ch.send === 'function' && ch.readyState === 'open') ch.send(JSON.stringify(obj)); } catch { /* канал закрывается */ }
        };
        // Гашение дисплея, SAS, блокировка ввода — фичи Windows-хелпера; на Linux/macOS v1 честно не поддерживаются.
        if (ev?.display === 'off' || ev?.display === 'on') {
          reply({ type: 'action-result', action: 'display', ok: false, reason: 'platform-unsupported' });
          return;
        }
        if (ev?.cmd === 'sas' || ev?.cmd === 'lock') {
          reply({ type: 'action-result', action: ev.cmd, ok: false, reason: 'platform-unsupported' });
          return;
        }
        if (typeof ev?.blockInput === 'boolean') {
          reply({ type: 'action-result', action: 'block-input', ok: false, reason: 'platform-unsupported' });
          return;
        }
        // Волна 2: мультимонитор Linux X11 / macOS unattended-агента (select-display с обновлением bounds)
        if (ev?.type === 'select-display' && typeof ev.id === 'string') {
          if (typeof onSelectDisplay !== 'function') {
            reply({ type: 'action-result', action: 'select-display', ok: false, reason: 'platform-unsupported' });
            return;
          }
          Promise.resolve(onSelectDisplay(ev.id))
            .then((r) => reply({
              type: 'action-result',
              action: 'select-display',
              ok: !!r?.ok,
              ...(r?.ok ? { id: ev.id } : { reason: r?.reason || 'switch-failed' }),
            }))
            .catch(() => reply({ type: 'action-result', action: 'select-display', ok: false, reason: 'switch-failed' }));
          return;
        }
        if (Number.isInteger(ev?.monitor)) {
          reply({ type: 'action-result', action: 'monitor', ok: false, reason: 'platform-unsupported' });
          return;
        }
        if ((ev?.type === 'video-profile' && typeof ev.profile === 'string') || typeof ev?.quality === 'string') {
          if (typeof onVideoProfile !== 'function') {
            reply({ type: 'action-result', action: 'quality', ok: false, reason: 'platform-unsupported' });
            return;
          }
          const ok = Boolean(onVideoProfile(ev));
          reply({ type: 'action-result', action: 'quality', ok, quality: ev.profile || ev.quality });
          return;
        }
        if (ev?.type === 'audio-toggle') {
          reply({ type: 'audio-state', state: 'unavailable', reason: 'audio-unavailable' });
          return;
        }
        if (ev?.type === 'annotate') {
          reply({ type: 'action-result', action: 'annotate', ok: false, reason: 'annotate-unsupported' });
          return;
        }
        const bounds = getBounds?.() ?? null;
        // Как в attended-пайплайне (input-pipeline.mjs): move без реальных
        // границ уехал бы в угол (0,0) с ответом ok:true — честный отказ вместо
        // фейкового успеха (ревизия 06.10). button/scroll/key без границ идут —
        // кнопка жмёт в текущей позиции курсора (та же семантика у pipeline).
        if (ev?.type === 'move' && !(bounds?.width > 0 && bounds?.height > 0)) {
          log?.warn?.('agent-input: no-bounds');
          return;
        }
        const r = nativeInput.dispatch(ev, bounds);
        // throttle — норма движения мыши, не шумим; остальные отказы видимы.
        if (!r?.ok && r?.reason !== 'throttled') log?.warn?.('agent-input: ' + r.reason);
      };
    },
  };
}
