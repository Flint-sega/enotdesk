import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createKeepAwake } from '../lib/keep-awake.mjs';

function fakeKoffi() {
  const calls = [];
  const lib = {
    func(signature) {
      // SendMessageTimeoutW: возвращаем «есть такая-то функция», данные копим
      if (signature.includes('SendMessageTimeoutW')) {
        return () => { calls.push('wake'); return 1; };
      }
      return (flags) => {
        calls.push(`es:${(flags >>> 0).toString(16)}`);
        return flags;
      };
    },
  };
  return { koffi: { load: () => lib }, calls };
}

test('keep-awake: acquire будит дисплей (SC_MONITORPOWER -1) и держит ES-флаги', () => {
  const { koffi, calls } = fakeKoffi();
  const ka = createKeepAwake({ koffi, platform: 'win32' });
  ka.acquire();
  assert.equal(calls.filter(c => c === 'wake').length, 1); // будящий тычок первым
  assert.equal(calls.filter(c => c.startsWith('es:')).length, 1);
  assert.equal(calls.find(c => c.startsWith('es:')), 'es:80000003');
  ka.acquire(); // повторный acquire не дублирует ни wake, ни ES
  assert.equal(calls.length, 2);
  ka.release();
  ka.release();
  assert.equal(calls.length, 3); // только финальный es:80000000
});

test('keep-awake: не-win32 и отсутствие koffi — честный no-op без throw', () => {
  const mac = createKeepAwake({ koffi: null, platform: 'darwin' });
  mac.acquire();
  assert.equal(mac.isOn(), true); // флаг живёт, вызовов наружу не было
  mac.release();
  assert.equal(mac.isOn(), false);
  const noKoffi = createKeepAwake({ koffi: null, platform: 'win32' });
  noKoffi.acquire();
  noKoffi.release();
});

test('keep-awake: падение koffi.load — no-op, не роняет вызывающего', () => {
  const ka = createKeepAwake({
    koffi: { load: () => { throw new Error('no kernel32'); } },
    platform: 'win32',
  });
  ka.acquire();
  assert.equal(ka.isOn(), true);
  ka.release();
  assert.equal(ka.isOn(), false);
});

// Ревью 20.12 (R3-01): запрет сна ставился при создании сеанса, а снимался только
// когда сеанс завершал сам клиент; завершение оператором или сервером оставляло
// Windows бодрствовать, пока окно открыто.
test('keep-awake снимается с каждым концом сеанса в main, но не при перезапуске сигналинга того же сеанса', () => {
  const main = readFileSync(path.join(import.meta.dirname, '..', 'main.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const finish = main.slice(main.indexOf('function finishSignal() {'), main.indexOf('\n}\n', main.indexOf('function finishSignal() {')));
  assert.match(finish, /keepAwake\.release\(\);\s*stopSignal\(\);/, 'конец сеанса = снять запрет сна + погасить сигналинг');
  // сам stopSignal() запрет сна не трогает: им же стартSignal перезапускает сигналинг внутри сеанса
  const stop = main.slice(main.indexOf('function stopSignal() {'), main.indexOf('\n}\n', main.indexOf('function stopSignal() {')));
  assert.doesNotMatch(stop, /keepAwake/, 'stopSignal() чистый');
  assert.match(main, /if \(signal && signalRole && signalRole !== role\) \{[\s\S]*?\}\n {2}stopSignal\(\);\n {2}signalRole = role;/, 'перезапуск внутри сеанса — без снятия запрета сна');

  // все пути конца сеанса идут через finishSignal()
  const code = main.replace(/\/\/[^\n]*/g, ''); // комментарии не считаем
  for (const anchor of [
    "reason: 'signal-lost' });\n    finishSignal();\n    api.clearSessionTokens();", // грейса нет / грейс истёк
    "reason: 'signal-lost' });\n        finishSignal();\n        api.clearSessionTokens();", // сервер: сеанса нет
    "reason: msg.type === 'ended' ? msg.reason : 'signal-lost' });\n      finishSignal();", // решение сервера, обрыв до согласия
    "ipcMain.handle('enot:closeSignal', (e) => { guard(e); finishSignal();", // рендерер завершил сеанс
    "reason: 'idle' }).catch(() => {});\n      }\n      finishSignal();", // таймаут бездействия
  ]) {
    assert.ok(code.includes(anchor), `путь конца сеанса не через finishSignal(): ${anchor.slice(0, 60)}`);
  }
  // девять вызовов: смена сервера в startJoin и enot:setServerUrl, грейса нет, грейс истёк, «сеанса нет»,
  // решение сервера/обрыв до согласия, неудачное открытие сигналинга, closeSignal от рендерера, таймаут бездействия
  assert.equal((code.match(/finishSignal\(\);/g) ?? []).length, 9, 'все девять путей конца сеанса — через finishSignal()');
});

