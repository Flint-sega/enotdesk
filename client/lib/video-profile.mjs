// Профили качества видео, кодеки и FPS (Волна 2): чистый ESM без Electron/DOM.
// Единый контракт для attended-хоста, unattended-агента и браузерного оператора (/operator).

export const VIDEO_PROFILES = Object.freeze({
  auto: Object.freeze({
    id: 'auto',
    adaptive: true,
    contentHint: 'detail',
    degradationPreference: 'balanced',
    maxBitrate: null,
    maxFramerate: 30,
    preferredCodecs: Object.freeze([]),
    helperJpegQ: 75,
    helperFps: 24,
  }),
  crisp: Object.freeze({
    id: 'crisp',
    adaptive: false,
    contentHint: 'detail',
    degradationPreference: 'maintain-resolution',
    maxBitrate: 4_000_000,
    maxFramerate: 30,
    preferredCodecs: Object.freeze(['video/VP9', 'video/AV1']),
    helperJpegQ: 88,
    helperFps: 24,
  }),
  smooth: Object.freeze({
    id: 'smooth',
    adaptive: false,
    contentHint: 'motion',
    degradationPreference: 'maintain-framerate',
    maxBitrate: 3_500_000,
    maxFramerate: 60,
    preferredCodecs: Object.freeze(['video/H264', 'video/VP8']),
    helperJpegQ: 72,
    helperFps: 60,
  }),
  low: Object.freeze({
    id: 'low',
    adaptive: false,
    contentHint: 'detail',
    degradationPreference: 'maintain-framerate',
    maxBitrate: 600_000,
    maxFramerate: 15,
    preferredCodecs: Object.freeze([]),
    helperJpegQ: 50,
    helperFps: 15,
  }),
  // Обратная совместимость со старыми операторами (quality: 'high' | 'medium')
  high: Object.freeze({
    id: 'high',
    adaptive: false,
    contentHint: 'detail',
    degradationPreference: 'maintain-resolution',
    maxBitrate: 2_500_000,
    maxFramerate: 30,
    preferredCodecs: Object.freeze([]),
    helperJpegQ: 85,
    helperFps: 30,
  }),
  medium: Object.freeze({
    id: 'medium',
    adaptive: false,
    contentHint: 'detail',
    degradationPreference: 'balanced',
    maxBitrate: 1_200_000,
    maxFramerate: 24,
    preferredCodecs: Object.freeze([]),
    helperJpegQ: 70,
    helperFps: 20,
  }),
});

export function clampFps(value, fallback = 30) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(5, Math.min(60, Math.round(n)));
}

export function getVideoProfile(name) {
  if (typeof name !== 'string' || !Object.hasOwn(VIDEO_PROFILES, name)) return null;
  return VIDEO_PROFILES[name];
}

// Разбор команды смены видеопрофиля от оператора (нового формата {type:'video-profile', profile, fps?}
// и легаси-формата {quality: 'auto|crisp|smooth|low|high|medium'}).
export function parseVideoProfileCommand(ev) {
  if (!ev || typeof ev !== 'object') return null;
  let profileName = null;
  if (ev.type === 'video-profile' && typeof ev.profile === 'string') {
    profileName = ev.profile;
  } else if (typeof ev.quality === 'string') {
    profileName = ev.quality;
  }
  const spec = getVideoProfile(profileName);
  if (!spec) return null;
  const fps = ev.fps !== undefined ? clampFps(ev.fps, spec.maxFramerate) : spec.maxFramerate;
  return { ...spec, maxFramerate: fps, helperFps: ev.fps !== undefined ? fps : spec.helperFps };
}

// Переупорядочивание списка кодеков из RTCRtpSender.getCapabilities('video').codecs
// для transceiver.setCodecPreferences: предпочитаемые MIME-типы идут первыми,
// остальные (включая RTX/RED/ULPFEC) сохраняются в исходном порядке как фолбэк.
export function sortCodecPreferences(codecs, preferredMimeTypes = []) {
  if (!Array.isArray(codecs) || codecs.length === 0) return [];
  if (!Array.isArray(preferredMimeTypes) || preferredMimeTypes.length === 0) return [...codecs];
  const wanted = preferredMimeTypes.map((m) => String(m).toLowerCase());
  const priorityOf = (c) => {
    const mime = String(c?.mimeType ?? '').toLowerCase();
    const idx = wanted.indexOf(mime);
    return idx === -1 ? wanted.length : idx;
  };
  return codecs
    .map((c, idx) => ({ c, idx, prio: priorityOf(c) }))
    .sort((a, b) => (a.prio - b.prio) || (a.idx - b.idx))
    .map((x) => x.c);
}
