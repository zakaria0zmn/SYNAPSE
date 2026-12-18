//! Live invalidation of two held WGC frames. No frame is returned, retried,
//! repaired or persisted. All window changes run on the owning creator thread.
use super::*;
use crate::visible::Pattern;
use std::sync::mpsc::{RecvTimeoutError, sync_channel};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmFlush, DwmGetWindowAttribute};

const SHRUNK: (i32, i32) = (256, 144);
const COVER: (i32, i32, i32, i32) = (24, 18, 96, 52);
const POLL: Duration = Duration::from_millis(2);

#[derive(Clone, Copy)]
enum Change {
    Resize,
    Close,
}

impl Change {
    fn pattern(self) -> Pattern {
        match self {
            Self::Resize => Pattern::Original,
            Self::Close => Pattern::Mirrored,
        }
    }

    fn verify(self, held: bool, result: Result<Evidence>) -> Result<()> {
        match (self, held, result) {
            (Self::Resize, true, Err(Failure::Bounds))
            | (Self::Close, true, Err(Failure::Identity)) => Ok(()),
            (_, _, Err(reason)) => Err(reason),
            (_, _, Ok(_)) => Err(Failure::Identity), // stale frame would have escaped
        }
    }
}

fn rect(target: Target, admission: &Admission<'_>) -> Result<RECT> {
    admission.check()?;
    let hwnd = target.identity()?;
    let mut bounds = RECT::default();
    unsafe {
        verify_dpi(target.dpi, GetDpiForWindow(hwnd))?;
        let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let mut cloaked = 0u32;
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&raw mut cloaked).cast(),
            size_of::<u32>() as u32,
        )?;
        if !IsWindowVisible(hwnd).as_bool()
            || IsIconic(hwnd).as_bool()
            || native_enabled(hwnd)?
            || GetActiveWindow() == hwnd
            || cloaked != 0
            || style & WS_EX_NOACTIVATE.0 == 0
            || style & (WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST).0 != 0
        {
            return Err(Failure::Identity);
        }
        GetWindowRect(hwnd, &mut bounds)?;
    }
    Ok(bounds)
}

fn cover_rect(base: RECT) -> Result<RECT> {
    let (dx, dy, w, h) = COVER;
    let left = base.left.checked_add(dx).ok_or(Failure::Bounds)?;
    let top = base.top.checked_add(dy).ok_or(Failure::Bounds)?;
    let right = left.checked_add(w).ok_or(Failure::Bounds)?;
    let bottom = top.checked_add(h).ok_or(Failure::Bounds)?;
    if right >= base.right || bottom >= base.bottom {
        return Err(Failure::Bounds);
    }
    Ok(RECT {
        left,
        top,
        right,
        bottom,
    })
}

// A disabled owned popup is above its owner by construction. Require actual
// overlapping geometry and an uncloaked compositor state on both windows;
// never query z-order neighbours or read anything from a display DC.
fn verify_scene(target: Target, cover: Option<Target>, admission: &Admission<'_>) -> Result<()> {
    let hwnd = target.check(admission)?;
    let base = rect(target, admission)?;
    if let Some(other) = cover {
        if other.hwnd == target.hwnd
            || other.creator != target.creator
            || other.marker == target.marker
            || other.dpi != target.dpi
            || rect(other, admission)? != cover_rect(base)?
            || unsafe { GetWindow(other.identity()?, GW_OWNER)? } != hwnd
        {
            return Err(Failure::Identity);
        }
    }
    Ok(())
}

fn paint_if_needed(target: Target, pattern: Pattern) -> Result<()> {
    let hwnd = target.identity()?;
    let mut msg = MSG::default();
    if unsafe { PeekMessageW(&mut msg, Some(hwnd), WM_PAINT, WM_PAINT, PM_REMOVE).as_bool() } {
        visible::paint_pattern(target.identity()?, pattern)?;
    }
    Ok(())
}

fn resize(target: Target, admission: &Admission<'_>, size: (i32, i32)) -> Result<()> {
    let before = rect(target, admission)?;
    unsafe {
        SetWindowPos(
            target.identity()?,
            None,
            0,
            0,
            size.0,
            size.1,
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOMOVE,
        )
        .map_err(|e| Failure::Wgc("resize", e.code().0))?;
    }
    let after = rect(target, admission)?;
    if (before.left, before.top) != (after.left, after.top)
        || (
            after.right.checked_sub(after.left),
            after.bottom.checked_sub(after.top),
        ) != (Some(size.0), Some(size.1))
    {
        return Err(Failure::Bounds);
    }
    Ok(())
}

// A new observed geometry epoch gets a new property even when restored to
// the same dimensions. The old identity cannot become admissible again (ABA).
fn restore(target: &mut Target, admission: &Admission<'_>) -> Result<()> {
    let old = *target;
    admission.check()?;
    let marker = new_marker()?;
    unsafe {
        SetPropW(old.identity()?, TAG, Some(HANDLE(marker as _)))?;
    }
    target.marker = marker;
    resize(*target, admission, (WIDTH, HEIGHT))?;
    target.check(admission)?;
    if old.identity() != Err(Failure::Identity) {
        return Err(Failure::Identity);
    }
    visible::redraw(target.identity()?, Pattern::Mirrored)
}

fn show_cover(target: Target, cover: Target, admission: &Admission<'_>) -> Result<()> {
    let at = cover_rect(rect(target, admission)?)?;
    let hwnd = cover.identity()?;
    unsafe {
        if GetWindow(hwnd, GW_OWNER)? != target.identity()?
            || IsWindowVisible(hwnd).as_bool()
            || native_enabled(hwnd)?
        {
            return Err(Failure::Identity);
        }
        SetWindowPos(
            hwnd,
            None,
            at.left,
            at.top,
            COVER.2,
            COVER.3,
            SWP_NOZORDER | SWP_NOACTIVATE,
        )
        .map_err(|e| Failure::Wgc("resize", e.code().0))?;
    }
    admission.check()?;
    visible::redraw(cover.identity()?, Pattern::Cover)
}

fn exercise(
    target: Target,
    cover: Option<Target>,
    admission: &Admission<'_>,
    change: Change,
    transition: impl FnOnce() -> Result<()>,
) -> Result<()> {
    admission.check()?;
    unsafe { DwmFlush()? };
    verify_scene(target, cover, admission)?;
    thread::scope(|scope| {
        // Interlock only *after* a real frame has been fully copied, verified,
        // and its target rechecked. Releasing a stale frame must fail inside
        // the common WGC path, before the frame, pool and session are closed.
        let (held, ready) = sync_channel(1);
        let (release, ack) = sync_channel(1);
        let task = thread::Builder::new()
            .spawn_scoped(scope, move || {
                unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
                let _apartment = Apartment;
                wgc::capture_checked(target, admission, |evidence| {
                    let Evidence::Frame {
                        width: 320,
                        height: 180,
                        bgra,
                    } = evidence
                    else {
                        return Err(Failure::Bounds);
                    };
                    visible::check_pixels(bgra, change.pattern())?;
                    target.check(admission)?;
                    held.send(()).map_err(|_| Failure::Unavailable)?;
                    loop {
                        admission.check()?;
                        match ack.recv_timeout(POLL) {
                            Ok(()) => return admission.check(),
                            Err(RecvTimeoutError::Timeout) => continue,
                            Err(RecvTimeoutError::Disconnected) => {
                                return Err(Failure::Unavailable);
                            }
                        }
                    }
                })
            })
            .map_err(|_| Failure::Unavailable)?;
        let changed: Result<bool> = (|| {
            while !task.is_finished() {
                admission.check()?;
                if ready.try_recv().is_ok() {
                    verify_scene(target, cover, admission)?;
                    transition()?;
                    release.send(()).map_err(|_| Failure::Unavailable)?;
                    return Ok(true);
                }
                paint_if_needed(target, change.pattern())?;
                if let Some(other) = cover {
                    paint_if_needed(other, Pattern::Cover)?;
                }
                thread::sleep(POLL);
            }
            Ok(false)
        })();
        drop(release);
        let outcome = joined(task.join());
        if matches!(outcome, Err(Failure::Cleanup)) {
            return Err(Failure::Cleanup);
        }
        let held = changed?;
        admission.check()?;
        change.verify(held, outcome)
    })
}

fn close(target: &mut Option<Target>) -> Result<()> {
    if let Some(active) = target.take() {
        active.close()?;
    }
    Ok(())
}

fn scenario(admission: &Admission<'_>) -> Result<u32> {
    admission.check()?;
    let initial = create(FixtureRoot::VisibleControl)?;
    let mut target = Some(initial);
    let mut cover = None;
    let result = (|| {
        admission.check()?;
        visible::present(initial.identity()?)?;
        exercise(initial, None, admission, Change::Resize, || {
            resize(initial, admission, SHRUNK)
        })?;
        let next = target.as_mut().ok_or(Failure::Identity)?;
        restore(next, admission)?;
        let current = *next;
        admission.check()?;
        let other = create_owned(FixtureRoot::VisibleControl, Some(current))?;
        cover = Some(other);
        show_cover(current, other, admission)?;
        exercise(current, cover, admission, Change::Close, || {
            close(&mut cover)?;
            close(&mut target)
        })?;
        Ok(initial.dpi)
    })();
    // Both closes are attempted even on an interrupted operation. Never retry
    // a failed destruction against a potentially reused HWND.
    let first = close(&mut cover);
    let second = close(&mut target);
    first.and(second)?;
    result
}

pub(crate) fn run(admission: &Admission<'_>) -> Result<u32> {
    thread::scope(|scope| {
        let task = thread::Builder::new()
            .spawn_scoped(scope, || scenario(admission))
            .map_err(|_| Failure::Unavailable)?;
        task.join().unwrap_or(Err(Failure::Cleanup))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_stale_success_unrelated_errors_and_unproved_interlocks() {
        for (op, expected) in [
            (Change::Resize, Failure::Bounds),
            (Change::Close, Failure::Identity),
        ] {
            assert_eq!(op.verify(true, Err(expected)), Ok(()));
            assert_eq!(op.verify(false, Err(expected)), Err(expected));
            for failure in [
                Failure::Cleanup,
                Failure::Denied,
                Failure::Deadline,
                Failure::PixelMismatch,
            ] {
                assert_eq!(op.verify(true, Err(failure)), Err(failure));
            }
            let bytes = vec![0u8; FRAME_BYTES].into_boxed_slice();
            assert!(
                op.verify(
                    true,
                    Ok(Evidence::Frame {
                        width: 320,
                        height: 180,
                        bgra: bytes
                    })
                )
                .is_err()
            );
        }
        assert!(Change::Close.verify(true, Err(Failure::Bounds)).is_err());
        assert!(Change::Resize.verify(true, Err(Failure::Identity)).is_err());
    }

    #[test]
    fn cover_must_fit_strictly_inside_target_without_arithmetic_wrap() {
        let base = RECT {
            left: -320,
            top: -180,
            right: 0,
            bottom: 0,
        };
        let r = cover_rect(base).unwrap();
        assert_eq!((r.left, r.top, r.right, r.bottom), (-296, -162, -200, -110));
        assert!(
            cover_rect(RECT {
                left: i32::MAX,
                ..base
            })
            .is_err()
        );
        assert!(
            cover_rect(RECT {
                top: i32::MAX - 50,
                bottom: i32::MAX,
                ..base
            })
            .is_err()
        );
        assert!(
            cover_rect(RECT {
                bottom: -120,
                ..base
            })
            .is_err()
        );
    }
}
