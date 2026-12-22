import test from 'node:test';
import assert from 'node:assert/strict';

// RV-02-3: восстановление экрана machine-сеанса после перезапуска агента.
// Находка 22.12 (Win11, живьём): агент, убитый в сеансе, возвращается службой
// за секунду и получает реплей approved, но офферит оператор — нового оффера
// нет, экран мёртвый, а сеанс остаётся «утверждённым» без срока (агент
// продлевает аренду; следующее подключение — «уже в сеансе»). Здесь — решение
// страницы: когда офферить заново, когда выйти из сеанса, когда не трогать.

import {
  createMachineResume, createLinkWatch, LINK_WATCH_MS, RESUME_WINDOW_MS, RESUME_INCIDENT_MS, RESUME_SLOW_MS,
} from '../../web/machine-resume.mjs';

// часы теста: время двигаем сами
function fixture() {
  let t = 1_000_000;
  const r = createMachineResume({ now: () => t });
  const at = (ms) => { t += ms; return t; };
  return { r, at };
}
// экран поднялся до потери агента; после гибели процесса агента pc ещё говорит
// «connected» — проверка живости ICE истекает через десятки секунд
const PC = { state: 'connected', hasRemote: true, bornAt: 999_000 };

test('machine-resume: перезапуск агента — resumed при ещё «живом» pc молчит, старт видео — оффер', () => {
  const { r, at } = fixture();
  r.onHostLost(); // peer-reconnecting: процесс агента погиб
  at(2000); // служба подняла агента, он вернулся в грейсе
  assert.equal(r.onHostBack(PC), null, 'pc выглядит живым — по одному resumed не трогаем');
  at(300);
  assert.equal(r.onVideoStarted(PC), 'offer', 'агент запускает видео заново: его процесс новый, оффер заново');
  assert.equal(r.active(), true);
});

test('machine-resume: к возвращению агента pc уже failed или его нет — оффер сразу', () => {
  const failed = fixture();
  failed.r.onHostLost();
  failed.at(2000);
  assert.equal(failed.r.onHostBack({ ...PC, state: 'failed' }), 'offer');
  assert.equal(failed.r.onFailed(), 'offer', 'вышел из hold раньше — второй оффер');
  const gone = fixture();
  gone.r.onHostLost();
  assert.equal(gone.r.onHostBack(null), 'offer', 'pc нет вовсе');
});

test('machine-resume: оффер страницы пропал вместе с каналом агента — по resumed оффер заново', () => {
  const { r, at } = fixture();
  r.onHostLost();
  // страница переподключилась, пока агент был потерян: pc новый, ответа нет
  const fresh = { state: 'new', hasRemote: false, bornAt: 1_001_000 };
  at(2000);
  assert.equal(r.onHostBack(fresh), 'offer');
});

test('machine-resume: короткий обрыв сети у живого агента — ничего не делает', () => {
  const { r, at } = fixture();
  r.onHostLost();
  at(3000);
  assert.equal(r.onHostBack(PC), null);
  // у живого агента повторный start() молчит — старт видео не приходит; пришёл бы
  // позже окна — тоже не повод
  at(RESUME_WINDOW_MS);
  assert.equal(r.onVideoStarted(PC), null, 'поздний статус видео не относится к возвращению агента');
  assert.equal(r.active(), false);
});

test('machine-resume: старт видео не офферит pc, созданный уже после возвращения агента', () => {
  const { r, at } = fixture();
  r.onHostLost();
  at(2000);
  assert.equal(r.onHostBack(PC), null);
  at(100);
  // этот pc строился уже с новым процессом агента: его оффер дошёл
  const newer = { state: 'new', hasRemote: false, bornAt: 1_002_050 };
  at(300);
  assert.equal(r.onVideoStarted(newer), null, 'повторный оффер порвал бы идущее соединение');
});

test('machine-resume: старт видео, пока агент потерян, и без потери агента — не оффер', () => {
  const lost = fixture();
  lost.r.onHostLost();
  assert.equal(lost.r.hostLost(), true);
  assert.equal(lost.r.onVideoStarted(PC), null, 'агент ещё не вернулся — нечем ответить');
  const calm = fixture();
  assert.equal(calm.r.onVideoStarted(PC), null, 'первый старт видео в сеансе — штатный');
  assert.equal(calm.r.onFailed(), null, 'отказ pc без потери агента страница разрывает, как раньше');
});

test('machine-resume: ICE failed после недавней потери агента — оффер; при потерянном агенте и вне аварии — ничего', () => {
  const recent = fixture();
  recent.r.onHostLost();
  recent.at(2000);
  recent.r.onHostBack(PC);
  recent.at(30_000); // consent ICE истёк уже после возвращения агента
  assert.equal(recent.r.onFailed(), 'offer');

  const away = fixture();
  away.r.onHostLost();
  assert.equal(away.r.onFailed(), null, 'агент потерян — страницу держит rtc-hold до resumed');

  const old = fixture();
  old.r.onHostLost();
  old.at(RESUME_INCIDENT_MS);
  assert.equal(old.r.onFailed(), null, 'давняя потеря — не эта авария');
});

test('machine-resume: повторные офферы небезграничны — два, затем честный выход из сеанса', () => {
  const { r } = fixture();
  r.onHostLost();
  r.onHostBack({ ...PC, state: 'failed' });
  assert.equal(r.onOfferTimeout({ state: 'new', hasRemote: false, bornAt: 1 }, 15_000), 'offer', 'первый повтор');
  assert.equal(r.onOfferTimeout({ state: 'new', hasRemote: false, bornAt: 1 }, 15_000), 'leave', 'исчерпаны — сеанс закрываем');
  assert.equal(r.onFailed(), 'leave');
});

test('machine-resume: экран поднялся — счётчик офферов сбрасывается', () => {
  const { r } = fixture();
  r.onHostLost();
  r.onHostBack({ ...PC, state: 'failed' });
  r.onOfferTimeout({ state: 'new', hasRemote: false, bornAt: 1 }, 15_000);
  assert.equal(r.onOfferTimeout({ state: 'new', hasRemote: false, bornAt: 1 }, 15_000), 'leave');
  r.onConnected();
  assert.equal(r.active(), false);
  assert.equal(r.onOfferTimeout({ state: 'new', hasRemote: false, bornAt: 1 }, 15_000), 'offer');
});

test('machine-resume: контроль срока — без ответа оффер, с ответом на медленной сети ждём, потерянного агента ждём в resumed', () => {
  const { r } = fixture();
  assert.equal(r.onOfferTimeout(null, 0), null, 'pc нет');
  assert.equal(r.onOfferTimeout(PC, 0), null, 'экран поднялся');
  assert.equal(r.onOfferTimeout({ state: 'new', hasRemote: false, bornAt: 1 }, 15_000), 'offer', 'ответа нет');
  assert.equal(r.onOfferTimeout({ state: 'connecting', hasRemote: true, bornAt: 1 }, 15_000), 'wait', 'ответ есть, связь ещё собирается');
  assert.equal(r.onOfferTimeout({ state: 'connecting', hasRemote: true, bornAt: 1 }, RESUME_SLOW_MS), 'offer', 'слишком долго');
  // то же по времени, но агент потерян: оффер не считать, ждать его возвращения
  const { r: lost } = fixture();
  lost.onHostLost();
  const unanswered = { state: 'new', hasRemote: false, bornAt: 999_000 };
  assert.equal(lost.onOfferTimeout(unanswered, 15_000), null);
  assert.equal(lost.active(), false, 'оффер за потерянного агента не потрачен');
  assert.equal(lost.onHostBack(unanswered), 'offer', 'вернулся — оффер заново');
});

test('machine-resume: reset возвращает в исходное состояние', () => {
  const { r } = fixture();
  r.onHostLost();
  r.onHostBack({ ...PC, state: 'failed' }); // оффер №1
  r.onOfferTimeout({ state: 'new', hasRemote: false, bornAt: 1 }, 15_000); // №2
  assert.equal(r.onOfferTimeout({ state: 'new', hasRemote: false, bornAt: 1 }, 15_000), 'leave');
  r.reset();
  assert.equal(r.hostLost(), false);
  assert.equal(r.active(), false);
  assert.equal(r.onFailed(), null, 'авария забыта');
  assert.equal(r.onOfferTimeout({ state: 'new', hasRemote: false, bornAt: 1 }, 15_000), 'offer');
});

// ---- «Проверяем связь…»: живой замер 22.12 (Win11) — при закрытом исходящем UDP в госте
// страница 47 с показывала «Подключено · 0% потерь» на мёртвом канале: ICE ждёт ответов
// на проверки живости, соединение числится «connected», а задержка не измеряется с 3-й
// секунды. Решение владельца: подпись после 10 с, только machine-сеанс, сеанс не рвать.

function watch() {
  let t = 1_000_000;
  const w = createLinkWatch({ now: () => t });
  return { w, at: (ms) => { t += ms; } };
}

test('machine-resume: «Проверяем связь…» — задержка пропала на 10 с; вернулась — подпись уходит', () => {
  const { w, at } = watch();
  assert.equal(LINK_WATCH_MS, 10_000);
  assert.equal(w.unconfirmed({ rttMs: 3 }), false);
  assert.equal(w.unconfirmed({ rttMs: null }), false, 'первый тик без задержки');
  at(8000);
  assert.equal(w.unconfirmed({ rttMs: null }), false, '8 с — краткий обрыв (перезапуск агента 1–2 с) в порог не попадает');
  at(2000);
  assert.equal(w.unconfirmed({ rttMs: null }), true, '10 с без замера — связь не подтверждена');
  assert.equal(w.unconfirmed({ rttMs: 4 }), false, 'задержка вернулась');
  at(9000);
  assert.equal(w.unconfirmed({ rttMs: null }), false, 'отсчёт начат заново');
  at(10_000);
  assert.equal(w.unconfirmed({ rttMs: null }), true, 'снова 10 с без замера');
});

test('machine-resume: «Проверяем связь…» не там, где задержка не измерывается никогда, и не в других состояниях pc', () => {
  const { w, at } = watch();
  at(120_000);
  assert.equal(w.unconfirmed({ rttMs: null }), false, 'задержки не было ни разу — браузер не отдаёт RTT');
  assert.equal(w.unconfirmed({}), false, 'статистики нет вовсе');
  w.unconfirmed({ rttMs: 2 });
  assert.equal(w.unconfirmed({ connected: false, rttMs: null }), false, 'disconnected/failed — статусом управляет страница');
  w.reset();
  at(60_000);
  assert.equal(w.unconfirmed({ rttMs: null }), false, 'reset: новое соединение, задержки на нём ещё не было');
});
