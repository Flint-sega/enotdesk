// Решение об обновлении клиента (релизы GitHub, истории 33-34) — чистые функции
// без Electron: шов для юнит-тестов. Фид — generic-провайдер electron-updater:
// latest.yml / latest-linux.yml (latest-mac.yml — только для будущей подписанной сборки) в каталоге
// https://github.com/<owner>/<repo>/releases/latest/download/ ; эти файлы рядом
// с артефактами и checksums-sha256.txt собирает .github/workflows/release.yml.
// Сравнение версий — тот же numerical a.b.c, что у страницы /downloads (version-check).

import { isNewerVersion } from './version-check.mjs';

// Репозиторий релизов (константа продукта, не настройка сервера: фид живёт на GitHub).
export const UPDATE_REPO = Object.freeze({ owner: 'Flint-sega', repo: 'enotdesk' });

export function updateFeedUrl(repo = UPDATE_REPO) {
  const owner = String(repo?.owner ?? '').trim();
  const name = String(repo?.repo ?? '').trim();
  if (!owner || !name) return null;
  return `https://github.com/${owner}/${name}/releases/latest/download/`;
}

// Имя файла фида, которое electron-updater запрашивает на каждой платформе.
export function platformFeedName(platform = process.platform) {
  if (platform === 'darwin') return 'latest-mac.yml';
  if (platform === 'linux') return 'latest-linux.yml';
  if (platform === 'win32') return 'latest.yml';
  return null;
}

// Фид только для уведомления «вышла версия X» (без установки).
// - Неподписанный macOS самообновиться не может (Squirrel.Mac отвергает
//   неподписанное приложение) — читает общий latest.yml.
// - Linux после ADR 0043 ставится универсальным установщиком EnotDesk-linux-setup.sh
//   (без AppImage), поэтому также читает общий latest.yml и уведомляет о новой версии.
// - macSelfUpdate=true — будущая подписанная сборка с отдельным фидом latest-mac.yml.
export function notifyFeedName(platform = process.platform, { macSelfUpdate = false, linuxAppImage = false } = {}) {
  if (platform === 'darwin' && macSelfUpdate !== true) return 'latest.yml';
  if (platform === 'linux' && linuxAppImage !== true) return 'latest.yml';
  return platformFeedName(platform);
}

// Разбор минимального подмножества latest*.yml, которое пишет electron-builder:
// строка `version: X.Y.Z` и список `files: [- url: …]`. Всё остальное (sha512,
// path, releaseDate) парсеру решения не нужен. Мусор/пусто → null: честный отказ,
// а не «обновлений нет».
function parseLatestFeed(text) {
  const m = String(text ?? '').match(/version:\s*["']?(\d+\.\d+\.\d+)["']?\s*$/m);
  if (!m) return null;
  const files = [...String(text ?? '').matchAll(/^\s*-\s*url:\s*(\S+)\s*$/gm)].map((x) => x[1]);
  return { version: m[1], files };
}

// Единственное решение таска: нет разбираемого фида или текущая версия неизвестна —
// «обновления нет»; фид строго новее текущей — «обновиться».
export function updateDecision({ current, feedText }) {
  const feed = parseLatestFeed(feedText);
  if (!feed) return { update: false, version: null, files: [] };
  return {
    update: Boolean(current) && isNewerVersion(current, feed.version),
    version: feed.version,
    files: feed.files,
  };
}

// Политика установки (SEC-010, ADR 0043):
// - Установленная Windows-сборка (EnotDesk-Setup.exe → NSIS) качает обновление
//   заранее через electron-updater (latest.yml → EnotDesk-Setup.exe /S), но
//   устанавливает только после явного подтверждения человеком.
// - Старая портативная Windows (если ещё запускается у пользователя) получает
//   только уведомление со ссылкой на установщик.
// - Неподписанный macOS и Linux (установка через EnotDesk-linux-setup.sh без
//   AppImage) получают только уведомление со ссылкой на новую версию.
export function updateInstallDecision({
  platform = process.platform,
  confirmed = false,
  winInstalled = false,
  macSelfUpdate = false,
  linuxAppImage = false,
} = {}) {
  if (
    (platform === 'win32' && !winInstalled)
    || (platform === 'darwin' && macSelfUpdate !== true)
    || (platform === 'linux' && linuxAppImage !== true)
  ) {
    return { autoDownload: false, autoInstallOnAppQuit: false, askConfirm: false };
  }
  return {
    autoDownload: true,
    autoInstallOnAppQuit: confirmed === true,
    askConfirm: confirmed !== true,
  };
}

// Политика headless-агента (W-11). У службы нет окна, поэтому подтверждение
// человека невозможно и не должно имитироваться. Автоустановка разрешена
// только для каналов, где electron-updater действительно может заменить
// запущенный пакет: установленный Windows NSIS и AppImage, запущенный как
// AppImage. Распакованный Linux-agent, portable Windows и неподписанный macOS
// получают честную причину ручного обновления.
export function agentUpdatePolicy({
  platform = process.platform,
  packaged = false,
  winInstalled = false,
  winSigned = false,
  appImage = false,
  macSelfUpdate = false,
} = {}) {
  if (packaged !== true) return { enabled: false, reason: 'not-packaged' };
  if (platform === 'win32' && winInstalled !== true) return { enabled: false, reason: 'windows-portable' };
  // 0E-14: electron-updater@6.8.9 пропускает проверку Authenticode, когда в сборке
  // не задана подпись (win.publisherName). Пока подпись не включена — тихое обновление
  // от LocalSystem отключено fail-closed (win-unsigned).
  if (platform === 'win32' && winSigned !== true) return { enabled: false, reason: 'win-unsigned' };
  if (platform === 'linux' && appImage !== true) return { enabled: false, reason: 'linux-extracted-agent' };
  if (platform === 'darwin' && macSelfUpdate !== true) return { enabled: false, reason: 'mac-unsigned' };
  if (!['win32', 'linux', 'darwin'].includes(platform)) return { enabled: false, reason: 'unsupported-platform' };
  return { enabled: true, reason: null, installWhenIdle: true };
}
