// Восстановление экрана machine-сеанса после потери медиа (RV-02-3).
// В machine-сеансах офферит оператор (R09). Агент, перезапущенный в грейсе,
// возвращается на сервер новым процессом и получает реплей approved, но новый
// offer не приходит — страница оставалась в «утверждённом» сеансе с мёртвым
// экраном, пока агент продлевал аренду (следующее подключение — «уже в
// сеансе»). Здесь только решение: 'offer' (оффер заново), 'leave' (выйти из
// сеанса на сервере), 'wait' (проверить позже) или null (ничего). Чистый модуль
// без DOM и WebRTC — решение проверяется тестами.
//
// Страница описывает текущий pc видом { state, hasRemote, bornAt }:
//   state     — pc.connectionState
//   hasRemote — ответ агента на наш оффер уже применён
//   bornAt    — Date.now() создания pc

export const RESUME_WINDOW_MS = 20_000; // после resumed старт видео агента = «агент новый»
export const RESUME_INCIDENT_MS = 120_000; // потеря агента, к которой относится отказ pc
export const RESUME_TRIES = 2; // повторных офферов на одну потерю экрана
export const RESUME_TIMEOUT_MS = 10_000; // ответ агента на оффер должен прийти раньше (обычно ~100 мс)
export const RESUME_SLOW_MS = 45_000; // ответ есть, а экран всё ещё не поднялся

export function createMachineResume({
  now = Date.now, windowMs = RESUME_WINDOW_MS, incidentMs = RESUME_INCIDENT_MS,
  maxTries = RESUME_TRIES, slowMs = RESUME_SLOW_MS,
} = {}) {
  let hostLost = false; // сервер сообщил peer-reconnecting(host), resumed ещё не было
  let hostLostAt = 0;
  let hostBackAt = 0;
  let tries = 0;

  const dead = (pc) => !pc || pc.state === 'failed' || pc.state === 'closed';
  // наш pc создан до потери агента: к вернувшемуся новому процессу он не подойдёт
  const stale = (pc) => !pc || pc.bornAt <= hostLostAt;

  function offer() {
    if (hostLost) return null; // агент ещё не вернулся: повторим по resumed
    if (tries >= maxTries) return 'leave';
    tries += 1;
    return 'offer';
  }

  return {
    hostLost: () => hostLost,
    active: () => tries > 0, // оффер уже повторялся, экран ещё не поднимался
    reset() { hostLost = false; hostLostAt = 0; hostBackAt = 0; tries = 0; },
    onHostLost() { hostLost = true; hostLostAt = now(); return null; },
    // агент вернулся в грейсе: наш pc мёртв или его оффер пропал вместе с
    // каналом агента — оффер заново; живой pc не трогаем (короткий обрыв сети)
    onHostBack(pc) {
      const lost = hostLost;
      hostLost = false;
      hostBackAt = now();
      return lost && (dead(pc) || !pc?.hasRemote) ? offer() : null;
    },
    // агент запускает видео заново (сразу после resumed): у живого агента
    // повторный start() молчит — значит, процесс новый и наш прежний pc мёртв,
    // даже если pc ещё говорит «connected»: проверка живости ICE истекает позже
    onVideoStarted(pc) {
      if (hostLost || now() - hostBackAt >= windowMs || !stale(pc)) return null;
      return offer();
    },
    // pc сдался окончательно (ICE failed). Потеря относится к недавней потере
    // агента — оффер заново; иначе страница разрывает сеанс, как раньше
    onFailed() {
      if (hostLost || now() - hostLostAt >= incidentMs) return null;
      return offer();
    },
    // контроль срока оффера (страница вызывает каждые RESUME_TIMEOUT_MS, пока
    // экран не поднялся); ageMs — возраст pc
    onOfferTimeout(pc, ageMs) {
      if (hostLost || !pc || pc.state === 'connected') return null; // агент потерян — повторим по resumed
      if (pc.hasRemote && ageMs < slowMs) return 'wait'; // ответ есть, связь ещё собирается
      return offer();
    },
    onConnected() { tries = 0; return null; },
  };
}

// Подпись «Проверяем связь…» (machine-сеанс). Пока ICE ждёт ответов на проверки
// живости (живой замер 22.12 — 47 с), соединение числится «connected», а задержка
// уже не измеряется: страница показывала «Подключено · 0% потерь» на мёртвом
// канале. Сигнал — задержка измерялась, а потом пропала на thresholdMs подряд.
// Где задержка не измеряется никогда (браузер не отдаёт RTT), подпись не
// появляется: перехода «была — пропала» нет.
export const LINK_WATCH_MS = 10_000;

export function createLinkWatch({ now = Date.now, thresholdMs = LINK_WATCH_MS } = {}) {
  let seen = false; // задержка измерялась хотя бы раз на этом соединении
  let lostAt = 0;
  return {
    reset() { seen = false; lostAt = 0; },
    // rttMs — из summarizeStats (null, когда не измерена); connected — pc.connectionState
    unconfirmed({ connected = true, rttMs = null } = {}) {
      if (!connected) { lostAt = 0; return false; } // другим состоянием управляет страница
      if (typeof rttMs === 'number') { seen = true; lostAt = 0; return false; }
      if (!seen) return false;
      lostAt ||= now();
      return now() - lostAt >= thresholdMs;
    },
  };
}
