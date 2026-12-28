// Диагностика подключения и SHA-256 самообновление в main-процессе (CS-4, ADR 0044/0047).
// Вынесено из client/main.mjs для снижения сложности при точном сохранении контрактов безопасности.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { formatDiagnosticsReport, tailLogLines } from '../lib/diagnostics.mjs';
import { operatorWindowUrls } from '../lib/operator-window.mjs';
import { checkManifestUpdate, downloadAndVerifyUpdate, applyDownloadedUpdate } from '../lib/self-update.mjs';

export function probeWsSignal(baseUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let wsUrl;
    try {
      wsUrl = new URL('/signal', baseUrl).toString().replace(/^http/, 'ws');
    } catch (err) {
      resolve({ ok: false, latencyMs: 0, detail: err?.message ?? 'bad-url' });
      return;
    }
    const started = performance.now();
    let settled = false;
    let ws = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.terminate?.(); } catch { /* уже закрыт */ }
      resolve({ ...result, latencyMs: Math.round(performance.now() - started) });
    };
    const timer = setTimeout(() => done({ ok: false, detail: 'timeout' }), timeoutMs);
    try {
      ws = new WebSocket(wsUrl, { handshakeTimeout: timeoutMs });
      ws.once('open', () => {
        try { ws.close(1000, 'diag'); } catch { /* ok */ }
        done({ ok: true, detail: 'upgrade 101' });
      });
      ws.once('error', (err) => done({ ok: false, detail: String(err?.message ?? err) }));
      ws.once('unexpected-response', (_req, res) => done({ ok: false, detail: `HTTP ${res?.statusCode ?? '?'}` }));
    } catch (err) {
      done({ ok: false, detail: String(err?.message ?? err) });
    }
  });
}

export function registerDiagnosticsAndUpdateIpc({
  ipcMain, app, dialog, shell, clipboard, guard, t,
  getWin, getSettings, getPkg, getBootLog, getGate, getApi,
  getDesktopAuth, permissionsReport, getActiveUpdater,
  getUpdateOnQuitVersion, setUpdateOnQuitVersion,
}) {
  async function runDiagnosticsSnapshot() {
    const generatedAt = new Date().toISOString();
    const pkg = getPkg();
    const settings = getSettings();
    const version = app.isPackaged ? app.getVersion() : (pkg.version ?? '?');
    const checks = [];

    // 1. HTTP(S) /api/v1/health
    const hStart = performance.now();
    let healthOk = false;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      try {
        const res = await fetch(new URL('/api/v1/health', settings.serverUrl), { signal: ctrl.signal, redirect: 'error' });
        const latencyMs = Math.round(performance.now() - hStart);
        const body = await res.json().catch(() => null);
        if (res.ok && body?.ok) {
          healthOk = true;
          const extras = [`v${body.version ?? '?'}`];
          if (typeof body.guestHelp === 'boolean') extras.push(`guestHelp=${body.guestHelp}`);
          if (body.minClientVersion) extras.push(`minClient=${body.minClientVersion}`);
          checks.push({ id: 'health', label: t('diag.checkHealth'), status: 'ok', latencyMs, detail: extras.join(', ') });
        } else {
          checks.push({ id: 'health', label: t('diag.checkHealth'), status: 'fail', latencyMs, detail: `HTTP ${res.status}` });
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      checks.push({ id: 'health', label: t('diag.checkHealth'), status: 'fail', latencyMs: Math.round(performance.now() - hStart), detail: String(err?.message ?? err) });
    }

    // 2. WebSocket /signal
    const wsRes = await probeWsSignal(settings.serverUrl, 4000);
    checks.push({
      id: 'ws',
      label: t('diag.checkSignal'),
      status: wsRes.ok ? 'ok' : 'fail',
      latencyMs: wsRes.latencyMs,
      detail: wsRes.detail,
    });

    // 3. ICE / TURN (0C-8: hostToken передаётся только при активном approved-сеансе gate.isOpen())
    const diagUrls = operatorWindowUrls(settings.serverUrl);
    const desktopAuth = getDesktopAuth();
    const gate = getGate();
    const api = getApi();
    const rtcToken = (desktopAuth?.token && diagUrls && desktopAuth.origin === diagUrls.origin)
      ? desktopAuth.token
      : ((gate.isOpen() && api.hostToken) ? api.hostToken : null);
    if (rtcToken && healthOk) {
      const rStart = performance.now();
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        try {
          const res = await fetch(new URL('/api/v1/rtc-config', settings.serverUrl), {
            headers: { authorization: `Bearer ${rtcToken}` },
            signal: ctrl.signal,
            redirect: 'error',
          });
          const latencyMs = Math.round(performance.now() - rStart);
          const body = await res.json().catch(() => null);
          if (res.ok && Array.isArray(body?.iceServers)) {
            let stun = 0;
            let turn = 0;
            for (const srv of body.iceServers) {
              const urls = Array.isArray(srv?.urls) ? srv.urls : [srv?.urls];
              for (const u of urls) {
                if (typeof u !== 'string') continue;
                if (u.startsWith('turn:') || u.startsWith('turns:')) turn += 1;
                else if (u.startsWith('stun:')) stun += 1;
              }
            }
            checks.push({
              id: 'rtc',
              label: t('diag.checkRtc'),
              status: turn > 0 ? 'ok' : 'warn',
              latencyMs,
              detail: `STUN=${stun}, TURN=${turn}, policy=${body.iceTransportPolicy ?? 'all'}`,
            });
          } else {
            checks.push({ id: 'rtc', label: t('diag.checkRtc'), status: 'warn', latencyMs, detail: `HTTP ${res.status}` });
          }
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        checks.push({ id: 'rtc', label: t('diag.checkRtc'), status: 'warn', latencyMs: Math.round(performance.now() - rStart), detail: String(err?.message ?? err) });
      }
    } else {
      checks.push({ id: 'rtc', label: t('diag.checkRtc'), status: 'info', detail: t('diag.rtcNeedsSession') });
    }

    // 4. Права ОС и нативный ввод
    const perms = permissionsReport();
    const permIssues = [];
    if (perms.platform === 'darwin' && perms.screenCapture !== 'granted') permIssues.push(`screen=${perms.screenCapture}`);
    if (perms.platform === 'darwin' && perms.accessibility !== true) permIssues.push('accessibility=off');
    if (perms.wayland) permIssues.push('wayland');
    if (perms.nativeInput?.checked && !perms.nativeInput.available) permIssues.push(`input=${perms.nativeInput.reason ?? 'unavailable'}`);
    checks.push({
      id: 'perms',
      label: t('diag.checkPerms'),
      status: permIssues.length ? 'warn' : 'ok',
      detail: permIssues.length ? permIssues.join(', ') : `${perms.platform} OK`,
    });

    let bootLogTail = '';
    try {
      const bootLog = getBootLog();
      if (bootLog?.logFile) {
        bootLogTail = tailLogLines(await fs.promises.readFile(bootLog.logFile, 'utf8'));
      }
    } catch { /* недоступен — оставим пустым */ }

    const snapshot = {
      generatedAt,
      version,
      electron: process.versions.electron,
      node: process.versions.node,
      locale: settings.locale,
      theme: settings.theme,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      displaysCount: perms.displaysCount,
      serverUrl: settings.serverUrl,
      allowInsecureHttp: settings.allowInsecureHttp,
      checks,
      permissions: perms,
      bootLogTail,
    };
    const reportText = formatDiagnosticsReport(snapshot, settings.locale);
    return { ok: true, generatedAt, checks, reportText };
  }

  ipcMain.handle('enot:runDiagnostics', async (e) => {
    guard(e);
    return runDiagnosticsSnapshot();
  });

  // Волна 4: прозрачное SHA-256 самообновление (primary сервер → GitHub Releases, SEC-010 подтверждение).
  ipcMain.handle('enot:checkSelfUpdate', async (e) => {
    guard(e);
    const settings = getSettings();
    const currentVersion = app.isPackaged ? app.getVersion() : getPkg().version;
    return checkManifestUpdate({
      currentVersion,
      platform: process.platform,
      arch: process.arch,
      serverUrl: settings.serverUrl,
      allowHttpPrimary: settings.allowInsecureHttp === true,
    });
  });

  ipcMain.handle('enot:installUpdate', async (e) => {
    guard(e);
    if (getGate().isOpen()) return { ok: false, reason: 'session-active' };
    const settings = getSettings();
    const currentVersion = app.isPackaged ? app.getVersion() : getPkg().version;
    const info = await checkManifestUpdate({
      currentVersion,
      platform: process.platform,
      arch: process.arch,
      serverUrl: settings.serverUrl,
      allowHttpPrimary: settings.allowInsecureHttp === true,
    });
    if (!info.ok) return { ok: false, reason: info.reason || 'manifest-unreachable' };
    if (!info.update) return { ok: true, mode: 'up-to-date', version: info.version };

    // SEC-010: явное подтверждение пользователем перед скачиванием и установкой
    let confirmed = false;
    try {
      const win = getWin();
      const dlg = await dialog.showMessageBox(win, {
        type: 'info',
        message: t('update.installAsk', { version: info.version }),
        buttons: [t('update.installConfirm'), t('update.installLater')],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      confirmed = dlg.response === 0;
    } catch { /* диалог недоступен — остаёмся на отмене */ }
    if (!confirmed) return { ok: false, canceled: true };

    if (process.platform === 'win32' && getActiveUpdater() && getUpdateOnQuitVersion()) {
      setUpdateOnQuitVersion(info.version);
      app.quit();
      return { ok: true, mode: 'win-updater', version: info.version };
    }

    const dl = await downloadAndVerifyUpdate({
      baseUrl: info.baseUrl,
      entry: info.entry,
      allowHttp: info.allowHttp === true,
    });
    if (!dl.ok) return { ok: false, reason: dl.reason || 'sha256-mismatch' };

    if (process.platform === 'win32') {
      await shell.openPath(dl.filePath);
      return { ok: true, mode: 'opened-installer', version: info.version, filePath: dl.filePath };
    }
    const applied = await applyDownloadedUpdate({
      platform: process.platform,
      filePath: dl.filePath,
      execPath: process.execPath,
      openPath: (p) => shell.openPath(p),
      copyClipboard: (cmd) => clipboard.writeText(cmd),
    });
    return { ...applied, version: info.version };
  });

  ipcMain.handle('enot:exportDiagnostics', async (e, reportText) => {
    guard(e);
    const body = typeof reportText === 'string' ? reportText.slice(0, 256 * 1024) : '';
    if (!body) return { ok: false, error: 'empty-report' };
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
    const win = getWin();
    const parent = win && !win.isDestroyed() ? win : undefined;
    const picked = await dialog.showSaveDialog(parent, {
      title: t('diag.exportTitle'),
      defaultPath: path.join(app.getPath('desktop'), `enotdesk-diagnostics-${stamp}.txt`),
      filters: [{ name: 'Text', extensions: ['txt', 'log'] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    const tmp = `${picked.filePath}.tmp.${process.pid}`;
    try {
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, picked.filePath);
      return { ok: true, savedPath: picked.filePath };
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ok */ }
      return { ok: false, error: String(err?.message ?? err) };
    }
  });
}
