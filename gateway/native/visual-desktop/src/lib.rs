//! Private, owned-window desktop backends. Never accepts a caller-selected target.
#![cfg(feature = "owned-fixture")]

use std::{
    num::{NonZeroU64, NonZeroU128},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

mod owned;
mod visible;
mod wgc;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Capability {
    Observe,
    Capture,
    VisibleCapture,
    VisiblePng,
    #[cfg(feature = "owned-lifecycle")]
    Lifecycle,
}

/// Opaque bindings from a trusted owner-only admission adapter, never request data.
/// The only admissible target is a new synthetic fixture created inside this library.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Grant {
    pub owner: NonZeroU128,
    pub session: NonZeroU128,
    pub worker: NonZeroU128,
    pub generation: NonZeroU64,
    pub capability: Capability,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    Denied,
    Busy,
    Deadline,
    Identity,
    Bounds,
    Unavailable,
    PixelMismatch,
    Codec,
    Wgc(&'static str, i32),
    Cleanup,
}

impl From<windows::core::Error> for Failure {
    fn from(_: windows::core::Error) -> Self {
        Self::Unavailable // Never forward provider strings, raw IDs, or window metadata.
    }
}

type Result<T> = std::result::Result<T, Failure>;
const WIDTH: i32 = 320;
const HEIGHT: i32 = 180;
const FRAME_BYTES: usize = WIDTH as usize * HEIGHT as usize * 4;
const BUDGET: Duration = Duration::from_secs(2);

/// What UIA reported. An absent property or conflicting getters are not a vote.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderEnabled {
    Enabled,
    Disabled,
    Unsupported,
    Inconsistent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectiveEnabled {
    Enabled,
    Disabled,
    Indeterminate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Agreement {
    Agree,
    Disagree,
    Unverified,
}

/// A read-only observation, never a grant. Native identity or state drift
/// fails the operation, so every published native sample is stable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EnabledEvidence {
    provider: ProviderEnabled,
    win32_enabled: bool,
}

impl EnabledEvidence {
    fn from_cache(cached: bool, explicit: Option<bool>, win32_enabled: bool) -> Self {
        let provider = match explicit {
            None => ProviderEnabled::Unsupported,
            Some(value) if value != cached => ProviderEnabled::Inconsistent,
            Some(true) => ProviderEnabled::Enabled,
            Some(false) => ProviderEnabled::Disabled,
        };
        Self {
            provider,
            win32_enabled,
        }
    }

    pub fn provider(self) -> ProviderEnabled {
        self.provider
    }

    pub fn win32_enabled(self) -> bool {
        self.win32_enabled
    }

    pub fn agreement(self) -> Agreement {
        match (self.provider, self.win32_enabled) {
            (ProviderEnabled::Unsupported | ProviderEnabled::Inconsistent, _) => {
                Agreement::Unverified
            }
            (ProviderEnabled::Enabled, true) | (ProviderEnabled::Disabled, false) => {
                Agreement::Agree
            }
            _ => Agreement::Disagree,
        }
    }

    pub fn effective(self) -> EffectiveEnabled {
        match (self.provider, self.win32_enabled) {
            (_, false) | (ProviderEnabled::Disabled, _) => EffectiveEnabled::Disabled,
            (ProviderEnabled::Enabled, true) => EffectiveEnabled::Enabled,
            _ => EffectiveEnabled::Indeterminate,
        }
    }

    /// Necessary but not sufficient: the outer supervisor must still verify stop.
    pub fn confirms_disabled(self) -> bool {
        self.provider == ProviderEnabled::Disabled && !self.win32_enabled
    }
}

pub enum Evidence {
    Root {
        role: Role,
        enabled: EnabledEvidence,
    },
    /// Exactly WIDTH x HEIGHT tightly packed BGRA8, memory only. No Debug/serialization.
    Frame {
        width: u32,
        height: u32,
        bgra: Box<[u8]>,
    },
}

pub enum Role {
    Button,
    Window,
    Text,
    Pane,
}

struct Admission<'a> {
    expected: Grant,
    current: &'a (dyn Fn() -> Option<Grant> + Sync),
    deadline: Instant,
}

impl Admission<'_> {
    fn check(&self) -> Result<()> {
        if Instant::now() >= self.deadline {
            return Err(Failure::Deadline);
        }
        if (self.current)() != Some(self.expected) {
            return Err(Failure::Denied);
        }
        if Instant::now() >= self.deadline {
            return Err(Failure::Deadline);
        }
        Ok(())
    }
}

// Keep the permit through worker join and native cleanup.
static ACTIVE: AtomicBool = AtomicBool::new(false);
/// The caller must re-read the live, unexpired owner grant on every check and
/// return None on cancellation, revocation, restart or uncertainty. No implicit grant.
pub fn run_hidden_fixture(
    expected: Grant,
    current: &(dyn Fn() -> Option<Grant> + Sync),
) -> Result<Evidence> {
    if !matches!(
        expected.capability,
        Capability::Capture | Capability::Observe
    ) {
        return Err(Failure::Denied);
    }
    run(expected, current, FixtureRoot::Static).map(|(value, _)| value)
}

/// Isolate the disabled button provider from the historical STATIC text case.
/// It has no input handler and cannot be selected for screenshot requests.
pub fn observe_hidden_button(
    expected: Grant,
    current: &(dyn Fn() -> Option<Grant> + Sync),
) -> Result<Evidence> {
    if expected.capability != Capability::Observe {
        return Err(Failure::Denied);
    }
    run(expected, current, FixtureRoot::Button).map(|(value, _)| value)
}

/// Explicit single-window comparison only. A hidden grant never permits a
/// visible window. Only a boolean leaves the owned BGRA validation step.
pub fn capture_visible_control(
    expected: Grant,
    current: &(dyn Fn() -> Option<Grant> + Sync),
) -> Result<bool> {
    if expected.capability != Capability::VisibleCapture {
        return Err(Failure::Denied);
    }
    match run(expected, current, FixtureRoot::VisibleControl)?.0 {
        Evidence::Frame {
            width: 320,
            height: 180,
            bgra,
        } => visible::verify(&bgra),
        _ => Err(Failure::Bounds),
    }
}

/// Run the fixed pattern encoder only after exact color, authority and
/// destruction checks. No handle, raw BGRA or arbitrary image enters the codec.
pub fn capture_visible_png<T>(
    expected: Grant,
    current: &(dyn Fn() -> Option<Grant> + Sync),
    encode: impl FnOnce(&[u8], u32) -> Result<T>,
) -> Result<T> {
    if expected.capability != Capability::VisiblePng {
        return Err(Failure::Denied);
    }
    let (evidence, dpi) = run(expected, current, FixtureRoot::VisibleControl)?;
    let Evidence::Frame {
        width: 320,
        height: 180,
        mut bgra,
    } = evidence
    else {
        return Err(Failure::Bounds);
    };
    visible::checked_rgba(&mut bgra)?;
    if current() != Some(expected) {
        return Err(Failure::Denied);
    }
    let result = encode(&bgra, dpi)?;
    if current() != Some(expected) {
        return Err(Failure::Denied);
    }
    Ok(result)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FixtureRoot {
    VisibleControl,
    Static,
    Button,
}

/// Separate development grant. Two real frames are tested and invalidated
/// before they can be returned. Only the fixed target's stable DPI leaves.
#[cfg(feature = "owned-lifecycle")]
pub fn capture_lifecycle(
    expected: Grant,
    current: &(dyn Fn() -> Option<Grant> + Sync),
) -> Result<u32> {
    if expected.capability != Capability::Lifecycle {
        return Err(Failure::Denied);
    }
    with_lease(expected, current, owned::lifecycle::run)
}

fn run(
    expected: Grant,
    current: &(dyn Fn() -> Option<Grant> + Sync),
    root: FixtureRoot,
) -> Result<(Evidence, u32)> {
    with_lease(expected, current, |admission| owned::run(admission, root))
}

fn with_lease<T>(
    expected: Grant,
    current: &(dyn Fn() -> Option<Grant> + Sync),
    work: impl FnOnce(&Admission<'_>) -> Result<T>,
) -> Result<T> {
    let admission = Admission {
        expected,
        current,
        deadline: Instant::now() + BUDGET,
    };
    admission.check()?;
    ACTIVE
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .map_err(|_| Failure::Busy)?;
    let result = work(&admission);
    // An unproved cleanup quarantines this disposable process, not just a frame.
    if !matches!(result, Err(Failure::Cleanup)) {
        ACTIVE.store(false, Ordering::Release);
    }
    let evidence = result?;
    admission.check()?;
    Ok(evidence)
}

fn check_size(width: i32, height: i32) -> Result<()> {
    if (width, height) != (WIDTH, HEIGHT) {
        return Err(Failure::Bounds);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
