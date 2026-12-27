// Самодиагностика подключения и безопасный экспорт отчёта (ADR 0044).
// Чистый ESM-модуль без зависимостей от Node/Electron: маскирует все известные
// токены, пароли, куки и секреты перед выводом в буфер или файл.

const SECRET_PATTERNS = [
  // Deep-link и URL-фрагменты/параметры с одноразовыми токенами
  [/(enotdesk:\/\/[^"'\\\s]*?[?&#](?:t|token)=)[^"'\\\s&]+/gi, '$1<masked>'],
  [/([?&#](?:guest|join|token|t|access_token|refresh_token|password|pass|pin|code|secret)=)[^"'\\\s&]+/gi, '$1<masked>'],
  // Userinfo-креды в URL (scheme://user:pass@host)
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, '$1<masked>$2'],
  // HTTP-заголовки и Bearer
  [/(\bAuthorization\s*:\s*Bearer\s+)[^\s"',;]+/gi, '$1<masked>'],
  [/(\bAuthorization\s*:\s*(?:Basic|Token)\s+)[^\s"',;]+/gi, '$1<masked>'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, '$1<masked>'],
  [/(\b(?:Set-Cookie|Cookie|X-Api-Key)\s*:\s*)[^\r\n]+/gi, '$1<masked>'],
  // JSON-поля с секретами (включая экранированные кавычки внутри значения)
  [/("(?:hostToken|claimToken|authToken|refreshToken|accessToken|inviteToken|guestToken|joinToken|machineToken|agentToken|token|password|pass|secret|pin|totp|credential|apiKey|api_key|access_token|refresh_token|client_secret)"\s*:\s*")(?:\\.|[^"\\])*(")/gi, '$1<masked>$2'],
  // Переменные окружения / key=value
  [/(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|AGENT_CODE)=)[^\s"']+/g, '$1<masked>'],
];

export function maskDiagnosticsText(raw) {
  let out = String(raw ?? '');
  for (const [re, rep] of SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}

export function sanitizeUrlForReport(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? ''));
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return maskDiagnosticsText(String(rawUrl ?? '—')).slice(0, 120);
  }
}

export function tailLogLines(rawText, { maxLines = 60, maxChars = 16_000 } = {}) {
  const str = String(rawText ?? '');
  if (!str) return '';
  const lines = str.replace(/\r\n/g, '\n').split('\n');
  const sliced = lines.slice(-maxLines).join('\n').trim();
  const masked = maskDiagnosticsText(sliced);
  return masked.length > maxChars ? `…\n${masked.slice(-maxChars)}` : masked;
}

const LABELS = {
  ru: {
    header: '=== Отчёт диагностики EnotDesk ===',
    generated: 'Сформирован',
    app: 'Приложение',
    system: 'Система',
    server: 'Сервер',
    checks: '--- Проверки ---',
    perms: '--- Права ОС и ввод ---',
    bootLog: '--- Журнал запуска (последние строки, секреты скрыты) ---',
    emptyLog: '(журнал пуст или недоступен)',
    status: { ok: 'OK', warn: 'ВНИМАНИЕ', fail: 'ОШИБКА', info: 'ИНФО' },
  },
  en: {
    header: '=== EnotDesk Diagnostics Report ===',
    generated: 'Generated',
    app: 'Application',
    system: 'System',
    server: 'Server',
    checks: '--- Checks ---',
    perms: '--- OS Permissions & Input ---',
    bootLog: '--- Boot log (recent lines, secrets masked) ---',
    emptyLog: '(log is empty or unavailable)',
    status: { ok: 'OK', warn: 'WARN', fail: 'FAIL', info: 'INFO' },
  },
};

export function formatDiagnosticsReport(snapshot, locale = 'ru') {
  const L = LABELS[locale === 'en' ? 'en' : 'ru'];
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const lines = [
    L.header,
    `${L.generated}: ${s.generatedAt || new Date().toISOString()}`,
    `${L.app}: EnotDesk v${s.version || '?'} (Electron ${s.electron || '?'}, Node ${s.node || '?'}, locale=${s.locale || '?'}, theme=${s.theme || '?'})`,
    `${L.system}: ${s.platform || '?'} ${s.arch || '?'} (${s.osRelease || '?'}), displays=${s.displaysCount ?? '?'}`,
    `${L.server}: ${sanitizeUrlForReport(s.serverUrl)}${s.allowInsecureHttp ? ' [allowInsecureHttp]' : ''}`,
    '',
    L.checks,
  ];

  const checks = Array.isArray(s.checks) ? s.checks : [];
  for (const c of checks) {
    const tag = L.status[c.status] || L.status.info;
    const ms = Number.isFinite(c.latencyMs) ? ` (${Math.round(c.latencyMs)} ms)` : '';
    const detail = c.detail ? ` — ${maskDiagnosticsText(c.detail)}` : '';
    lines.push(`[${tag}] ${c.label || c.id}${ms}${detail}`);
  }

  const p = s.permissions && typeof s.permissions === 'object' ? s.permissions : {};
  lines.push('', L.perms);
  lines.push(`platform=${p.platform ?? s.platform ?? '?'} wayland=${Boolean(p.wayland)} screenCapture=${p.screenCapture ?? 'n/a'} accessibility=${p.accessibility ?? 'n/a'}`);
  if (p.nativeInput) {
    lines.push(`nativeInput: available=${Boolean(p.nativeInput.available)} checked=${Boolean(p.nativeInput.checked)} backend=${p.nativeInput.platform ?? 'n/a'} reason=${p.nativeInput.reason ?? 'none'}`);
  }

  lines.push('', L.bootLog);
  const logTail = tailLogLines(s.bootLogTail ?? '');
  lines.push(logTail || L.emptyLog);

  return `${lines.join('\n')}\n`;
}
