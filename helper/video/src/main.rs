// enotdesk-video: unattended video helper (ADR 0027).
//
// DXGI duplication capture of the console desktop -> JPEG -> named pipe to the
// Node service; mouse/keyboard/wake/sleep/quality commands arrive on the same
// pipe. Started by the service (SYSTEM) inside the logged-on console session
// with the session token -- the RustDesk mechanics: the heavy capture and input
// injection live in a user-session process, because session 0 cannot see the
// console desktop.
//
// House rules: no panics anywhere (mutexes are poisoned-tolerant, all errors
// surface in status.lastErr / the exit event), stdout carries only ASCII JSON
// diagnostic events, the one-time token gates the pipe.

mod keys;
mod proto;
mod win;

use proto::Json;
use windows::Win32::System::Power::{
    SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
};
use std::fs::File;
use std::io::{Read, Write as _};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PIPE_NAME: &str = r"\\.\pipe\enotdesk-video";

// Protocol guards: commands are tiny JSON documents; anything bigger is junk.
const MAX_CMD_PAYLOAD: usize = 4096;

// Capture tuning.
const FRAME_TARGET_W: u32 = 1280; // downscale target width (no upscale below it)
const ACQUIRE_TIMEOUT_MS: u32 = 100; // AcquireNextFrame poll window

// Recovery ladders (RustDesk mechanics, ADR 0027). GDI switch triggers
// (spec revision 2): (а) dup-fail and (б-v2) black-frames, both one-time per
// process. A zero-frame idle desktop is NORMAL (a static screen produces no
// DDA frames at all, ADR 0027) and NEVER switches -- the target disease of
// (б-v2) is BLACK DDA (Basic Display Adapter VMs deliver real, solid-black
// frames and wake restores nothing). DDA that worked with visible content
// keeps its existing DXGI ladders verbatim (dup-fail -> Fatal at 50, timeout
// wake watchdog), so a lock screen / UAC / dark panel on a healthy machine
// never downgrades to GDI stale-framebuffer video.
const ACCESS_LOST_WINDOW: Duration = Duration::from_secs(10);
const ACCESS_LOST_MAX: usize = 3; // more recreations than this in the window -> honest exit
const SEED_AFTER: Duration = Duration::from_millis(1500); // стартовый кадр GDI, если DXGI молчит
const TIMEOUT_WAKE_AFTER: Duration = Duration::from_secs(5); // consecutive timeouts -> wake display
const WAKE_THROTTLE: Duration = Duration::from_secs(5); // wake attempts at least this far apart
const DUP_FAIL_GIVE_UP: u32 = 50; // ~10 s of 200 ms retries -> honest exit (the ever-framed path)
const DUP_FAIL_GDI_SWITCH: u32 = 5; // never-framed only: consecutive make_dup failures
const DUP_FAIL_SWITCH_MIN: Duration = Duration::from_secs(5); // never-framed only: streak must span this long since the first failure
const BLACK_STREAK_SWITCH: u32 = 10; // б-v2: consecutive delivered DDA frames that are all black -> switch
const BLACK_GRACE_AFTER_DUP: Duration = Duration::from_secs(2); // D2: fresh-dup grace before black frames count (recreation noise)
const OTHER_ERR_GIVE_UP: u32 = 50; // ~5 s of 100 ms backoffs -> honest exit

// D10.1: an operator input command within INPUT_ACTIVE_WINDOW marks the
// session as actively driven; auto-nudges fire at most once per
// AUTONUDGE_CADENCE while that holds (ADR 0027 addendum-2, owner-approved).
const INPUT_ACTIVE_WINDOW: Duration = Duration::from_secs(10);
const AUTONUDGE_CADENCE: Duration = Duration::from_secs(4);
// D3: период пер-событийной перепроверки имён десктопов (не чаще 1/с).
const DESKTOP_RECHECK_PERIOD: Duration = Duration::from_secs(1);

// Periods.
const STATUS_PERIOD: Duration = Duration::from_secs(2);
const TICK_PERIOD: Duration = Duration::from_secs(10);

// Input probe (D4, spec rev 3): stdout log throttle for {"ev":"probe"}
// lines. Probes are manual in this revision, but a burst of them must not
// flood the log.
const PROBE_LOG_THROTTLE: Duration = Duration::from_secs(3);

// X3 step 0 (spec rev 3): the unconditional cmd-mouse success trace returns
// ONLY behind this env flag. Unconditional, it accumulated input latency at
// operator cadence and was removed in 0b419b3; the W-U7 diagnostic signature
// ("SendInput TRUE, cursor does not move") is invisible without it. Default
// (flag unset): silent, exactly as shipped since 0b419b3. Read once at
// startup. pub(crate): win.rs gates the per-encode-step trace on it too.
pub(crate) static VIDEO_TRACE: AtomicBool = AtomicBool::new(false);

// D9 (ADR 0027 addendum-2): master switch of the unresponsive-detection
// machinery — product auto-nudges now, the input-dead-video trigger when it
// lands. Env ENOT_VIDEO_UNRESPONSIVE=0 turns it OFF; unset/anything else = ON.
static UNRESPONSIVE: AtomicBool = AtomicBool::new(true);

// Exit codes (documented in README.md).
const EXIT_OK: i32 = 0;
const EXIT_STARTUP: i32 = 1;
// Capture fatal: since the GDI fallback exists, this means both DXGI and GDI
// failed to initialize, or capture errors persist in the active mode.
const EXIT_CAPTURE_FATAL: i32 = 2;
const EXIT_AUTH: i32 = 3;

// ---------------------------------------------------------------------------
// Shared state between the capture loop (writer) and the pipe reader thread
// ---------------------------------------------------------------------------

struct Shared {
    jpeg_q: Mutex<f32>, // 40..90 (stored as the raw quality, divided by 100 at encode)
    max_fps: Mutex<u32>, // 1..=60
    display_off: AtomicBool,
    fps: AtomicU64, // frames per second, updated at each status tick
    last_err: Mutex<String>,
    broken: AtomicBool,    // pipe connection is gone
    auth_fail: AtomicBool, // hello token mismatch -> hard exit
    // Set by the reader thread once the hello token is verified. Frames and
    // STATUS documents leave the helper only while it is true (audit P1-1:
    // before that, zero bytes go down the pipe).
    authenticated: AtomicBool,
    stop: AtomicBool,
    state: Mutex<String>,  // "waiting" | "live" (stdout tick)
    mode: Mutex<&'static str>, // "dxgi" | "gdi" (status doc + stdout tick)
    // Any frame ever delivered to the pipe in this process (both capture
    // modes, black frames included -- delivery, not content). Gates the
    // dup-fail GDI switch trigger (а) only: once true, DDA demonstrably
    // produced frames and its old 50-failure ladder applies; the black-frames
    // trigger (б-v2) deliberately does NOT depend on it (delivered black
    // frames are exactly the disease it detects).
    ever_framed: AtomicBool,
    // Input probe (D4/D6, spec rev 3). probe_last is the outcome of the last
    // probe ("-" = never run, "ok" = verified move, "frozen" = position did
    // not follow the nudge); it persists across status windows. probe_window
    // counts verified probes in the CURRENT status window; the capture
    // thread resets it at each STATUS write alongside frames_window.
    probe_last: Mutex<&'static str>,
    probe_window: AtomicU64,
    // Window snapshots for the stdout ticker (a separate thread that cannot
    // see capture_session locals): published at each STATUS write together
    // with shared.fps. pr = frames encoded in the window (both capture
    // modes), empty = DXGI empty acquisitions (stays 0 in GDI mode),
    // vp = verified probes in the window.
    pr_pub: AtomicU64,
    empty_pub: AtomicU64,
    vp_pub: AtomicU64,
    // D10.1: watermark of the last operator input command (mouse/key/wheel) —
    // the auto-nudge thread fires only while this is fresh. uac/locked are
    // snapshots published by the status cycle, so the nudge thread performs no
    // Win32 calls of its own (plan D4 discipline).
    input_at: Mutex<Option<Instant>>,
    uac: AtomicBool,
    locked: AtomicBool,
    input_blocked: AtomicBool,
    monitor_index: AtomicU32,
    wanted_monitor: AtomicU32,
    monitor_count: AtomicU32,
    monitor_dirty: AtomicBool,
    monitor_rect: Mutex<(i32, i32, i32, i32)>,
}

impl Shared {
    fn new() -> Shared {
        Shared {
            jpeg_q: Mutex::new(70.0), // spec default
            max_fps: Mutex::new(24),
            display_off: AtomicBool::new(false),
            fps: AtomicU64::new(0),
            last_err: Mutex::new(String::new()),
            broken: AtomicBool::new(false),
            auth_fail: AtomicBool::new(false),
            authenticated: AtomicBool::new(false),
            stop: AtomicBool::new(false),
            state: Mutex::new("starting".into()),
            mode: Mutex::new("dxgi"),
            ever_framed: AtomicBool::new(false),
            probe_last: Mutex::new("-"),
            probe_window: AtomicU64::new(0),
            pr_pub: AtomicU64::new(0),
            empty_pub: AtomicU64::new(0),
            vp_pub: AtomicU64::new(0),
            input_at: Mutex::new(None),
            uac: AtomicBool::new(false),
            locked: AtomicBool::new(false),
            input_blocked: AtomicBool::new(false),
            monitor_index: AtomicU32::new(0),
            wanted_monitor: AtomicU32::new(0),
            monitor_count: AtomicU32::new(1),
            monitor_dirty: AtomicBool::new(false),
            monitor_rect: Mutex::new((0, 0, 0, 0)),
        }
    }
}

fn set_state(shared: &Shared, s: &str) {
    *shared.state.lock().unwrap_or_else(|p| p.into_inner()) = s.to_string();
}

fn set_mode(shared: &Shared, m: &'static str) {
    *shared.mode.lock().unwrap_or_else(|p| p.into_inner()) = m;
}

fn mode(shared: &Shared) -> &'static str {
    *shared.mode.lock().unwrap_or_else(|p| p.into_inner())
}

fn set_last_err(shared: &Shared, msg: &str) {
    *shared.last_err.lock().unwrap_or_else(|p| p.into_inner()) = msg.to_string();
}

fn display_off(shared: &Shared) -> bool {
    shared.display_off.load(Ordering::Relaxed)
}

/// Keep stdout ASCII-only: every dynamic string goes through this.
fn ascii(s: &str) -> String {
    s.chars()
        .map(|c| if (c as u32) < 0x80 { c } else { '?' })
        .collect()
}

fn log_line(line: &str) {
    use std::io::Write as _;
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
    // Mirror to a file: the service spawns us DETACHED (stdout is lost), and
    // the tick/err lines are the only helper-side telemetry (v0.6.0 приёмка).
    // TEMP is absent in the service-built environment — ProgramData is the
    // directory the rest of EnotDesk already uses (svc-diag).
    // Links in place of the folder or the file mean no file log (P2-5,
    // win::open_journal). The service closes %ProgramData%\EnotDesk to SYSTEM
    // and Administrators, so a helper on the user token (fallback path) logs
    // to its own TEMP instead.
    let primary = std::env::var("ProgramData").ok().map(|d| format!("{d}\\EnotDesk"));
    let fallback = std::env::var("TEMP").ok();
    for dir in primary.into_iter().chain(fallback) {
        if let Some(mut f) = win::open_journal(&dir, "enotdesk-video.log") {
            let _ = writeln!(f, "{line}");
            break;
        }
    }
}

fn log_exit(code: i32, err: &str) {
    log_line(&format!(
        "{{\"ev\":\"exit\",\"code\":{code},\"err\":\"{}\"}}",
        proto::jstr(&ascii(err))
    ));
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

fn main() {
    let code = match run() {
        Ok(c) => c,
        Err(e) => {
            log_exit(EXIT_STARTUP, &e);
            EXIT_STARTUP
        }
    };
    std::process::exit(code);
}

fn run() -> Result<i32, String> {
    // The service passes the one-time pipe token as --token <hex> on the command
    // line (v0.6 fix): the helper is spawned DETACHED_PROCESS with no stdin, so
    // the original stdin handshake could never deliver it. The command line of a
    // process is visible only within the same trust domain as the default pipe
    // ACL (same-session/same-user), which is the v1 boundary recorded in the
    // helper README.
    let mut token_value = String::new();
    let mut pipe_name = PIPE_NAME.to_string();
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == "--token" {
            token_value = args.next().unwrap_or_default();
        } else if a == "--pipe" {
            pipe_name = args.next().unwrap_or_default();
        }
    }
    let token = Arc::new(token_value.trim().to_string());
    if token.is_empty() {
        return Err("no --token argument".into());
    }
    // Ревью безопасности 22.10 (P1-1): имя пайпа служба задаёт на каждый запуск
    // (`enotdesk-video-<hex>`); без `--pipe` — прежнее фиксированное имя, только
    // для ручной диагностики. Любое другое имя — честный отказ.
    if pipe_name != PIPE_NAME && !valid_pipe_name(&pipe_name) {
        return Err("bad --pipe argument".into());
    }

    // Ревью cf10598 (W-5): якорь индикатора блокировки снимается ЗДЕСЬ, до
    // спавна любых потоков, на главном потоке — сейчас он не приаттачен
    // (attach делают только input- и capture-потоки, причём ПОСЛЕ этой точки:
    // capture-поток под ENOT_VIDEO_FOLLOW аттачится позже, в capture_session;
    // наследует десктоп СОЗДАВШЕГО потока, т.е. стартовый десктоп процесса
    // (lpDesktop "winsta0\default" в client/lib/session-spawn.mjs). Якорь,
    // снятый позже с приаттаченного capture-потока, под залоченной консолью
    // был бы "Winlogon" навсегда (OnceLock) и locked инвертировался бы на
    // весь сеанс. Неуспех не фатален: лог ниже, деградация — win.rs
    // desktop_anchor_name (поздний якорь там помечен как возможный
    // отравленный).
    if !win::init_input_desktop_anchor() {
        log_line("{\"ev\":\"desktop-anchor\",\"init\":\"failed\"}");
    }

    let shared = Arc::new(Shared::new());
    // Сторож первого клиента (P2-3): служба подключается за секунды после
    // спавна; если за FIRST_CLIENT_TIMEOUT аутентифицированного клиента так и
    // не было (служба умерла между спавном и подключением), хелпер выходит сам.
    {
        std::thread::Builder::new()
            .name("first-client-watchdog".into())
            .spawn(move || {
                std::thread::sleep(FIRST_CLIENT_TIMEOUT);
                if !EVER_AUTHENTICATED.load(Ordering::SeqCst) {
                    log_exit(EXIT_OK, "no authenticated client within first-client timeout");
                    std::process::exit(EXIT_OK);
                }
            })
            .map_err(|e| format!("first-client watchdog: {e}"))?;
    }
    // X3 step 0 (spec rev 3): the diagnostic mouse trace is opt-in via the
    // environment. Read once, before any thread that could log it.
    VIDEO_TRACE.store(
        std::env::var("ENOT_VIDEO_TRACE").map_or(false, |v| !v.is_empty()),
        Ordering::Relaxed,
    );
    // D9: "0" выключает всю машинерию unresponsive-детекции (авто-нуджи
    // сейчас; триггер input-dead-video, когда приземлится). Дефолт — включено.
    UNRESPONSIVE.store(
        std::env::var("ENOT_VIDEO_UNRESPONSIVE").map_or(true, |v| v.trim() != "0"),
        Ordering::Relaxed,
    );
    // v0.6 fix (review): operator-requested privacy sleep must survive the
    // stuck-display watchdog (which wakes the panel after 5 s of silence).
    let privacy_sleep = Arc::new(AtomicBool::new(false));
    spawn_ticker(shared.clone());

    // Ввод исполняет ОТДЕЛЬНЫЙ поток, первым делом подключающийся к
    // input-десктопу с правами записи: хэндл десктопа, унаследованный от
    // CreateProcessAsUserW, бывает без DESKTOP_WRITEOBJECTS — тогда SendInput
    // «успешен», а курсор стоит (ночная приёмка 02.10). Wake/тосты тоже идут
    // отсюда: broadcast достигает окон только своего десктопа.
    let (input_tx, input_rx) = std::sync::mpsc::channel::<InputJob>();
    // R5-01: ответ input-потока на ReleaseAll по концу сеанса — главный поток
    // ждёт его перед выходом, иначе парные «up» остались бы в очереди мёртвого
    // процесса.
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    {
        let shared = shared.clone();
        let privacy_sleep = privacy_sleep.clone();
        std::thread::Builder::new()
            .name("input".into())
            .spawn(move || input_thread(&shared, &privacy_sleep, input_rx, release_tx))
            .map_err(|e| format!("input thread: {e}"))?;
    }

    // LAB DIAGNOSTIC (spec rev 3): ENOT_VIDEO_AUTOPROBE_SECS=<N>, N >= 1
    // (u64), makes the helper enqueue one InputJob::Probe3 every N seconds
    // with NO operator command -- the product UI has no probe path, this env
    // is how the lab measures the service-spawned context (machine-wide env
    // propagates: session-spawn passes Environment=null, the helper inherits
    // the service environment). Probe3 (rev-3b) replaced Probe here: the
    // service-context run needs the full matrix, not only the SetCursorPos
    // reference. Default (unset / unparsable / N=0): OFF --
    // no probes without a command. The thread dies with the process; if the
    // input side is gone the loop exits silently.
    if let Some(secs) = std::env::var("ENOT_VIDEO_AUTOPROBE_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|n| *n >= 1)
    {
        let probe_tx = input_tx.clone();
        std::thread::Builder::new()
            .name("autoprobe".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_secs(secs));
                if probe_tx.send(InputJob::Probe3).is_err() {
                    return; // input thread is gone: nothing left to probe
                }
            })
            .map_err(|e| format!("auto-probe thread: {e}"))?;
    }

    // D10.1 (ADR 0027 addendum-2, решение владельца): продуктовый авто-нудж.
    // Пока клиент подключён И оператор реально вводил в последние
    // INPUT_ACTIVE_WINDOW — InputJob::Probe не чаще AUTONUDGE_CADENCE (проба
    // шевелит курсор на +2px и возвращает). В холостом сеансе тишина:
    // пользователь машины ничего не видит. Условия — по кэшу статус-цикла
    // (uac/locked в Shared), Win32-вызовов на этом потоке нет. Выключатель —
    // D9 (ENOT_VIDEO_UNRESPONSIVE=0).
    if UNRESPONSIVE.load(Ordering::Relaxed) {
        let probe_tx = input_tx.clone();
        let nudge_shared = shared.clone();
        let nudge_privacy = privacy_sleep.clone();
        std::thread::Builder::new()
            .name("autonudge".into())
            .spawn(move || {
                let mut last_probe: Option<Instant> = None;
                loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let due = nudge_shared
                        .state
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .as_str()
                        == "live"
                        && mode(&nudge_shared) == "dxgi"
                        && !nudge_shared.display_off.load(Ordering::Relaxed)
                        && !nudge_privacy.load(Ordering::Relaxed)
                        && !nudge_shared.uac.load(Ordering::Relaxed)
                        && !nudge_shared.locked.load(Ordering::Relaxed)
                        && nudge_shared
                            .input_at
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .map_or(false, |t| t.elapsed() <= INPUT_ACTIVE_WINDOW)
                        && last_probe.map_or(true, |t| t.elapsed() >= AUTONUDGE_CADENCE);
                    if due {
                        last_probe = Some(Instant::now());
                        if probe_tx.send(InputJob::Probe).is_err() {
                            return; // input thread is gone
                        }
                    }
                }
            })
            .map_err(|e| format!("auto-nudge thread: {e}"))?;
    }

    log_line(&format!(
        "{{\"ev\":\"start\",\"pipe\":\"{}\",\"desktop\":\"{}\",\"session\":{}}}",
        proto::jstr(&pipe_name),
        proto::jstr(&ascii(&win::thread_desktop_name())),
        win::current_session_id()
    ));

    // One-time capture-mode selection (spec §2): DXGI first (the proven
    // path); when the D3D11/DXGI stack cannot start at all, trigger (в) --
    // GDI-only capture with its own WIC factory. Both failing is the honest
    // startup exit (1). privacy_sleep is false by construction here (no pipe
    // commands have been processed yet).
    let mut capturer = match win::Capture::new() {
        Ok(cap) => {
            shared.monitor_count.store(cap.monitor_count, Ordering::Relaxed);
            shared.monitor_index.store(cap.monitor_index, Ordering::Relaxed);
            *shared.monitor_rect.lock().unwrap_or_else(|p| p.into_inner()) = cap.monitor_rect;
            Capturer::Dxgi { cap, dup: None }
        }
        Err(e) => switch_to_gdi(&shared, "no-dxgi", &e, None)
            .map_err(|ge| format!("capture init: {e}; gdi fallback: {ge}"))?,
    };

    let mut access_lost_times: Vec<Instant> = Vec::new();

    loop {
        if shared.stop.load(Ordering::SeqCst) {
            return Ok(EXIT_OK);
        }
        set_state(&shared, "waiting");

        // Fresh pipe instance per connection; Drop closes the server handle
        // (unless the reader took it over as a std File). Every connection
        // starts unauthenticated -- the reader thread flips the shared flag
        // only after a verified hello (audit P1-1).
        shared.authenticated.store(false, Ordering::SeqCst);
        let pipe = win::PipeServer::new(&pipe_name)?;
        if let Err(e) = pipe.connect() {
            // Rare: client vanished between create and connect. Recreate.
            set_last_err(&shared, &format!("pipe: {e}"));
            pipe.cancel_io();
            drop(pipe);
            std::thread::sleep(Duration::from_millis(100));
            continue;
        }
        let io = match pipe.open_io() {
            Ok(f) => Arc::new(f),
            Err(e) => {
                set_last_err(&shared, &format!("pipe io: {e}"));
                pipe.cancel_io();
                drop(pipe);
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
        };
        // One pending I/O at a time on the synchronous pipe handle (see
        // pipe_inbound): reader reads and the capture thread writes strictly
        // under this lock, otherwise WriteFile waits behind a parked ReadFile
        // and the session deadlocks (v0.6.0 приёмка, dup=7).
        let pipe_lock = Arc::new(Mutex::new(()));
        let reader = {
            let token = token.clone();
            let shared = shared.clone();
            let io = io.clone();
            let lock = pipe_lock.clone();
            let input_tx = input_tx.clone();
            std::thread::spawn(move || reader_thread(io, lock, input_tx, token, shared))
        };
        set_state(&shared, "live");

        // While a client is connected the system must not doze off: Modern
        // Standby (S0) freezes synthetic input and swallows SC_MONITORPOWER
        // wakes (night acceptance 2026-10-02: sent=true, cursor frozen,
        // SetCursorPos=false). ES_DISPLAY_REQUIRED keeps the panel on — which
        // is also the ADR 0027 "service must wake the display on claim" duty.
        unsafe {
            let _ = SetThreadExecutionState(
                ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED,
            );
        }

        let end = capture_session(
            &mut capturer,
            &mut access_lost_times,
            &shared,
            &io,
            &privacy_sleep,
            &pipe_lock,
        );

        // Client gone: release the keep-awake (set with ES_CONTINUOUS above).
        unsafe {
            let _ = SetThreadExecutionState(ES_CONTINUOUS);
        }

        pipe.cancel_io(); // unblock a pending read on the reader thread
        let _ = reader.join();
        pipe.disconnect();

        // R5-01 (ревью 20.12): клиент ушёл, пока оператор мог держать клавишу или
        // кнопку. Его «up» больше не придёт — отпускаем всё, что нажали в этом
        // сеансе, и только потом выходим. Команды принимаются лишь после hello,
        // поэтому неаутентифицированному подключению отпускать нечего.
        if shared.authenticated.load(Ordering::SeqCst) {
            release_held_before_exit(&input_tx, &release_rx);
        }

        match end {
            SessionEnd::Auth => {
                let msg = "pipe: hello token rejected";
                log_exit(EXIT_AUTH, msg);
                return Ok(EXIT_AUTH);
            }
            SessionEnd::Fatal(msg) => {
                log_exit(EXIT_CAPTURE_FATAL, &msg);
                return Ok(EXIT_CAPTURE_FATAL);
            }
            // Broken pipe: the service went away or closed the connection.
            // Loop, recreate the pipe instance and wait for the next client.
            SessionEnd::Broken => {
                shared.fps.store(0, Ordering::Relaxed);
                // Ревью безопасности 22.10 (P2-3): служба запускает свежий хелпер
                // (новые токен и имя пайпа) на каждый сеанс и к старому не
                // переподключается. После конца аутентифицированного сеанса
                // хелпер выходит — иначе, переживши службу, он висел бы (от
                // SYSTEM) на ConnectNamedPipe вечно и держал файлы и рабочий стол.
                if shared.authenticated.load(Ordering::SeqCst) {
                    log_line("{\"ev\":\"exit\",\"reason\":\"session-ended\"}");
                    return Ok(EXIT_OK);
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
}

enum SessionEnd {
    Broken,
    Auth,
    Fatal(String),
}

// ---------------------------------------------------------------------------
// Reader thread: hello handshake + command dispatch
// ---------------------------------------------------------------------------

fn reader_thread(
    io: Arc<File>,
    pipe_lock: Arc<Mutex<()>>,
    input_tx: std::sync::mpsc::Sender<InputJob>,
    token: Arc<String>,
    shared: Arc<Shared>,
) {
    let mut io = io; // Arc<File> derefs to File for read_exact
    let connected_at = Instant::now();
    let mut authenticated = false;
    loop {
        // Wait for bytes without parking a ReadFile on the handle: the pipe is
        // synchronous, a pending read would serialize the STATUS/frame writes
        // behind itself and deadlock the session. Peek (30 ms poll), then read
        // what arrived under the lock.
        loop {
            match win::pipe_inbound(&io) {
                Ok(n) if n > 0 => break,
                Ok(_) => {
                    if shared.stop.load(Ordering::SeqCst) || shared.broken.load(Ordering::SeqCst) {
                        shared.broken.store(true, Ordering::SeqCst);
                        return;
                    }
                    // Audit P1-1: no hello within HELLO_TIMEOUT of the
                    // connection -> the session ends and the helper returns
                    // to waiting; the single pipe instance must not belong to
                    // a silent client.
                    if !authenticated && connected_at.elapsed() >= HELLO_TIMEOUT {
                        set_last_err(&shared, "pipe: hello timeout");
                        log_line("{\"ev\":\"hello\",\"result\":\"timeout\"}");
                        shared.broken.store(true, Ordering::SeqCst);
                        return;
                    }
                    std::thread::sleep(PIPE_POLL_PERIOD);
                }
                Err(_) => {
                    shared.broken.store(true, Ordering::SeqCst);
                    return;
                }
            }
        }
        let guard = pipe_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut hdr = [0u8; 9];
        if io.read_exact(&mut hdr).is_err() {
            drop(guard);
            break;
        }
        let magic = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
        let ty = hdr[4];
        let len = u32::from_le_bytes([hdr[5], hdr[6], hdr[7], hdr[8]]) as usize;
        let shape_ok = magic == proto::MAGIC
            && len <= MAX_CMD_PAYLOAD
            && match ty {
                proto::T_HELLO => !authenticated,
                proto::T_CMD => authenticated,
                _ => false,
            };
        if !shape_ok {
            drop(guard);
            set_last_err(&shared, "pipe: bad message header");
            break;
        }
        let mut payload = vec![0u8; len];
        if len > 0 && io.read_exact(&mut payload).is_err() {
            drop(guard);
            break;
        }
        drop(guard);
        if ty == proto::T_HELLO {
            // Byte-exact comparison; the service sends the same bytes it put
            // on our stdin. Any mismatch ends the session and the process.
            authenticated = String::from_utf8_lossy(&payload) == token.as_str();
            if !authenticated {
                shared.auth_fail.store(true, Ordering::SeqCst);
                set_last_err(&shared, "pipe: hello token mismatch");
                break;
            }
            // Frames and statuses are gated on this flag (audit P1-1).
            shared.authenticated.store(true, Ordering::SeqCst);
            EVER_AUTHENTICATED.store(true, Ordering::SeqCst);
        } else {
            handle_command(&shared, &String::from_utf8_lossy(&payload), &input_tx);
        }
    }
    shared.broken.store(true, Ordering::SeqCst);
}

// Reader poll cadence while the inbound queue is empty. Commands are rare
// (input/quality/privacy), so the wakeups cost nothing and input latency
// stays well under the 100 ms frame cadence.
const PIPE_POLL_PERIOD: Duration = Duration::from_millis(30);

// Audit P1-1: a client that connects and then stays silent must not hold the
// single pipe instance. The hello has this long to arrive after the
// connection; past it the session is torn down and the helper returns to
// waiting (reader thread).
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const FIRST_CLIENT_TIMEOUT: Duration = Duration::from_secs(60);
// R5-01: сколько главный поток ждёт от input-потока исполнения ReleaseAll перед
// выходом. Поток либо исполняет сразу (он пуст, когда клиент ушёл), либо занят
// длинной лабораторной пробой — процесс не должен зависнуть на выходе и из-за неё.
const RELEASE_WAIT: Duration = Duration::from_millis(1000);
static EVER_AUTHENTICATED: AtomicBool = AtomicBool::new(false);

/// Имя пайпа, которое служба передаёт в `--pipe`: `\\.\pipe\enotdesk-video-`
/// и 16–64 шестнадцатеричных символа.
fn valid_pipe_name(name: &str) -> bool {
    match name.strip_prefix(r"\\.\pipe\enotdesk-video-") {
        Some(rest) => (16..=64).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_hexdigit()),
        None => false,
    }
}

fn handle_command(
    shared: &Shared,
    text: &str,
    input_tx: &std::sync::mpsc::Sender<InputJob>,
) {
    let doc = match proto::parse(text) {
        Ok(d) => d,
        Err(e) => {
            set_last_err(shared, &format!("cmd json: {e}"));
            return;
        }
    };
    let cmd = doc.get("cmd").and_then(Json::as_str).unwrap_or("");
    match cmd {
        "mouse" => {
            let x = doc
                .get("x")
                .and_then(Json::as_num)
                .map(|v| v.clamp(0.0, 1.0));
            let y = doc
                .get("y")
                .and_then(Json::as_num)
                .map(|v| v.clamp(0.0, 1.0));
            if let (Some(x), Some(y)) = (x, y) {
                let buttons = doc.get("buttons").and_then(Json::as_str).unwrap_or("move").to_string();
                let button = doc.get("button").and_then(Json::as_str).unwrap_or("left").to_string();
                enqueue(input_tx, InputJob::Mouse { x, y, buttons, button }, shared);
            }
        }
        "key" => {
            let name = doc.get("key").and_then(Json::as_str).unwrap_or("").to_string();
            let down = doc.get("down").and_then(Json::as_bool).unwrap_or(false);
            enqueue(input_tx, InputJob::Key { name, down }, shared);
        }
        "wheel" => {
            let dy = doc.get("dy").and_then(Json::as_num).unwrap_or(0.0);
            enqueue(input_tx, InputJob::Wheel { dy }, shared);
        }
        "wake" => enqueue(input_tx, InputJob::Wake, shared),
        "sleep" => enqueue(input_tx, InputJob::Sleep, shared),
        "sas" => enqueue(input_tx, InputJob::Sas, shared),
        "lock" => enqueue(input_tx, InputJob::Lock, shared),
        "block-input" => {
            let enabled = doc.get("enabled").and_then(Json::as_bool).unwrap_or(false);
            enqueue(input_tx, InputJob::BlockInput(enabled), shared);
        }
        "monitor" => {
            if let Some(idx) = doc.get("index").and_then(Json::as_num) {
                let target = idx.clamp(0.0, 15.0) as u32;
                shared.wanted_monitor.store(target, Ordering::SeqCst);
                shared.monitor_dirty.store(true, Ordering::SeqCst);
            }
        }
        // R5-01: отпустить всё нажатое и не отпущенное — канал ввода оператора
        // оборвался или управление перешло другому, его «up» больше не придёт.
        "release" => enqueue(input_tx, InputJob::ReleaseAll { why: "cmd" }, shared),
        // D4 (spec rev 3): manual-only input probe, lab diagnostics (X3).
        // No auto cadence here -- deliberately out of scope until the lab
        // calibration matrix is done.
        "probe" => enqueue(input_tx, InputJob::Probe, shared),
        // rev-3b (X-series-2): the full injection matrix in one pass, lab
        // diagnostics. No product caller.
        "probe3" => enqueue(input_tx, InputJob::Probe3, shared),
        "quality" => {
            if let Some(q) = doc.get("jpegQ").and_then(Json::as_num) {
                *shared.jpeg_q.lock().unwrap_or_else(|p| p.into_inner()) =
                    q.clamp(40.0, 90.0) as f32;
            }
            if let Some(f) = doc
                .get("fps")
                .or_else(|| doc.get("maxFps"))
                .and_then(Json::as_num)
            {
                *shared.max_fps.lock().unwrap_or_else(|p| p.into_inner()) = clamp_helper_fps(f);
            }
        }
        other => set_last_err(shared, &format!("cmd: unknown command '{}'", ascii(other))),
    }
}

// ---------------------------------------------------------------------------
// Input thread: the only executor of synthetic input. Attached to the input
// desktop with write access (see win::attach_input_desktop) BEFORE anything
// else — the inherited CreateProcessAsUserW desktop handle can lack
// DESKTOP_WRITEOBJECTS, silently eating SendInput/SetCursorPos.
// ---------------------------------------------------------------------------

enum InputJob {
    Mouse { x: f64, y: f64, buttons: String, button: String },
    Key { name: String, down: bool },
    Wheel { dy: f64 },
    Wake,
    Sleep,
    Sas,
    Lock,
    BlockInput(bool),
    // D4 (spec rev 3): one input probe (manual {"cmd":"probe"} in this
    // revision). Executed on the input thread -- the only thread that owns
    // the attached input desktop.
    Probe,
    // rev-3b (X-series-2): one pass of the FULL injection matrix (SetCursorPos
    // reference, SendInput absolute, SendInput relative, legacy mouse_event,
    // SendInput key F15 down/up). Lab-only: reached via {"cmd":"probe3"} and
    // the ENOT_VIDEO_AUTOPROBE_SECS autoprobe; the product has no caller.
    Probe3,
    // R5-01: отпустить всё нажатое и не отпущенное. why = "cmd" — команда
    // {"cmd":"release"} от службы; "session-end" — клиент ушёл, хелпер выходит.
    ReleaseAll { why: &'static str },
}

/// Нажатое и ещё не отпущенное этим хелпером (R5-01). Событие «down» переживает
/// того, кто его послал: без парного «up» клавиша или кнопка остаётся зажатой у
/// консольного пользователя до первого физического нажатия той же клавиши.
/// Ведёт только input-поток — единственный исполнитель ввода, поэтому без
/// блокировок.
#[derive(Default)]
struct HeldInput {
    keys: Vec<(u8, bool)>, // (VK, extended) в порядке нажатия
    buttons: Vec<&'static str>, // "left" | "right" | "middle"
}

impl HeldInput {
    fn key_down(&mut self, vk: u8, ext: bool) {
        if !self.keys.contains(&(vk, ext)) {
            self.keys.push((vk, ext));
        }
    }

    fn key_up(&mut self, vk: u8, ext: bool) {
        self.keys.retain(|k| *k != (vk, ext));
    }

    // Имя кнопки нормализуется как в win::mouse_button: неизвестное — left.
    fn button(&mut self, name: &str, down: bool) {
        let name = match name {
            "right" => "right",
            "middle" => "middle",
            _ => "left",
        };
        if down {
            if !self.buttons.contains(&name) {
                self.buttons.push(name);
            }
        } else {
            self.buttons.retain(|b| *b != name);
        }
    }

    fn is_empty(&self) -> bool {
        self.keys.is_empty() && self.buttons.is_empty()
    }
}

/// Отпустить всё удерживаемое (R5-01). Порядок обратный нажатию: сначала кнопки,
/// затем клавиши. Лишний «up» по клавише, которую на машине уже отпустили
/// физически, безвреден. Одна строка в журнале — и только когда было что
/// отпускать: пустой release (служба шлёт его на всякий переход) не шумит.
fn release_held(shared: &Shared, held: &mut HeldInput, why: &str) {
    if held.is_empty() {
        return;
    }
    let pending = std::mem::take(held);
    let mut failed = 0usize;
    for b in pending.buttons.iter().rev() {
        let (sent, gle) = win::mouse_button(b, false);
        if !sent {
            failed += 1;
            set_last_err(shared, &format!("release mouse {b} sent=false {gle}"));
        }
    }
    for (vk, ext) in pending.keys.iter().rev() {
        let (sent, gle) = win::key_event(*vk, *ext, false);
        if !sent {
            failed += 1;
            set_last_err(shared, &format!("release key vk={vk:#04x} sent=false {gle}"));
        }
    }
    log_line(&format!(
        "{{\"ev\":\"release\",\"why\":\"{}\",\"keys\":{},\"buttons\":{},\"failed\":{failed}}}",
        why,
        pending.keys.len(),
        pending.buttons.len(),
    ));
}

/// Конец аутентифицированного сеанса: поставить ReleaseAll в общую очередь
/// (после всего, что успел прочитать reader) и дождаться, что input-поток его
/// исполнил. По таймауту RELEASE_WAIT выходим всё равно.
fn release_held_before_exit(
    input_tx: &std::sync::mpsc::Sender<InputJob>,
    release_rx: &std::sync::mpsc::Receiver<()>,
) {
    if input_tx
        .send(InputJob::ReleaseAll { why: "session-end" })
        .is_err()
    {
        return; // input thread is gone
    }
    if release_rx.recv_timeout(RELEASE_WAIT).is_err() {
        log_line("{\"ev\":\"release\",\"why\":\"session-end\",\"wait\":\"timeout\"}");
    }
}

fn enqueue(tx: &std::sync::mpsc::Sender<InputJob>, job: InputJob, shared: &Shared) {
    if tx.send(job).is_err() {
        set_last_err(shared, "input thread is gone");
    }
}

fn input_thread(
    shared: &Shared,
    privacy_sleep: &AtomicBool,
    rx: std::sync::mpsc::Receiver<InputJob>,
    release_tx: std::sync::mpsc::Sender<()>,
) {
    // X4-диагностика 08.10 (лаба, BDA-ВМ): поток с attach получает честный
    // Access Denied на ВЕСЬ SendInput, при этом инъекция без attach из того же
    // сеанса работает (пробник P0v2: schtasks-процесс, sent=1, курсор реально
    // ходит). На реальных машинах картина обратная (приёмка 02.10: без attach
    // инъекция молча глотается) — поэтому стратегия за env, дефолт прежний.
    // Причина Access Denied найдена 24.10: attach открывал десктоп без
    // DESKTOP_JOURNALPLAYBACK (см. win::attach_input_desktop):
    //   ENOT_VIDEO_ATTACH=off — не прицепляться (инъекция с lpDesktop-десктопа);
    //   on / не задан — текущее поведение (attach + ретраи + D3).
    // Дефолт пересматривается после калибровки C2–C4 (гейт D5).
    let attach_wanted = std::env::var("ENOT_VIDEO_ATTACH")
        .map(|v| v.trim().to_ascii_lowercase() != "off")
        .unwrap_or(true);
    let mut attached = false;
    if attach_wanted {
        if let Err(e) = win::attach_input_desktop() {
            set_last_err(shared, &format!("input desktop: {e}"));
        } else {
            attached = true;
        }
    }
    log_line(&format!(
        "{{\"ev\":\"input\",\"desktop\":\"{}\",\"attach\":\"{}\"}}",
        proto::jstr(&ascii(&win::thread_desktop_name())),
        if attached { "ok" } else if attach_wanted { "failed" } else { "off" },
    ));
    // Выходим только по stop процесса. По broken НЕ выходим (ревью GLM-5.3:
    // процесс переживает обрыв и ждёт следующего клиента — умерший здесь поток
    // не респавнится, ввод следующей сессии был бы мёртв до рестарта хелпера).
    // Throttle clock for {"ev":"probe"} lines (D4): one line per probe, at
    // most one per PROBE_LOG_THROTTLE under a burst.
    let mut probe_log_at: Option<Instant> = None;
    // D3 (ADR 0027 addendum-2): пер-событийная перепроверка «не сменился ли
    // десктоп под прицепленным потоком» — не чаще 1 раза в секунду; лог
    // расхождения с троттлом 3 с.
    let mut desktop_check_at: Option<Instant> = None;
    let mut desktop_log_at: Option<Instant> = None;
    // R5-01: нажатое и не отпущенное — здесь, у единственного исполнителя.
    let mut held = HeldInput::default();
    for job in rx {
        if shared.stop.load(Ordering::SeqCst) {
            break;
        }
        // Ретрай attach: на старте мог быть активен lock-screen/UAC (OpenInputDesktop
        // без WRITEOBJECTS падает) — повторяем на каждом job, пока не прицепимся,
        // иначе ввод молча мёртв до конца сессии (ревью GLM-5.3). При
        // ENOT_VIDEO_ATTACH=off стратегии attach нет вовсе.
        if attach_wanted && !attached {
            match win::attach_input_desktop() {
                Ok(()) => attached = true,
                Err(e) => set_last_err(shared, &format!("input desktop: {e}")),
            }
        }
        if attached && desktop_check_at.map_or(true, |t| t.elapsed() >= DESKTOP_RECHECK_PERIOD) {
            desktop_check_at = Some(Instant::now());
            if !win::input_desktop_name_matches() {
                // RustDesk-механика (R4 плана): имена разошлись под живым
                // потоком — переприцепляемся; ошибка ретрая возвращает поток
                // в состояние «не прицеплен» (ветка выше добьёт на след. job).
                let reattach = win::attach_input_desktop();
                if reattach.is_err() {
                    attached = false;
                    set_last_err(shared, "input desktop: re-attach after mismatch failed");
                }
                if desktop_log_at.map_or(true, |t| t.elapsed() >= PROBE_LOG_THROTTLE) {
                    desktop_log_at = Some(Instant::now());
                    log_line(&format!(
                        "{{\"ev\":\"desktop\",\"check\":\"mismatch\",\"reattach\":\"{}\"}}",
                        if reattach.is_ok() { "ok" } else { "failed" },
                    ));
                }
            }
        }
        // ReleaseAll по концу сеанса главный поток ждёт с таймаутом — отвечаем
        // только на него; командный release службе не подтверждается.
        let session_end_release = matches!(&job, InputJob::ReleaseAll { why: "session-end" });
        execute_job(shared, privacy_sleep, &mut probe_log_at, job, &mut held);
        if session_end_release && shared.input_blocked.swap(false, Ordering::Relaxed) {
            let _ = win::block_input(false);
        }
        if session_end_release {
            let _ = release_tx.send(());
        }
    }
}

fn execute_job(
    shared: &Shared,
    privacy_sleep: &AtomicBool,
    probe_log_at: &mut Option<Instant>,
    job: InputJob,
    held: &mut HeldInput,
) {
    match job {
        InputJob::Mouse { x, y, buttons, button } => {
            // Продуктовое позиционирование — SetCursorPos (rev-3b): X-серия
            // показала, что SendInput absolute отклоняется системой (возврат
            // 0, sent=false) на ВМ с Basic Display Adapter в ОБОИХ контекстах
            // спавна, а SetCursorPos на том же прицепленном потоке двигает
            // курсор. Кнопки/колесо/клава остаются на SendInput до итогов
            // матрицы rev-3b (X-серия-2).
            // D10.1: любая команда оператора освежает водяной знак активности,
            // по которому авто-нудж решает, идёт ли сейчас живой ввод.
            *shared.input_at.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
            let rect = *shared.monitor_rect.lock().unwrap_or_else(|p| p.into_inner());
            let (moved, mgle) = win::mouse_move_cursor_in(x, y, rect);
            match buttons.as_str() {
                "down" | "up" => {
                    let down = buttons == "down";
                    let (bsent, bgle) = win::mouse_button(&button, down);
                    if bsent {
                        held.button(&button, down); // R5-01
                    } else {
                        set_last_err(
                            shared,
                            &format!("cmd mouse button {button} {buttons} sent=false {bgle}"),
                        );
                    }
                }
                // "move": позиционирование выше — вся команда
                _ => {}
            }
            if !moved {
                set_last_err(
                    shared,
                    &format!(
                        "cmd mouse x={x:.2} y={y:.2} cursor-set failed {mgle} sess={}/{}",
                        win::current_session_id(),
                        win::active_console_session_id(),
                    ),
                );
            }
            // Сна и трассы успеха больше нет: 120 мс на каждый job при темпе
            // оператора ~40 соб/с копили неограниченную задержку ввода (ревью
            // GLM-5.3, high). Ошибка — честно в last_err, успех не шумит.
            // ИСКЛЮЧЕНИЕ (X3 step 0, spec rev 3): безусловная трасса успеха
            // возвращена ТОЛЬКО за флагом окружения ENOT_VIDEO_TRACE (лаба).
            // С rev-3b sent = результат SetCursorPos (via:"cursor") — путь
            // продуктового позиционирования сменился, поле отмечает это.
            if VIDEO_TRACE.load(Ordering::Relaxed) {
                let cur = win::cursor_pos();
                log_line(&format!(
                    "{{\"ev\":\"cmd-mouse\",\"via\":\"cursor\",\"sent\":{},\"x\":{x:.2},\"y\":{y:.2},\"cursor\":\"({},{})\"}}",
                    moved, cur.0, cur.1,
                ));
            }
        }
        InputJob::Key { name, down } => match keys::key_vk(&name) {
            Some((vk, ext)) => {
                *shared.input_at.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
                let (sent, gle) = win::key_event(vk, ext, down);
                if sent {
                    // R5-01: учитывается только реально ушедшее в SendInput
                    if down {
                        held.key_down(vk, ext);
                    } else {
                        held.key_up(vk, ext);
                    }
                } else {
                    set_last_err(
                        shared,
                        &format!(
                            "cmd key {name} down={down} sent=false {gle} sess={}/{}",
                            win::current_session_id(),
                            win::active_console_session_id(),
                        ),
                    );
                }
            }
            None => set_last_err(shared, "cmd: key not in EnotDesk allowlist"),
        },
        InputJob::Wheel { dy } => {
            *shared.input_at.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
            // f64 -> i32 saturates (Rust guarantee), no panic on huge values.
            let (sent, gle) = win::wheel(dy as i32);
            if !sent {
                set_last_err(shared, &format!("cmd wheel dy={dy} sent=false {gle}"));
            }
        }
        InputJob::Wake => {
            win::monitor_power(true);
            shared.display_off.store(false, Ordering::Relaxed);
            privacy_sleep.store(false, Ordering::Relaxed);
        }
        InputJob::Sleep => {
            win::monitor_power(false);
            shared.display_off.store(true, Ordering::Relaxed);
            // v0.6 fix (review): privacy sleep — the stuck-display watchdog
            // must not silently turn the screen back on after 5 s of silence.
            privacy_sleep.store(true, Ordering::Relaxed);
        }
        InputJob::Sas => {
            let (ok, err) = win::send_sas();
            if !ok {
                set_last_err(shared, &format!("cmd sas: {err}"));
            }
        }
        InputJob::Lock => {
            let (ok, err) = win::lock_workstation();
            if !ok {
                set_last_err(shared, &format!("cmd lock: {err}"));
            }
        }
        InputJob::BlockInput(enabled) => {
            let (ok, err) = win::block_input(enabled);
            if ok {
                shared.input_blocked.store(enabled, Ordering::Relaxed);
            } else {
                set_last_err(shared, &format!("cmd block-input({enabled}): {err}"));
            }
        }
        InputJob::Probe => {
            // D4 (spec rev 3): read the cursor, nudge +2 px by X (SetCursorPos
            // bypasses the input queue), wait, read again, nudge back to the
            // ORIGINAL position. Verified ok iff the position demonstrably
            // followed the nudge direction -- this rejects both a frozen
            // position and a local user moving the cursor against the probe
            // (single test criterion, plan D4). Triggered manually
            // ({"cmd":"probe"}) or by the lab-only autoprobe env above.
            let before = win::cursor_pos();
            win::set_cursor_pos_xy(before.0 + 2, before.1);
            std::thread::sleep(Duration::from_millis(15));
            let after = win::cursor_pos();
            win::set_cursor_pos_xy(before.0, before.1);
            let ok = after.0 >= before.0 + 2;
            *shared.probe_last.lock().unwrap_or_else(|p| p.into_inner()) =
                if ok { "ok" } else { "frozen" };
            if ok {
                shared.probe_window.fetch_add(1, Ordering::Relaxed);
            }
            // One line per probe with a 3 s throttle: probes are
            // operator/lab-triggered in this revision, a burst must not flood
            // the log. Desktop names are read HERE, on the input thread:
            // "thread=" is the actual desktop of the thread that just ran the
            // probe -- the G2 discriminator (a silently stale desktop object
            // shows up at the failure moment). The string holds '=' and
            // spaces, both valid inside a JSON string value; routed through
            // ascii()/jstr() like every other dynamic log field.
            if probe_log_at.map_or(true, |t| t.elapsed() >= PROBE_LOG_THROTTLE) {
                *probe_log_at = Some(Instant::now());
                log_line(&format!(
                    "{{\"ev\":\"probe\",\"thread\":\"{}\",\"before\":\"({},{})\",\"after\":\"({},{})\",\"ok\":{}}}",
                    proto::jstr(&ascii(&win::thread_desktop_name())),
                    before.0, before.1, after.0, after.1, ok,
                ));
            }
        }
        InputJob::Probe3 => {
            // rev-3b (X-серия-2): одна проба мерит ВСЕ варианты инъекции в
            // фиксированном порядке, на том же прицепленном input-потоке.
            // Двигающие варианты проверяются по GetCursorPos до/после; позиция
            // между вариантами возвращается SetCursorPos'ом (доказанно
            // рабочий путь). Только лаба: продуктовых вызовов probe3 нет.
            // Порядок: эталон SetCursorPos -> SendInput absolute -> SendInput
            // relative -> legacy mouse_event -> SendInput key F15 (безвредно).
            let thread = win::thread_desktop_name();
            let p0 = win::cursor_pos();
            // 1) SetCursorPos +2px — эталон; gle честно от API.
            let c_gle = win::set_cursor_pos_probe(p0.0 + 2, p0.1);
            std::thread::sleep(Duration::from_millis(15));
            let p1 = win::cursor_pos();
            win::set_cursor_pos_xy(p0.0, p0.1);
            // 2) SendInput absolute (+2px в пикселях виртуального стола).
            //    Базлайн перечитывается: если возврат позиции после эталона
            //    провалился, устаревший p0 дал бы ложный abs.moved (ревью).
            let pa = win::cursor_pos();
            let (a_sent, a_gle) = win::mouse_move_abs_px(pa.0 + 2, pa.1);
            std::thread::sleep(Duration::from_millis(15));
            let p2 = win::cursor_pos();
            win::set_cursor_pos_xy(p0.0, p0.1);
            // 3) SendInput relative (+40px): ускорение указателя может
            //    изменить эффективную дельту, критерий «сдвинулся вправо
            //    >=10px», сырые позиции — в логе.
            let p3 = win::cursor_pos();
            let (r_sent, r_gle) = win::mouse_move_rel(40, 0);
            std::thread::sleep(Duration::from_millis(15));
            let p4 = win::cursor_pos();
            win::set_cursor_pos_xy(p0.0, p0.1);
            // 4) legacy mouse_event (+40px): возврата у API нет по дизайну,
            //    вердикт — по позиции курсора.
            let p5 = win::cursor_pos();
            win::mouse_event_legacy(40, 0);
            std::thread::sleep(Duration::from_millis(15));
            let p6 = win::cursor_pos();
            win::set_cursor_pos_xy(p0.0, p0.1);
            // 5) SendInput key F15 (0x7E) down/up: VK, которого нет на
            //    обычных клавиатурах и ни к чему не привязан.
            let (kd, kd_gle) = win::key_vk_probe(0x7E, true);
            std::thread::sleep(Duration::from_millis(5));
            let (ku, ku_gle) = win::key_vk_probe(0x7E, false);
            let moved = |from: (i32, i32), to: (i32, i32), min: i32| to.0 >= from.0 + min;
            // Одна строка на пробу: проба лабовая и ручная/автопроберная,
            // размножения через автопробер недостаточно часты, чтобы
            // завести отдельный троттл (каденс задаёт сам env).
            log_line(&format!(
                "{{\"ev\":\"probe3\",\"thread\":\"{}\",\"cursor\":{{\"gle\":\"{}\",\"moved\":{},\"from\":\"({},{})\",\"to\":\"({},{})\"}},\"abs\":{{\"sent\":{},\"gle\":\"{}\",\"moved\":{},\"from\":\"({},{})\",\"to\":\"({},{})\"}},\"rel\":{{\"sent\":{},\"gle\":\"{}\",\"moved\":{},\"from\":\"({},{})\",\"to\":\"({},{})\"}},\"legacy\":{{\"moved\":{},\"from\":\"({},{})\",\"to\":\"({},{})\"}},\"key\":{{\"down\":{{\"sent\":{},\"gle\":\"{}\"}},\"up\":{{\"sent\":{},\"gle\":\"{}\"}}}}}}",
                proto::jstr(&ascii(&thread)),
                proto::jstr(&ascii(&c_gle)),
                moved(p0, p1, 2), p0.0, p0.1, p1.0, p1.1,
                a_sent, proto::jstr(&ascii(&a_gle)),
                moved(pa, p2, 2), pa.0, pa.1, p2.0, p2.1,
                r_sent, proto::jstr(&ascii(&r_gle)),
                moved(p3, p4, 10), p3.0, p3.1, p4.0, p4.1,
                moved(p5, p6, 10), p5.0, p5.1, p6.0, p6.1,
                kd, proto::jstr(&ascii(&kd_gle)),
                ku, proto::jstr(&ascii(&ku_gle)),
            ));
        }
        InputJob::ReleaseAll { why } => release_held(shared, held, why),
    }
}

// ---------------------------------------------------------------------------
// Capture mode (spec §2): DXGI first; at most ONE switch to GDI per process
// lifetime, then DXGI is never retried again. The enum owns whatever the
// active mode needs; a switch replaces the whole value, so no DXGI handles
// outlive the mode they belonged to.
// ---------------------------------------------------------------------------

enum Capturer {
    Dxgi {
        cap: win::Capture,
        dup: Option<win::Dup>,
    },
    Gdi {
        gdi: win::Gdi,
        wic: win::Wic,
    },
}

/// Build the GDI capturer and flip Shared mode. `reuse_wic` borrows the WIC
/// factory of the still-alive DXGI Capture (switches а/б); None builds a
/// standalone factory (startup path, where no Capture exists -- switch в).
/// Nothing is logged and no mode is published until the GDI capturer is
/// actually up: a failed GDI init leaves the reporting to the caller.
fn switch_to_gdi(
    shared: &Shared,
    reason: &str,
    trigger_err: &str,
    reuse_wic: Option<&win::Wic>,
) -> Result<Capturer, String> {
    let gdi = win::Gdi::new()?;
    let wic = match reuse_wic {
        Some(w) => w.clone(),
        None => win::Wic::new()?,
    };
    set_mode(shared, "gdi");
    // GDI always captures the primary monitor; clear stale DXGI multi-monitor state.
    shared.monitor_count.store(1, Ordering::Relaxed);
    shared.monitor_index.store(0, Ordering::Relaxed);
    shared.monitor_dirty.store(false, Ordering::SeqCst);
    *shared.monitor_rect.lock().unwrap_or_else(|p| p.into_inner()) = (0, 0, 0, 0);
    log_line(&format!(
        "{{\"ev\":\"capture\",\"mode\":\"gdi\",\"reason\":\"{reason}\",\"err\":\"{}\"}}",
        proto::jstr(&ascii(trigger_err))
    ));
    Ok(Capturer::Gdi { gdi, wic })
}

// ---------------------------------------------------------------------------
// Capture loop (runs while a client is connected)
// ---------------------------------------------------------------------------

fn capture_session(
    capturer: &mut Capturer,
    access_lost_times: &mut Vec<Instant>,
    shared: &Shared,
    io: &File,
    privacy_sleep: &AtomicBool,
    pipe_lock: &Mutex<()>,
) -> SessionEnd {
    let mut last_status = Instant::now();
    let mut last_encode: Option<Instant> = None;
    let mut window_start = Instant::now();
    let mut frames_window: u64 = 0;
    // D1/D6 (spec rev 3): DXGI acquisitions that presented no pixels. Not a
    // frame (never encoded, never in frames_window/pr); reset at each STATUS
    // write alongside frames_window. Stays 0 in GDI mode (no "empty
    // acquisition" concept in BitBlt).
    let mut empty_window: u64 = 0;
    let mut timeout_since: Option<Instant> = None;
    let mut last_wake: Option<Instant> = None;
    let mut dup_fail_streak: u32 = 0;
    // Start of the current make_dup failure streak; reset on any success. The
    // GDI switch requires the streak to span DUP_FAIL_SWITCH_MIN so a machine
    // that unlocks within seconds keeps DXGI.
    let mut first_dup_fail: Option<Instant> = None;
    // Trigger (б-v2): consecutive delivered DDA frames whose sampled pixels
    // are all black (spec revision 2). Reset on any visible frame, on
    // privacy-sleep frames, and per connection (a local of this function,
    // which runs once per pipe connection).
    let mut black_streak: u32 = 0;
    let mut other_err_streak: u32 = 0;
    // ADR 0036: перед каждым созданием дубликата поток захвата прицепляется к
    // ТЕКУЩЕМУ рабочему столу ввода — после блокировки/UAC дубликат
    // пересоздаётся уже на Winlogon (процессу от SYSTEM это разрешено; у
    // процесса пользователя OpenInputDesktop там честно отказывает — прежнее
    // поведение). ENOT_VIDEO_FOLLOW=off — аварийный выключатель. Лог — только
    // при смене исхода (ok/failed), без шума на каждом пересоздании.
    let follow_desktop = std::env::var("ENOT_VIDEO_FOLLOW").map_or(true, |v| v != "off");
    let mut capture_desk_ok: Option<bool> = None;
    // Стартовый кадр (21.10, Win11 + virtio-gpu DOD в лабе): на статичном экране
    // DXGI не отдаёт ни одного кадра, и оператор видит чёрное, пока на машине
    // что-то не изменится. Если после создания дубликата за SEED_AFTER кадров
    // нет — один снимок GDI (BitBlt) уходит как стартовый, дальше снова DXGI.
    // Один раз на каждый новый дубликат; ENOT_VIDEO_SEED=off — выключатель.
    let seed_enabled = std::env::var("ENOT_VIDEO_SEED").map_or(true, |v| v != "off");
    // Отсчёт — от начала сеанса ИЛИ от создания дубликата: дубликат DXGI
    // переживает переподключение пайпа, и при отсчёте только от make_dup()
    // новый сеанс на уже живом дубликате стартового кадра не получал
    // (живьём на Win11-ВМ 22.10: ни одного события seed в журнале).
    let mut dup_since: Option<Instant> = Some(Instant::now());
    let mut seeded = false;

    loop {
        if shared.auth_fail.load(Ordering::SeqCst) {
            return SessionEnd::Auth;
        }
        if shared.broken.load(Ordering::SeqCst) || shared.stop.load(Ordering::SeqCst) {
            return SessionEnd::Broken;
        }

        // Status document every 2 s: fps, lastErr, uac, locked, displayOff.
        // Audit P1-1: no STATUS byte leaves the pipe before a verified hello;
        // while unauthenticated only the window clock keeps rolling, so the
        // first STATUS follows the handshake within one period.
        if last_status.elapsed() >= STATUS_PERIOD {
            last_status = Instant::now();
            if shared.authenticated.load(Ordering::SeqCst) {
                // 6=in status_json (Toolhelp/OpenInputDesktop), 7=in STATUS write;
                // both are blocking calls on this thread, invisible to the STATUS
                // channel itself — the ticker names them (v0.6.0 приёмка: wedge).
                win::mark_dup_op(6);
                // D4-дисциплина: uac/locked считаются ОДИН РАЗ здесь, на capture-
                // потоке, и публикуются в Shared — авто-нудж читает кэш, своих
                // Win32-вызовов у него нет.
                let uac = win::consent_running();
                let locked = win::input_desktop_locked();
                shared.uac.store(uac, Ordering::Relaxed);
                shared.locked.store(locked, Ordering::Relaxed);
                let secs = window_start.elapsed().as_secs_f64();
                let fps = if secs > 0.0 {
                    (frames_window as f64 / secs).round() as u64
                } else {
                    0
                };
                shared.fps.store(fps, Ordering::Relaxed);
                // D6 (spec rev 3): snapshot the window counters for the stdout
                // ticker BEFORE they reset -- the ticker thread cannot see these
                // locals. probe_window is shared state read at the same moment.
                shared.pr_pub.store(frames_window, Ordering::Relaxed);
                shared.empty_pub.store(empty_window, Ordering::Relaxed);
                let vp = shared.probe_window.load(Ordering::Relaxed);
                shared.vp_pub.store(vp, Ordering::Relaxed);
                let body = status_json(shared, fps, frames_window, empty_window, vp, uac, locked);
                win::mark_dup_op(7);
                if let Err(e) = send_msg(io, pipe_lock, proto::T_STATUS, body.as_bytes()) {
                    // The ticker carries this text: a dying pipe must name its
                    // error, not just flip to waiting (v0.6.0 приёмка).
                    set_last_err(shared, &format!("send status: {e}"));
                    shared.broken.store(true, Ordering::SeqCst);
                    return SessionEnd::Broken;
                }
                win::mark_dup_op(0);
                frames_window = 0;
                empty_window = 0;
                shared.probe_window.store(0, Ordering::Relaxed);
                window_start = Instant::now();
            }
        }

        // Capture step, per mode. A pending GDI switch is parked in
        // switch_req and handled after the match, where the capturer borrow
        // has ended (the switch replaces the whole enum value).
        let mut switch_req: Option<(&'static str, String)> = None;

        match capturer {
            Capturer::Dxgi { cap, dup } => {
                if shared.monitor_dirty.swap(false, Ordering::SeqCst) {
                    let target = shared.wanted_monitor.load(Ordering::SeqCst);
                    match win::Capture::new_for_monitor(target) {
                        Ok(next_cap) => {
                            shared.monitor_count.store(next_cap.monitor_count, Ordering::Relaxed);
                            shared.monitor_index.store(next_cap.monitor_index, Ordering::Relaxed);
                            *shared.monitor_rect.lock().unwrap_or_else(|p| p.into_inner()) = next_cap.monitor_rect;
                            *dup = None;
                            *cap = next_cap;
                            seeded = false;
                            dup_since = Some(Instant::now());
                        }
                        Err(e) => set_last_err(shared, &format!("monitor switch {target}: {e}")),
                    }
                }
                // Duplication handle: (re)create lazily. The GDI switch
                // (trigger а) is only for a process where DDA never delivered
                // a frame; DDA that worked before keeps the old ladder -- 50
                // consecutive failures -> Fatal, lock-screen/UAC failures
                // never silently downgrade the capture path.
                if dup.is_none() {
                    if follow_desktop {
                        let r = win::attach_input_desktop();
                        let ok = r.is_ok();
                        if capture_desk_ok != Some(ok) {
                            capture_desk_ok = Some(ok);
                            let name = ascii(&win::thread_desktop_name()).replace(['"', '\\'], "'");
                            match r {
                                Ok(()) => log_line(&format!("{{\"ev\":\"capture-desktop\",\"attach\":\"ok\",\"desktop\":\"{name}\"}}")),
                                Err(e) => log_line(&format!("{{\"ev\":\"capture-desktop\",\"attach\":\"failed\",\"desktop\":\"{name}\",\"err\":\"{}\"}}", ascii(&e).replace(['"', '\\'], "'"))),
                            }
                        }
                    }
                    match cap.make_dup() {
                        Ok(d) => {
                            dup_fail_streak = 0;
                            first_dup_fail = None;
                            *dup = Some(d);
                            dup_since = Some(Instant::now());
                            seeded = false;
                        }
                        Err(e) => {
                            if first_dup_fail.is_none() {
                                first_dup_fail = Some(Instant::now());
                            }
                            dup_fail_streak += 1;
                            set_last_err(shared, &format!("duplication: {e}"));
                            if dup_fail_streak >= DUP_FAIL_GDI_SWITCH
                                && !shared.ever_framed.load(Ordering::Relaxed)
                                && first_dup_fail
                                    .map_or(false, |t| t.elapsed() >= DUP_FAIL_SWITCH_MIN)
                            {
                                switch_req = Some(("dup-fail", format!("duplication: {e}")));
                            } else if dup_fail_streak >= DUP_FAIL_GIVE_UP {
                                return SessionEnd::Fatal(format!(
                                    "duplication create failed repeatedly: {e}"
                                ));
                            } else {
                                std::thread::sleep(Duration::from_millis(200));
                                continue;
                            }
                        }
                    }
                }
                if switch_req.is_none() {
                    let grab = match dup.as_mut() {
                        Some(d) => d.grab(ACQUIRE_TIMEOUT_MS),
                        None => continue, // switch is pending below; next pass runs GDI
                    };

                    match grab {
                        win::Grab::Frame => {
                            timeout_since = None;
                            seeded = true; // настоящий кадр DXGI — стартовый больше не нужен
                            shared.display_off.store(false, Ordering::Relaxed);
                            other_err_streak = 0;

                            // Frame pacing: skip encode/send while inside the max_fps
                            // interval. The desktop texture is already consumed (released
                            // inside grab), so a skipped frame is just a dropped one.
                            let max_fps = *shared.max_fps.lock().unwrap_or_else(|p| p.into_inner());
                            let interval = Duration::from_secs_f64(1.0 / (max_fps.max(1)) as f64);
                            let due = last_encode.map_or(true, |t| t.elapsed() >= interval);
                            // Audit P1-1: until the hello is verified the frame is
                            // dropped before downscale -- this also keeps the
                            // black-frame probe from counting an unauthenticated
                            // window (no spurious GDI switch while a client is
                            // silently sitting on the pipe).
                            if due && shared.authenticated.load(Ordering::SeqCst) {
                                let (sw, sh, buf) = match dup.as_ref() {
                                    Some(d) => {
                                        let (w, h) = d.size();
                                        (w, h, d.buf())
                                    }
                                    None => continue,
                                };
                                let (px, pw, ph) = downscale(buf, sw, sh, FRAME_TARGET_W);

                                // Trigger (б-v2), DXGI arm only (spec revision 2): in
                                // GDI mode the switch has already happened and BitBlt
                                // returns the real framebuffer. Runs only on frames
                                // about to be encoded/sent, so an idle-static desktop
                                // (no frames at all) never reaches it. The streak can
                                // only grow while privacy_sleep is false (a dark-panel
                                // frame kills it instead); the switch handler below
                                // re-checks privacy before switching.
                                if privacy_sleep.load(Ordering::Relaxed) {
                                    black_streak = 0;
                                } else if frame_is_black(&px, pw, ph) {
                                    // D2: grace свежей дубликации — чёрные кадры
                                    // считаются только когда текущий dup живёт
                                    // дольше BLACK_GRACE_AFTER_DUP (момент
                                    // создания несёт сам Dup, поэтому grace
                                    // переживает переподключение пайпа); шум
                                    // пересоздания не жжёт one-shot.
                                    if dup
                                        .as_ref()
                                        .map_or(true, |d| d.since().elapsed() >= BLACK_GRACE_AFTER_DUP)
                                    {
                                        black_streak += 1;
                                        if black_streak >= BLACK_STREAK_SWITCH
                                            && !privacy_sleep.load(Ordering::Relaxed)
                                        {
                                            switch_req = Some((
                                                "black-frames",
                                                format!("{black_streak} black DDA frames in a row"),
                                            ));
                                        }
                                    }
                                } else {
                                    black_streak = 0;
                                }

                                if !encode_and_send(
                                    &cap.wic,
                                    &px,
                                    pw,
                                    ph,
                                    shared,
                                    io,
                                    pipe_lock,
                                    &mut frames_window,
                                    &mut last_encode,
                                ) {
                                    return SessionEnd::Broken;
                                }
                            }
                        }
                        win::Grab::Empty => {
                            // D1 (spec rev 3): a successful acquisition with
                            // no presentation (pointer-only metadata, no new
                            // pixels). Deliberately NOT: encoded, counted in
                            // frames_window/pr, display_off (either
                            // direction), black_streak (an empty acquisition
                            // is not a black frame). What it DOES prove is
                            // that the duplication is alive -- reset the wake
                            // ladder exactly like a real frame; otherwise
                            // mouse-over-static-content on a healthy machine
                            // (pointer updates arrive as Empty, plan Q7)
                            // would flip displayOff and poke monitor_power
                            // every 5 s. On a genuinely dark display there
                            // are no acquisitions at all (WAIT_TIMEOUT), so
                            // the ladder there is untouched.
                            timeout_since = None;
                            empty_window += 1;
                        }
                        win::Grab::Timeout => {
                            if seed_enabled
                                && !seeded
                                && dup_since.map_or(false, |t| t.elapsed() >= SEED_AFTER)
                                && shared.authenticated.load(Ordering::SeqCst)
                                && !privacy_sleep.load(Ordering::Relaxed)
                            {
                                seeded = true;
                                match win::Gdi::new().map(|mut g| (g.grab(1), g)) {
                                    Ok((win::Grab::Frame, g)) => {
                                        let (w, h) = g.size();
                                        let (px, pw, ph) = downscale(g.buf(), w, h, FRAME_TARGET_W);
                                        log_line("{\"ev\":\"seed\",\"result\":\"gdi-frame\"}");
                                        if !encode_and_send(
                                            &cap.wic,
                                            &px,
                                            pw,
                                            ph,
                                            shared,
                                            io,
                                            pipe_lock,
                                            &mut frames_window,
                                            &mut last_encode,
                                        ) {
                                            return SessionEnd::Broken;
                                        }
                                    }
                                    Ok(_) => log_line("{\"ev\":\"seed\",\"result\":\"no-frame\"}"),
                                    Err(e) => log_line(&format!(
                                        "{{\"ev\":\"seed\",\"result\":\"failed\",\"err\":\"{}\"}}",
                                        ascii(&e).replace(['"', '\\'], "'")
                                    )),
                                }
                            }
                            // Consecutive timeouts mean a still screen OR a powered-off
                            // display (ADR 0027: DPMS-off yields zero frames). After 5 s
                            // of silence we poke the display, but at most once per 5 s.
                            // Zero-frame idle is NORMAL and never switches (revision 2):
                            // the wake watchdog is the whole story here.
                            let since = match timeout_since {
                                Some(t) => t,
                                None => {
                                    let n = Instant::now();
                                    timeout_since = Some(n);
                                    n
                                }
                            };
                            if since.elapsed() >= TIMEOUT_WAKE_AFTER
                                && last_wake.map_or(true, |t| t.elapsed() >= WAKE_THROTTLE)
                            {
                                last_wake = Some(Instant::now());
                                timeout_since = Some(Instant::now()); // restart the 5 s window
                                // v0.6 fix (review): operator-requested privacy sleep must
                                // NOT be undone by the stuck-display watchdog — zero frames
                                // is exactly what privacy looks like. Wake only when the
                                // silence was not our own "sleep" command.
                                if !privacy_sleep.load(Ordering::Relaxed) {
                                    win::monitor_power(true);
                                    set_last_err(shared, "capture: long timeout, display wake attempted");
                                }
                                shared.display_off.store(true, Ordering::Relaxed);
                            }
                        }
                        win::Grab::AccessLost => {
                            // Secure-desktop switches (UAC, lock screen) invalidate the
                            // duplication. Recreate, but if this floods, exit honestly.
                            timeout_since = None;
                            let now = Instant::now();
                            access_lost_times.retain(|t| now.duration_since(*t) <= ACCESS_LOST_WINDOW);
                            access_lost_times.push(now);
                            if access_lost_times.len() > ACCESS_LOST_MAX {
                                return SessionEnd::Fatal(
                                    "access-lost restart flood: more than 3 recreations in 10 s".into(),
                                );
                            }
                            *dup = None; // recreated on the next loop pass
                        }
                        win::Grab::ModeChanged => {
                            // Display mode change: recreate duplication + staging for the
                            // new size; the out-of-date frame is dropped.
                            timeout_since = None;
                            *dup = None;
                        }
                        win::Grab::Err(e) => {
                            timeout_since = None;
                            other_err_streak += 1;
                            set_last_err(shared, &format!("capture: {e}"));
                            if other_err_streak >= OTHER_ERR_GIVE_UP {
                                return SessionEnd::Fatal(format!("capture errors persist: {e}"));
                            }
                            std::thread::sleep(Duration::from_millis(100));
                        }
                    }
                }
            }
            Capturer::Gdi { gdi, wic } => {
                // Privacy blackout (spec §4): the operator asked for a dark
                // panel, and a BitBlt of a DPMS-off display can return the
                // last framebuffer content -- grab, and therefore send,
                // nothing while privacy_sleep is on.
                if privacy_sleep.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
                // Gdi::grab paces itself to the max_fps interval, so no
                // encode due-check here: the loop period is already >= the
                // interval, every frame is due.
                let max_fps = *shared.max_fps.lock().unwrap_or_else(|p| p.into_inner());
                let interval_ms = (1000u32 / max_fps.max(1)).max(1);
                match gdi.grab(interval_ms) {
                    win::Grab::Frame => {
                        shared.display_off.store(false, Ordering::Relaxed);
                        other_err_streak = 0;
                        // Audit P1-1: nothing is encoded until the hello is
                        // verified; the grabbed frame is simply dropped.
                        if shared.authenticated.load(Ordering::SeqCst) {
                            let (sw, sh, buf) = {
                                let (w, h) = gdi.size();
                                (w, h, gdi.buf())
                            };
                            let (px, pw, ph) = downscale(buf, sw, sh, FRAME_TARGET_W);
                            // No black detection here (revision 2): the switch has
                            // already happened and BitBlt returns the real
                            // framebuffer, black or not.
                            if !encode_and_send(
                                wic,
                                &px,
                                pw,
                                ph,
                                shared,
                                io,
                                pipe_lock,
                                &mut frames_window,
                                &mut last_encode,
                            ) {
                                return SessionEnd::Broken;
                            }
                        }
                    }
                    win::Grab::ModeChanged => {
                        // The DIB was already rebuilt inside Gdi; the first
                        // frame for the new size arrives on the next pass.
                        shared.display_off.store(false, Ordering::Relaxed);
                    }
                    // Not produced in GDI mode: there is no AcquireNextFrame
                    // timeout, no duplication to lose, and BitBlt has no
                    // "empty acquisition" concept (it always returns real
                    // framebuffer bytes). No-op by design.
                    win::Grab::Timeout | win::Grab::AccessLost | win::Grab::Empty => {}
                    win::Grab::Err(e) => {
                        other_err_streak += 1;
                        set_last_err(shared, &format!("capture: {e}"));
                        if other_err_streak >= OTHER_ERR_GIVE_UP {
                            return SessionEnd::Fatal(format!("capture errors persist: {e}"));
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
            }
        }

        // One-time switch to GDI (trigger а: make_dup refused >= 5 times over
        // >= 5 s in a never-framed process; trigger б-v2: >= BLACK_STREAK_SWITCH
        // delivered DDA frames in a row are all black). Trigger (а) is gated on
        // ever_framed == false ("DDA never produced a frame in this process");
        // (б-v2) is not -- delivered black frames are exactly its target
        // disease. Zero-frame idle desktops never get here. Never while the
        // operator holds the panel dark (spec §4: a BitBlt of a dark panel can
        // return stale content) -- postpone instead; the streaks keep growing
        // and the switch happens on a later pass after wake.
        if let Some((reason, err)) = switch_req {
            if privacy_sleep.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(200));
                continue;
            }
            let wic = match capturer {
                Capturer::Dxgi { cap, .. } => cap.wic.clone(),
                Capturer::Gdi { .. } => continue, // already GDI: nothing to switch
            };
            match switch_to_gdi(shared, reason, &err, Some(&wic)) {
                Ok(g) => *capturer = g,
                Err(ge) => {
                    // GDI itself cannot initialize: honest capture-fatal exit
                    // (exit 2 now covers "both DXGI and GDI failed").
                    return SessionEnd::Fatal(format!(
                        "gdi fallback failed: {ge} (trigger: {err})"
                    ));
                }
            }
        }
    }
}

/// Encode one already-downscaled frame and push it down the pipe. The caller
/// owns the downscale step (the DXGI arm runs the black-capture probe on its
/// output between the two). Returns false when the pipe is gone (session must
/// end); a JPEG failure is reported via lastErr and the next grab retries, as
/// before.
#[allow(clippy::too_many_arguments)]
fn encode_and_send(
    wic: &win::Wic,
    px: &[u8],
    pw: u32,
    ph: u32,
    shared: &Shared,
    io: &File,
    pipe_lock: &Mutex<()>,
    frames_window: &mut u64,
    last_encode: &mut Option<Instant>,
) -> bool {
    // Audit P1-1, authoritative gate: no frame is encoded or delivered before
    // the hello is verified. True keeps the session alive; the frame is
    // dropped. The capture-loop call sites skip the work earlier -- this one
    // covers every caller.
    if !shared.authenticated.load(Ordering::SeqCst) {
        return true;
    }
    let q = *shared.jpeg_q.lock().unwrap_or_else(|p| p.into_inner()) / 100.0;
    match wic.encode(pw, ph, px, q) {
        Ok(jpeg) => {
            if let Err(e) = send_msg(io, pipe_lock, proto::T_FRAME, &jpeg) {
                // The ticker carries this text: a dying pipe must name its
                // error, not just flip to waiting (v0.6.0 приёмка).
                set_last_err(shared, &format!("send frame: {e}"));
                shared.broken.store(true, Ordering::SeqCst);
                return false;
            }
            *frames_window += 1;
            *last_encode = Some(Instant::now());
            // First successful delivery in the process: from here on the GDI
            // switch triggers are out (DDA demonstrably worked); applies to
            // both capture modes.
            shared.ever_framed.store(true, Ordering::Relaxed);
            true
        }
        Err(e) => {
            set_last_err(shared, &format!("jpeg: {e}"));
            true
        }
    }
}

fn status_json(shared: &Shared, fps: u64, pr: u64, empty: u64, vp: u64, uac: bool, locked: bool) -> String {
    let last_err = shared
        .last_err
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    // D6 (spec rev 3), additive: pr = frames encoded in the window (real
    // presents after the D1 empty filter, both capture modes), empty = DXGI
    // empty acquisitions in the window, vp = verified probes in the window,
    // probe = last probe outcome (persists across windows, "-" = none yet).
    let probe_last = *shared.probe_last.lock().unwrap_or_else(|p| p.into_inner());
    format!(
        "{{\"mode\":\"{}\",\"fps\":{},\"pr\":{},\"empty\":{},\"vp\":{},\"probe\":\"{}\",\"lastErr\":\"{}\",\"uac\":{},\"locked\":{},\"displayOff\":{},\"inputBlocked\":{},\"monitors\":{},\"monitor\":{}}}",
        mode(shared),
        fps,
        pr,
        empty,
        vp,
        probe_last,
        proto::jstr(&ascii(&last_err)),
        uac,
        locked,
        display_off(shared),
        shared.input_blocked.load(Ordering::Relaxed),
        shared.monitor_count.load(Ordering::Relaxed),
        shared.monitor_index.load(Ordering::Relaxed),
    )
}

fn send_msg(io: &File, pipe_lock: &Mutex<()>, ty: u8, payload: &[u8]) -> std::io::Result<()> {
    let msg = proto::encode_msg(ty, payload);
    // The handle is synchronous (no FILE_FLAG_OVERLAPPED): never write while
    // the reader holds a read in flight — Windows serializes I/O on the
    // handle and the write would wait for the reader's next message
    // (v0.6.0 приёмка: dup=7 deadlock, statuses never reached the client).
    let _guard = pipe_lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut io = io;
    io.write_all(&msg)
}

// ---------------------------------------------------------------------------
// Downscale: box (area average) resample, integer source rectangles, no crates
// ---------------------------------------------------------------------------

fn downscale(src: &[u8], w: u32, h: u32, target_w: u32) -> (Vec<u8>, u32, u32) {
    if w == 0 || h == 0 {
        return (Vec::new(), 0, 0);
    }
    let row = w as usize * 4;
    if w <= target_w {
        // No upscaling (honest pass-through); rows are compacted to a w*4
        // stride (grab already copies compact rows, this also protects the
        // WIC stride assumption).
        let mut out = Vec::with_capacity(row * h as usize);
        for r in 0..h as usize {
            let a = r * row;
            out.extend_from_slice(&src[a..a + row]);
        }
        return (out, w, h);
    }
    let tw = target_w;
    let th = (((h as u64) * (tw as u64) / w as u64).max(1)) as u32;
    let mut out = vec![0u8; (tw as usize) * (th as usize) * 4];
    for dy in 0..th {
        let sy0 = ((dy as u64) * (h as u64) / th as u64) as u32;
        let sy1 = ((((dy as u64) + 1) * (h as u64) / th as u64) as u32).max(sy0 + 1);
        for dx in 0..tw {
            let sx0 = ((dx as u64) * (w as u64) / tw as u64) as u32;
            let sx1 = ((((dx as u64) + 1) * (w as u64) / tw as u64) as u32).max(sx0 + 1);
            let (mut sr, mut sg, mut sb) = (0u64, 0u64, 0u64);
            let mut count = 0u64;
            for sy in sy0..sy1 {
                let base = sy as usize * row;
                for sx in sx0..sx1 {
                    let p = base + sx as usize * 4;
                    sb += src[p] as u64; // BGRA layout
                    sg += src[p + 1] as u64;
                    sr += src[p + 2] as u64;
                    count += 1;
                }
            }
            let o = ((dy as usize) * (tw as usize) + dx as usize) * 4;
            out[o] = (sb / count) as u8;
            out[o + 1] = (sg / count) as u8;
            out[o + 2] = (sr / count) as u8;
            out[o + 3] = 255; // screen capture: alpha always opaque
        }
    }
    (out, tw, th)
}

// ---------------------------------------------------------------------------
// Black-capture probe (spec revision 2, trigger б-v2): a DDA that composites
// no content (Basic Display Adapter VMs) delivers real frames that are solid
// black; wake never restores them. Runs only on frames about to be
// encoded/sent, so idle-static desktops (no frames at all) never pay for it.
// ---------------------------------------------------------------------------

/// True when every 16th pixel of the compact BGRA frame has max(R,G,B) <= 8.
/// Linear stride-16 raster walk: ~64k 3-byte samples at 1280x800, allocation-
/// free. Indexing is in-bounds by construction: the upfront length check
/// guarantees `need <= px.len()` and the loop steps strictly inside `need`.
fn frame_is_black(px: &[u8], w: u32, h: u32) -> bool {
    let need = w as usize * h as usize * 4;
    if w == 0 || h == 0 || px.len() < need {
        return true; // nothing to see counts as black (never trips the probe)
    }
    for p in (0..need).step_by(16 * 4) {
        // BGRA layout: [p]=B, [p+1]=G, [p+2]=R.
        let b = px[p] as u32;
        let g = px[p + 1] as u32;
        let r = px[p + 2] as u32;
        if r.max(g).max(b) > 8 {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// Background threads: stdout tick + stdin lifecycle
// ---------------------------------------------------------------------------

/// One ASCII JSON diagnostic line on stdout every 10 s.
fn spawn_ticker(shared: Arc<Shared>) {
    std::thread::spawn(move || {
        let mut last = Instant::now();
        loop {
            std::thread::sleep(Duration::from_millis(250));
            if shared.stop.load(Ordering::SeqCst) {
                return;
            }
            if last.elapsed() < TICK_PERIOD {
                continue;
            }
            last = Instant::now();
            let state = shared
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            let fps = shared.fps.load(Ordering::Relaxed);
            // dup/err: where the capture thread currently is — make_dup steps
            // (1 cast, 2 DuplicateOutput, 3 desc, 4 staging, 0=done/idle) or the
            // status path (6=status_json, 7=STATUS write); err = last error text.
            // A wedged call is otherwise invisible: the STATUS channel lives on
            // the same stuck thread, the ticker thread does not.
            let err = shared
                .last_err
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            log_line(&format!(
                "{{\"ev\":\"tick\",\"state\":\"{}\",\"mode\":\"{}\",\"fps\":{},\"pr\":{},\"empty\":{},\"vp\":{},\"probe\":\"{}\",\"displayOff\":{},\"dup\":{},\"err\":\"{}\"}}",
                proto::jstr(&state),
                mode(&shared),
                fps,
                // D6 (spec rev 3): snapshots of the last status window,
                // published by the capture thread at each STATUS write.
                shared.pr_pub.load(Ordering::Relaxed),
                shared.empty_pub.load(Ordering::Relaxed),
                shared.vp_pub.load(Ordering::Relaxed),
                *shared.probe_last.lock().unwrap_or_else(|p| p.into_inner()),
                display_off(&shared),
                win::last_dup_op(),
                proto::jstr(&ascii(&err)),
            ));
        }
    });
}

fn clamp_helper_fps(raw: f64) -> u32 {
    if !raw.is_finite() {
        return 24;
    }
    raw.round().clamp(5.0, 60.0) as u32
}

#[cfg(test)]
mod tests {
    use super::clamp_helper_fps;

    #[test]
    fn clamp_helper_fps_enforces_5_to_60_bounds() {
        assert_eq!(clamp_helper_fps(0.0), 5);
        assert_eq!(clamp_helper_fps(-10.0), 5);
        assert_eq!(clamp_helper_fps(15.0), 15);
        assert_eq!(clamp_helper_fps(30.0), 30);
        assert_eq!(clamp_helper_fps(60.0), 60);
        assert_eq!(clamp_helper_fps(144.0), 60);
        assert_eq!(clamp_helper_fps(f64::NAN), 24);
        assert_eq!(clamp_helper_fps(f64::INFINITY), 24);
    }
}

// v0.6: stdin lifecycle watcher removed — the helper is spawned DETACHED
// (no stdin at all); the service kills it via taskkill /T on session end.
// (The original stdin-EOF watcher exited the process directly: a blocked
// ConnectNamedPipe has no clean interrupt without overlapped IO, v1 keeps
// blocking calls; nothing else owns clean shutdown.)
