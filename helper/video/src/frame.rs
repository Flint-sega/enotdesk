// Frame processing, JPEG encoding, status serialization, and pipe framing (CS-7).
// Extracted from main.rs without changing protocol, downscale math, or black-frame detection.

use std::fs::File;
use std::io::Write as _;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::Instant;

use crate::{display_off, mode, proto, set_last_err, win, Shared};

/// Keep stdout ASCII-only: every dynamic string goes through this.
pub(crate) fn ascii(s: &str) -> String {
    s.chars()
        .map(|c| if (c as u32) < 0x80 { c } else { '?' })
        .collect()
}

/// Encode one already-downscaled frame and push it down the pipe. The caller
/// owns the downscale step (the DXGI arm runs the black-capture probe on its
/// output between the two). Returns false when the pipe is gone (session must
/// end); a JPEG failure is reported via lastErr and the next grab retries.
#[allow(clippy::too_many_arguments)]
pub(crate) fn encode_and_send(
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
    // the hello is verified. True keeps the session alive; the frame is dropped.
    if !shared.authenticated.load(Ordering::SeqCst) {
        return true;
    }
    let q = *shared.jpeg_q.lock().unwrap_or_else(|p| p.into_inner()) / 100.0;
    match wic.encode(pw, ph, px, q) {
        Ok(jpeg) => {
            if let Err(e) = send_msg(io, pipe_lock, proto::T_FRAME, &jpeg) {
                set_last_err(shared, &format!("send frame: {e}"));
                shared.broken.store(true, Ordering::SeqCst);
                return false;
            }
            *frames_window += 1;
            *last_encode = Some(Instant::now());
            shared.ever_framed.store(true, Ordering::Relaxed);
            true
        }
        Err(e) => {
            set_last_err(shared, &format!("jpeg: {e}"));
            true
        }
    }
}

pub(crate) fn status_json(
    shared: &Shared,
    fps: u64,
    pr: u64,
    empty: u64,
    vp: u64,
    uac: bool,
    locked: bool,
) -> String {
    let last_err = shared
        .last_err
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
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

pub(crate) fn send_msg(io: &File, pipe_lock: &Mutex<()>, ty: u8, payload: &[u8]) -> std::io::Result<()> {
    let msg = proto::encode_msg(ty, payload);
    // Synchronous handle: serialize against reader's Peek/ReadFile under pipe_lock.
    let _guard = pipe_lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut io = io;
    io.write_all(&msg)
}

// ---------------------------------------------------------------------------
// Downscale: box (area average) resample, integer source rectangles, no crates
// ---------------------------------------------------------------------------

pub(crate) fn downscale(src: &[u8], w: u32, h: u32, target_w: u32) -> (Vec<u8>, u32, u32) {
    if w == 0 || h == 0 {
        return (Vec::new(), 0, 0);
    }
    let row = w as usize * 4;
    if w <= target_w {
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

/// True when every 16th pixel of the compact BGRA frame has max(R,G,B) <= 8.
pub(crate) fn frame_is_black(px: &[u8], w: u32, h: u32) -> bool {
    let need = w as usize * h as usize * 4;
    if w == 0 || h == 0 || px.len() < need {
        return true;
    }
    for p in (0..need).step_by(16 * 4) {
        let b = px[p] as u32;
        let g = px[p + 1] as u32;
        let r = px[p + 2] as u32;
        if r.max(g).max(b) > 8 {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::{ascii, downscale, frame_is_black};

    #[test]
    fn ascii_replaces_non_ascii_chars() {
        assert_eq!(ascii("ok 123"), "ok 123");
        assert_eq!(ascii("привет"), "??????");
    }

    #[test]
    fn downscale_preserves_small_and_averages_large() {
        assert_eq!(downscale(&[], 0, 10, 1280), (Vec::new(), 0, 0));
        let small = vec![10, 20, 30, 255, 40, 50, 60, 255];
        let (out, w, h) = downscale(&small, 2, 1, 1280);
        assert_eq!((w, h), (2, 1));
        assert_eq!(out, small);

        // 4x2 solid color downscaled to width 2 -> 2x1 with same BGRA and opaque alpha.
        let src = [10u8, 20, 30, 0].repeat(8);
        let (d, dw, dh) = downscale(&src, 4, 2, 2);
        assert_eq!((dw, dh), (2, 1));
        assert_eq!(d, vec![10, 20, 30, 255, 10, 20, 30, 255]);
    }

    #[test]
    fn frame_is_black_detects_dark_and_bright_frames() {
        let black = vec![0u8; 32 * 4];
        assert!(frame_is_black(&black, 32, 1));
        let mut bright = black.clone();
        bright[16 * 4 + 2] = 200; // R on 16th pixel
        assert!(!frame_is_black(&bright, 32, 1));
        assert!(frame_is_black(&[], 0, 0));
    }
}
