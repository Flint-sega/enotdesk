// AGPL-3.0 Build Hygiene (Wave 5, Group A /antirea, ADR 0047):
// Релизные артефакты не несут отладочных символов (.pdb, source maps, .d.ts),
// но при этом строго соблюдается лицензия AGPL-3.0 (§1, §3, §5, §6, §13):
// никаких JS-обфускаторов, шифрования app.asar или анти-инструментальных барьеров.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..', '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

test('AGPL Group A: helper/video release profile strips symbols and omits debug info', () => {
  const cargo = read('helper/video/Cargo.toml');
  const idx = cargo.indexOf('[profile.release]');
  assert.ok(idx !== -1, 'Cargo.toml обязан содержать [profile.release]');
  const rel = cargo.slice(idx);
  assert.match(rel, /^\s*strip\s*=\s*true\b/m, 'release-профиль обязан стрипать символы (strip = true)');
  assert.match(rel, /^\s*debug\s*=\s*false\b/m, 'release-профиль обязан отключать debug info (debug = false)');
  assert.match(rel, /^\s*opt-level\s*=\s*3\b/m);
});

test('AGPL Group A: electron-builder excludes source maps and PDB files from packages', () => {
  const yml = read('build/electron-builder.yml');
  assert.ok(yml.includes('"!**/*.map"'), 'electron-builder.yml обязан исключать .map');
  assert.ok(yml.includes('"!**/*.pdb"'), 'electron-builder.yml обязан исключать .pdb');
  assert.ok(yml.includes('"!**/*.d.ts"'), 'electron-builder.yml обязан исключать .d.ts');
  // extraResources поставляет только enotdesk-video.exe, без .pdb
  const extraIdx = yml.indexOf('extraResources:');
  const extraBlock = yml.slice(extraIdx, yml.indexOf('artifactName:', extraIdx));
  assert.match(extraBlock, /enotdesk-video\.exe/);
  assert.doesNotMatch(extraBlock, /\.pdb/i);
});

test('AGPL-3.0 compliance: no obfuscation, asar encryption, or Layer 1/2 anti-analysis shims', () => {
  const pkg = JSON.parse(read('package.json'));
  if (pkg.license !== undefined) assert.match(String(pkg.license), /^AGPL-3\.0/);
  const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  for (const banned of [
    'javascript-obfuscator',
    'webpack-obfuscator',
    'bytenode',
    'asarmor',
    'electron-asar-encrypt',
    'jscrambler',
  ]) {
    assert.ok(!(banned in allDeps), `запрещённый AGPL-3.0 пакет обнаружен: ${banned}`);
  }
  const licenseText = read('LICENSE');
  assert.match(licenseText, /GNU AFFERO GENERAL PUBLIC LICENSE/);
  assert.ok(!existsSync(path.join(root, '.antirea')), 'Layer 1/2 барьеры запрещены для AGPL-3.0');
});
