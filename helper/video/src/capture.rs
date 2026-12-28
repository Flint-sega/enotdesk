// Capture loop and DXGI -> GDI recovery ladder (CS-7).
// Extracted from main.rs without changing capture tuning, GDI triggers, or status cadence.

use std::fs::File;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::frame::{ascii, downscale, encode_and_send, frame_is_black, send_msg, status_json};
use crate::{log_line, proto, set_last_err, set_mode, win, SessionEnd, Shared};

// Capture tuning.
const FRAME_TARGET_W: u32 = 1280; // downscale target width (no upscale below it)
const ACQUIRE_TIMEOUT_MS: u32 = 100; // AcquireNextFrame poll window

// Recovery ladders (RustDesk mechanics, ADR 0027).
const ACCESS_LOST_WINDOW: Duration = Duration::from_secs(10);
const ACCESS_LOST_MAX: usize = 3; // more recreations than this in the window -> honest exit
const SEED_AFTER: Duration = Duration::from_millis(1500); // стартовый кадр GDI, если DXGI молчит
const TIMEOUT_WAKE_AFTER: Duration = Duration::from_secs(5); // consecutive timeouts -> wake display
const WAKE_THROTTLE: Duration = Duration::from_secs(5); // wake attempts at least this far apart
const DUP_FAIL_GIVE_UP: u32 = 50; // ~10 s of 200 ms retries -> honest exit (the ever-framed path)
const DUP_FAIL_GDI_SWITCH: u32 = 5; // never-framed only: consecutive make_dup failures
const DUP_FAIL_SWITCH_MIN: Duration = Duration::from_secs(5); // never-framed only: streak must span this long
const BLACK_STREAK_SWITCH: u32 = 10; // б-v2: consecutive delivered DDA frames that are all black -> switch
const BLACK_GRACE_AFTER_DUP: Duration = Duration::from_secs(2); // D2: fresh-dup grace before black frames count
const OTHER_ERR_GIVE_UP: u32 = 50; // ~5 s of 100 ms backoffs -> honest exit
const STATUS_PERIOD: Duration = Duration::from_secs(2);

// ---------------------------------------------------------------------------
// Capture mode (spec §2): DXGI first; at most ONE switch to GDI per process
// lifetime, then DXGI is never retried again.
// ---------------------------------------------------------------------------

pub(crate) enum Capturer {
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
pub(crate) fn switch_to_gdi(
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

pub(crate) fn capture_session(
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
    let mut empty_window: u64 = 0;
    let mut timeout_since: Option<Instant> = None;
    let mut last_wake: Option<Instant> = None;
    let mut dup_fail_streak: u32 = 0;
    let mut first_dup_fail: Option<Instant> = None;
    let mut black_streak: u32 = 0;
    let mut other_err_streak: u32 = 0;
    let follow_desktop = std::env::var("ENOT_VIDEO_FOLLOW").map_or(true, |v| v != "off");
    let mut capture_desk_ok: Option<bool> = None;
    let seed_enabled = std::env::var("ENOT_VIDEO_SEED").map_or(true, |v| v != "off");
    let mut dup_since: Option<Instant> = Some(Instant::now());
    let mut seeded = false;

    loop {
        if shared.auth_fail.load(Ordering::SeqCst) {
            return SessionEnd::Auth;
        }
        if shared.broken.load(Ordering::SeqCst) || shared.stop.load(Ordering::SeqCst) {
            return SessionEnd::Broken;
        }

        if last_status.elapsed() >= STATUS_PERIOD {
            last_status = Instant::now();
            if shared.authenticated.load(Ordering::SeqCst) {
                win::mark_dup_op(6);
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
                shared.pr_pub.store(frames_window, Ordering::Relaxed);
                shared.empty_pub.store(empty_window, Ordering::Relaxed);
                let vp = shared.probe_window.load(Ordering::Relaxed);
                shared.vp_pub.store(vp, Ordering::Relaxed);
                let body = status_json(shared, fps, frames_window, empty_window, vp, uac, locked);
                win::mark_dup_op(7);
                if let Err(e) = send_msg(io, pipe_lock, proto::T_STATUS, body.as_bytes()) {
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
                        None => continue,
                    };

                    match grab {
                        win::Grab::Frame => {
                            timeout_since = None;
                            seeded = true;
                            shared.display_off.store(false, Ordering::Relaxed);
                            other_err_streak = 0;

                            let max_fps = *shared.max_fps.lock().unwrap_or_else(|p| p.into_inner());
                            let interval = Duration::from_secs_f64(1.0 / (max_fps.max(1)) as f64);
                            let due = last_encode.map_or(true, |t| t.elapsed() >= interval);
                            if due && shared.authenticated.load(Ordering::SeqCst) {
                                let (sw, sh, buf) = match dup.as_ref() {
                                    Some(d) => {
                                        let (w, h) = d.size();
                                        (w, h, d.buf())
                                    }
                                    None => continue,
                                };
                                let (px, pw, ph) = downscale(buf, sw, sh, FRAME_TARGET_W);

                                if privacy_sleep.load(Ordering::Relaxed) {
                                    black_streak = 0;
                                } else if frame_is_black(&px, pw, ph) {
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
                                timeout_since = Some(Instant::now());
                                if !privacy_sleep.load(Ordering::Relaxed) {
                                    win::monitor_power(true);
                                    set_last_err(shared, "capture: long timeout, display wake attempted");
                                }
                                shared.display_off.store(true, Ordering::Relaxed);
                            }
                        }
                        win::Grab::AccessLost => {
                            timeout_since = None;
                            let now = Instant::now();
                            access_lost_times.retain(|t| now.duration_since(*t) <= ACCESS_LOST_WINDOW);
                            access_lost_times.push(now);
                            if access_lost_times.len() > ACCESS_LOST_MAX {
                                return SessionEnd::Fatal(
                                    "access-lost restart flood: more than 3 recreations in 10 s".into(),
                                );
                            }
                            *dup = None;
                        }
                        win::Grab::ModeChanged => {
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
                if privacy_sleep.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
                let max_fps = *shared.max_fps.lock().unwrap_or_else(|p| p.into_inner());
                let interval_ms = (1000u32 / max_fps.max(1)).max(1);
                match gdi.grab(interval_ms) {
                    win::Grab::Frame => {
                        shared.display_off.store(false, Ordering::Relaxed);
                        other_err_streak = 0;
                        if shared.authenticated.load(Ordering::SeqCst) {
                            let (sw, sh, buf) = {
                                let (w, h) = gdi.size();
                                (w, h, gdi.buf())
                            };
                            let (px, pw, ph) = downscale(buf, sw, sh, FRAME_TARGET_W);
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
                        shared.display_off.store(false, Ordering::Relaxed);
                    }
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

        if let Some((reason, err)) = switch_req {
            if privacy_sleep.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(200));
                continue;
            }
            let wic = match capturer {
                Capturer::Dxgi { cap, .. } => cap.wic.clone(),
                Capturer::Gdi { .. } => continue,
            };
            match switch_to_gdi(shared, reason, &err, Some(&wic)) {
                Ok(g) => *capturer = g,
                Err(ge) => {
                    return SessionEnd::Fatal(format!(
                        "gdi fallback failed: {ge} (trigger: {err})"
                    ));
                }
            }
        }
    }
}
