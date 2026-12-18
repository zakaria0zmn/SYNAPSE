//! Single creator, no handle import, title lookup, enumeration, or external target.
use super::*;
use std::{sync::atomic::AtomicUsize, thread};
use windows::{
    Win32::{
        Foundation::{HANDLE, HWND, RECT},
        System::{
            Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
            Threading::GetCurrentThreadId,
            WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
        },
        UI::{
            Accessibility::*, HiDpi::GetDpiForWindow, Input::KeyboardAndMouse::GetActiveWindow,
            WindowsAndMessaging::*,
        },
    },
    core::w,
};

#[cfg(feature = "owned-lifecycle")]
pub(super) mod lifecycle;

const TAG: windows::core::PCWSTR = w!("SYNAPSE.06A.HiddenFixture.Generation");
static NEXT: AtomicUsize = AtomicUsize::new(1);

// The raw value is private and crosses only into the scoped MTA thread. The
// creator remains alive and does not re-create any window during that scope.
#[derive(Clone, Copy)]
pub(super) struct Target {
    hwnd: usize,
    creator: u32,
    marker: usize,
    dpi: u32,
    root: FixtureRoot,
}

impl Target {
    fn handle(self) -> HWND {
        HWND(self.hwnd as _)
    }

    fn matches(self, pid: u32, thread: u32, marker: usize) -> bool {
        pid == std::process::id()
            && thread != 0
            && thread == self.creator
            && marker != 0
            && marker == self.marker
    }

    fn identity(self) -> Result<HWND> {
        let hwnd = self.handle();
        let mut pid = 0;
        let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid != std::process::id() || tid == 0 || tid != self.creator {
            return Err(Failure::Identity);
        }
        let marker = unsafe { GetPropW(hwnd, TAG) }.0 as usize;
        if !self.matches(pid, tid, marker) {
            return Err(Failure::Identity);
        }
        Ok(hwnd)
    }

    pub(super) fn check(self, admission: &Admission<'_>) -> Result<HWND> {
        admission.check()?;
        let hwnd = self.identity()?;
        verify_dpi(self.dpi, unsafe { GetDpiForWindow(hwnd) })?;
        let mut rect = RECT::default();
        unsafe {
            if IsWindowVisible(hwnd).as_bool() != (self.root == FixtureRoot::VisibleControl)
                || IsIconic(hwnd).as_bool()
                || (self.root == FixtureRoot::VisibleControl && native_enabled(hwnd)?)
            {
                return Err(Failure::Identity);
            }
            GetWindowRect(hwnd, &mut rect)?;
        }
        check_size(
            rect.right.saturating_sub(rect.left),
            rect.bottom.saturating_sub(rect.top),
        )?;
        Ok(hwnd)
    }

    // Hidden state only. Prove that a smaller client invalidates the original
    // dimensions and that we have restored this exact target before showing it.
    fn check_resize(self, admission: &Admission<'_>) -> Result<()> {
        let verify_hidden = || -> Result<HWND> {
            admission.check()?;
            let hwnd = self.identity()?;
            verify_dpi(self.dpi, unsafe { GetDpiForWindow(hwnd) })?;
            if unsafe {
                IsWindowVisible(hwnd).as_bool()
                    || IsIconic(hwnd).as_bool()
                    || GetActiveWindow() == hwnd
            } || native_enabled(hwnd)?
            {
                return Err(Failure::Identity);
            }
            Ok(hwnd)
        };
        for (width, height) in [(256, 144), (WIDTH, HEIGHT)] {
            let hwnd = verify_hidden()?;
            unsafe {
                SetWindowPos(
                    hwnd,
                    None,
                    0,
                    0,
                    width,
                    height,
                    SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOMOVE,
                )
                .map_err(|e| Failure::Wgc("resize", e.code().0))?;
            }
            let mut rect = RECT::default();
            unsafe {
                GetWindowRect(verify_hidden()?, &mut rect)?;
            }
            let w = rect.right.saturating_sub(rect.left);
            let h = rect.bottom.saturating_sub(rect.top);
            if (w, h) != (width, height) || (check_size(w, h).is_ok() != (width == WIDTH)) {
                return Err(Failure::Bounds);
            }
        }
        Ok(())
    }

    fn close(self) -> Result<()> {
        let hwnd = self.identity().map_err(|_| Failure::Cleanup)?;
        unsafe {
            let prop = RemovePropW(hwnd, TAG);
            DestroyWindow(hwnd).map_err(|_| Failure::Cleanup)?;
            if IsWindow(Some(hwnd)).as_bool()
                || prop.map_err(|_| Failure::Cleanup)?.0 as usize != self.marker
            {
                return Err(Failure::Cleanup);
            }
        }
        Ok(())
    }
}

fn verify_dpi(expected: u32, observed: u32) -> Result<()> {
    if !(48..=960).contains(&expected) || observed != expected {
        return Err(Failure::Identity);
    }
    Ok(())
}

fn new_marker() -> Result<usize> {
    NEXT.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        .map_err(|_| Failure::Identity)
}

fn create(root: FixtureRoot) -> Result<Target> {
    create_owned(root, None)
}

fn create_owned(root: FixtureRoot, owner: Option<Target>) -> Result<Target> {
    let marker = new_marker()?;
    let owner = owner.map(Target::identity).transpose()?;
    unsafe {
        // A built-in control only. No ShowWindow, custom rendering, input, or user text.
        let hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            match root {
                FixtureRoot::Static | FixtureRoot::VisibleControl => w!("STATIC"),
                FixtureRoot::Button => w!("BUTTON"),
            },
            w!("SYNAPSE disposable UIA fixture"),
            WS_POPUP | WS_DISABLED,
            0,
            0,
            WIDTH,
            HEIGHT,
            owner,
            None,
            None,
            None,
        )?;
        if SetPropW(hwnd, TAG, Some(HANDLE(marker as _))).is_err() {
            DestroyWindow(hwnd).map_err(|_| Failure::Cleanup)?;
            return Err(Failure::Identity);
        }
        Ok(Target {
            hwnd: hwnd.0 as usize,
            creator: GetCurrentThreadId(),
            dpi: GetDpiForWindow(hwnd),
            marker,
            root,
        })
    }
}

fn native_enabled(hwnd: HWND) -> Result<bool> {
    use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
    let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32;
    let enabled = unsafe { IsWindowEnabled(hwnd) }.as_bool();
    // A failed style lookup cannot masquerade as the initially-disabled fixture.
    if style & WS_POPUP.0 == 0 || enabled != (style & WS_DISABLED.0 == 0) {
        return Err(Failure::Identity);
    }
    Ok(enabled)
}

// One cache request for the fixture root only; no text, patterns, traversal or invocation.
fn observe(target: Target, admission: &Admission<'_>) -> Result<Evidence> {
    unsafe {
        let uia: IUIAutomation2 = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        uia.SetConnectionTimeout(250)?;
        uia.SetTransactionTimeout(250)?;
        let cache = uia.CreateCacheRequest()?;
        cache.SetTreeScope(TreeScope_Element)?;
        cache.SetAutomationElementMode(AutomationElementMode_None)?;
        for property in [
            UIA_ProcessIdPropertyId,
            UIA_NativeWindowHandlePropertyId,
            UIA_ControlTypePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_IsPasswordPropertyId,
        ] {
            cache.AddProperty(property)?;
        }
        let hwnd = target.check(admission)?;
        let win32_enabled = native_enabled(hwnd)?;
        let root = uia.ElementFromHandleBuildCache(hwnd, &cache)?;
        if root.CachedProcessId()? as u32 != std::process::id()
            || root.CachedNativeWindowHandle()? != hwnd
            || root.CachedIsPassword()?.as_bool()
        {
            return Err(Failure::Identity);
        }
        let control = root.CachedControlType()?;
        let role = if target.root == FixtureRoot::Button {
            if control != UIA_ButtonControlTypeId {
                return Err(Failure::Identity);
            }
            Role::Button
        } else if control == UIA_WindowControlTypeId {
            Role::Window
        } else if control == UIA_TextControlTypeId {
            Role::Text
        } else if control == UIA_PaneControlTypeId {
            Role::Pane
        } else {
            return Err(Failure::Unavailable);
        };
        let provider_enabled = {
            // Ask the same cache for a non-defaulted value, not another UIA query.
            let value = root.GetCachedPropertyValueEx(UIA_IsEnabledPropertyId, true)?;
            let explicit = if uia.CheckNotSupported(&value)?.as_bool() {
                None
            } else if value.vt() == windows::Win32::System::Variant::VT_BOOL {
                Some(bool::try_from(&value)?)
            } else {
                return Err(Failure::Unavailable);
            };
            if native_enabled(target.check(admission)?)? != win32_enabled {
                return Err(Failure::Identity);
            }
            explicit
        };
        Ok(Evidence::Root {
            role,
            enabled: EnabledEvidence::from_cache(
                root.CachedIsEnabled()?.as_bool(),
                provider_enabled,
                win32_enabled,
            ),
        })
    }
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() }
    }
}

fn worker(target: Target, admission: &Admission<'_>) -> Result<Evidence> {
    target.check(admission)?;
    unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
    let _apartment = Apartment;
    let evidence = match admission.expected.capability {
        Capability::Observe => observe(target, admission),
        #[cfg(feature = "owned-lifecycle")]
        Capability::Lifecycle => Err(Failure::Denied), // requires the lifecycle interlock

        Capability::Capture | Capability::VisibleCapture | Capability::VisiblePng => {
            wgc::capture(target, admission)
        }
    }?;
    target.check(admission)?;
    Ok(evidence)
}

// A panicking worker or creator may have skipped explicit native cleanup.
// Preserve the process quarantine; a thread that never started is different.
fn joined(outcome: thread::Result<Result<Evidence>>) -> Result<Evidence> {
    outcome.unwrap_or(Err(Failure::Cleanup))
}

// A paint/admission error must not discard a concurrent native teardown
// failure. Even on a creator-side error, inspect the worker's actual join.
fn finish_serve(pump: Result<()>, outcome: thread::Result<Result<Evidence>>) -> Result<Evidence> {
    let result = joined(outcome);
    if matches!(result, Err(Failure::Cleanup)) {
        return Err(Failure::Cleanup);
    }
    pump.and(result)
}

fn serve(target: Target, admission: &Admission<'_>) -> Result<Evidence> {
    if target.root == FixtureRoot::VisibleControl {
        admission.check()?;
        let hwnd = target.identity()?;
        if unsafe { IsWindowVisible(hwnd).as_bool() } || native_enabled(hwnd)? {
            return Err(Failure::Identity);
        }
        if admission.expected.capability == Capability::VisiblePng {
            target.check_resize(admission)?;
        }
        admission.check()?;
        visible::present(target.identity()?)?;
        if unsafe { GetActiveWindow() == hwnd } {
            return Err(Failure::Identity);
        }
        target.check(admission)?;
    }
    thread::scope(|scope| {
        let task = thread::Builder::new()
            .spawn_scoped(scope, move || worker(target, admission))
            .map_err(|_| Failure::Unavailable)?;
        // UIA runs on a different MTA. Only service synchronous messages for
        // this disposable window, never dequeue or dispatch user input.
        let mut pump = Ok(());
        while !task.is_finished() {
            let mut msg = MSG::default();
            unsafe {
                if target.root == FixtureRoot::VisibleControl {
                    // Only service paint requests for our disabled control. No input dispatch.
                    if PeekMessageW(
                        &mut msg,
                        Some(target.handle()),
                        WM_PAINT,
                        WM_PAINT,
                        PM_REMOVE,
                    )
                    .as_bool()
                    {
                        pump = target.check(admission).and_then(visible::paint);
                        if pump.is_err() {
                            break;
                        }
                    }
                } else {
                    let _ = PeekMessageW(&mut msg, Some(target.handle()), 0, 0, PM_NOREMOVE);
                }
            }
            thread::sleep(Duration::from_millis(2));
        }
        finish_serve(pump, task.join())
    })
}

pub(super) fn run(admission: &Admission<'_>, root: FixtureRoot) -> Result<(Evidence, u32)> {
    // A dedicated creator thread avoids touching a caller's UI message queue.
    thread::scope(|scope| {
        let creator = thread::Builder::new()
            .spawn_scoped(scope, || {
                admission.check()?;
                let target = create(root)?;
                let result = serve(target, admission).and_then(|value| {
                    target.check(admission)?;
                    if target.root == FixtureRoot::VisibleControl
                        && unsafe { GetActiveWindow() == target.handle() }
                    {
                        return Err(Failure::Identity);
                    }
                    Ok((value, target.dpi))
                });
                target.close()?;
                result
            })
            .map_err(|_| Failure::Unavailable)?;
        creator.join().unwrap_or(Err(Failure::Cleanup))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn join_panic_quarantines_but_a_returned_error_is_preserved() {
        assert!(matches!(joined(Err(Box::new(()))), Err(Failure::Cleanup)));
        assert!(matches!(
            joined(Ok(Err(Failure::Unavailable))),
            Err(Failure::Unavailable)
        ));
    }

    #[test]
    fn creator_failure_cannot_mask_worker_cleanup_or_release_a_frame() {
        assert!(matches!(
            finish_serve(Err(Failure::Deadline), Ok(Err(Failure::Cleanup))),
            Err(Failure::Cleanup)
        ));
        assert!(matches!(
            finish_serve(Err(Failure::Deadline), Err(Box::new(()))),
            Err(Failure::Cleanup)
        ));
        assert!(matches!(
            finish_serve(Err(Failure::Identity), Ok(Err(Failure::Unavailable))),
            Err(Failure::Identity)
        ));
        let frame = Evidence::Frame {
            width: 320,
            height: 180,
            bgra: vec![0; FRAME_BYTES].into_boxed_slice(),
        };
        assert!(matches!(
            finish_serve(Err(Failure::Denied), Ok(Ok(frame))),
            Err(Failure::Denied)
        ));
        assert!(matches!(
            finish_serve(Ok(()), Ok(Err(Failure::Bounds))),
            Err(Failure::Bounds)
        ));
    }

    #[test]
    fn window_dpi_is_never_guessed_or_adjusted() {
        assert_eq!(verify_dpi(96, 96), Ok(()));
        for (a, b) in [(0, 0), (96, 0), (96, 144), (961, 961)] {
            assert_eq!(verify_dpi(a, b), Err(Failure::Identity));
        }
    }

    #[test]
    fn stale_thread_foreign_pid_and_recycled_window_are_rejected() {
        let target = Target {
            hwnd: 1,
            creator: 2,
            marker: 3,
            dpi: 96,
            root: FixtureRoot::Static,
        };
        let pid = std::process::id();
        assert!(target.matches(pid, 2, 3));
        assert!(!target.matches(0, 2, 3));
        assert!(!target.matches(pid, 0, 3));
        assert!(!target.matches(pid, 4, 3));
        assert!(!target.matches(pid, 2, 0));
        assert!(!target.matches(pid, 2, 4));
    }
}
