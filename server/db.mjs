import { DatabaseSync } from 'node:sqlite';

// Последняя версия схемы; растёт с каждым версионированным шагом (A01 и далее).
export const SCHEMA_VERSION = 15;

// Версионированные шаги схемы (A01): каждая база — старая или новая — проходит
// недостающие шаги по порядку, версия хранится в таблице schema_version.
// Шаги идемпотентны (CREATE IF NOT EXISTS / ALTER в try), поэтому базы,
// созданные до введения версий, поднимаются без потери данных.
const MIGRATIONS = [
  {
    version: 1,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          login TEXT NOT NULL UNIQUE COLLATE NOCASE,
          name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('admin','operator','auditor')),
          active INTEGER NOT NULL DEFAULT 1,
          password TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_tokens (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id),
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS invites (
          id TEXT PRIMARY KEY,
          role TEXT NOT NULL CHECK (role IN ('admin','operator','auditor')),
          token_hash TEXT NOT NULL UNIQUE,
          expires_at TEXT NOT NULL,
          used_at TEXT,
          revoked_at TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS contacts (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          notes TEXT NOT NULL DEFAULT '',
          tags TEXT NOT NULL DEFAULT '[]',
          revision INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          password_hash TEXT NOT NULL,
          host_token_hash TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'waiting',
          contact_id TEXT,
          operator_id TEXT,
          claim_id TEXT,
          created_at TEXT NOT NULL,
          started_at TEXT,
          ended_at TEXT,
          end_reason TEXT,
          lease_expires_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          actor_id TEXT,
          action TEXT NOT NULL,
          target_id TEXT,
          detail TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
      `);
      // миграция для существующих баз: адрес создателя регистрации (потолок waiting-сессий на IP)
      try { db.exec('ALTER TABLE sessions ADD COLUMN created_ip TEXT'); } catch { /* колонка уже есть */ }
    },
  },
  {
    // A01: unattended-машины — onboarding-коды, группа строкой, PIN;
    // сеансы получают связь с машиной (host-токен сеанса = токен машины).
    // PIN и токен машины хранятся ТОЛЬКО хешами.
    version: 2,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS machines (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          group_name TEXT NOT NULL DEFAULT '',
          os TEXT NOT NULL DEFAULT '',
          agent_version TEXT NOT NULL DEFAULT '',
          pin_hash TEXT,
          onboarding_code_hash TEXT UNIQUE,
          onboarding_expires_at TEXT NOT NULL,
          onboarding_used_at TEXT,
          agent_token_hash TEXT UNIQUE,
          revoked_at TEXT,
          last_seen_at TEXT,
          tags TEXT NOT NULL DEFAULT '[]',
          created_by TEXT,
          created_at TEXT NOT NULL
        );
      `);
      try { db.exec('ALTER TABLE sessions ADD COLUMN machine_id TEXT'); } catch { /* колонка уже есть */ }
    },
  },
  {
    // D1: webhooks — настройки доставки событий (одна строка, id=1).
    // Секрет нужен восстановимо (им вычисляется HMAC-подпись), поэтому хранится
    // как есть, но не покидает модуль webhooks: GET маскирует, в логи не пишется.
    version: 3,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS webhook_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          url TEXT NOT NULL DEFAULT '',
          secret TEXT NOT NULL DEFAULT '',
          events TEXT NOT NULL DEFAULT '[]'
        );
      `);
    },
  },
  {
    // C5 (R06): инвентарь машин. Агент присылает объект с heartbeat'ом,
    // сервер хранит валидированный JSON (allowlist полей, предел 4 КБ) и
    // отдаёт наружу вместе с машиной. NULL — инвентаря ещё не присылали.
    version: 4,
    up: (db) => {
      try { db.exec('ALTER TABLE machines ADD COLUMN inventory TEXT'); } catch { /* колонка уже есть */ }
    },
  },
  {
    // D2 (R11): TOTP-2FA операторов. Секрет хранится шифротекстом AES-256-GCM
    // от ENOT_SECRET_KEY (server/totp.mjs), включается после подтверждения первым
    // успешным кодом. Резервные коды — только хеши паролей (scrypt), одноразовые.
    version: 5,
    up: (db) => {
      try { db.exec('ALTER TABLE users ADD COLUMN totp_secret_enc TEXT'); } catch { /* колонка уже есть */ }
      try { db.exec('ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0'); } catch { /* колонка уже есть */ }
      db.exec(`
        CREATE TABLE IF NOT EXISTS totp_backup_codes (
          user_id TEXT NOT NULL REFERENCES users(id),
          code_hash TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    // Replay-защита TOTP: последний принятый счётчик шага (30 с). Код шага
    // N принят только при counter > totp_last_counter, иначе это повтор.
    // NULL — 2FA ещё не подтверждена логином; резервные коды счётчик не двигают.
    version: 6,
    up: (db) => {
      try { db.exec('ALTER TABLE users ADD COLUMN totp_last_counter INTEGER'); } catch { /* колонка уже есть */ }
    },
  },
  {
    // v0.4.0: присоединённые операторы (multi-operator) и резервный файловый релей
    // с TTL (решение владельца: P2P основной путь + релей 3 суток как резерв).
    version: 7,
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS session_operators (
        session_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        claim_id TEXT NOT NULL,
        joined_at TEXT NOT NULL,
        PRIMARY KEY (session_id, user_id)
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS relay_files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        path TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_relay_expires ON relay_files (expires_at)');
    },
  },
  {
    // v8: закреплённый идентификатор ПК для attended-сеансов (просьба владельца,
    // приёмка 02.10): клиент один раз генерирует 9-значный hostId, оператор
    // подключается по нему; пароль при этом ротируется на каждый сеанс.
    version: 8,
    up: (db) => {
      db.exec('ALTER TABLE sessions ADD COLUMN host_id TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_host_id ON sessions (host_id)');
    },
  },
  {
    // v9 (0.6.8, W1): «недавние сверху» — момент и автор последнего claim'а
    // машины для сортировки панели машин, и избранные per-оператора (звезда).
    version: 9,
    up: (db) => {
      db.exec('ALTER TABLE machines ADD COLUMN last_claim_at TEXT');
      db.exec('ALTER TABLE machines ADD COLUMN last_claim_by TEXT');
      db.exec(`CREATE TABLE IF NOT EXISTS machine_favorites (
                 user_id TEXT NOT NULL,
                 machine_id TEXT NOT NULL,
                 created_at TEXT NOT NULL,
                 PRIMARY KEY (user_id, machine_id)
               )`);
    },
  },
  {
    // v10 (ADR 0034): настройки сервера «ключ — значение», которые админ меняет
    // из панели: сроки хранения журнала и истории, выключатель журнала действий.
    version: 10,
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS settings (
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL,
                 updated_at TEXT NOT NULL
               )`);
    },
  },
  {
    // v11 (решение владельца 24.10, ревью 1.13 P2-10): счётчик неверных PIN подряд и
    // блокировка PIN машины — после порога claim отклоняется до снятия администратором.
    version: 11,
    up: (db) => {
      try { db.exec('ALTER TABLE machines ADD COLUMN pin_failures INTEGER NOT NULL DEFAULT 0'); } catch { /* колонка уже есть */ }
      try { db.exec('ALTER TABLE machines ADD COLUMN pin_locked_at TEXT'); } catch { /* колонка уже есть */ }
    },
  },
  {
    // v12 (ADR 0041): политика доступа хоста — разрешён ли запрос подключения
    // по одному 9-значному ID с подтверждением (1 — да, как в AnyDesk; 0 — только ID+пароль).
    version: 12,
    up: (db) => {
      try { db.exec('ALTER TABLE sessions ADD COLUMN allow_id_only INTEGER NOT NULL DEFAULT 1'); } catch { /* колонка уже есть */ }
    },
  },
  {
    // v13 (ADR 0042): прямой вход по ID+паролю без отдельного диалога согласия
    // (1 — клиент передал autoApprovePassword: true; 0 — прежний поток pending-consent).
    version: 13,
    up: (db) => {
      try { db.exec('ALTER TABLE sessions ADD COLUMN auto_approve_password INTEGER NOT NULL DEFAULT 0'); } catch { /* колонка уже есть */ }
    },
  },
  {
    // v14 (Волна 0B-2): привязка постоянного 9-значного hostId к секрету владельца.
    // Сервер хранит только sha256(hostSecret) в owner_hash; чужой POST /sessions
    // с тем же hostId не может завершить или угнать закреплённый ID.
    version: 14,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS host_identities (
          host_id TEXT PRIMARY KEY,
          owner_hash TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    // v15 (Волна 1, UX-паритет): явная политика входящего доступа хоста
    // ('password_or_confirm' | 'confirm_always' | 'password_only') и флаг
    // личной машины без обязательной причины подключения (reason_optional).
    version: 15,
    up: (db) => {
      try { db.exec("ALTER TABLE sessions ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'password_or_confirm'"); } catch { /* колонка уже есть */ }
      try { db.exec('ALTER TABLE machines ADD COLUMN reason_optional INTEGER NOT NULL DEFAULT 0'); } catch { /* колонка уже есть */ }
    },
  },
];

function schemaVersion(db) {
  try {
    const row = db.prepare('SELECT version FROM schema_version').get();
    return row ? row.version : 0;
  } catch { return 0; } // базы до A01: таблицы версий ещё нет
}

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  for (const step of MIGRATIONS) {
    if (step.version <= schemaVersion(db)) continue;
    db.exec('BEGIN');
    try {
      step.up(db);
      db.prepare('DELETE FROM schema_version').run();
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(step.version);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

export function openDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  // регистронезависимый поиск по кириллице: встроенный LIKE/LOWER знают только ASCII
  db.function('ulower', (s) => (s == null ? '' : String(s).toLowerCase()));
  migrate(db);
  return db;
}

export function endLiveSessions(db, reason) {
  const now = new Date().toISOString();
  const r = db.prepare(
    "UPDATE sessions SET state='ended', ended_at=?, end_reason=? WHERE state != 'ended'"
  ).run(now, reason);
  return r.changes;
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(db, key, value) {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, String(value), new Date().toISOString());
}

// Допустимые сроки хранения в днях (0 — хранить всегда), ADR 0034.
export const RETENTION_CHOICES = [0, 7, 30, 90, 180, 365];

// Текущая политика хранения: значения из settings главнее умолчаний;
// historyDefault — срок истории из ENOT_RETENTION_DAYS (90, если не задан).
export function retentionPolicy(db, { historyDefault = 90 } = {}) {
  const days = (key, fallback) => {
    const n = Number(getSetting(db, key, fallback));
    return Number.isInteger(n) && n >= 0 ? n : fallback;
  };
  return {
    auditEnabled: getSetting(db, 'audit.enabled', '1') !== '0',
    auditDays: days('audit.retentionDays', 0),
    historyDays: days('history.retentionDays', historyDefault),
  };
}

// Ретенция (гигиена): истёкшие токены старше 7 дней, приглашения, истёкшие
// более 30 дней назад (использованные, отозванные или просто истёкшие — они
// непригодны в любом случае), завершённые сеансы и записи журнала старше сроков
// из retentionPolicy (0 — хранить всегда). retentionDays — срок истории по
// умолчанию (ENOT_RETENTION_DAYS), если админ не задал свой в панели.
// Вызывается домом-уборщиком раз в час и тестируется напрямую.
export function runRetention(db, { retentionDays = 90, nowMs = Date.now() } = {}) {
  const cut = (days) => new Date(nowMs - days * 86_400_000).toISOString();
  const policy = retentionPolicy(db, { historyDefault: retentionDays });
  const tokens = db.prepare('DELETE FROM auth_tokens WHERE expires_at < ?').run(cut(7)).changes;
  const invites = db.prepare('DELETE FROM invites WHERE expires_at <= ?').run(cut(30)).changes;
  const sessions = policy.historyDays > 0 ? purgeHistory(db, policy.historyDays, nowMs) : 0;
  const audit = policy.auditDays > 0 ? purgeAudit(db, policy.auditDays, nowMs) : 0;
  // P2-4: убираем брошенные привязки host_identities без активных сеансов старше >=90 дней
  const identDays = Math.max(retentionDays || 90, 90);
  db.prepare(
    "DELETE FROM host_identities WHERE updated_at < ? AND NOT EXISTS (SELECT 1 FROM sessions WHERE host_id = host_identities.host_id AND state != 'ended')"
  ).run(cut(identDays));
  return { tokens, invites, sessions, audit };
}

// Очистка истории: только завершённые сеансы (живые не трогаем) старше
// olderThanDays; 0 — все завершённые. Вместе с ними уходят их операторы.
export function purgeHistory(db, olderThanDays, nowMs = Date.now()) {
  const cut = new Date(nowMs - olderThanDays * 86_400_000).toISOString();
  const r = olderThanDays > 0
    ? db.prepare("DELETE FROM sessions WHERE state='ended' AND ended_at < ?").run(cut)
    : db.prepare("DELETE FROM sessions WHERE state='ended'").run();
  db.prepare('DELETE FROM session_operators WHERE session_id NOT IN (SELECT id FROM sessions)').run();
  return r.changes;
}

// Очистка журнала действий старше olderThanDays; 0 — весь журнал.
export function purgeAudit(db, olderThanDays, nowMs = Date.now()) {
  const cut = new Date(nowMs - olderThanDays * 86_400_000).toISOString();
  return (olderThanDays > 0
    ? db.prepare('DELETE FROM audit WHERE created_at < ?').run(cut)
    : db.prepare('DELETE FROM audit').run()).changes;
}

// События безопасности пишутся в журнал всегда, даже когда админ выключил
// журнал действий (ADR 0034): входы, пароли и 2FA, участники и приглашения,
// подключения к машинам без согласия (unattended), права машин и любые
// изменения самого журнала.
const AUDIT_ALWAYS_PREFIX = ['login.', 'totp.', 'member.', 'invite.', 'audit.', 'history.', 'security.'];
const AUDIT_ALWAYS = new Set([
  'logout', 'password.change', 'webhooks.config', 'retention.config', 'bootstrap.admin',
  'machine.claim', 'machine.claim.deny', 'machine.pin', 'machine.pin.locked', 'machine.pin.unlock',
  'machine.revoke', 'machine.delete', 'machine.power',
  // выпуск кода машины и регистрация агента (новый машинный токен) — тоже права (ревью 1.13)
  'machine.create', 'machine.register',
]);

export function isSecurityAction(action) {
  return AUDIT_ALWAYS.has(action) || AUDIT_ALWAYS_PREFIX.some((p) => action.startsWith(p));
}

export function auditLog(db, actorId, action, targetId, detail = {}) {
  if (!isSecurityAction(action) && getSetting(db, 'audit.enabled', '1') === '0') return;
  db.prepare(
    'INSERT INTO audit (actor_id, action, target_id, detail, created_at) VALUES (?,?,?,?,?)'
  ).run(actorId, action, targetId, JSON.stringify(detail), new Date().toISOString());
}
