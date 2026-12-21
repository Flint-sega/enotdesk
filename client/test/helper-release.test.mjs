// R5-01 (ревью 20.12): в machine-сеансе Windows нажатые оператором клавиши и кнопки
// никто не отпускал — «down» переживал обрыв канала ввода, передачу управления и
// конец сеанса и оставался зажатым у консольного пользователя. Rust-тестов у
// хелпера нет (R5-08), сборка — только в CI, поэтому здесь текстовый контракт
// исходника; поведение проверено живьём на Win11-стенде (docs/MANUAL-QA.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..', '..');
// CRLF-чекаут на Windows: якоря с \n ищутся по нормализованному тексту
const read = (p) => readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const main = read('helper/video/src/main.rs');
const slice = (from, to) => {
  const a = main.indexOf(from);
  assert.ok(a !== -1, `«${from}» не найден`);
  const b = main.indexOf(to, a + from.length);
  assert.ok(b !== -1, `«${to}» не найден после «${from}»`);
  return main.slice(a, b);
};

test('хелпер: учёт нажатого — только принятое SendInput; отпускание — кнопки, затем клавиши', () => {
  const exec = slice('fn execute_job(', '\n// ---------------------------------------------------------------------------\n// Capture mode');
  assert.match(exec, /if bsent \{\s*held\.button\(&button, down\);/, 'кнопка учтена, только если down принят');
  assert.match(exec, /if sent \{\s*\/\/ R5-01[^\n]*\n\s*if down \{\s*held\.key_down\(vk, ext\);\s*\} else \{\s*held\.key_up\(vk, ext\);/, 'клавиша: down учитывается, up снимается');
  assert.match(exec, /InputJob::ReleaseAll \{ why \} => release_held\(shared, held, why\),/);
  const held = slice('struct HeldInput {', '\n/// Отпустить всё');
  assert.match(held, /if !self\.keys\.contains\(&\(vk, ext\)\) \{/, 'повторный down (автоповтор клавиши) не дублирует клавишу');
  assert.match(held, /"right" => "right",\s*"middle" => "middle",\s*_ => "left",/, 'имя кнопки нормализуется как в win::mouse_button');
  const rel = slice('fn release_held(', 'fn release_held_before_exit(');
  assert.match(rel, /if held\.is_empty\(\) \{\s*return;\s*\}/, 'пустой release не шлёт событий и не пишет в журнал');
  assert.match(rel, /for b in pending\.buttons\.iter\(\)\.rev\(\) \{[\s\S]*win::mouse_button\(b, false\)/);
  assert.match(rel, /for \(vk, ext\) in pending\.keys\.iter\(\)\.rev\(\) \{[\s\S]*win::key_event\(\*vk, \*ext, false\)/);
  assert.ok(rel.indexOf('for b in pending.buttons') < rel.indexOf('for (vk, ext)'), 'кнопки отпускаются раньше клавиш');
});

test('хелпер: команда release и отпускание перед выходом по концу сеанса', () => {
  assert.match(main, /"release" => enqueue\(input_tx, InputJob::ReleaseAll \{ why: "cmd" \}, shared\),/);
  // клиент ушёл, reader присоединён, пайп отключён — отпускание стоит до разбора конца
  const loop = slice('pipe.disconnect();', 'match end {');
  assert.match(loop, /if shared\.authenticated\.load\(Ordering::SeqCst\) \{\s*release_held_before_exit\(&input_tx, &release_rx\);\s*\}/,
    'отпускается до выхода процесса, и только после hello (команды принимаются лишь тогда)');
  const wait = slice('fn release_held_before_exit(', '\nfn input_thread(');
  assert.match(wait, /InputJob::ReleaseAll \{ why: "session-end" \}/);
  assert.match(wait, /recv_timeout\(RELEASE_WAIT\)/, 'главный поток ждёт input-поток с таймаутом — выход не зависает');
  const thread = slice('fn input_thread(', '\nfn execute_job(');
  assert.match(thread, /let mut held = HeldInput::default\(\);/, 'список нажатого ведёт один поток — исполнитель ввода');
  assert.match(thread, /execute_job\(shared, privacy_sleep, &mut probe_log_at, job, &mut held\);/);
  assert.match(thread, /if session_end_release \{\s*let _ = release_tx\.send\(\(\)\);/, 'ответ — только после исполнения');
});

test('агент: release уходит хелперу из контракта video; выход процесса ждёт хелпера', () => {
  const mainMjs = read('client/main.mjs');
  assert.match(mainMjs, /releaseInput: \(\) => videoHost\?\.sendCommand\(\{ cmd: 'release' \}\),/);
  const at = mainMjs.indexOf("app.on('before-quit', (e) => {");
  assert.ok(at !== -1, 'before-quit агента найден');
  const handler = mainMjs.slice(at, mainMjs.indexOf('});', at));
  assert.match(handler, /const helperGone = videoHost\?\.stop\(\) \?\? null;/);
  assert.match(handler, /if \(!helperGone\) return;\s*e\.preventDefault\(\);\s*helperGone\.then\(\(\) => app\.quit\(\)\);/,
    'синхронный выход не обрывает запись и не убивает хелпер раньше времени');
});

test('README хелпера описывает release и его пределы', () => {
  const readme = read('helper/video/README.md');
  assert.match(readme, /\{"cmd":"release"\}/);
  assert.match(readme, /forced kill of the\s+helper \(`taskkill \/F`/, 'честно сказано: принудительное убийство не оставляет времени');
});
