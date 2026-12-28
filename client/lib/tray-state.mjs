// Модель состояния системного трея (Волна 1): чистый модуль без Electron.
// Формирует тултип и декларативное меню трея по текущему статусу хоста.

import { t } from './i18n.mjs';
import { formatHostId } from './connect-input.mjs';

export function buildTrayState({
  hostState = 'idle',
  hostId = '',
  acceptEnabled = false,
  locale = undefined,
} = {}) {
  const formattedId = hostId ? formatHostId(hostId) : '';
  let statusLabel;
  if (hostState === 'connected') {
    statusLabel = t('tray.statusConnected', {}, locale);
  } else if (hostState === 'consent') {
    statusLabel = t('tray.statusConsent', {}, locale);
  } else if (hostState === 'waiting' && formattedId) {
    statusLabel = t('tray.statusReadyId', { id: formattedId }, locale);
  } else if (hostState === 'registering') {
    statusLabel = t('tray.statusConnecting', {}, locale);
  } else {
    statusLabel = t('tray.statusPaused', {}, locale);
  }

  const canCopyId = Boolean(formattedId);
  const canToggleAccept = hostState !== 'connected' && hostState !== 'consent';
  const toggleLabel = acceptEnabled ? t('tray.pauseAccept', {}, locale) : t('tray.resumeAccept', {}, locale);

  return {
    tooltip: `EnotDesk — ${statusLabel}`,
    statusLabel,
    items: [
      { id: 'status', label: statusLabel, enabled: false },
      { type: 'separator' },
      { id: 'show', label: t('tray.showWindow', {}, locale), enabled: true },
      { id: 'copy-id', label: t('tray.copyId', {}, locale), enabled: canCopyId },
      { id: 'toggle-accept', label: toggleLabel, enabled: canToggleAccept },
      { id: 'restart', label: t('tray.restartSession', {}, locale), enabled: hostState !== 'connected' },
      { type: 'separator' },
      { id: 'quit', label: t('tray.quit', {}, locale), enabled: true },
    ],
  };
}
