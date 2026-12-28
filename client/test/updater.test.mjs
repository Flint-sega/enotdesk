import test from 'node:test';
import assert from 'node:assert/strict';
import { updateFeedUrl, platformFeedName, notifyFeedName, updateDecision, updateInstallDecision, agentUpdatePolicy } from '../lib/updater.mjs';

// Фид — то, что release.yml прикладывает к релизу рядом с артефактами:
// минимальный формат latest*.yml от electron-builder. Ожидания разобраны вручную
// из формата документации electron-updater, а не из кода под тестом.

const FEED = [
  'version: 1.2.3',
  'path: EnotDesk-1.2.3-mac-arm64.zip',
  'sha512: AbCd==',
  'releaseDate: \'2026-09-17T10:00:00.000Z\'',
  'files:',
  '  - url: EnotDesk-1.2.3-mac-arm64.zip',
  '    sha512: AbCd==',
  '    size: 117565534',
].join('\n');

test('адрес фида — GitHub Releases latest/download репозитория проекта', () => {
  assert.equal(updateFeedUrl(), 'https://github.com/Flint-sega/enotdesk/releases/latest/download/');
  assert.equal(updateFeedUrl({ owner: 'o', repo: 'r' }), 'https://github.com/o/r/releases/latest/download/');
  assert.equal(updateFeedUrl({ owner: '', repo: 'r' }), null);
  assert.equal(updateFeedUrl(null), null);
});

test('имя файла фида по платформе: mac/linux/win, остальное — null', () => {
  assert.equal(platformFeedName('darwin'), 'latest-mac.yml');
  assert.equal(platformFeedName('linux'), 'latest-linux.yml');
  assert.equal(platformFeedName('win32'), 'latest.yml');
  assert.equal(platformFeedName('freebsd'), null);
});

test('парсер фида: версия и список файлов; мусор и пусто — честный null', () => {
  const d = updateDecision({ current: '1.2.2', feedText: FEED });
  assert.equal(d.version, '1.2.3');
  assert.equal(d.update, true);
  assert.deepEqual(d.files, ['EnotDesk-1.2.3-mac-arm64.zip']);

  const same = updateDecision({ current: '1.2.3', feedText: FEED });
  assert.equal(same.update, false, 'та же версия — обновления нет');
  const older = updateDecision({ current: '2.0.0', feedText: FEED });
  assert.equal(older.update, false, 'фид старше текущей — обновления нет');
  assert.equal(older.version, '1.2.3', 'версию из фида всё равно сообщаем');
});

test('парсер фида: невалидный ввод не решает ничего — update:false, версия null', () => {
  for (const feedText of ['', null, undefined, 'не yaml вообще', 'version: не версия']) {
    const d = updateDecision({ current: '0.1.0', feedText });
    assert.deepEqual(d, { update: false, version: null, files: [] }, `feedText=${String(feedText)}`);
  }
  assert.equal(updateDecision({ current: null, feedText: FEED }).update, false, 'нет текущей версии — решения нет');
});

test('фид с несколькими платформенными файлами сохраняет их порядок', () => {
  const multi = FEED.replace('  - url: EnotDesk-1.2.3-mac-arm64.zip\n', '  - url: EnotDesk-1.2.3-mac-arm64.zip\n  - url: EnotDesk-1.2.3-win-x64.exe\n');
  const d = updateDecision({ current: '1.0.0', feedText: multi });
  assert.deepEqual(d.files, ['EnotDesk-1.2.3-mac-arm64.zip', 'EnotDesk-1.2.3-win-x64.exe']);
});

// SEC-010: автоустановка — только после явного подтверждения; Windows portable —
// всегда только уведомление; дефолт (без подтверждения) — только уведомление.

test('SEC-010: mac (подписанный)/linux AppImage без подтверждения — скачать можно, ставить при выходе нельзя', () => {
  assert.deepEqual(
    updateInstallDecision({ platform: 'darwin', macSelfUpdate: true }),
    { autoDownload: true, autoInstallOnAppQuit: false, askConfirm: true },
  );
  assert.deepEqual(
    updateInstallDecision({ platform: 'linux', linuxAppImage: true }),
    { autoDownload: true, autoInstallOnAppQuit: false, askConfirm: true },
  );
});

test('SEC-010: mac (подписанный)/linux AppImage после явного подтверждения — автоустановка при выходе включена', () => {
  assert.deepEqual(
    updateInstallDecision({ platform: 'darwin', confirmed: true, macSelfUpdate: true }),
    { autoDownload: true, autoInstallOnAppQuit: true, askConfirm: false },
  );
  assert.deepEqual(
    updateInstallDecision({ platform: 'linux', confirmed: true, linuxAppImage: true }),
    { autoDownload: true, autoInstallOnAppQuit: true, askConfirm: false },
  );
});

test('ADR 0043: Linux без AppImage (установка через EnotDesk-linux-setup.sh) — только уведомление', () => {
  for (const confirmed of [false, true]) {
    assert.deepEqual(
      updateInstallDecision({ platform: 'linux', confirmed }),
      { autoDownload: false, autoInstallOnAppQuit: false, askConfirm: false },
    );
  }
});

test('SEC-010: win32 portable — никогда не качает и не ставит, только уведомление', () => {
  assert.deepEqual(
    updateInstallDecision({ platform: 'win32', confirmed: true }),
    { autoDownload: false, autoInstallOnAppQuit: false, askConfirm: false },
  );
  assert.deepEqual(
    updateInstallDecision({ platform: 'win32' }),
    { autoDownload: false, autoInstallOnAppQuit: false, askConfirm: false },
  );
});

test('SEC-010: win32 установленная (NSIS) — обновляется как mac/linux, ставит только после подтверждения', () => {
  assert.deepEqual(
    updateInstallDecision({ platform: 'win32', winInstalled: true }),
    { autoDownload: true, autoInstallOnAppQuit: false, askConfirm: true },
  );
  assert.deepEqual(
    updateInstallDecision({ platform: 'win32', winInstalled: true, confirmed: true }),
    { autoDownload: true, autoInstallOnAppQuit: true, askConfirm: false },
  );
  // флаг winInstalled без win32 ничего не меняет
  assert.deepEqual(
    updateInstallDecision({ platform: 'linux', winInstalled: true }),
    { autoDownload: false, autoInstallOnAppQuit: false, askConfirm: false },
  );
});

test('SEC-010: подтверждение принимается только явным true', () => {
  assert.equal(updateInstallDecision({ platform: 'win32', winInstalled: true, confirmed: 'yes' }).autoInstallOnAppQuit, false);
  assert.equal(updateInstallDecision({ platform: 'win32', winInstalled: true, confirmed: 1 }).autoInstallOnAppQuit, false);
  assert.equal(updateInstallDecision({ platform: 'win32', winInstalled: true, confirmed: null }).askConfirm, true);
});

// 22.10.2026: неподписанный mac не самообновляется (Squirrel.Mac) — только
// уведомление, версия — из общего latest.yml; latest-mac.yml в релиз не идёт.

test('mac без подписи — только уведомление, даже после подтверждения', () => {
  for (const confirmed of [false, true]) {
    assert.deepEqual(
      updateInstallDecision({ platform: 'darwin', confirmed }),
      { autoDownload: false, autoInstallOnAppQuit: false, askConfirm: false },
    );
  }
  assert.equal(updateInstallDecision({ platform: 'darwin', macSelfUpdate: 'true' }).autoDownload, false, 'флаг принимается только явным true');
});

test('mac с самообновлением (подписанная сборка) — как linux: качает, ставит после подтверждения', () => {
  assert.deepEqual(
    updateInstallDecision({ platform: 'darwin', macSelfUpdate: true }),
    { autoDownload: true, autoInstallOnAppQuit: false, askConfirm: true },
  );
  assert.deepEqual(
    updateInstallDecision({ platform: 'darwin', macSelfUpdate: true, confirmed: true }),
    { autoDownload: true, autoInstallOnAppQuit: true, askConfirm: false },
  );
});

test('W-11 + 0E-14: headless-агент Windows NSIS требует подпись (win-unsigned без подписи), portable — вручную', () => {
  assert.deepEqual(
    agentUpdatePolicy({ platform: 'win32', packaged: true, winInstalled: true, winSigned: false }),
    { enabled: false, reason: 'win-unsigned' },
  );
  assert.deepEqual(
    agentUpdatePolicy({ platform: 'win32', packaged: true, winInstalled: true }),
    { enabled: false, reason: 'win-unsigned' },
  );
  assert.deepEqual(
    agentUpdatePolicy({ platform: 'win32', packaged: true, winInstalled: true, winSigned: true }),
    { enabled: true, reason: null, installWhenIdle: true },
  );
  assert.deepEqual(
    agentUpdatePolicy({ platform: 'win32', packaged: true, winInstalled: false }),
    { enabled: false, reason: 'windows-portable' },
  );
});

test('W-11: Linux headless-агент обновляется только из AppImage', () => {
  assert.equal(agentUpdatePolicy({ platform: 'linux', packaged: true, appImage: true }).enabled, true);
  assert.deepEqual(
    agentUpdatePolicy({ platform: 'linux', packaged: true, appImage: false }),
    { enabled: false, reason: 'linux-extracted-agent' },
  );
});

test('W-11: dev и неподписанный mac не получают скрытый автоинсталлер', () => {
  assert.equal(agentUpdatePolicy({ platform: 'darwin', packaged: true, macSelfUpdate: false }).reason, 'mac-unsigned');
  assert.equal(agentUpdatePolicy({ platform: 'darwin', packaged: false, macSelfUpdate: true }).reason, 'not-packaged');
});

test('фид уведомлений: mac без подписи и Linux без AppImage читают общий latest.yml', () => {
  assert.equal(notifyFeedName('darwin'), 'latest.yml');
  assert.equal(notifyFeedName('darwin', { macSelfUpdate: true }), 'latest-mac.yml');
  assert.equal(notifyFeedName('win32'), 'latest.yml');
  assert.equal(notifyFeedName('linux'), 'latest.yml');
  assert.equal(notifyFeedName('linux', { linuxAppImage: true }), 'latest-linux.yml');
});

test('release.yml публикует только единый latest.yml (без latest-mac.yml и latest-linux.yml)', async () => {
  const { readFile } = await import('node:fs/promises');
  const yml = await readFile(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
  const uploads = yml.split('\n').filter((l) => /^\s+dist\/latest/.test(l)).map((l) => l.trim());
  assert.ok(uploads.includes('dist/latest.yml'), 'единый фид latest.yml публикуется');
  assert.ok(!uploads.includes('dist/latest-mac.yml'), 'latest-mac.yml не публикуется');
  assert.ok(!uploads.includes('dist/latest-linux.yml'), 'latest-linux.yml не публикуется');
});
