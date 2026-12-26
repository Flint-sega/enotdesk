// Нативный ввод: доверенная граница. Валидация (protocol.mjs) обязательна до адаптера.
// Адаптеры через koffi (Windows SendInput / macOS CoreGraphics / Linux X11 XTest) подключаются
// лениво; при отсутствии koffi или недоступности API — инертный адаптер и честный статус.
// Wayland диагностируется как unsupported-control, не выдаётся за поддержку.

import { validateInputEvent } from './protocol.mjs';

// Калибровка скролла: протокол передаёт строки колеса (1 щелчок мыши ≈ 3 строки).
// Windows: WHEEL_DELTA = 120 на щелчок → 40 на строку.
export function linesToWinDelta(lines) {
  return Math.round(lines) * 40;
}

// X11: один щелчок колеса ≈ 3 строки; нулевая строка — ноль щелчков, меньшая — один.
export function linesToClicks(lines) {
  const n = Math.round(Math.abs(lines) / 3);
  return lines === 0 || !Number.isFinite(lines) ? 0 : Math.max(1, n);
}

// Инертный адаптер: ничего не делает, честно сообщает о недоступности и причине.
export function inertAdapter(reason = 'native-unavailable') {
  return { available: false, platform: 'inert', reason };
}

export function waylandAdapterProbe(env = process.env) {
  if (env.XDG_SESSION_TYPE === 'wayland' || env.WAYLAND_DISPLAY) {
    return { available: false, platform: 'linux-wayland', reason: 'wayland-unsupported-control' };
  }
  return null;
}

// Попытка загрузить koffi и собрать адаптер текущей ОС. Любая неудача — инертный
// режим с ЧЕСТНОЙ причиной (SAC/антивирус, ABI, пути portable — видно в статусе).
export function loadPlatformAdapter(koffi) {
  if (!koffi) return inertAdapter('koffi-missing');
  const wayland = waylandAdapterProbe();
  if (wayland) return wayland;
  try {
    if (process.platform === 'darwin') return macAdapter(koffi);
    if (process.platform === 'win32') return winAdapter(koffi);
    if (process.platform === 'linux') return x11Adapter(koffi);
  } catch (e) {
    // библиотеки ОС могут отсутствовать — честный отказ вместо падения
    return inertAdapter('adapter-error: ' + (e?.message ?? e));
  }
  return inertAdapter('unsupported-platform');
}

// macOS CoreGraphics: события мыши/клавиатуры в глобальных пикселях.
function macAdapter(koffi) {
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  const CGEventCreateMouseEvent = cg.func('void *CGEventCreateMouseEvent(void *, int, double, double, int)');
  const CGEventCreateKeyboardEvent = cg.func('void *CGEventCreateKeyboardEvent(void *, unsigned short, bool)');
  const CGEventSetFlags = cg.func('void CGEventSetFlags(void *, unsigned long)');
  const CGEventPost = cg.func('void CGEventPost(int, void *)');
  const CFRelease = cg.func('void CFRelease(void *)');
  const CGEventCreateScrollWheelEvent = cg.func('void *CGEventCreateScrollWheelEvent(void *, int, int, int)');
  const post = (ev) => { try { CGEventPost(0, ev); } finally { CFRelease(ev); } };
  const held = new Set();
  const lastPx = [0, 0]; // объявлен до использования, обновляется в move()
  const flags = () => {
    let f = 0;
    if (held.has('shift')) f |= 0x020000;
    if (held.has('control')) f |= 0x040000;
    if (held.has('alt')) f |= 0x080000;
    if (held.has('meta')) f |= 0x100000;
    return f;
  };
  // kCGEvent types: mouseMoved=5, leftDown/Up=1/2, rightDown/Up=3/4, other(middle)Down/Up=25/26
  const MOUSE_EVENT = { left: [1, 2], right: [3, 4], middle: [25, 26] };
  const MOUSE_BUTTON = { left: 0, right: 1, middle: 2 };
  const MAC_KEY = {
    a: 0x00, b: 0x0b, c: 0x08, d: 0x02, e: 0x0e, f: 0x03, g: 0x05, h: 0x04,
    i: 0x22, j: 0x26, k: 0x28, l: 0x25, m: 0x2e, n: 0x2d, o: 0x1f, p: 0x23,
    q: 0x0c, r: 0x0f, s: 0x01, t: 0x11, u: 0x20, v: 0x09, w: 0x0d, x: 0x07,
    y: 0x10, z: 0x06, '0': 0x1d, '1': 0x12, '2': 0x13, '3': 0x14, '4': 0x15,
    '5': 0x17, '6': 0x16, '7': 0x1a, '8': 0x1c, '9': 0x19,
    space: 0x31, enter: 0x24, tab: 0x30, escape: 0x35, backspace: 0x33, delete: 0x75, insert: 0x72,
    capslock: 0x39, numlock: 0x47, printscreen: 0x69,
    f1: 0x7a, f2: 0x78, f3: 0x63, f4: 0x76, f5: 0x60, f6: 0x61,
    f7: 0x62, f8: 0x64, f9: 0x65, f10: 0x6d, f11: 0x67, f12: 0x6f,
    arrowup: 0x7e, arrowdown: 0x7d, arrowleft: 0x7b, arrowright: 0x7c,
    home: 0x73, end: 0x77, pageup: 0x74, pagedown: 0x79,
    shift: 0x38, control: 0x3b, alt: 0x3a, meta: 0x37,
    '-': 0x1b, '=': 0x18, '.': 0x2f, ',': 0x2b, '/': 0x2c, ';': 0x29, "'": 0x27,
    '[': 0x21, ']': 0x1e, '\\': 0x2a, '`': 0x32,
  };
  return {
    available: true,
    platform: 'macos-coregraphics',
    accessibilityNote: 'требуется разрешение «Универсальный доступ»',
    move(pxX, pxY) {
      lastPx[0] = pxX;
      lastPx[1] = pxY;
      const ev = CGEventCreateMouseEvent(null, 5, pxX, pxY, MOUSE_BUTTON.left);
      // флаги и у мыши: shift-драг и модифицированные клики иначе теряются —
      // CGEvent уходит с flags=0 (ревью v0.4.6)
      CGEventSetFlags(ev, flags());
      post(ev);
    },
    button(btn, down, at) {
      const type = MOUSE_EVENT[btn]?.[down ? 0 : 1];
      if (type === undefined) return false;
      // №18: координаты клика приоритетнее lastPx от последнего move
      if (at) { lastPx[0] = at[0]; lastPx[1] = at[1]; }
      const ev = CGEventCreateMouseEvent(null, type, lastPx[0], lastPx[1], MOUSE_BUTTON[btn]);
      // shift-клик/ctrl-клик: флаги — поле самого CGEvent, без них клик
      // доходит немодифицированным (ревью v0.4.6)
      CGEventSetFlags(ev, flags());
      post(ev);
      return true;
    },
    key(k, down) {
      const code = MAC_KEY[k];
      if (code === undefined) return false;
      if (down) held.add(k); else held.delete(k);
      const ev = CGEventCreateKeyboardEvent(null, code, down);
      CGEventSetFlags(ev, flags());
      post(ev);
      return true;
    },
    // строки колеса, units=line(1), wheelCount=1, wheel1=-строки; знак инвертирован:
    // dy>0 (вниз) = прокрутка вниз. Раньше units=0 и значение попадало в 5-й аргумент —
    // скролл всегда давал 1 пиксель (ревью GLM-5.3 #3, confirmed пробой CGEvent-полей).
    // Горизонтальная ось (dx) через этот API на arm64 не выставляется — v1 не поддержана.
    scroll(dx, dy) {
      if (dy) post(CGEventCreateScrollWheelEvent(null, 1, 1, -Math.round(dy)));
    },
  };
}

// Windows SendInput через koffi.
function winAdapter(koffi) {
  const user32 = koffi.load('user32.dll');
  // ВАЖНО (ревью GLM-5.3 #2 + живой сеанс 26.09): у koffi 3 lib.func с ДВУМЯ
  // аргументами (прототип, {stdcall:true}) уходит в классический парсер
  // (имя, тип, параметры) и падает «Unexpected character '-' in type specifier».
  // Один аргумент — прототип-строка — парсится корректно (проверено koffi.proto);
  // на x64 Windows отдельное соглашение stdcall не требуется (единое ABI).
  const SendInput = user32.func('unsigned int SendInput(int, void *, int)');
  const SetCursorPos = user32.func('bool SetCursorPos(int, int)');
  const GetSystemMetrics = user32.func('int GetSystemMetrics(int)');
  // Прямоугольник окна по HWND (дефект №5): координаты ввода при окне-источнике
  // должны маппиться на окно, а не на весь дисплей. Именованный тип живёт в
  // общем реестре koffi на процесс: повторная регистрация бросает «Duplicate
  // type name», а winAdapter пересобирается после каждого resetAdapter —
  // глотаем только дубликат (ревью 28.09).
  try {
    koffi.struct('ENOT_WINDOW_RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
  } catch (e) {
    if (!/Duplicate type name/.test(e.message)) throw e;
  }
  const GetWindowRect = user32.func('int GetWindowRect(void *, _Out_ ENOT_WINDOW_RECT *)');
  const VK = { shift: 0x10, control: 0x11, alt: 0x12, meta: 0x5b, enter: 0x0d, tab: 0x09, escape: 0x1b, backspace: 0x08, space: 0x20, delete: 0x2e, insert: 0x2d, capslock: 0x14, numlock: 0x90, printscreen: 0x2c,
    f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75, f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
    home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, arrowup: 0x26, arrowdown: 0x28, arrowleft: 0x25, arrowright: 0x27,
    // VK_OEM_* (US-раскладка): пунктуация протокола (ревью GLM-5.3 v0.3.0 — раньше
    // дефис/точка/запятая и др. молча терялись: пароли/URL/e-mail не набрать)
    '-': 0xbd, '=': 0xbb, '.': 0xbe, ',': 0xbc, '/': 0xbf, ';': 0xba, "'": 0xde, '[': 0xdb, ']': 0xdd, '\\': 0xdc, '`': 0xc0 };
  // Расширенные клавиши (KEYEVENTF_EXTENDEDKEY): стрелки/навигация без флага
  // часть приложений трактует как numpad-двойники
  const VK_EXTENDED = new Set(['delete', 'insert', 'numlock', 'printscreen', 'home', 'end', 'pageup', 'pagedown', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright']);
  const VK_LETTERS = 0x41; // 'A'..'Z'
  const VK_NUMS = 0x30; // '0'..'9'
  const vkFor = (k) => {
    if (k.length === 1 && k >= 'a' && k <= 'z') return VK_LETTERS + (k.charCodeAt(0) - 97);
    if (k.length === 1 && k >= '0' && k <= '9') return VK_NUMS + Number(k);
    return VK[k];
  };
  let sendFails = 0; // нулевой возврат SendInput/SetCursorPos: инъекция заблокирована (UIPI и т.п.)
  const keyInput = (vk, down, extended) => {
    // x64-раскладка INPUT+KEYBDINPUT: type@0, wVk@8, wScan@10, dwFlags@12, time@16, extra@20.
    const buf = Buffer.alloc(40);
    buf.writeUInt32LE(1, 0); // INPUT_KEYBOARD
    buf.writeUInt16LE(vk, 8); // wVk
    buf.writeUInt16LE(0, 10); // wScan
    buf.writeUInt32LE((down ? 0 : 2) | (extended ? 4 : 0), 12); // KEYEVENTF_KEYUP | KEYEVENTF_EXTENDEDKEY
    return buf;
  };
  const mouseFlag = (btn, down) => {
    const map = { left: [2, 4], right: [8, 16], middle: [32, 64] };
    return map[btn][down ? 0 : 1];
  };
  const mouseInput = (flag) => {
    // x64-раскладка INPUT+MOUSEINPUT: type@0, dx@8, dy@12, mouseData@16, dwFlags@20, time@24, dwExtraInfo@32.
    // Ранее dwFlags писался на 8 (в поле dx) — клики уходили с нулевыми флагами
    // и не нажимались вовсе (живой сеанс 26.09, машина владельца).
    const buf = Buffer.alloc(40);
    buf.writeUInt32LE(0, 0); // INPUT_MOUSE
    buf.writeUInt32LE(0, 8); // dx
    buf.writeUInt32LE(0, 12); // dy
    buf.writeUInt32LE(0, 16); // mouseData
    buf.writeUInt32LE(flag, 20); // dwFlags
    return buf;
  };
  const sendOne = (buf) => { if (!SendInput(1, buf, 40)) sendFails++; };
  // Последняя позиция курсора от move(): фолбэк для кнопок без координат.
  // NC-области заголовка («свернуть»/«закрыть») взводятся по WM_MOUSEMOVE, и
  // «голый» down/up сразу после SetCursorPos окном игнорируется (живой сеанс
  // 28.09: клик по «–» срабатывал только после локального движения мыши на хосте).
  let lastX = null;
  let lastY = null;
  // Абсолютные координаты SendInput нормированы на весь виртуальный стол
  // (SM_X/Y/CX/CYVIRTUALSCREEN = 76..79): мониторы с отрицательными координатами.
  const absButtonPacket = (flag) => {
    const vsX = GetSystemMetrics(76);
    const vsY = GetSystemMetrics(77);
    const vsW = GetSystemMetrics(78);
    const vsH = GetSystemMetrics(79);
    const nx = vsW > 1 ? Math.round(((lastX - vsX) * 65535) / (vsW - 1)) : 0;
    const ny = vsH > 1 ? Math.round(((lastY - vsY) * 65535) / (vsH - 1)) : 0;
    const buf = Buffer.alloc(80); // два INPUT по 40: [абсолютный move][кнопка]
    buf.writeUInt32LE(0, 0); // INPUT_MOUSE
    buf.writeUInt32LE(nx >>> 0, 8); // dx
    buf.writeUInt32LE(ny >>> 0, 12); // dy
    buf.writeUInt32LE(0xc001, 20); // MOUSEEVENTF_MOVE|ABSOLUTE|VIRTUALDESK
    buf.writeUInt32LE(0, 40); // второй INPUT_MOUSE
    buf.writeUInt32LE(flag, 60); // dwFlags кнопки
    return buf;
  };
  return {
    available: true,
    platform: 'windows-sendinput',
    get failCount() { return sendFails; },
    move(pxX, pxY) {
      lastX = Math.round(pxX);
      lastY = Math.round(pxY);
      if (!SetCursorPos(lastX, lastY)) sendFails++;
    },
    button(btn, down, at) {
      const flag = mouseFlag(btn, down);
      // №18 (ретест 28–29.09, регресс №10): координаты КЛИКА приоритетнее
      // lastX/lastY от последнего move — потерянный/протроттленный move больше
      // не телепортирует курсор по устаревшей позиции («клик уезжал на крестик»)
      if (at) {
        lastX = Math.round(at[0]);
        lastY = Math.round(at[1]);
      }
      if (lastX != null && lastY != null) {
        // SendInput возвращает число внедрённых событий: из 2 должен быть 2 —
        // частичный сбой (move прошёл, кнопка заблокирована UIPI) тоже сбой.
        if (SendInput(2, absButtonPacket(flag), 40) !== 2) sendFails++;
      } else {
        sendOne(mouseInput(flag));
      }
    },
    windowRect(hwnd) {
      try {
        const rect = {};
        if (!GetWindowRect(BigInt(hwnd), rect)) return null;
        const w = rect.right - rect.left;
        const h = rect.bottom - rect.top;
        if (w <= 0 || h <= 0) return null;
        // Минимизированное окно Win32 уезжает в (-32000,-32000) с w/h>0 —
        // инъекция по такому прямоугольнику уходила бы за экран (ревью 28.09).
        if (rect.left < -30000 || rect.top < -30000) return null;
        return { x: rect.left, y: rect.top, w, h };
      } catch { return null; }
    },
    key(k, down) {
      const vk = vkFor(k);
      if (vk === undefined) return false;
      sendOne(keyInput(vk, down, VK_EXTENDED.has(k)));
      return true;
    },
    scroll(dx, dy) {
      if (dy) { const buf = Buffer.alloc(40); buf.writeUInt32LE(0, 0); buf.writeInt32LE(-linesToWinDelta(dy), 16); buf.writeUInt32LE(0x0800, 20); sendOne(buf); }
      if (dx) { const buf = Buffer.alloc(40); buf.writeUInt32LE(0, 0); buf.writeInt32LE(linesToWinDelta(dx), 16); buf.writeUInt32LE(0x1000, 20); sendOne(buf); }
    },
  };
}

// Linux X11 через XTest (libX11/libXtst), только X11 — Wayland отсеян раньше.
function x11Adapter(koffi) {
  const x11 = koffi.load('libX11.so.6');
  const xtst = koffi.load('libXtst.so.6');
  const XOpenDisplay = x11.func('void *XOpenDisplay(const char *)');
  const XCloseDisplay = x11.func('int XCloseDisplay(void *)');
  const XFlush = x11.func('int XFlush(void *)');
  const XStringToKeysym = x11.func('unsigned long XStringToKeysym(const char *)');
  const XKeysymToKeycode = x11.func('int XKeysymToKeycode(void *, unsigned long)');
  const XDefaultScreen = x11.func('int XDefaultScreen(void *)');
  const XDisplayWidth = x11.func('int XDisplayWidth(void *, int)');
  const XDisplayHeight = x11.func('int XDisplayHeight(void *, int)');
  const XTestFakeButtonEvent = xtst.func('int XTestFakeButtonEvent(void *, unsigned int, int, unsigned long)');
  const XTestFakeKeyEvent = xtst.func('int XTestFakeKeyEvent(void *, unsigned int, int, unsigned long)');
  const XTestFakeMotionEvent = xtst.func('int XTestFakeMotionEvent(void *, int, int, int, unsigned long)');
  const dpy = XOpenDisplay(null);
  if (!dpy) return { available: false, platform: 'linux-x11', reason: 'x11-display-unavailable' };
  // XFlush после каждого фейка (как xdotool): без него XTest-запросы копятся
  // в исходящем буфере Xlib — адаптер не читает X-события, буфер сбрасывается
  // только при заполнении, и ввод доезжает пачками спустя десятки секунд
  // (ревью v0.4.6, medium)
  const flush = () => { try { XFlush(dpy); } catch { /* дисплей уже закрыт */ } };
  const KEYSYM = {
    space: 'space', enter: 'Return', tab: 'Tab', escape: 'Escape', backspace: 'BackSpace', delete: 'Delete', insert: 'Insert',
    capslock: 'Caps_Lock', numlock: 'Num_Lock', printscreen: 'Print',
    f1: 'F1', f2: 'F2', f3: 'F3', f4: 'F4', f5: 'F5', f6: 'F6',
    f7: 'F7', f8: 'F8', f9: 'F9', f10: 'F10', f11: 'F11', f12: 'F12',
    arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right', home: 'Home', end: 'End', pageup: 'Page_Up', pagedown: 'Page_Down',
    shift: 'Shift_L', control: 'Control_L', alt: 'Alt_L', meta: 'Super_L',
    // X11 keysym-имена пунктуации: XStringToKeysym('-') возвращает 0, нужно 'minus' и т.д.
    '-': 'minus', '=': 'equal', '.': 'period', ',': 'comma', '/': 'slash', ';': 'semicolon',
    "'": 'apostrophe', '[': 'bracketleft', ']': 'bracketright', '\\': 'backslash', '`': 'grave',
  };
  const BTN = { left: 1, middle: 2, right: 3 };
  return {
    available: true,
    platform: 'linux-x11',
    move(pxX, pxY) { XTestFakeMotionEvent(dpy, -1, Math.round(pxX), Math.round(pxY), 0); flush(); },
    button(btn, down, at) {
      // №18: XTest-кнопка жмёт в текущей позиции курсора — при координатах клика
      // сначала двигаем указатель в точку цели
      if (at) XTestFakeMotionEvent(dpy, -1, Math.round(at[0]), Math.round(at[1]), 0);
      XTestFakeButtonEvent(dpy, BTN[btn], down ? 1 : 0, 0);
      flush();
    },
    key(k, down) {
      const name = KEYSYM[k] ?? (k.length === 1 ? k : undefined);
      if (!name) return false;
      const kc = XKeysymToKeycode(dpy, XStringToKeysym(name));
      if (!kc) return false;
      XTestFakeKeyEvent(dpy, kc, down ? 1 : 0, 0);
      flush();
      return true;
    },
    scroll(dx, dy) {
      // строки → щелчки X11 (4/5 — вертикаль, 6/7 — горизонталь)
      const clicks = linesToClicks(dy);
      for (let i = 0; i < clicks; i++) { XTestFakeButtonEvent(dpy, dy > 0 ? 5 : 4, 1, 0); XTestFakeButtonEvent(dpy, dy > 0 ? 5 : 4, 0, 0); }
      const hclicks = linesToClicks(dx);
      for (let i = 0; i < hclicks; i++) { XTestFakeButtonEvent(dpy, dx > 0 ? 7 : 6, 1, 0); XTestFakeButtonEvent(dpy, dx > 0 ? 7 : 6, 0, 0); }
      flush();
    },
    // Размер дисплея нужен агент-режиму (v0.6.4): масштабирование нормализованных
    // координат оператора идёт по нему — attended-сеанс берёт bounds из Electron
    // screen, у службы его нет.
    size() {
      try {
        return { width: XDisplayWidth(dpy, XDefaultScreen(dpy)), height: XDisplayHeight(dpy, XDefaultScreen(dpy)) };
      } catch { return null; } // дисплей мог закрыться
    },
    close() { XCloseDisplay(dpy); },
  };
}

export function createNativeInput({ adapter, koffi = null, getAdapter = null, maxPerWindow = 300, windowMs = 1000 } = {}) {
  // Адаптер (и загрузка koffi вместе с ним) резолвится лениво: status() её не форсирует,
  // первый реальный ввод или load() на старте host-сеанса — форсируют.
  let ad = adapter ?? null;
  const resolveAdapter = () => (ad ??= getAdapter ? getAdapter() : loadPlatformAdapter(koffi));
  const held = new Set(); // кнопки
  const heldKeys = new Set();
  let count = 0;
  let windowStart = 0;

  function throttled() {
    const now = Date.now();
    if (now > windowStart + windowMs) { windowStart = now; count = 0; }
    count += 1;
    return count > maxPerWindow;
  }

  return {
    // Явная подготовка нативного ввода (старт host-сеанса); status() её не выполняет.
    load: resolveAdapter,
    status: () => {
      if (!ad) {
        // Честно: не проверено — не заявляем ни доступность, ни недоступность
        return { available: false, platform: 'unknown', reason: 'native-not-checked', note: null, checked: false };
      }
      return {
        available: !!ad.available,
        platform: ad.platform ?? 'unknown',
        reason: ad.reason ?? null,
        note: ad.accessibilityNote ?? null,
        checked: true,
        failCount: ad.failCount ?? 0, // сколько инъекций ОС отклонила (UIPI и т.п.)
      };
    },
    // bounds: {width,height} в физических пикселях выбранного дисплея + originX/originY —
    // смещение дисплея на виртуальном столе (не-основной монитор), x/y нормализованы 0..1
    dispatch(ev, bounds) {
      const v = validateInputEvent(ev);
      if (!v.ok) return { ok: false, reason: `invalid:${v.reason}` };
      resolveAdapter();
      if (!ad.available) return { ok: false, reason: 'native-unavailable' };
      if (throttled()) return { ok: false, reason: 'throttled' };
      switch (ev.type) {
        case 'move': {
          const px = Math.round(ev.x * (bounds?.width ?? 0) + (bounds?.originX ?? 0));
          const py = Math.round(ev.y * (bounds?.height ?? 0) + (bounds?.originY ?? 0));
          ad.move(px, py);
          return { ok: true };
        }
        case 'button': {
          if (ev.down) held.add(ev.button); else held.delete(ev.button);
          // №18: кнопка несёт координаты клика — пакет [абс-move][кнопка] идёт
          // в точку ЦЕЛИ, а не по lastX/lastY последнего move. Без bounds
          // координаты не считаются — фолбэк на lastX/lastY (end() и старики)
          let at = null;
          if (bounds && ev.x != null && ev.y != null) {
            at = [
              Math.round(ev.x * bounds.width + (bounds.originX ?? 0)),
              Math.round(ev.y * bounds.height + (bounds.originY ?? 0)),
            ];
          }
          ad.button(ev.button, ev.down, at);
          return { ok: true };
        }
        case 'key':
          if (ev.down) heldKeys.add(ev.key); else heldKeys.delete(ev.key);
          // адаптер честно сообщает неподдерживаемую клавишу (win: пунктуация вне VK-карты)
          if (ad.key(ev.key, ev.down) === false) return { ok: false, reason: 'key-unsupported' };
          return { ok: true };
        case 'scroll':
          ad.scroll(ev.dx, ev.dy);
          return { ok: true };
        default:
          return { ok: false, reason: 'invalid:type' };
      }
    },
    // Завершение сеанса: отпустить всё зажатое, даже без парных up.
    end() {
      if (!ad) return; // нечего отпускать и незачем грузить модуль
      for (const b of [...held]) { try { ad.button(b, false); } catch { /* адаптер мог отвалиться */ } }
      for (const k of [...heldKeys]) { try { ad.key(k, false); } catch { /* см. выше */ } }
      held.clear();
      heldKeys.clear();
    },
    // Сброс кэша адаптера (между сеансами): если в прошлый раз koffi не поднялся —
    // например, «Фильтр безопасности Windows» блокировал неподписанный koffi.node,
    // а потом пользователь нажал «Разрешить доступ» — следующий сеанс пробует снова,
    // вместо навсегда закэшированного инертного режима.
    resetAdapter() { ad = null; },
    // Размер дисплея для масштабирования координат (агент-режим v0.6.4): attended
    // берёт bounds из Electron screen, у службы его нет — агент берёт их из самого
    // адаптера (X11). null — адаптера/size нет или запрос не удался.
    bounds() {
      resolveAdapter();
      if (!ad || typeof ad.size !== 'function') return null;
      try { return ad.size(); } catch { return null; }
    },
    // Прямоугольник окна по HWND (win-only; null — не удалось/платформа другая).
    // Для координат ввода при окне-источнике (дефект №5).
    windowRect(hwnd) {
      resolveAdapter();
      if (!ad || typeof ad.windowRect !== 'function') return null;
      try { return ad.windowRect(hwnd); } catch { return null; }
    },
  };
}
