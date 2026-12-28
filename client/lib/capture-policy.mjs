// Политика захвата экрана и прав ОС (ADR 0041 + Волна 2 системный звук): чистая логика
// без Electron, проверяется юнит-тестами. Устраняет хардкодные ошибки, ложное пустое
// getSources() на macOS (TCC Screen Recording) и зависание setDisplayMediaRequestHandler.
import { supportsSystemAudio } from './audio-policy.mjs';

// Разрешённые deep-link'и Системных настроек macOS (allowlist).
const MAC_SETTINGS_URLS = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
};

export function macSettingsUrl(kind) {
  return Object.hasOwn(MAC_SETTINGS_URLS, kind) ? MAC_SETTINGS_URLS[kind] : null;
}

// Масштаб координат инъекции: macOS CGEvent работает в логических поинтах,
// Windows SendInput и Linux XTest — в физических пикселях.
export function displayBounds(display, platform) {
  const k = platform === 'darwin' ? 1 : (display?.scaleFactor || 1);
  return {
    width: Math.round((display?.size?.width ?? 0) * k),
    height: Math.round((display?.size?.height ?? 0) * k),
    originX: Math.round((display?.bounds?.x ?? 0) * k),
    originY: Math.round((display?.bounds?.y ?? 0) * k),
  };
}

// Выбор основного экрана с честной диагностикой причин отказа (коды без хардкода):
// - 'no-displays' — у ОС нет подключённых дисплеев;
// - 'screen-permission-denied' — macOS TCC не выдал или сбросил доступ Записи экрана;
// - 'no-capture-sources' — источники захвата не найдены даже после ретрая.
export async function resolvePrimaryScreen({
  platform,
  displays,
  primaryDisplay,
  getSources,
  getScreenAccessStatus,
  useSystemPicker = false,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  retryDelayMs = 350,
}) {
  if (!Array.isArray(displays) || displays.length === 0) {
    return { ok: false, code: 'no-displays', platform };
  }
  const primary = primaryDisplay ?? displays[0];

  // Резервный путь на macOS: системное окно выбора экрана (SCContentSharingPicker)
  // работает на macOS 15+, даже если неподписанная сборка потеряла TCC-запись.
  if (platform === 'darwin' && useSystemPicker) {
    return {
      ok: true,
      id: 'system-picker',
      displayId: String(primary.id ?? ''),
      name: 'System Picker',
      bounds: displayBounds(primary, platform),
      source: null,
      useSystemPicker: true,
    };
  }

  let sources;
  try {
    sources = await getSources();
  } catch (err) {
    if (platform === 'darwin') {
      const screenCapture = typeof getScreenAccessStatus === 'function' ? getScreenAccessStatus() : 'unknown';
      return {
        ok: false,
        code: 'screen-permission-denied',
        platform,
        screenCapture,
        canUseSystemPicker: true,
        detail: String(err?.message ?? err),
      };
    }
    return { ok: false, code: 'capture-failed', platform, detail: String(err?.message ?? err) };
  }

  // На Windows/X11 кратковременное переключение монитора или UAC-переход может
  // вернуть пустой список источников — делаем один мягкий повтор через 350 мс.
  if ((!Array.isArray(sources) || sources.length === 0) && platform !== 'darwin' && retryDelayMs >= 0) {
    try {
      await wait(retryDelayMs);
      sources = await getSources();
    } catch {
      sources = [];
    }
  }

  if (!Array.isArray(sources) || sources.length === 0) {
    if (platform === 'darwin') {
      const screenCapture = typeof getScreenAccessStatus === 'function' ? getScreenAccessStatus() : 'unknown';
      return {
        ok: false,
        code: 'screen-permission-denied',
        platform,
        screenCapture,
        canUseSystemPicker: true,
      };
    }
    return { ok: false, code: 'no-capture-sources', platform };
  }

  const src = sources.find((s) => String(s.display_id) === String(primary.id))
    ?? sources.find((s) => String(s.display_id) === String(displays[0].id))
    ?? sources[0];
  const display = displays.find((d) => String(d.id) === String(src.display_id)) ?? primary;
  return {
    ok: true,
    id: src.id,
    displayId: String(src.display_id ?? ''),
    name: src.name,
    bounds: displayBounds(display, platform),
    source: src,
    useSystemPicker: false,
  };
}

// Безопасный обработчик setDisplayMediaRequestHandler:
// 1. Всегда переиспользует уже выбранный DesktopCapturerSource (selectedSource.source)
//    без повторного обхода всех окон ОС.
// 2. Никогда не выбрасывает исключений и не зависает без вызова callback.
// 3. При withAudio && supportsSystemAudio(platform) добавляет audio: 'loopback'.
export async function resolveDisplayMediaRequest({ selectedSource, getSources, withAudio = false, platform = '' }) {
  if (!selectedSource) return {};
  const audioOpt = withAudio && supportsSystemAudio(platform) ? { audio: 'loopback' } : {};
  if (selectedSource.source) return { video: selectedSource.source, ...audioOpt };
  if (typeof getSources !== 'function') return {};
  try {
    const sources = await getSources();
    if (!Array.isArray(sources) || sources.length === 0) return {};
    const byId = sources.find((s) => s.id === selectedSource.id);
    const byDisplay = selectedSource.displayId
      ? sources.find((s) => String(s.display_id ?? '') === selectedSource.displayId)
      : null;
    const src = byId ?? byDisplay ?? sources[0];
    return src ? { video: src, ...audioOpt } : {};
  } catch {
    return {};
  }
}
