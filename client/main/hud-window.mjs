// Плавающий Host Mini-HUD (Волна 2, вынесено в CS-4, ADR 0047):
// компактная пилюля 360×48 (сворачивается в 48×48), строгий харденинг sandbox + CSP.
import path from 'node:path';

const HUD_ACTIONS = new Set(['toggle-pause', 'toggle-audio', 'open-chat', 'end-session']);

export function createSessionHudController({
  BrowserWindow, screen, ipcMain, guard, t, bootLog,
  clientDir, isSmoke, isAgent, getWin, getGate, getSignalRole,
  effectiveTheme, sendToRenderer,
}) {
  let sessionHudWin = null;
  let sessionHudLoaded = false;
  let sessionHudLastState = null;

  function positionSessionHud(w, width = 360) {
    try {
      const wa = screen.getPrimaryDisplay().workArea;
      const x = Math.round(wa.x + (wa.width - width) / 2);
      const y = Math.round(wa.y + 12);
      w.setBounds({ x, y, width, height: 48 });
    } catch { /* дефолтная позиция */ }
  }

  function destroy() {
    if (sessionHudWin && !sessionHudWin.isDestroyed()) {
      try { sessionHudWin.destroy(); } catch { /* уже закрыто */ }
    }
    sessionHudWin = null;
    sessionHudLoaded = false;
    sessionHudLastState = null;
  }

  function ensureWindow() {
    if (isSmoke || isAgent) return null;
    if (sessionHudWin && !sessionHudWin.isDestroyed()) return sessionHudWin;
    sessionHudWin = new BrowserWindow({
      width: 360, height: 48,
      show: false, frame: false, resizable: false, movable: true,
      alwaysOnTop: true, skipTaskbar: true, focusable: true,
      title: 'EnotDesk HUD',
      webPreferences: {
        preload: path.join(clientDir, 'renderer', 'session-hud-preload.cjs'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
        backgroundThrottling: false, spellcheck: false,
      },
    });
    positionSessionHud(sessionHudWin, 360);
    sessionHudWin.webContents.on('will-navigate', (ev) => ev.preventDefault());
    sessionHudWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    sessionHudWin.webContents.on('render-process-gone', (_ev, details) => {
      bootLog.write('session-hud', `render-process-gone ${JSON.stringify(details)}`);
      destroy();
    });
    sessionHudWin.on('closed', () => { sessionHudWin = null; sessionHudLoaded = false; });
    sessionHudWin.webContents.once('did-finish-load', () => {
      sessionHudLoaded = true;
      if (sessionHudLastState && sessionHudWin && !sessionHudWin.isDestroyed()) {
        sessionHudWin.webContents.send('enot:hud-state', sessionHudLastState);
        sessionHudWin.showInactive();
      }
    });
    sessionHudWin.loadFile(path.join(clientDir, 'renderer', 'session-hud.html')).catch(() => destroy());
    return sessionHudWin;
  }

  function update(payload = {}) {
    if (isSmoke || isAgent || !getGate().isOpen() || getSignalRole() !== 'host') return;
    const st = {
      theme: effectiveTheme(),
      operator: typeof payload.operator === 'string' ? payload.operator.slice(0, 80) : '—',
      startedAt: Number.isFinite(payload.startedAt) ? payload.startedAt : Date.now(),
      paused: payload.paused === true,
      audioLive: payload.audioLive === true,
      labels: {
        pause: t(payload.paused ? 'client.showScreen' : 'client.hideScreen'),
        audio: t(payload.audioLive ? 'hud.muteAudio' : 'hud.unmuteAudio'),
        chat: t('hud.chat'),
        end: t('client.endSession'),
        collapse: t('hud.collapse'),
        expand: t('hud.expand'),
      },
    };
    sessionHudLastState = st;
    const w = ensureWindow();
    if (w && sessionHudLoaded && !w.isDestroyed()) {
      w.webContents.send('enot:hud-state', st);
      if (!w.isVisible()) w.showInactive();
    }
  }

  function registerIpc() {
    ipcMain.handle('enot:hudUpdate', (e, payload = {}) => {
      guard(e);
      update(payload);
      return { ok: true };
    });
    ipcMain.handle('enot:hudClose', (e) => {
      guard(e);
      destroy();
      return { ok: true };
    });
    ipcMain.on('enot:hud-action', (e, action) => {
      if (!sessionHudWin || sessionHudWin.isDestroyed() || e.sender !== sessionHudWin.webContents) return;
      if (typeof action !== 'string' || !HUD_ACTIONS.has(action)) return;
      const win = getWin();
      if (action === 'open-chat' && win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      sendToRenderer('enot:hud-action', action);
    });
    ipcMain.on('enot:hud-collapse', (e, collapsed) => {
      if (!sessionHudWin || sessionHudWin.isDestroyed() || e.sender !== sessionHudWin.webContents) return;
      try {
        const b = sessionHudWin.getBounds();
        const nextW = collapsed ? 48 : 360;
        const nextX = Math.round(b.x + (b.width - nextW) / 2);
        sessionHudWin.setBounds({ x: nextX, y: b.y, width: nextW, height: 48 });
      } catch { /* ignore */ }
    });
  }

  return { update, destroy, registerIpc };
}
