//! The action is possible only inside this disposable process's hidden Win32
//! fixture. No window lookup by title, external handle, global input or fallback.
use std::sync::atomic::{AtomicU8, Ordering::SeqCst};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::{HANDLE, HWND, LPARAM, LRESULT, WPARAM},
    System::{
        Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
        LibraryLoader::GetModuleHandleW,
        Threading::GetCurrentThreadId,
        Variant::VT_BOOL,
        WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    },
    UI::{Accessibility::*, Input::KeyboardAndMouse::IsWindowEnabled, WindowsAndMessaging::*},
};
use windows::core::w;

const HOST: windows::core::PCWSTR = w!("Synapse.OwnedInvoke");
const TAG: windows::core::PCWSTR = w!("Synapse.OwnedInvoke.Bound");
const ID: usize = 42;

pub(super) struct Failure {
    pub(super) id: u8,
    pub(super) code: &'static str,
}

type Result<T> = std::result::Result<T, &'static str>;
const COLD: u8 = 0;
const ARMED: u8 = 1;
const APPLYING: u8 = 2;
const VERIFIED_CLICK: u8 = 3;
const INVALID: u8 = 4;
static STATE: AtomicU8 = AtomicU8::new(COLD);

fn ensure(ok: bool, code: &'static str) -> Result<()> {
    if ok { Ok(()) } else { Err(code) }
}

// The single state change is made by the owned application's actual click
// handler, never by the client. Extra or unsolicited commands poison the run.
unsafe extern "system" fn host_proc(host: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    unsafe {
        if msg == WM_CLOSE {
            return LRESULT(0);
        }
        if msg != WM_COMMAND {
            return DefWindowProcW(host, msg, wp, lp);
        }
        let child = HWND(lp.0 as _);
        if child.0.is_null()
            || wp.0 != (ID | ((BN_CLICKED as usize) << 16))
            || GetDlgItem(Some(host), ID as i32).ok() != Some(child)
            || GetPropW(child, TAG).0 != host.0
            || STATE
                .compare_exchange(ARMED, APPLYING, SeqCst, SeqCst)
                .is_err()
            || SetWindowTextW(child, w!("Applied")).is_err()
            || STATE
                .compare_exchange(APPLYING, VERIFIED_CLICK, SeqCst, SeqCst)
                .is_err()
        {
            STATE.store(INVALID, SeqCst);
        }
        LRESULT(0)
    }
}

// Handles stay private to the creator and its scoped client thread. The
// window class refuses to close prematurely; no handles are ever recreated.
#[derive(Copy, Clone)]
struct Pair {
    host: usize,
    button: usize,
    tid: u32,
    until: Instant,
}

impl Pair {
    fn check(self, expected: u8) -> Result<HWND> {
        ensure(Instant::now() < self.until, "deadline")?;
        let host = HWND(self.host as _);
        let child = HWND(self.button as _);
        unsafe {
            for (hwnd, peer, required) in [(host, child, WS_POPUP), (child, host, WS_CHILD)] {
                let mut pid = 0;
                let tid = GetWindowThreadProcessId(hwnd, Some(&mut pid));
                ensure(
                    tid != 0
                        && tid == self.tid
                        && pid == std::process::id()
                        && GetPropW(hwnd, TAG).0 == peer.0
                        && !IsWindowVisible(hwnd).as_bool()
                        && !IsIconic(hwnd).as_bool()
                        && IsWindowEnabled(hwnd).as_bool()
                        && (GetWindowLongW(hwnd, GWL_STYLE) as u32 & (required.0 | WS_DISABLED.0))
                            == required.0,
                    "identity",
                )?;
            }
            ensure(
                GetParent(child).ok() == Some(host)
                    && GetDlgItem(Some(host), ID as i32).ok() == Some(child),
                "identity",
            )?;
            let mut value = [0; 16];
            let n = GetWindowTextW(child, &mut value) as usize;
            let text = if expected == COLD { "Ready" } else { "Applied" };
            ensure(
                n < value.len()
                    && value[..n].iter().copied().eq(text.encode_utf16())
                    && STATE.load(SeqCst) == expected,
                "state",
            )?;
            ensure(Instant::now() < self.until, "deadline")?;
            Ok(child)
        }
    }

    fn observe(self, uia: &IUIAutomation2, expected: u8) -> Result<IUIAutomationInvokePattern> {
        unsafe {
            let cache = uia.CreateCacheRequest().map_err(|_| "provider")?;
            cache
                .SetTreeScope(TreeScope_Element)
                .map_err(|_| "provider")?;
            cache
                .SetAutomationElementMode(AutomationElementMode_Full)
                .map_err(|_| "provider")?;
            for property in [
                UIA_ProcessIdPropertyId,
                UIA_NativeWindowHandlePropertyId,
                UIA_ControlTypePropertyId,
                UIA_IsPasswordPropertyId,
                UIA_IsEnabledPropertyId,
                UIA_NamePropertyId,
            ] {
                cache.AddProperty(property).map_err(|_| "provider")?;
            }
            cache
                .AddPattern(UIA_InvokePatternId)
                .map_err(|_| "unsupported")?;
            let button = self.check(expected)?;
            let element = uia
                .ElementFromHandleBuildCache(button, &cache)
                .map_err(|_| "provider")?;
            let wanted = if expected == COLD { "Ready" } else { "Applied" };
            ensure(
                element.CachedProcessId().ok() == Some(std::process::id() as i32)
                    && element.CachedNativeWindowHandle().ok() == Some(button)
                    && element.CachedControlType().ok() == Some(UIA_ButtonControlTypeId)
                    && !element
                        .CachedIsPassword()
                        .map_err(|_| "provider")?
                        .as_bool()
                    && element
                        .CachedName()
                        .map_err(|_| "provider")?
                        .iter()
                        .copied()
                        .eq(wanted.encode_utf16()),
                "inconsistent",
            )?;
            let value = element
                .GetCachedPropertyValueEx(UIA_IsEnabledPropertyId, true)
                .map_err(|_| "unsupported")?;
            ensure(
                !uia.CheckNotSupported(&value)
                    .map_err(|_| "provider")?
                    .as_bool()
                    && value.vt() == VT_BOOL,
                "unsupported",
            )?;
            verify_enabled(
                element.CachedIsEnabled().map_err(|_| "provider")?.as_bool(),
                bool::try_from(&value).ok(),
            )?;
            let pattern = element
                .GetCachedPatternAs(UIA_InvokePatternId)
                .map_err(|_| "unsupported")?;
            self.check(expected)?;
            Ok(pattern)
        }
    }

    fn invoke(
        self,
        admit: impl FnOnce() -> std::result::Result<(), ()>,
        id: &mut u8,
    ) -> Result<()> {
        unsafe {
            let uia: IUIAutomation2 = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                .map_err(|_| "provider")?;
            uia.SetConnectionTimeout(250).map_err(|_| "provider")?;
            uia.SetTransactionTimeout(250).map_err(|_| "provider")?;
            self.observe(&uia, COLD)?;
            *id = 2;
            admit().map_err(|_| "denied")?;
            // Re-resolve on the same owned HWND *after* receipt admission.
            let pattern = self.observe(&uia, COLD)?;
            STATE
                .compare_exchange(COLD, ARMED, SeqCst, SeqCst)
                .map_err(|_| "state")?;
            pattern.Invoke().map_err(|_| "invoke_unknown")?;
            while matches!(STATE.load(SeqCst), ARMED | APPLYING) {
                ensure(Instant::now() < self.until, "invoke_unknown")?;
                thread::sleep(Duration::from_millis(2));
            }
            self.observe(&uia, VERIFIED_CLICK)?;
            Ok(())
        }
    }
}

fn verify_enabled(cached: bool, explicit: Option<bool>) -> Result<()> {
    let value = explicit.ok_or("unsupported")?;
    ensure(cached == value && value, "inconsistent")
}

fn serve(
    host: HWND,
    child: HWND,
    admit: impl FnOnce() -> std::result::Result<(), ()> + Send,
    id: &mut u8,
) -> Result<()> {
    let pair = Pair {
        host: host.0 as usize,
        button: child.0 as usize,
        tid: unsafe { GetCurrentThreadId() },
        until: Instant::now() + Duration::from_secs(2),
    };
    thread::scope(|scope| {
        let client = scope.spawn(move || {
            unsafe {
                RoInitialize(RO_INIT_MULTITHREADED).map_err(|_| "provider")?;
            }
            let result = pair.invoke(admit, id);
            unsafe {
                RoUninitialize();
            }
            result
        });
        while !client.is_finished() {
            // Pump only the owned button's semantic notification and the
            // resulting command. No keyboard, mouse, or global input queue.
            for (hwnd, message) in [(child, BM_CLICK), (host, WM_COMMAND)] {
                let mut msg = MSG::default();
                unsafe {
                    if PeekMessageW(&mut msg, Some(hwnd), message, message, PM_REMOVE).as_bool()
                        && msg.hwnd == hwnd
                        && msg.message == message
                    {
                        DispatchMessageW(&msg);
                    }
                }
            }
            thread::sleep(Duration::from_millis(1));
        }
        client.join().map_err(|_| "cleanup")?
    })
}

fn create(admit: impl FnOnce() -> std::result::Result<(), ()> + Send, id: &mut u8) -> Result<()> {
    unsafe {
        let module = GetModuleHandleW(None).map_err(|_| "creation")?.into();
        let class = WNDCLASSW {
            hInstance: module,
            lpfnWndProc: Some(host_proc),
            lpszClassName: HOST,
            ..Default::default()
        };
        ensure(RegisterClassW(&class) != 0, "creation")?;
        let host = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            HOST,
            w!(""),
            WS_POPUP,
            0,
            0,
            240,
            90,
            None,
            None,
            Some(module),
            None,
        )
        .map_err(|_| "creation")?;
        let result = (|| {
            let child = CreateWindowExW(
                WS_EX_NOACTIVATE,
                w!("BUTTON"),
                w!("Ready"),
                WS_CHILD | WS_VISIBLE,
                10,
                10,
                120,
                32,
                Some(host),
                Some(HMENU(ID as _)),
                Some(module),
                None,
            )
            .map_err(|_| "creation")?;
            SetPropW(host, TAG, Some(HANDLE(child.0))).map_err(|_| "identity")?;
            SetPropW(child, TAG, Some(HANDLE(host.0))).map_err(|_| "identity")?;
            let observed = serve(host, child, admit, id);
            ensure(
                GetPropW(child, TAG).0 == host.0 && GetPropW(host, TAG).0 == child.0,
                "cleanup",
            )?;
            RemovePropW(child, TAG).map_err(|_| "cleanup")?;
            RemovePropW(host, TAG).map_err(|_| "cleanup")?;
            DestroyWindow(child).map_err(|_| "cleanup")?;
            observed
        })();
        DestroyWindow(host).map_err(|_| "cleanup")?;
        UnregisterClassW(HOST, Some(module)).map_err(|_| "cleanup")?;
        result?;
        ensure(STATE.load(SeqCst) == VERIFIED_CLICK, "invoke_unknown")
    }
}

pub(super) fn once(
    admit: impl FnOnce() -> std::result::Result<(), ()> + Send,
) -> std::result::Result<(), Failure> {
    let mut id = 1;
    create(admit, &mut id).map_err(|code| Failure { id, code })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fail_closed_on_missing_disabled_or_conflicting_evidence() {
        assert_eq!(verify_enabled(true, None), Err("unsupported"));
        assert_eq!(verify_enabled(false, Some(true)), Err("inconsistent"));
        assert_eq!(verify_enabled(true, Some(false)), Err("inconsistent"));
        assert!(verify_enabled(false, Some(false)).is_err());
        assert!(verify_enabled(true, Some(true)).is_ok());
    }
}
