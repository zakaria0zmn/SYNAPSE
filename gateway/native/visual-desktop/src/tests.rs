//! Pure admission and bounds checks. Never constructs a window or starts capture.
use super::*;
use std::sync::atomic::AtomicUsize;

fn check(expected: Grant, current: Option<Grant>) -> Result<()> {
    Admission {
        expected,
        current: &|| current,
        deadline: Instant::now() + BUDGET,
    }
    .check()
}

fn grant() -> Grant {
    Grant {
        owner: NonZeroU128::new(1).unwrap(),
        session: NonZeroU128::new(2).unwrap(),
        worker: NonZeroU128::new(3).unwrap(),
        generation: NonZeroU64::new(4).unwrap(),
        capability: Capability::Observe,
    }
}

#[test]
fn missing_and_mismatched_grants_are_denied_before_native_work() {
    let expected = grant();
    let other = NonZeroU128::new(99).unwrap();
    for current in [
        None,
        Some(Grant {
            owner: other,
            ..expected
        }),
        Some(Grant {
            session: other,
            ..expected
        }),
        Some(Grant {
            worker: other,
            ..expected
        }),
        Some(Grant {
            generation: NonZeroU64::new(5).unwrap(),
            ..expected
        }),
        Some(Grant {
            capability: Capability::Capture,
            ..expected
        }),
    ] {
        assert!(matches!(check(expected, current), Err(Failure::Denied)));
    }
    let capture = Grant {
        capability: Capability::Capture,
        ..expected
    };
    assert!(matches!(
        check(capture, Some(expected)),
        Err(Failure::Denied)
    ));
}

#[test]
fn revocation_during_an_operation_invalidates_the_result() {
    let expected = grant();
    let calls = AtomicUsize::new(0);
    let admission = Admission {
        expected,
        deadline: Instant::now() + BUDGET,
        current: &|| (calls.fetch_add(1, Ordering::SeqCst) == 0).then_some(expected),
    };
    assert_eq!(admission.check(), Ok(()));
    assert_eq!(admission.check(), Err(Failure::Denied));
}

#[test]
fn expiry_precedes_dispatch() {
    let admission = Admission {
        expected: grant(),
        deadline: Instant::now(),
        current: &|| panic!("expired work must not start"),
    };
    assert_eq!(admission.check(), Err(Failure::Deadline));
}

#[test]
fn reject_zero_negative_oversize_resized_and_same_area_substitution() {
    assert_eq!(FRAME_BYTES, 230_400);
    assert_eq!(check_size(320, 180), Ok(()));
    for (w, h) in [
        (0, 180),
        (320, -1),
        (321, 180),
        (320, 179),
        (180, 320),
        (i32::MAX, i32::MAX),
    ] {
        assert_eq!(check_size(w, h), Err(Failure::Bounds));
    }
}

#[test]
fn observed_text_disagreement_is_disabled_but_never_confirmed() {
    // The real diagnostic read true from both UIA getters and false from Win32.
    let sample = EnabledEvidence::from_cache(true, Some(true), false);
    assert_eq!(sample.provider(), ProviderEnabled::Enabled);
    assert!(!sample.win32_enabled());
    assert_eq!(sample.effective(), EffectiveEnabled::Disabled);
    assert_eq!(sample.agreement(), Agreement::Disagree);
    assert!(!sample.confirms_disabled());
}

#[test]
fn only_explicit_agreement_can_confirm_the_fixture_or_report_enabled() {
    for cached in [false, true] {
        for explicit in [None, Some(false), Some(true)] {
            for native in [false, true] {
                let sample = EnabledEvidence::from_cache(cached, explicit, native);
                let supported = explicit == Some(cached);
                assert_eq!(sample.confirms_disabled(), supported && !cached && !native);
                assert_eq!(
                    sample.effective() == EffectiveEnabled::Enabled,
                    supported && cached && native
                );
                assert_eq!(
                    sample.effective() == EffectiveEnabled::Disabled,
                    !native || (supported && !cached)
                );
                if !supported {
                    let expected = if explicit.is_none() {
                        ProviderEnabled::Unsupported
                    } else {
                        ProviderEnabled::Inconsistent
                    };
                    assert_eq!(sample.provider(), expected);
                    assert_eq!(sample.agreement(), Agreement::Unverified);
                    if native {
                        assert_eq!(sample.effective(), EffectiveEnabled::Indeterminate);
                    }
                } else {
                    assert_eq!(sample.agreement() == Agreement::Agree, cached == native);
                }
            }
        }
    }
}

#[test]
fn hidden_and_visible_grants_are_never_interchangeable() {
    let mut g = grant();
    let no_read = || panic!("must refuse before native work");
    assert!(matches!(
        capture_visible_control(g, &no_read),
        Err(Failure::Denied)
    ));
    g.capability = Capability::Capture;
    assert!(matches!(
        capture_visible_control(g, &no_read),
        Err(Failure::Denied)
    ));
    g.capability = Capability::VisibleCapture;
    assert!(matches!(
        run_hidden_fixture(g, &no_read),
        Err(Failure::Denied)
    ));
    assert!(matches!(
        observe_hidden_button(g, &no_read),
        Err(Failure::Denied)
    ));
    assert!(matches!(
        capture_visible_control(g, &|| None),
        Err(Failure::Denied)
    ));
}

#[test]
fn png_grant_is_not_implied_by_capture_or_provider_checks() {
    let mut g = grant();
    for cap in [
        Capability::Observe,
        Capability::Capture,
        Capability::VisibleCapture,
    ] {
        g.capability = cap;
        assert!(matches!(
            capture_visible_png(g, &|| panic!("must reject"), |_, _| Ok(())),
            Err(Failure::Denied)
        ));
    }
    g.capability = Capability::VisiblePng;
    let no_read = || panic!("no fallback");
    assert!(matches!(
        capture_visible_control(g, &no_read),
        Err(Failure::Denied)
    ));
    assert!(matches!(
        run_hidden_fixture(g, &no_read),
        Err(Failure::Denied)
    ));
    assert!(matches!(
        observe_hidden_button(g, &no_read),
        Err(Failure::Denied)
    ));
    assert!(matches!(
        capture_visible_png(g, &|| None, |_, _| Ok(())),
        Err(Failure::Denied)
    ));
}

#[cfg(feature = "owned-lifecycle")]
#[test]
fn an_independent_lifecycle_grant_is_required_before_creating_windows() {
    let never = || panic!("mismatched operations must not reach native code");
    for capability in [
        Capability::Observe,
        Capability::Capture,
        Capability::VisibleCapture,
        Capability::VisiblePng,
    ] {
        assert_eq!(
            capture_lifecycle(
                Grant {
                    capability,
                    ..grant()
                },
                &never
            ),
            Err(Failure::Denied)
        );
    }
    let g = Grant {
        capability: Capability::Lifecycle,
        ..grant()
    };
    assert!(matches!(
        run_hidden_fixture(g, &never),
        Err(Failure::Denied)
    ));
    assert_eq!(capture_visible_control(g, &never), Err(Failure::Denied));
    assert_eq!(
        capture_visible_png(g, &never, |_, _| Ok(())),
        Err(Failure::Denied)
    );
    assert_eq!(capture_lifecycle(g, &|| None), Err(Failure::Denied));
}
