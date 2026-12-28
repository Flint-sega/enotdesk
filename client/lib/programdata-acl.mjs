// Права на %ProgramData%\EnotDesk (ревью безопасности 22.10, P2-5).
// Туда пишут от SYSTEM служба (svc-diag) и хелпер видео (журнал, ADR 0036),
// а ProgramData позволяет любому пользователю заранее создать подпапку и
// стать её владельцем. Подменив папку junction'ом или журнал ссылкой, он
// направил бы запись SYSTEM в чужой файл; заодно журнал читался всеми.
//
// Служба на старте (от SYSTEM, до первой записи):
//   1) папка-ссылка → отодвигается в сторону, создаётся настоящая;
//   2) владелец папки и содержимого — SYSTEM, явные записи ACL сбрасываются, наследование
//      выключено: SYSTEM и Администраторы — полный доступ, Пользователи —
//      только сама папка (RX, без наследования: содержимое им не видно);
//   3) ссылки внутри (symlink/junction, файлы с жёсткими ссылками) удаляются;
//   4) helper\ — Пользователи RX: копию хелпера запускает токен пользователя
//      (путь вне Program Files, session-spawn.mjs).
// Сбой — честный отчёт и `ok:false`, никогда не throw: служба обязана
// стартовать. Хелпер всё равно перепроверяет путь перед записью (win.rs
// open_journal), svc-diag — здесь же (isPlainFile).

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// SID'ы, а не имена: на русской Windows «СИСТЕМА» и «Администраторы»
const SID_SYSTEM = '*S-1-5-18';
const SID_ADMINS = '*S-1-5-32-544';
const SID_USERS = '*S-1-5-32-545';

export function icaclsPath(env = process.env) {
  return path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
}

// Аргументы icacls по шагам — отдельно, чтобы тест сверял их без Windows.
// 0C-6: /L на всех вызовах icacls гарантирует, что icacls работает над самим
// объектом и никогда не следует по symlink/junction на чужие файлы системы.
export function aclPlan(dir) {
  const helper = path.win32.join(dir, 'helper');
  return [
    [dir, '/setowner', SID_SYSTEM, '/L', '/Q'],
    [dir, '/reset', '/L', '/Q'],
    [dir, '/inheritance:r', '/grant:r',
      `${SID_SYSTEM}:(OI)(CI)F`, `${SID_ADMINS}:(OI)(CI)F`, `${SID_USERS}:(RX)`, '/L', '/Q'],
    // дети наследуют новый ACL (старые файлы читались всеми) и принадлежат
    // SYSTEM: журнал, созданный хелпером от токена пользователя, оставался
    // его собственностью — владелец вернул бы себе доступ (ВМ лабы, 22.10)
    [path.win32.join(dir, '*'), '/reset', '/T', '/C', '/L', '/Q'],
    [path.win32.join(dir, '*'), '/setowner', SID_SYSTEM, '/T', '/C', '/L', '/Q'],
    [helper, '/grant', `${SID_USERS}:(OI)(CI)RX`, '/L', '/Q'],
  ];
}

const isLink = (st) => st.isSymbolicLink(); // junction на Windows — тоже symlink для lstat

// Обычный файл с одной ссылкой (или его ещё нет) — можно писать от SYSTEM
export function isPlainFile(p, fsApi = fs) {
  try {
    const st = fsApi.lstatSync(p);
    return st.isFile() && !isLink(st) && st.nlink === 1;
  } catch (e) {
    return e?.code === 'ENOENT';
  }
}

const MAX_DROP_LINKS_DEPTH = 64;

// Рекурсивно удаляет все symlink/junction и файлы с nlink>1 внутри `dir`
// на произвольной глубине (0C-6 + P1-8), не следуя по ссылкам; при превышении
// глубины > MAX_DROP_LINKS_DEPTH падает fail-closed.
function dropLinks(dir, fsApi, removed, depth = 0) {
  if (depth > MAX_DROP_LINKS_DEPTH) throw new Error('dir-depth-exceeded');
  for (const ent of fsApi.readdirSync(dir, { withFileTypes: true })) {
    const p = path.win32.join(dir, ent.name);
    let st;
    try { st = fsApi.lstatSync(p); } catch { continue; }
    if (isLink(st)) {
      // rmdir снимает сам junction, не трогая цель; unlink — symlink на файл
      try { fsApi.rmdirSync(p); } catch { fsApi.unlinkSync(p); }
      removed.push(ent.name);
    } else if (st.isFile() && st.nlink > 1) {
      fsApi.unlinkSync(p); // удаляется только наше имя, чужой файл цел
      removed.push(ent.name);
    } else if (st.isDirectory()) {
      dropLinks(p, fsApi, removed, depth + 1);
    }
  }
}

export function secureProgramDataDir({
  programData,
  platform = process.platform,
  fsApi = fs,
  run = (args) => execFileSync(icaclsPath(), args, { windowsHide: true, stdio: 'ignore', timeout: 30_000 }),
  now = () => Date.now(),
} = {}) {
  if (platform !== 'win32') return { ok: true, skipped: true };
  const base = programData ?? (process.env.PROGRAMDATA || 'C:\\ProgramData');
  const dir = path.win32.join(base, 'EnotDesk');
  const helperDir = path.win32.join(dir, 'helper');
  const report = { ok: false, dir, moved: null, removed: [], step: '' };
  try {
    report.step = 'lstat';
    let st = null;
    try { st = fsApi.lstatSync(dir); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    if (st && (isLink(st) || !st.isDirectory())) {
      report.step = 'move';
      report.moved = `${dir}.untrusted-${now()}`;
      fsApi.renameSync(dir, report.moved);
      st = null;
    }
    // P1-8: создаём только корень `dir`, закрываем его владением/ACL и ПЕРЕПРОВЕРЯЕМ
    // lstat(dir) ПОСЛЕ закрытия ACL — до того как трогать дочерние каталоги или ссылки.
    report.step = 'mkdir';
    fsApi.mkdirSync(dir, { recursive: true });
    const plan = aclPlan(dir);
    for (const args of plan.slice(0, 3)) { report.step = args[1]; run(args); }
    report.step = 'reverify';
    const stAfter = fsApi.lstatSync(dir);
    if (isLink(stAfter) || !stAfter.isDirectory()) {
      throw new Error('dir-is-link-after-lock');
    }
    // Сначала блокируем/переподчиняем существующие поддеревья (/T /C /L), затем чистим ссылки
    for (const args of plan.slice(3, 5)) {
      report.step = args[1];
      try { run(args); } catch (e) { if (!args[0].endsWith('*')) throw e; }
    }
    report.step = 'links';
    dropLinks(dir, fsApi, report.removed);
    report.step = 'mkdir-helper';
    fsApi.mkdirSync(helperDir, { recursive: true });
    const stHelper = fsApi.lstatSync(helperDir);
    if (isLink(stHelper) || !stHelper.isDirectory()) {
      throw new Error('helper-is-link');
    }
    for (const args of plan.slice(5)) {
      report.step = args[1];
      run(args);
    }
    report.step = 'done';
    report.ok = true;
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 200);
  }
  return report;
}

