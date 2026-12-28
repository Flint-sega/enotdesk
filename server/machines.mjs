import crypto from 'node:crypto';
import { hashPassword, verifyPassword, verifyPasswordAsync, newToken, sha256 } from './crypto.mjs';

// Машины (unattended): onboarding-коды, группы строкой, PIN.
// Наружу отдаются только sanitized-объекты (out): PIN, токен агента и
// onboarding-код хранятся в БД ТОЛЬКО хешами и не покидают модуль.
// Одноразовый код агент меняет на токен машины (register); токен живёт,
// пока машину не отзовут; heartbeat агента отмечается через touch.

// срок жизни onboarding-кода — как у приглашений людей
const ONBOARDING_TTL_MS = 24 * 3600 * 1000;
// агент подтверждает жизнь heartbeat-ом (как host, раз в ~5с); окно online — с запасом
const ONLINE_WINDOW_MS = 60 * 1000;

// Инвентарь машины (R06): агент присылает объект с heartbeat'ом, наружу
// проходит только allowlist полей с жёсткими пределами. Мусор любого рода —
// не-объект, не-те типы, переполнение 4 КБ — отбрасывается (null): сервер не
// хранит то, что не смог понять. Где поле собрать не удалось (например, statfs
// недоступен) — оно просто отсутствует, фейков агент не присылает и мы не делаем.
// Массивы macs/localIps (R10, Wake-on-LAN) входят в тот же бюджет 4 КБ: общий
// size-check идёт по сырому JSON.stringify ДО разборки, так что массивы уже
// учтены в нём; дальше — только allowlist-фильтрация поэлементно.
const INVENTORY_LIMITS = { str: 60, bytes: 4096, uptimeSecMax: 1e12, diskFreeGbMax: 1e9, arrItems: 8 };
// mac — строго EUI-48 через двоеточия (AA:BB:CC:DD:EE:FF), ip — IPv4
const MAC_RE = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

// Строковый массив инвентаря: не-массив и все-невалидные — поле отсутствует;
// валидные элементы переживают мусорных соседей, потолок — первые arrItems.
function sanitizeStringArray(value, re) {
  if (!Array.isArray(value)) return null;
  const items = value
    .filter((v) => typeof v === 'string' && v.length <= INVENTORY_LIMITS.str && re.test(v))
    .slice(0, INVENTORY_LIMITS.arrItems);
  return items.length ? items : null;
}

export function sanitizeInventory(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  if (JSON.stringify(value).length > INVENTORY_LIMITS.bytes) return null;
  const inv = {};
  for (const key of ['os', 'appVersion']) {
    const v = value[key];
    if (typeof v === 'string' && v.trim()) inv[key] = v.trim().slice(0, INVENTORY_LIMITS.str);
  }
  for (const [key, max] of [['uptimeSec', INVENTORY_LIMITS.uptimeSecMax], ['diskFreeGb', INVENTORY_LIMITS.diskFreeGbMax]]) {
    const n = value[key];
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= max) {
      inv[key] = key === 'uptimeSec' ? Math.floor(n) : Math.round(n * 100) / 100;
    }
  }
  const macs = sanitizeStringArray(value.macs, MAC_RE);
  if (macs) inv.macs = macs;
  const localIps = sanitizeStringArray(value.localIps, IPV4_RE);
  if (localIps) inv.localIps = localIps;
  return Object.keys(inv).length ? inv : null;
}

// Инвентарь из БД: писали только после валидации, но читаем на отказ честно.
function storedInventory(raw) {
  try {
    const v = JSON.parse(raw || 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

export function createMachinesStore(db, { nowMs = Date.now, onlineWindowMs = ONLINE_WINDOW_MS } = {}) {
  const nowIso = () => new Date(nowMs()).toISOString();
  const get = (id) => db.prepare('SELECT * FROM machines WHERE id = ?').get(id) || null;

  // наружное представление машины: никаких хешей и секретов
  function out(row) {
    if (!row) return null;
    const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : NaN;
    return {
      id: row.id,
      name: row.name,
      groupName: row.group_name,
      os: row.os,
      agentVersion: row.agent_version,
      tags: JSON.parse(row.tags || '[]'),
      hasPin: row.pin_hash != null,
      // PIN заблокирован после серии неверных попыток (снимает администратор)
      pinLocked: row.pin_hash != null && row.pin_locked_at != null,
      reasonOptional: row.reason_optional === 1,
      registered: row.agent_token_hash != null,
      revokedAt: row.revoked_at,
      lastSeenAt: row.last_seen_at,
      // W1: последний claim оператора (для сортировки «недавние сверху»);
      // id автора наружу не отдаём — не нужен клиенту
      lastClaimAt: row.last_claim_at ?? null,
      // инвентарь целиком (включая массивы macs/localIps из R10): в БД попадает
      // только прошедший sanitizeInventory объект, здесь он просто читается
      inventory: storedInventory(row.inventory),
      // отозванная не online сразу: иначе до конца окна список показывал её «в сети» (W-9, 24.10)
      online: !row.revoked_at && !Number.isNaN(seen) && nowMs() - seen <= onlineWindowMs,
      onboardingExpiresAt: row.onboarding_expires_at,
      onboardingUsedAt: row.onboarding_used_at,
      createdBy: row.created_by,
      createdAt: row.created_at,
    };
  }

  return {
    out,
    get,

    // F3 (ревью 11.12): порядок «недавние сверху» задаёт SQL по всей таблице,
    // а не сорт текущей страницы: раньше list() отдавал страницу LIMIT/OFFSET
    // по created_at, и перемешивание по last_claim_at видел только её —
    // недавно клеймленную машину из-за страницы сортировка теряла.
    list({ limit = 50, offset = 0, recentOrder = false } = {}) {
      const sql = recentOrder
        ? 'SELECT * FROM machines ORDER BY (last_claim_at IS NULL) ASC, last_claim_at DESC, created_at ASC, id ASC LIMIT ? OFFSET ?'
        : 'SELECT * FROM machines ORDER BY created_at, id LIMIT ? OFFSET ?';
      const items = db.prepare(sql).all(limit, offset).map(out);
      const total = db.prepare('SELECT count(*) c FROM machines').get().c;
      return { items, total };
    },

    // W1: успешный claim — водяной знак «недавние сверху» (панель машин).
    markClaimed(id, userId) {
      db.prepare('UPDATE machines SET last_claim_at=?, last_claim_by=? WHERE id=?')
        .run(nowIso(), userId, id);
    },

    // W1: избранные машины per-оператора (звезда в панели машин).
    favorite(userId, machineId, on) {
      if (on) {
        db.prepare('INSERT OR IGNORE INTO machine_favorites (user_id, machine_id, created_at) VALUES (?,?,?)')
          .run(userId, machineId, nowIso());
      } else {
        db.prepare('DELETE FROM machine_favorites WHERE user_id=? AND machine_id=?')
          .run(userId, machineId);
      }
    },

    favoritesOf(userId) {
      return new Set(
        db.prepare('SELECT machine_id FROM machine_favorites WHERE user_id=?')
          .all(userId).map((r) => r.machine_id),
      );
    },

    // Одноразовый onboarding-код: открытый текст возвращается один раз,
    // в БД — только sha256.
    createOnboarding({ name, groupName = '', createdBy = null, reasonOptional = false }, { ttlMs = ONBOARDING_TTL_MS } = {}) {
      const id = crypto.randomUUID();
      const code = newToken();
      const expiresAt = new Date(nowMs() + ttlMs).toISOString();
      db.prepare(`INSERT INTO machines (id, name, group_name, onboarding_code_hash, onboarding_expires_at, tags, created_by, created_at, reason_optional)
                  VALUES (?,?,?,?,?,'[]',?,?,?)`)
        .run(id, name, groupName, sha256(code), expiresAt, createdBy, nowIso(), reasonOptional ? 1 : 0);
      return { machine: out(get(id)), code, expiresAt };
    },

    // Обмен кода на токен машины. null — код неизвестен, погашен, отозван или просрочен.
    register({ code, name, os = '', version = '' }) {
      if (typeof code !== 'string' || !code) return null;
      const row = db.prepare('SELECT * FROM machines WHERE onboarding_code_hash = ?').get(sha256(code));
      if (!row || row.onboarding_used_at || row.revoked_at) return null;
      if (Date.parse(row.onboarding_expires_at) <= nowMs()) return null;
      const token = newToken();
      // атомарное погашение кода: двойная регистрация и гонка невозможны
      const r = db.prepare(`UPDATE machines
                            SET name=?, os=?, agent_version=?, agent_token_hash=?, onboarding_used_at=?, onboarding_code_hash=NULL
                            WHERE id=? AND onboarding_code_hash IS NOT NULL AND onboarding_used_at IS NULL`)
        .run(String(name), String(os), String(version), sha256(token), nowIso(), row.id);
      if (r.changes !== 1) return null;
      return { machine: out(get(row.id)), token };
    },

    // Отзыв: токен агента и незакрытый onboarding-код гасятся немедленно.
    revoke(id) {
      const r = db.prepare(
        "UPDATE machines SET agent_token_hash=NULL, onboarding_code_hash=NULL, revoked_at=? WHERE id=? AND revoked_at IS NULL"
      ).run(nowIso(), id);
      return r.changes === 1;
    },

    delete(id) {
      return db.prepare('DELETE FROM machines WHERE id = ?').run(id).changes === 1;
    },

    // pin === null снимает PIN; иначе хешируем как пароль.
    // Новый или снятый PIN заодно снимает блокировку и обнуляет счётчик неверных попыток.
    setPin(id, pin) {
      if (pin == null) {
        return db.prepare('UPDATE machines SET pin_hash=NULL, pin_failures=0, pin_locked_at=NULL WHERE id=?').run(id).changes === 1;
      }
      return db.prepare('UPDATE machines SET pin_hash=?, pin_failures=0, pin_locked_at=NULL WHERE id=?')
        .run(hashPassword(String(pin)), id).changes === 1;
    },
    // Неверный PIN: +1 к счётчику подряд; на пороге PIN блокируется. Один синхронный
    // UPDATE … RETURNING — параллельные попытки не теряют инкремент.
    pinFailed(id, lockAfter) {
      const row = db.prepare(`UPDATE machines SET pin_failures = pin_failures + 1,
                                pin_locked_at = CASE WHEN pin_locked_at IS NULL AND pin_failures + 1 >= ? THEN ? ELSE pin_locked_at END
                              WHERE id = ? RETURNING pin_failures, pin_locked_at`).get(lockAfter, nowIso(), id);
      if (!row) return { failures: 0, locked: false };
      return { failures: row.pin_failures, locked: row.pin_locked_at != null };
    },
    pinSucceeded(id) {
      db.prepare('UPDATE machines SET pin_failures=0 WHERE id=? AND pin_failures != 0').run(id);
    },
    unlockPin(id) {
      return db.prepare('UPDATE machines SET pin_failures=0, pin_locked_at=NULL WHERE id=? AND pin_locked_at IS NOT NULL').run(id).changes === 1;
    },

    verifyPin(machineOrId, pin) {
      const row = typeof machineOrId === 'string' ? get(machineOrId) : machineOrId;
      if (!row || row.pin_hash == null) return false;
      try { return verifyPassword(String(pin), row.pin_hash); } catch { return false; }
    },

    // Асинхронный вариант для пути запроса claim: scrypt не блокирует event loop.
    async verifyPinAsync(machineOrId, pin) {
      const row = typeof machineOrId === 'string' ? get(machineOrId) : machineOrId;
      if (!row || row.pin_hash == null) return false;
      return verifyPasswordAsync(String(pin), row.pin_hash);
    },

    machineByToken(token) {
      if (typeof token !== 'string' || !token) return null;
      return db.prepare(
        'SELECT * FROM machines WHERE agent_token_hash = ? AND revoked_at IS NULL'
      ).get(sha256(token)) || null;
    },

    // heartbeat агента. inventory — результат sanitizeInventory: объект
    // перезаписывает прошлый, null (мусор) и отсутствие поля (undefined)
    // старый инвентарь сохраняют.
    touch(id, { inventory } = {}) {
      if (inventory === undefined || inventory === null) {
        return db.prepare(
          'UPDATE machines SET last_seen_at=? WHERE id=? AND agent_token_hash IS NOT NULL'
        ).run(nowIso(), id).changes === 1;
      }
      if (typeof inventory.appVersion === 'string' && inventory.appVersion) {
        return db.prepare(
          'UPDATE machines SET last_seen_at=?, inventory=?, agent_version=? WHERE id=? AND agent_token_hash IS NOT NULL'
        ).run(nowIso(), JSON.stringify(inventory), inventory.appVersion, id).changes === 1;
      }
      return db.prepare(
        'UPDATE machines SET last_seen_at=?, inventory=? WHERE id=? AND agent_token_hash IS NOT NULL'
      ).run(nowIso(), JSON.stringify(inventory), id).changes === 1;
    },
  };
}
