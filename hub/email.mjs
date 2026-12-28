import crypto from 'node:crypto';
import { sanitizeEmail, sanitizeText, THREAD_LIMITS } from './threads.mjs';
import { t } from '../client/lib/i18n.mjs';
import { SYSTEM_LOCALE } from './join.mjs';

// Email-канал хаба (T06, ADR 0025): IMAP-поллер складывает письма в тикеты
// (threads channel=email), ответы агента уходят по SMTP с проставленным
// In-Reply-To. Всё сетевое — инъекцией (ImapClient/transporter): прод получает
// реальные imapflow/nodemailer ленивым импортом, тесты — фейки без сети.
// Креды канала живут в hub_settings (hub/settings.mjs, AES-256-GCM) и сюда
// приходят уже расшифрованными через геттер config().

// Пределы: текст письма берём ≤20000, тема ≤300 (в треде дополнительно режется
// THREAD_LIMITS.subject=200), ссылок References ≤20. partBytes — потолок загрузки
// одной текстовой части с сервера (текст всё равно режется до text); perPoll —
// писем за один опрос (каждое — отдельный запрос; остальные непрочитанными
// ждут следующего опроса).
export const EMAIL_LIMITS = { text: 20000, subject: 300, messageIds: 20, messageId: 998, partBytes: 262_144, perPoll: 50 };

// '<a@b>' → 'a@b'; мусор/пустое/слишком длинное → null.
export function normalizeMessageId(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().replace(/^</, '').replace(/>$/, '').trim();
  if (!s || s.length > EMAIL_LIMITS.messageId) return null;
  return s;
}

// Заголовок References: список id через пробел → нормализованные уникальные id.
export function parseMessageIds(value) {
  if (typeof value !== 'string') return [];
  const out = [];
  for (const part of value.split(/\s+/)) {
    const id = normalizeMessageId(part);
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= EMAIL_LIMITS.messageIds) break;
  }
  return out;
}

// Заголовки письма так, как их отдаёт imapflow (fetch {headers:true}): Buffer
// BODY[HEADER] — сырые строки RFC 5322. → Map с ключами lowercase; свёрнутые
// строки (продолжение с пробела/таба) разворачиваются, повторные заголовки
// склеиваются через запятую. Строка и готовая Map/объект — тоже принимаются.
export function parseHeaderBlock(raw) {
  if (raw instanceof Map) return raw;
  if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw)) return raw;
  const out = new Map();
  const block = Buffer.isBuffer(raw) ? raw.toString('latin1') : (typeof raw === 'string' ? raw : '');
  const store = (line) => {
    const i = line.indexOf(':');
    if (i <= 0) return;
    const name = line.slice(0, i).trim().toLowerCase();
    if (!name) return;
    const value = line.slice(i + 1).trim();
    out.set(name, out.has(name) ? `${out.get(name)}, ${value}` : value);
  };
  let current = '';
  for (const line of block.split(/\r?\n/)) {
    if (!line) continue;
    if (line[0] === ' ' || line[0] === '\t') { current += ` ${line.trim()}`; continue; }
    if (current) store(current);
    current = line;
  }
  if (current) store(current);
  return out;
}

// Номер text/plain-части по BODYSTRUCTURE (imapflow: типы lowercase, у части
// без вложений есть part ('1', '1.2'…), у корня одного тела part нет):
// 'TEXT' — письмо без multipart; в multipart/alternative — text/plain, а не
// text/html; иначе — первая текстовая часть по порядку. Вложения (attachment)
// и вложенные письма (message/rfc822) текстом письма не считаются; html-only → null.
export function findTextPart(node) {
  if (!node || typeof node !== 'object' || node.type === 'message/rfc822') return null;
  if (!Array.isArray(node.childNodes)) {
    if (node.type !== 'text/plain' || node.disposition === 'attachment') return null;
    return node.part || 'TEXT';
  }
  if (node.type === 'multipart/alternative') {
    const plain = node.childNodes.find((child) => child && !Array.isArray(child.childNodes) && child.type === 'text/plain');
    if (plain) return findTextPart(plain);
    return null;
  }
  for (const child of node.childNodes) {
    const found = findTextPart(child);
    if (found) return found;
  }
  return null;
}

// Поток из download() imapflow (библиотека уже раскрыла transfer-encoding,
// format=flowed и charset → UTF-8) → строка не длиннее maxBytes байтов.
// 0E-2: на границе maxBytes немедленно уничтожаем поток, не вычитывая мегабайты.
export async function readTextStream(stream, maxBytes = EMAIL_LIMITS.partBytes) {
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        truncated = true;
        stream.destroy?.();
        break;
      }
      if (buf.length >= remaining) {
        chunks.push(buf.subarray(0, remaining));
        total += remaining;
        truncated = true;
        stream.destroy?.();
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
  } catch (e) {
    if (!truncated) throw e;
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
}

// Текст письма — text/plain-часть через download() imapflow (библиотека
// раскодирует transfer-encoding и charset). html-only и письмо без структуры
// дают '' — такое письмо processMessage честно пропускает.
export async function textOfMessage(client, message) {
  if (!message || message.uid === undefined) throw new Error('у письма нет uid');
  const part = findTextPart(message.bodyStructure);
  if (!part) return '';
  if (typeof client.download !== 'function') throw new Error('download недоступен');
  const { content } = await client.download(message.uid, part, { uid: true, maxBytes: EMAIL_LIMITS.partBytes });
  if (!content) return '';
  return readTextStream(content, EMAIL_LIMITS.partBytes);
}

// From → {email, name} | null. Принимает строку заголовка ('"Имя" <a@b>') или
// envelope-объект ({value:[{name,address}]} / {address,name}). email —
// trim/lower (правило тикета), имя — display-часть, ≤120.
function parseFrom(value, fallbackName = '') {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const first = Array.isArray(value.value) ? value.value[0] : value;
    const email = sanitizeEmail(String(first?.address ?? '').toLowerCase().trim());
    if (!email) return null;
    const name = sanitizeText(String(first?.name ?? fallbackName), THREAD_LIMITS.contactName) ?? '';
    return { email, name };
  }
  if (typeof value !== 'string') return null;
  const m = /([^\s<>,;"]+@[^\s<>,;"]+)/.exec(value);
  const email = m ? sanitizeEmail(m[0].toLowerCase()) : null;
  if (!email) return null;
  let name = fallbackName;
  const lt = value.indexOf('<');
  if (lt > 0) name = value.slice(0, lt).trim().replace(/^["']+|["']+$/g, '');
  return { email, name: sanitizeText(name, THREAD_LIMITS.contactName) ?? '' };
}

// Сырое письмо (messageFromImap) → нормализованное | null. Без Message-ID
// дедуп невозможен, без валидного from нечего создавать — честный null.
export function normalizeEmail(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const messageId = normalizeMessageId(raw.messageId);
  if (!messageId) return null;
  const from = parseFrom(raw.from, raw.fromName);
  if (!from) return null;
  const subject = typeof raw.subject === 'string'
    ? raw.subject.replace(/\s+/g, ' ').trim().slice(0, EMAIL_LIMITS.subject)
    : '';
  const text = typeof raw.text === 'string' ? raw.text.slice(0, EMAIL_LIMITS.text) : '';
  return {
    messageId,
    inReplyTo: normalizeMessageId(raw.inReplyTo),
    references: parseMessageIds(raw.references),
    from,
    subject,
    text,
    // Auto-Submitted (RFC 3834): '' — заголовка нет (= 'no'), 'no' — автор
    // человек; иначе письмо сгенерировано машиной (петля автоответов).
    autoSubmitted: typeof raw.autoSubmitted === 'string' ? raw.autoSubmitted.trim().toLowerCase() : '',
    date: raw.date ?? null,
  };
}

// Сообщение imapflow (envelope + headers + bodyStructure) и уже полученный
// текст text/plain-части (download(), см. textOfMessage) → сырое письмо для
// normalizeEmail. Заголовки — Buffer/строка/Map/объект (parseHeaderBlock),
// ключи lowercase. Текст передаёт поллер: в самом сообщении imapflow его нет.
export function messageFromImap(msg, text = '') {
  if (!msg || typeof msg !== 'object') return null;
  const headers = parseHeaderBlock(msg.headers);
  const headerValue = (name) => {
    if (headers instanceof Map) return headers.get(name) ?? headers.get(name.toLowerCase());
    if (headers && typeof headers === 'object') return headers[name] ?? headers[name.toLowerCase()];
    return undefined;
  };
  const env = msg.envelope && typeof msg.envelope === 'object' ? msg.envelope : {};
  const envFrom = Array.isArray(env.from?.value) ? env.from.value[0] : env.from;
  const body = typeof text === 'string' ? text : (Buffer.isBuffer(text) ? text.toString('utf8') : '');
  return {
    uid: msg.uid,
    messageId: env.messageId ?? headerValue('message-id') ?? '',
    inReplyTo: env.inReplyTo ?? headerValue('in-reply-to') ?? '',
    references: headerValue('references') ?? '',
    from: envFrom ?? msg.from ?? headerValue('from') ?? '',
    subject: env.subject ?? headerValue('subject') ?? '',
    text: body,
    autoSubmitted: headerValue('auto-submitted') ?? '',
    date: msg.date ?? env.date ?? null,
  };
}

const IMAP_CLIENT_TIMEOUTS = {
  connectionTimeout: 15_000,
  greetingTimeout: 10_000,
  socketTimeout: 30_000,
  maxLiteralSize: 1024 * 1024,
};

const SMTP_CLIENT_TIMEOUTS = {
  connectionTimeout: 15_000,
  greetingTimeout: 10_000,
  socketTimeout: 30_000,
};

export function createEmailChannel({
  db, store, config, now = Date.now, onMessage, ImapClient, transporter, log,
  intervalMs = 60_000, pollTimeoutMs = 90_000, poisonLimit = 3,
} = {}) {
  // Таблица email_seen (+индекс) — миграция v5 в hub/db.mjs: schema ведётся
  // только там; каналу остаётся доступ через prepared statements ниже.

  const nowIso = () => new Date(now()).toISOString();
  const seenGet = (messageId) =>
    db.prepare('SELECT thread_id FROM email_seen WHERE message_id = ?').get(messageId)?.thread_id ?? null;
  const seenPut = (messageId, threadId) =>
    db.prepare('INSERT OR REPLACE INTO email_seen (message_id, thread_id, created_at) VALUES (?,?,?)')
      .run(messageId, threadId, nowIso());
  const seenLastForThread = (threadId) =>
    db.prepare('SELECT message_id FROM email_seen WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(threadId)?.message_id ?? null;

  // Письмо → тикет. null — письмо не разобрано; created/appended/duplicate/
  // skipped — результат (skipped: html-only без текста — терять нечего, но
  // message-id помечен виденным и письмо не вернётся при следующем опросе).
  function processMessage(raw) {
    const mail = normalizeEmail(raw);
    if (!mail) return null;
    const seen = seenGet(mail.messageId);
    if (seen !== null) return { status: 'duplicate', threadId: seen || null };
    // Тред: In-Reply-To, затем References — первый известный id решает, но
    // 0E-7: сверяем mail.from.email с email контакта исходного треда; чужой
    // отправитель с подставленным In-Reply-To не подменяет исходный контакт.
    const chain = [...(mail.inReplyTo ? [mail.inReplyTo] : []), ...mail.references];
    let threadId = null;
    for (const id of chain) {
      const tid = seenGet(id);
      if (!tid) continue;
      const found = store.getThreadMeta ? store.getThreadMeta(tid) : store.getThread(tid)?.thread;
      if (!found) continue;
      const expectedEmail = typeof found.contact?.email === 'string' ? found.contact.email.trim().toLowerCase() : '';
      if (!expectedEmail || mail.from.email !== expectedEmail) continue;
      threadId = tid;
      break;
    }
    if (!mail.text) {
      // Виденным помечаем всегда — иначе html-only письмо вечно возвращается
      // при каждом опросе; треда может не быть (thread_id '') — sentinel:
      // TODO(схема): развести seen и thread_id при втором потребителе таблицы.
      seenPut(mail.messageId, threadId ?? '');
      return { status: 'skipped', threadId: threadId ?? null };
    }
    // Петля автоответов: собственное письмо (smtp.from / imap.user) с
    // Auto-Submitted кроме 'no' не становится тикетом — иначе наш же
    // SMTP-ответ, bounce или пересылка порождают бесконечную переписку
    // сами с собой. Без заголовка (или 'no') — человек, тикет создаётся.
    const cfg = config?.();
    const ownAddresses = [cfg?.smtp?.from, cfg?.imap?.user]
      .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
      .filter(Boolean);
    if (ownAddresses.includes(mail.from.email) && mail.autoSubmitted && mail.autoSubmitted !== 'no') {
      seenPut(mail.messageId, threadId ?? '');
      return { status: 'skipped', threadId: threadId ?? null };
    }
    if (threadId) {
      const message = store.appendMessage(threadId, { author: 'contact', type: 'text', body: mail.text });
      if (!message) return { status: 'skipped', threadId };
      seenPut(mail.messageId, threadId);
      onMessage?.(threadId, message);
      return { status: 'appended', threadId };
    }
    const subject = mail.subject || (mail.text.split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, THREAD_LIMITS.subject)) || 'Без темы';
    const thread = store.createThread({
      channel: 'email',
      subject,
      contact: { email: mail.from.email, name: mail.from.name || null },
      firstMessage: { author: 'contact', type: 'text', body: mail.text },
    });
    if (!thread) return { status: 'skipped', threadId: null };
    seenPut(mail.messageId, thread.id);
    const first = store.getThread(thread.id)?.messages?.at(-1);
    if (first) onMessage?.(thread.id, first);
    return { status: 'created', threadId: thread.id };
  }

  // ---- поллер (IMAP) ----
  // Прод использует реальный ImapFlow (ленивый импорт — только когда канал
  // включён), тесты кладут фейк классом. Поверхность фейка — как у imapflow
  // 2.x: connect(), getMailboxLock('INBOX') → {release()}, fetch(query, opts)
  // — async-итератор сообщений {uid, envelope, headers: Buffer,
  // bodyStructure}, download(uid, part, {uid, maxBytes}) → {meta, content:
  // поток}, messageFlagsAdd({uid}, flags), logout().

  let timer = null;
  let polling = false;
  let imapFlowPromise = null;
  let nodemailerPromise = null;
  const poisonCounts = new Map(); // uid → число подряд сбоев (карантин при >= poisonLimit, 0E-2)

  const errText = (e) => String(e?.message ?? e).slice(0, 200);

  function notePoison(uid) {
    const key = String(uid);
    const next = (poisonCounts.get(key) ?? 0) + 1;
    if (poisonCounts.size >= 1000 && !poisonCounts.has(key)) {
      const oldest = poisonCounts.keys().next().value;
      if (oldest !== undefined) poisonCounts.delete(oldest);
    }
    poisonCounts.set(key, next);
    return next;
  }

  function makeImapClient(Cls, imap) {
    const client = new Cls({
      host: imap.host,
      port: imap.port,
      secure: imap.tls !== false,
      auth: { user: imap.user, pass: imap.pass },
      logger: false,
      ...IMAP_CLIENT_TIMEOUTS,
    });
    // 0E-1: подписка до connect() гасит асинхронные ECONNRESET без падения процесса.
    client.on?.('error', (err) => { log?.(`email: ошибка IMAP: ${errText(err)}`); });
    return client;
  }

  async function resolveImapClass() {
    if (ImapClient) return ImapClient;
    imapFlowPromise ??= import('imapflow').then((m) => m.ImapFlow ?? m.default);
    return imapFlowPromise;
  }

  // transporter — объект-фейк в тестах или функция-геттер в проде; без опции —
  // nodemailer из текущих кредов (без pooling: письмо → соединение, надежнее
  // при смене кредов на лету).
  async function resolveTransporter() {
    if (transporter) return typeof transporter === 'function' ? await transporter() : transporter;
    const c = config?.();
    if (!c?.smtp?.host) return null;
    nodemailerPromise ??= import('nodemailer').then((m) => m.default ?? m);
    const nm = await nodemailerPromise;
    return nm.createTransport({
      host: c.smtp.host,
      port: c.smtp.port,
      secure: c.smtp.tls !== false,
      auth: c.smtp.user ? { user: c.smtp.user, pass: c.smtp.pass } : undefined,
      ...SMTP_CLIENT_TIMEOUTS,
    });
  }

  async function pollOnce() {
    if (polling) return; // предыдущий опрос ещё идёт — не наслаиваемся
    polling = true;
    let activeClient = null;
    let deadlineTimer = null;
    let timedOut = false;
    let currentUid = null;
    const run = async () => {
      const c = config?.();
      if (!c?.imap?.host) return; // канал выключен — тик пустой
      const Cls = await resolveImapClass();
      if (!Cls) { log?.('email: imapflow недоступен'); return; }
      const client = makeImapClient(Cls, c.imap);
      activeClient = client;
      await client.connect();
      let lock = null;
      try {
        // 0E-1: getMailboxLock внутри try/finally — при ошибке logout всё равно зовётся.
        lock = await client.getMailboxLock('INBOX');
        const batch = [];
        const fetchOpts = { uid: true, envelope: true, headers: true, bodyStructure: true };
        // 0E-2: сначала search({ seen: false }, { uid: true }) → UID FETCH только
        // первых perPoll писем (не тянем весь ящик). Фейки без search() используют fetch.
        if (typeof client.search === 'function') {
          const allUids = await client.search({ seen: false }, { uid: true });
          const uids = Array.isArray(allUids) ? allUids.slice(0, EMAIL_LIMITS.perPoll) : [];
          if (uids.length) {
            for await (const message of client.fetch(uids, fetchOpts, { uid: true })) {
              if (timedOut) break;
              if (message?.uid !== undefined) batch.push(message);
              if (batch.length >= EMAIL_LIMITS.perPoll) break;
            }
          }
        } else {
          for await (const message of client.fetch({ seen: false }, fetchOpts)) {
            if (timedOut) break;
            if (message?.uid !== undefined) batch.push(message);
            if (batch.length >= EMAIL_LIMITS.perPoll) break;
          }
        }
        for (const message of batch) {
          if (timedOut) break;
          currentUid = message.uid;
          try {
            processMessage(messageFromImap(message, await textOfMessage(client, message)));
            poisonCounts.delete(String(message.uid));
          } catch (e) {
            const attempts = notePoison(message.uid);
            if (attempts < poisonLimit) {
              // Не разобралось или тело не получено — письмо остаётся непрочитанным
              // и вернётся в следующем опросе: потерять письмо хуже, чем повторить.
              log?.(`email: письмо отложено до следующего опроса: ${errText(e)}`);
              currentUid = null;
              continue;
            }
            // 0E-2: карантин «ядовитого» письма после poisonLimit сбоев, чтобы
            // не блокировать очередь писем #51+.
            poisonCounts.delete(String(message.uid));
            log?.(`email: письмо uid=${message.uid} отправлено в карантин после ${attempts} сбоев: ${errText(e)}`);
            try {
              const mid = normalizeMessageId(messageFromImap(message, '')?.messageId);
              if (mid && seenGet(mid) === null) seenPut(mid, '');
            } catch { /* best-effort quarantine mark */ }
          }
          currentUid = null;
          if (timedOut) break;
          try { await client.messageFlagsAdd({ uid: message.uid }, ['\\Seen']); } catch (e) { log?.(`email: \\Seen не поставлен: ${errText(e)}`); }
        }
      } finally {
        try { lock?.release?.(); } catch { /* уже отпущен */ }
        try { await client.logout?.(); } catch { try { client.close?.(); } catch { /* уже закрыт */ } }
      }
    };
    try {
      if (pollTimeoutMs > 0) {
        const deadline = new Promise((_, reject) => {
          deadlineTimer = setTimeout(() => {
            timedOut = true;
            if (currentUid !== null) notePoison(currentUid);
            try { activeClient?.close?.(); } catch { /* ignore */ }
            reject(new Error(`poll timeout (${pollTimeoutMs}ms)`));
          }, pollTimeoutMs);
          deadlineTimer.unref?.();
        });
        await Promise.race([run(), deadline]);
      } else {
        await run();
      }
    } catch (e) {
      // Любая ошибка поллера — только строка в log, хаб не падает; креды
      // в сообщения лога намеренно не попадают (только текст ошибки).
      log?.(`email: опрос не удался: ${errText(e)}`);
    } finally {
      clearTimeout(deadlineTimer);
      polling = false;
    }
  }

  function start() {
    if (timer || !(intervalMs > 0)) return; // идемпотентен
    timer = setInterval(() => { void pollOnce(); }, intervalMs);
    timer.unref?.(); // интервал не держит процесс хаба
  }

  function stop() {
    if (!timer) return; // идемпотентен
    clearInterval(timer);
    timer = null;
  }

  // ---- ответы по SMTP ----

  // Ответ агента в email-треде → письмо клиенту. In-Reply-To — последний
  // известный Message-ID треда (входящий или наш исходящий), собственный
  // Message-ID записывается в email_seen, чтобы ответ клиента вернулся в
  // тот же тред. Ошибка доставки → честное system-сообщение в тред + false.
  async function sendReply(thread, agent, text) {
    const id = typeof thread === 'string' ? thread : thread?.id;
    const meta = id ? (store.getThreadMeta ? store.getThreadMeta(id) : store.getThread(id)?.thread) : null;
    const to = meta?.contact?.email;
    const body = sanitizeText(text, THREAD_LIMITS.body);
    if (!meta || !to || !body) return false;
    const c = config?.();
    if (!c?.smtp?.from) return false; // канал выключен — шлюз не зовётся
    const mailer = await resolveTransporter();
    if (!mailer || typeof mailer.sendMail !== 'function') return false;
    const messageId = `${crypto.randomUUID()}@hub.enotdesk`;
    const inReplyTo = seenLastForThread(id);
    seenPut(messageId, id);
    try {
      await mailer.sendMail({
        from: c.smtp.from,
        to,
        subject: `Re: ${meta.subject}`.slice(0, EMAIL_LIMITS.subject),
        text: body,
        messageId,
        inReplyTo: inReplyTo || undefined,
      });
      return true;
    } catch (e) {
      // Системный текст — через общий i18n с SYSTEM_LOCALE (как systemStarted
      // в join.mjs): system-сообщения треда детерминированы.
      const message = store.appendMessage(id, {
        author: 'system',
        type: 'text',
        body: t('hub.email.deliveryFailed', { to, error: errText(e) }, SYSTEM_LOCALE),
        agentId: typeof agent?.id === 'string' ? agent.id : null,
      });
      if (message) onMessage?.(id, message);
      return false;
    }
  }

  // «Проверить связь»: IMAP connect+logout и SMTP verify, обе стороны честно.
  async function testConnection() {
    const result = { at: nowIso(), ok: false, imap: { ok: false }, smtp: { ok: false } };
    const c = config?.();
    if (!c?.imap?.host || !c?.smtp?.host) return { ...result, reason: 'not_configured' };
    try {
      const Cls = await resolveImapClass();
      if (!Cls) throw new Error('imapflow недоступен');
      const client = makeImapClient(Cls, c.imap);
      await client.connect();
      let lock = null;
      try {
        lock = await client.getMailboxLock('INBOX');
        result.imap = { ok: true };
      } finally {
        try { lock?.release?.(); } catch { /* уже отпущен */ }
        try { await client.logout?.(); } catch { try { client.close?.(); } catch { /* уже закрыт */ } }
      }
    } catch (e) {
      result.imap = { ok: false, error: errText(e) };
    }
    try {
      const mailer = await resolveTransporter();
      if (!mailer || typeof mailer.verify !== 'function') throw new Error('SMTP verify недоступен');
      await mailer.verify();
      result.smtp = { ok: true };
    } catch (e) {
      result.smtp = { ok: false, error: errText(e) };
    }
    result.ok = result.imap.ok === true && result.smtp.ok === true;
    return result;
  }

  return { processMessage, seenLastForThread, start, stop, pollOnce, sendReply, testConnection, get _interval() { return timer; } };
}
