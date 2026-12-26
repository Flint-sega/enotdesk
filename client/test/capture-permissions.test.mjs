import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  macSettingsUrl,
  displayBounds,
  resolvePrimaryScreen,
  resolveDisplayMediaRequest,
} from '../lib/capture-policy.mjs';

const dir = import.meta.dirname;

test('macSettingsUrl: returns allowlisted URLs for screen and accessibility and null for invalid kinds', () => {
  assert.equal(
    macSettingsUrl('screen'),
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  );
  assert.equal(
    macSettingsUrl('accessibility'),
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  );
  for (const invalid of ['camera', 'microphone', '', null, undefined, 123, 'toString', '__proto__']) {
    assert.equal(macSettingsUrl(invalid), null, String(invalid));
  }
});

test('resolvePrimaryScreen: empty displays returns no-displays', async () => {
  const res = await resolvePrimaryScreen({
    platform: 'darwin',
    displays: [],
    getSources: async () => [],
  });
  assert.deepEqual(res, { ok: false, code: 'no-displays', platform: 'darwin' });

  const resNull = await resolvePrimaryScreen({
    platform: 'win32',
    displays: null,
    getSources: async () => [],
  });
  assert.deepEqual(resNull, { ok: false, code: 'no-displays', platform: 'win32' });
});

test('resolvePrimaryScreen: darwin empty or throwing getSources returns screen-permission-denied with canUseSystemPicker', async () => {
  const displays = [{ id: 1, scaleFactor: 2, size: { width: 1440, height: 900 }, bounds: { x: 0, y: 0 } }];

  const emptyRes = await resolvePrimaryScreen({
    platform: 'darwin',
    displays,
    primaryDisplay: displays[0],
    getSources: async () => [],
    getScreenAccessStatus: () => 'denied',
  });
  assert.deepEqual(emptyRes, {
    ok: false,
    code: 'screen-permission-denied',
    platform: 'darwin',
    screenCapture: 'denied',
    canUseSystemPicker: true,
  });
  assert.equal(JSON.stringify(emptyRes).includes('Экраны для захвата'), false);

  const throwRes = await resolvePrimaryScreen({
    platform: 'darwin',
    displays,
    primaryDisplay: displays[0],
    getSources: async () => { throw new Error('TCC blocked'); },
    getScreenAccessStatus: () => 'not-determined',
  });
  assert.deepEqual(throwRes, {
    ok: false,
    code: 'screen-permission-denied',
    platform: 'darwin',
    screenCapture: 'not-determined',
    canUseSystemPicker: true,
    detail: 'TCC blocked',
  });
});

test('resolvePrimaryScreen: darwin useSystemPicker: true returns system-picker with logical bounds (no scaleFactor multiplication)', async () => {
  const displays = [{ id: 42, scaleFactor: 2, size: { width: 1512, height: 982 }, bounds: { x: 10, y: 20 } }];
  let getSourcesCalls = 0;

  const res = await resolvePrimaryScreen({
    platform: 'darwin',
    displays,
    primaryDisplay: displays[0],
    useSystemPicker: true,
    getSources: async () => { getSourcesCalls += 1; return []; },
  });

  assert.equal(getSourcesCalls, 0);
  assert.deepEqual(res, {
    ok: true,
    id: 'system-picker',
    displayId: '42',
    name: 'System Picker',
    bounds: { width: 1512, height: 982, originX: 10, originY: 20 },
    source: null,
    useSystemPicker: true,
  });
  assert.deepEqual(displayBounds(displays[0], 'darwin'), { width: 1512, height: 982, originX: 10, originY: 20 });
});

test('resolvePrimaryScreen: win32 retries once on empty getSources and applies scaleFactor for physical pixel bounds', async () => {
  const displays = [{ id: 100, scaleFactor: 1.5, size: { width: 1920, height: 1080 }, bounds: { x: 100, y: 50 } }];
  const fakeSource = { id: 'screen:100:0', display_id: '100', name: 'Entire screen' };
  let calls = 0;
  let waited = [];

  const res = await resolvePrimaryScreen({
    platform: 'win32',
    displays,
    primaryDisplay: displays[0],
    wait: async (ms) => { waited.push(ms); },
    retryDelayMs: 350,
    getSources: async () => {
      calls += 1;
      return calls === 1 ? [] : [fakeSource];
    },
  });

  assert.equal(calls, 2);
  assert.deepEqual(waited, [350]);
  assert.deepEqual(res, {
    ok: true,
    id: 'screen:100:0',
    displayId: '100',
    name: 'Entire screen',
    bounds: { width: 2880, height: 1620, originX: 150, originY: 75 },
    source: fakeSource,
    useSystemPicker: false,
  });
});

test('resolvePrimaryScreen: win32 empty twice returns no-capture-sources', async () => {
  const displays = [{ id: 100, scaleFactor: 1, size: { width: 1920, height: 1080 }, bounds: { x: 0, y: 0 } }];
  let calls = 0;

  const res = await resolvePrimaryScreen({
    platform: 'win32',
    displays,
    primaryDisplay: displays[0],
    wait: async () => {},
    retryDelayMs: 0,
    getSources: async () => {
      calls += 1;
      return [];
    },
  });

  assert.equal(calls, 2);
  assert.deepEqual(res, { ok: false, code: 'no-capture-sources', platform: 'win32' });
});

test('resolveDisplayMediaRequest: handles null selectedSource, reuses selectedSource.source without getSources, and never rejects', async () => {
  assert.deepEqual(await resolveDisplayMediaRequest({ selectedSource: null, getSources: async () => [] }), {});

  const cachedSource = { id: 'screen:1:0', name: 'Display 1' };
  let getSourcesCalls = 0;
  const reused = await resolveDisplayMediaRequest({
    selectedSource: { id: 'screen:1:0', displayId: '1', source: cachedSource },
    getSources: async () => {
      getSourcesCalls += 1;
      return [];
    },
  });
  assert.equal(getSourcesCalls, 0);
  assert.deepEqual(reused, { video: cachedSource });

  const rejectedRes = await resolveDisplayMediaRequest({
    selectedSource: { id: 'system-picker', displayId: '1', source: null },
    getSources: async () => { throw new Error('boom'); },
  });
  assert.deepEqual(rejectedRes, {});
});

test('client/main.mjs: no hardcoded Russian capture error and setDisplayMediaRequestHandler always chains .catch()', () => {
  const main = readFileSync(path.join(dir, '..', 'main.mjs'), 'utf8');
  assert.doesNotMatch(main, /Экраны для захвата не найдены/);

  const handlerIdx = main.indexOf('function configureDisplayMediaHandler');
  assert.ok(handlerIdx !== -1, 'configureDisplayMediaHandler present in client/main.mjs');
  const handlerBlock = main.slice(handlerIdx, main.indexOf('\nasync function selectSource', handlerIdx));
  assert.match(handlerBlock, /setDisplayMediaRequestHandler\(/);
  assert.match(handlerBlock, /resolveDisplayMediaRequest\(/);
  assert.match(handlerBlock, /\.catch\(/);
  assert.match(handlerBlock, /callback\(\{\}\)/);
});
