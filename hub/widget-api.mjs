// Гостевые HTTP-маршруты виджета Hub (CS-6, ADR 0047).
// Вынесено из hub/app.mjs без изменения CORS, лимитов, согласия и формата ответов.

import { err, ok, readJson } from '../server/net-utils.mjs';
import { sanitizeText, sanitizeEmail } from './threads.mjs';

export function createWidgetApiHandler({
  settings, threads, limits, ip, widgetCors, widgetPresence,
  visitorIdOf, newVisitorId, ensureGuestContact, guestAppend,
  guestHistory, broadcastConsole, bodyMax,
}) {
  return async function handleWidgetApi(req, res, url) {
    if (!widgetCors(req, res)) return err(res, 403, 'cors_denied', 'Origin не разрешён для виджета');
    const p = url.pathname;
    const method = req.method;
    if (!limits.widgetApi.take(`ip:${ip(req)}`)) {
      return err(res, 429, 'rate_limited', 'Слишком много запросов, попробуйте позже');
    }

    if (p === '/api/hub/widget/settings' && method === 'GET') {
      const s = settings.getWidget();
      return ok(res, 200, { settings: { consentRequired: s.consentRequired, policyUrl: s.policyUrl } });
    }

    if (p === '/api/hub/widget/presence' && method === 'GET') {
      return ok(res, 200, { presence: widgetPresence() });
    }

    let body = null;
    if (method === 'POST') {
      body = await readJson(req, res, bodyMax);
      if (!body || typeof body !== 'object') return err(res, body === null ? 413 : 400, 'bad_request', 'Некорректный запрос');
    }

    if (p === '/api/hub/widget/create' && method === 'POST') {
      const visitorId = visitorIdOf(body);
      if (!visitorId) return err(res, 400, 'bad_request', 'Некорректный visitorId');
      const name = body.name === undefined || body.name === '' ? '' : sanitizeText(body.name, 120);
      const email = body.email === undefined || body.email === '' ? '' : sanitizeEmail(body.email);
      if (body.name !== undefined && body.name !== '' && !name) return err(res, 400, 'bad_request', 'Некорректное имя');
      if (body.email !== undefined && body.email !== '' && !email) return err(res, 400, 'bad_request', 'Некорректный email');
      ensureGuestContact({ visitorId, name, email, consented: body.consent === true });
      return ok(res, 201, { ok: true, visitorId });
    }

    if (p === '/api/hub/widget/append' && method === 'POST') {
      const visitorId = visitorIdOf(body);
      if (!visitorId) return err(res, 400, 'bad_request', 'Некорректный visitorId');
      const r = guestAppend({
        visitorId,
        profile: { name: body.name, email: body.email },
        consented: body.consent === true,
        text: body.text,
      });
      if (r.error === 'consent_required') return err(res, 403, 'consent_required', 'Нужно согласие на обработку данных');
      if (r.error) return err(res, 400, 'bad_request', 'Некорректное сообщение');
      return ok(res, 201, { thread: r.thread, message: r.message });
    }

    if (p === '/api/hub/widget/list' && method === 'GET') {
      const visitorId = visitorIdOf({ visitorId: url.searchParams.get('visitorId') ?? '' });
      if (!visitorId) return err(res, 400, 'bad_request', 'Некорректный visitorId');
      const contact = threads.getContactByVisitor(visitorId);
      // 0E-8: виджету доступны только его чат-треды, никогда email/manual.
      const items = contact ? threads.listContactThreads(contact.id, 20, { channel: 'chat' }) : [];
      let thread = null;
      let messages = [];
      const wantId = (url.searchParams.get('threadId') ?? '').slice(0, 64);
      const detail = wantId && items.find((th) => th.id === wantId);
      if (detail) {
        thread = detail;
        messages = guestHistory(detail.id);
      }
      return ok(res, 200, { threads: items, thread, messages });
    }

    if (p === '/api/hub/widget/rating' && method === 'POST') {
      const visitorId = visitorIdOf(body);
      const threadId = typeof body.threadId === 'string' ? body.threadId.slice(0, 64) : '';
      const rating = body.rating;
      if (!visitorId || !threadId) return err(res, 400, 'bad_request', 'Некорректный запрос');
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return err(res, 400, 'bad_request', 'Оценка — целое 1..5');
      const found = threads.getThreadMeta(threadId);
      if (!found) return err(res, 404, 'not_found', 'Обращение не найдено');
      if (found.channel !== 'chat' || found.contact?.visitorId !== visitorId) return err(res, 403, 'forbidden', 'Обращение не ваше');
      if (found.status !== 'resolved') return err(res, 409, 'not_resolved', 'Оценить можно завершённый чат');
      const updated = threads.setRating(threadId, rating);
      if (!updated) return err(res, 404, 'not_found', 'Обращение не найдено');
      return ok(res, 200, { thread: updated });
    }

    if (p === '/api/hub/widget/offline' && method === 'POST') {
      // 0E-3: offline-форма уважает consentRequired, как и чат.
      if (settings.getWidget().consentRequired && body.consent !== true) {
        return err(res, 400, 'consent_required', 'Нужно согласие на обработку данных');
      }
      const email = sanitizeEmail(body.email);
      const subject = sanitizeText(body.subject, 200);
      const text = sanitizeText(body.text, 8000);
      if (!email) return err(res, 400, 'bad_request', 'Нужен корректный email');
      if (!subject) return err(res, 400, 'bad_request', 'Нужна тема обращения');
      if (!text) return err(res, 400, 'bad_request', 'Нужно сообщение');
      const name = body.name === undefined || body.name === '' ? '' : sanitizeText(body.name, 120);
      if (body.name !== undefined && body.name !== '' && !name) return err(res, 400, 'bad_request', 'Некорректное имя');
      let visitorId = visitorIdOf(body);
      if (!visitorId) visitorId = newVisitorId();
      ensureGuestContact({ visitorId, name, email, consented: body.consent === true });
      const thread = threads.createThread({
        channel: 'email',
        subject,
        contact: { visitorId, email, name },
        firstMessage: { author: 'contact', body: text },
        allowEmailMerge: false,
      });
      if (!thread) return err(res, 400, 'bad_request', 'Не удалось создать обращение');
      broadcastConsole({ type: 'new-message', thread, message: threads.recentGuestMessages(thread.id, 1).at(-1) });
      return ok(res, 201, { thread, visitorId });
    }

    return err(res, 404, 'not_found', 'Маршрут не найден');
  };
}
