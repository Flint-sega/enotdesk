// WS-клиент /signal для main-процесса. Первое сообщение — auth (не query-параметры).
// Исходящие сигналы проходят validateOutgoingSignal; ошибки сервера попадают в onMessage.

import WebSocket from 'ws';
import { validateOutgoingSignal } from './protocol.mjs';

// «Тихо мёртвый» сокет (обрыв пути без FIN/RST: смена сети, NAT, сбой драйвера) не
// даёт события close минутами: heartbeat уходит в буфер ОС, клиент ничего не
// замечает, а сервер уже завершил сеанс по грейсу. Протокольный ping/pong (ws
// отвечает на ping автоматически) — прямой вопрос «ты жив?»: heartbeat() шлёт ping,
// pong снимает ожидание, alive() ложен, когда pong'а нет дольше PONG_WAIT_MS
// (два такта heartbeat хоста и агента — по 5 с).
export const PONG_WAIT_MS = 12_000;

export function createSignalClient({ url, wsFactory = (u) => new WebSocket(u), authTimeoutMs = 5000 }) {
  let ws = null;
  let closedByUs = false;
  let pingWaitingSince = 0;
  const listeners = new Set();
  const seen = []; // буфер: wait() может прийти после получения сообщения

  function emit(msg) {
    seen.push(msg);
    if (seen.length > 100) seen.splice(0, seen.length - 100); // буфер только для wait(), не копим всю сессию
    for (const cb of listeners) cb(msg);
  }

  return {
    onMessage(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    wait(pred, ms = 2000) {
      return new Promise((resolve, reject) => {
        const buffered = seen.find((m) => m && pred(m));
        if (buffered) return resolve(buffered);
        const timer = setTimeout(() => { unsubscribe(); reject(new Error('timeout: не дождались сообщения')); }, ms);
        const unsubscribe = this.onMessage((m) => {
          if (m && pred(m)) {
            clearTimeout(timer);
            unsubscribe();
            resolve(m);
          }
        });
      });
    },

    open(auth) {
      return new Promise((resolve, reject) => {
        closedByUs = false;
        ws = wsFactory(url);
        let ready = false;
        pingWaitingSince = 0;
        const timer = setTimeout(() => {
          reject(new Error('auth-timeout: сервер не подтвердил подключение'));
          try { ws.close(); } catch { /* уже закрыт */ }
        }, authTimeoutMs);
        const fail = (err) => { if (!ready) { clearTimeout(timer); reject(err); } };
        ws.on('open', () => {
          // Контракт: {type:'auth',role:'host',sessionId,token:hostToken} —
          // на проводе ключ token; openSignal() наружу принимает hostToken.
          const payload = {
            type: 'auth',
            role: auth.role,
            sessionId: auth.sessionId,
            token: auth.hostToken ?? auth.token,
          };
          if (auth.claimId) payload.claimId = auth.claimId;
          ws.send(JSON.stringify(payload));
        });
        ws.on('message', (raw) => {
          let msg = null;
          try { msg = JSON.parse(raw.toString('utf8')); } catch { /* некорректный JSON — игнорируем */ }
          if (!msg) return;
          if (msg.type === 'ready' && !ready) {
            ready = true;
            clearTimeout(timer);
            resolve(msg);
          } else if (msg.type === 'error' && !ready) {
            fail(new Error(`сигнальный сервер: ${msg.code ?? 'error'} ${msg.message ?? ''}`.trim()));
          }
          emit(msg);
        });
        ws.on('pong', () => { pingWaitingSince = 0; });
        ws.on('close', (code, reason) => {
          clearTimeout(timer);
          if (!ready) {
            // Закрытие до ready — всегда отказ открытия. Раньше ветка closedByUs
            // (stopSignal во время connect) не резолвила промис вовсе — await
            // висел вечно (ревью 28.09); теперь честный reject в обоих случаях.
            // closeCode наружу: 4003 = «сеанса нет» — грейс-ретраи бессмысленны.
            const e = new Error(closedByUs ? 'соединение закрыто локально' : `closed ${code} ${reason?.toString?.() ?? ''}`.trim());
            e.closeCode = code;
            fail(e);
            return;
          }
          emit({ type: 'socket-closed', code, reason: reason?.toString?.() ?? '' });
        });
        ws.on('error', (e) => {
          clearTimeout(timer);
          fail(new Error(`Сервер недоступен: ${e.message}`));
        });
      });
    },

    sendSignal(message) {
      const v = validateOutgoingSignal(message);
      if (!v.ok) throw new Error(`Некорректный сигнал (${v.reason}) — не отправлен`);
      if (!ws || ws.readyState !== 1) throw new Error('Сигнальное соединение закрыто');
      ws.send(JSON.stringify(message));
    },

    // file-link (v0.4.0): ссылка на файл в резервном релее — сервер релеит её
    // counterpart-стороне; allowlist полей, размер/имя ограничивает сервер.
    // Ссылка — путь релея ИЛИ абсолютный URL с этим путём: при publicUrl сервер
    // отдаёт абсолютную (file://-фикс), отправитель возвращает то, что выдал
    // сервер. Строгую границу (только publicUrl) держит сервер на приёме.
    sendFileLink({ name, size, url }) {
      if (typeof name !== 'string' || !name || name.length > 120) throw new Error('Некорректное имя файла');
      if (!Number.isInteger(size) || size < 1) throw new Error('Некорректный размер файла');
      const isRelayUrl = (u) => {
        if (typeof u !== 'string' || u.length > 500) return false;
        if (u.startsWith('/api/v1/relay/')) return true;
        try { return new URL(u).pathname.startsWith('/api/v1/relay/'); } catch { return false; }
      };
      if (!isRelayUrl(url)) throw new Error('Некорректная ссылка');
      if (!ws || ws.readyState !== 1) throw new Error('Сигнальное соединение закрыто');
      ws.send(JSON.stringify({ type: 'file-link', name, size, url }));
    },

    // idle-warning (v0.5): хост предупреждает операторов о скором завершении
    // по таймауту бездействия ввода; сервер релеит операторам. Не бросает:
    // мёртвый WS всё равно скоро даст ended.
    sendIdleWarning({ remainingSec }) {
      const sec = Number.isInteger(remainingSec) && remainingSec > 0 && remainingSec <= 3600
        ? remainingSec : 60;
      if (!ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify({ type: 'idle-warning', remainingSec: sec }));
    },

    // idle-clear: ввод возобновился — снять у операторов баннер (релей тот же).
    sendIdleClear() {
      if (!ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify({ type: 'idle-clear' }));
    },

    // machine-video (v0.6, ADR 0027): статус видео-хелпера операторам.
    sendMachineVideo(status = {}) {
      const state = typeof status.state === 'string' ? status.state : 'error';
      if (!ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify({
        type: 'machine-video',
        state,
        ...(typeof status.reason === 'string' && status.reason ? { reason: status.reason.slice(0, 60) } : {}),
        ...(status.helper && typeof status.helper === 'object' ? {
          helper: {
            state: String(status.helper.state ?? '').slice(0, 30),
            // privacy-честность (v0.6): реальное состояние дисплея машины —
            // оператор корректирует кнопку «Погасить экран» по факту
            ...(typeof status.helper.displayOff === 'boolean' ? { displayOff: status.helper.displayOff } : {}),
            ...(typeof status.helper.inputBlocked === 'boolean' ? { inputBlocked: status.helper.inputBlocked } : {}),
            ...(Number.isInteger(status.helper.monitors) && status.helper.monitors >= 1 && status.helper.monitors <= 16
              ? { monitors: status.helper.monitors } : {}),
            ...(Number.isInteger(status.helper.monitor) && status.helper.monitor >= 0 && status.helper.monitor < 16
              ? { monitor: status.helper.monitor } : {}),
          },
        } : {}),
      }));
    },

    // extra — allowlist-расширение heartbeat: termActive (R09) и защищённый
    // рабочий стол машины (P2-8: secureDesktop boolean, secureInputs — счётчик
    // ввода на нём за сеанс); прочие поля не уходят; без аргумента — как раньше.
    heartbeat(extra) {
      if (!ws || ws.readyState !== 1) return;
      const payload = { type: 'heartbeat' };
      if (extra && typeof extra === 'object') {
        if (typeof extra.termActive === 'boolean') payload.termActive = extra.termActive;
        if (typeof extra.secureDesktop === 'boolean') payload.secureDesktop = extra.secureDesktop;
        if (Number.isSafeInteger(extra.secureInputs) && extra.secureInputs >= 0) payload.secureInputs = extra.secureInputs;
      }
      ws.send(JSON.stringify(payload));
      // ws без ping() (тестовые подделки): только heartbeat, alive() всегда истина
      if (typeof ws.ping !== 'function') return;
      ws.ping();
      if (!pingWaitingSince) pingWaitingSince = Date.now();
    },

    // Живо ли соединение: пока не было ни одного неотвеченного ping — да.
    // Вызывающий проверяет ДО следующего heartbeat() и сам разрывает мёртвое.
    alive(maxPingAgeMs = PONG_WAIT_MS) {
      return !pingWaitingSince || Date.now() - pingWaitingSince <= maxPingAgeMs;
    },

    // Соединение умерло молча: разрываем сразу — close-событие пойдёт обычным путём
    // («socket-closed» → грейс-переподключение, ворота ввода закрываются).
    terminate() {
      try { ws?.terminate(); } catch { try { ws?.close(); } catch { /* уже мёртв */ } }
    },

    close() {
      closedByUs = true;
      pingWaitingSince = 0;
      try { ws?.close(1000, 'client-stop'); } catch { /* уже закрыт */ }
      ws = null;
      listeners.clear();
    },
  };
}
