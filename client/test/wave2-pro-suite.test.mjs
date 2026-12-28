// Контракт и юнит-тесты Волны 2 (Pro Suite 1: аудио, видеопрофили,
// мультимонитор Linux/macOS агента, закалённый Host Mini-HUD).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  AUDIO_STATES, supportsSystemAudio, parseAudioCommand, parseAudioState, audioStateMessage,
} from '../lib/audio-policy.mjs';
import {
  VIDEO_PROFILES, clampFps, getVideoProfile, parseVideoProfileCommand, sortCodecPreferences,
} from '../lib/video-profile.mjs';
import { resolveDisplayMediaRequest } from '../lib/capture-policy.mjs';
import { createAgentInputSink } from '../lib/agent-input.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

test('audio-policy: поддерживаемые платформы, команды и состояния', () => {
  assert.equal(supportsSystemAudio('win32'), true);
  assert.equal(supportsSystemAudio('darwin'), true);
  assert.equal(supportsSystemAudio('linux'), false);
  assert.equal(supportsSystemAudio('unknown'), false);

  assert.deepEqual(parseAudioCommand({ type: 'audio-toggle', enabled: true }), { type: 'audio-toggle', enabled: true });
  assert.deepEqual(parseAudioCommand({ type: 'audio-toggle', enabled: false }), { type: 'audio-toggle', enabled: false });
  assert.equal(parseAudioCommand({ type: 'audio-toggle', enabled: 'yes' }), null);
  assert.equal(parseAudioCommand({ type: 'other', enabled: true }), null);

  for (const st of AUDIO_STATES) {
    const msg = audioStateMessage(st, 'test-reason');
    assert.deepEqual(parseAudioState(msg), { type: 'audio-state', state: st, reason: 'test-reason' });
  }
  assert.equal(parseAudioState({ type: 'audio-state', state: 'bogus' }), null);
});

test('capture-policy: системный звук включается только на win32/darwin при withAudio', async () => {
  const src = { id: 'screen:0', name: 'Display 1', source: { id: 'screen:0' } };
  const winAudio = await resolveDisplayMediaRequest({ selectedSource: src, platform: 'win32', withAudio: true });
  assert.equal(winAudio.video, src.source);
  assert.equal(winAudio.audio, 'loopback');

  const macAudio = await resolveDisplayMediaRequest({ selectedSource: src, platform: 'darwin', withAudio: true });
  assert.equal(macAudio.video, src.source);
  assert.equal(macAudio.audio, 'loopback');

  const linAudio = await resolveDisplayMediaRequest({ selectedSource: src, platform: 'linux', withAudio: true });
  assert.equal(linAudio.video, src.source);
  assert.equal(linAudio.audio, undefined);

  const noAudio = await resolveDisplayMediaRequest({ selectedSource: src, platform: 'win32', withAudio: false });
  assert.equal(noAudio.video, src.source);
  assert.equal(noAudio.audio, undefined);
});

test('video-profile: профили crisp/smooth/low/auto, legacy high/medium, clampFps 5..60', () => {
  assert.equal(clampFps(1), 5);
  assert.equal(clampFps(5), 5);
  assert.equal(clampFps(60), 60);
  assert.equal(clampFps(144), 60);
  assert.equal(clampFps('bad', 24), 24);

  const crisp = getVideoProfile('crisp');
  assert.equal(crisp.contentHint, 'detail');
  assert.equal(crisp.degradationPreference, 'maintain-resolution');
  assert.equal(crisp.maxFramerate, 30);
  assert.equal(crisp.helperJpegQ, 88);

  const smooth = getVideoProfile('smooth');
  assert.equal(smooth.contentHint, 'motion');
  assert.equal(smooth.degradationPreference, 'maintain-framerate');
  assert.equal(smooth.maxFramerate, 60);
  assert.equal(smooth.helperFps, 60);

  const low = getVideoProfile('low');
  assert.equal(low.maxFramerate, 15);

  const legacyHigh = parseVideoProfileCommand({ quality: 'high' });
  assert.equal(legacyHigh.id, 'high');
  const legacyMed = parseVideoProfileCommand({ quality: 'medium' });
  assert.equal(legacyMed.id, 'medium');

  const customFps = parseVideoProfileCommand({ type: 'video-profile', profile: 'smooth', fps: 200 });
  assert.equal(customFps.id, 'smooth');
  assert.equal(customFps.maxFramerate, 60);
  assert.equal(customFps.helperFps, 60);

  const minFps = parseVideoProfileCommand({ type: 'video-profile', profile: 'low', fps: 1 });
  assert.equal(minFps.maxFramerate, 5);
  assert.equal(minFps.helperFps, 5);

  assert.equal(parseVideoProfileCommand({ type: 'video-profile', profile: 'invalid' }), null);
  assert.ok(VIDEO_PROFILES.auto && VIDEO_PROFILES.crisp && VIDEO_PROFILES.smooth && VIDEO_PROFILES.low);
});

test('video-profile: sortCodecPreferences приоритизирует кодеки профиля', () => {
  const codecs = [
    { mimeType: 'video/VP8' },
    { mimeType: 'video/H264' },
    { mimeType: 'video/VP9' },
    { mimeType: 'video/AV1' },
    { mimeType: 'video/rtx' },
  ];
  const smoothOrder = sortCodecPreferences(codecs, VIDEO_PROFILES.smooth.preferredCodecs).map((c) => c.mimeType);
  assert.equal(smoothOrder[0], 'video/H264');

  const crispOrder = sortCodecPreferences(codecs, VIDEO_PROFILES.crisp.preferredCodecs).map((c) => c.mimeType);
  assert.equal(crispOrder[0], 'video/VP9');

  const autoOrder = sortCodecPreferences(codecs, VIDEO_PROFILES.auto.preferredCodecs).map((c) => c.mimeType);
  assert.deepEqual(autoOrder, codecs.map((c) => c.mimeType));
});

test('agent-input: поддержка select-display, video-profile и честный отказ audio-toggle', async () => {
  const replies = [];
  let selectedId = null;
  let appliedProfile = null;
  const sink = createAgentInputSink({
    nativeInput: { dispatch: () => ({ ok: true }) },
    getBounds: () => ({ width: 1920, height: 1080 }),
    onSelectDisplay: async (id) => { selectedId = id; return { ok: true }; },
    onVideoProfile: (ev) => { appliedProfile = parseVideoProfileCommand(ev); return Boolean(appliedProfile); },
  });
  const ch = {
    readyState: 'open',
    send: (raw) => replies.push(JSON.parse(raw)),
  };
  sink.handleChannel(ch);

  ch.onmessage({ data: JSON.stringify({ type: 'select-display', id: 'screen:2:0' }) });
  ch.onmessage({ data: JSON.stringify({ type: 'video-profile', profile: 'smooth', fps: 60 }) });
  ch.onmessage({ data: JSON.stringify({ type: 'audio-toggle', enabled: true }) });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(selectedId, 'screen:2:0');
  assert.equal(appliedProfile?.id, 'smooth');
  assert.equal(appliedProfile?.maxFramerate, 60);
  assert.ok(replies.some((r) => r.type === 'action-result' && r.action === 'select-display' && r.ok === true));
  assert.ok(replies.some((r) => r.type === 'action-result' && r.action === 'quality' && r.ok === true && r.quality === 'smooth'));
  assert.ok(replies.some((r) => r.type === 'audio-state' && r.state === 'unavailable' && r.reason === 'audio-unavailable'));
});

test('Rust helper/video: clamp_helper_fps ограничивает 5..=60 и проверяется cargo test', () => {
  const rs = read('helper/video/src/main.rs');
  assert.match(rs, /fn clamp_helper_fps\(raw: f64\) -> u32/);
  assert.match(rs, /\.clamp\(5\.0, 60\.0\)/);
  assert.match(rs, /clamp_helper_fps_enforces_5_to_60_bounds/);
});

test('Host Mini-HUD: sandboxed preload, строгий CSP и очистка при завершении сеанса', () => {
  const hudHtml = read('client/renderer/session-hud.html');
  const hudPreload = read('client/renderer/session-hud-preload.cjs');
  const mainJs = read('client/main.mjs');
  const hudWinJs = read('client/main/hud-window.mjs');
  const mediaJs = read('client/renderer/session-media.js');

  assert.match(hudHtml, /default-src 'none'; script-src 'self'; style-src 'self'/);
  assert.doesNotMatch(hudHtml, /unsafe-inline/);
  assert.match(hudPreload, /exposeInMainWorld\('enotHud'/);
  assert.match(hudWinJs, /session-hud-preload\.cjs/);
  assert.match(hudWinJs, /contextIsolation: true, nodeIntegration: false, sandbox: true/);
  assert.match(hudWinJs, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
  assert.match(mainJs, /destroySessionHud\(\)/);
  assert.match(mediaJs, /enot\.hudClose\?\.\(\)/);
});

test('web/operator + server OPERATOR_ASSETS: звук, видеопрофили и многотрековый ontrack', () => {
  const opHtml = read('web/operator.html');
  const opJs = read('web/operator.mjs');
  const appJs = read('server/app.mjs');

  for (const id of ['btn-audio-toggle', 'audio-btn-label', 'audio-volume-row', 'audio-volume']) {
    assert.ok(opHtml.includes(`id="${id}"`), `нет id="${id}" в web/operator.html`);
  }
  assert.match(opHtml, /<option value="crisp"/);
  assert.match(opHtml, /<option value="smooth"/);
  assert.match(opJs, /import \{ parseAudioState \} from '\.\.\/client\/lib\/audio-policy\.mjs';/);
  assert.match(opJs, /function attachRemoteTrack\(/);
  assert.match(opJs, /type: 'audio-toggle'/);
  assert.match(opJs, /type: 'video-profile'/);
  assert.match(appJs, /'audio-policy\.mjs':\s*'text\/javascript'/);
  assert.match(appJs, /'video-profile\.mjs':\s*'text\/javascript'/);
});
