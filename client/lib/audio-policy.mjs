// Политика системного звука удалённого ПК (Волна 2): чистый ESM без Electron/DOM.
// Используется на хосте (client/main, session-media) и в браузерном операторе (/operator).

export const AUDIO_STATES = Object.freeze(['off', 'live', 'muted-by-host', 'unavailable']);

// Loopback-захват системного звука через getDisplayMedia ({ audio: 'loopback' }):
// Windows (WASAPI loopback) и macOS 13+ (ScreenCaptureKit loopback).
// На Linux Electron не предоставляет надёжный системный loopback без Pulse/PipeWire-моста.
export function supportsSystemAudio(platform) {
  return platform === 'win32' || platform === 'darwin';
}

export function parseAudioCommand(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.type !== 'audio-toggle') return null;
  if (typeof msg.enabled !== 'boolean') return null;
  return { type: 'audio-toggle', enabled: msg.enabled };
}

export function parseAudioState(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.type !== 'audio-state') return null;
  if (typeof msg.state !== 'string' || !AUDIO_STATES.includes(msg.state)) return null;
  const reason = typeof msg.reason === 'string' && msg.reason.length <= 64 ? msg.reason : undefined;
  return { type: 'audio-state', state: msg.state, ...(reason ? { reason } : {}) };
}

export function audioStateMessage(state, reason = '') {
  const safeState = AUDIO_STATES.includes(state) ? state : 'unavailable';
  const cleanReason = typeof reason === 'string' && reason ? reason.slice(0, 64) : '';
  return {
    type: 'audio-state',
    state: safeState,
    ...(cleanReason ? { reason: cleanReason } : {}),
  };
}
