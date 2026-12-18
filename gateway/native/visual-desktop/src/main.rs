//! Single-use native endpoint. Only trusted, ephemeral grant aliases cross
//! stdin. No desktop selector, external HWND, user text, input or file output.
#[cfg(feature = "owned-png")]
mod fixture_png;
use std::{
    io::{self, BufRead, IsTerminal, Read, Write},
    num::{NonZeroU64, NonZeroU128},
    time::{Duration, Instant},
};
use synapse_owned_desktop::{
    Capability, Evidence, Failure, Grant, ProviderEnabled, Role, observe_hidden_button,
    run_hidden_fixture,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Operation {
    Text,
    Button,
    Frame,
    Visible,
    #[cfg(feature = "owned-png")]
    Png,
    #[cfg(feature = "owned-lifecycle")]
    Lifecycle,
}

impl Operation {
    fn method(self) -> &'static str {
        match self {
            Self::Text => "observe_hidden_text",
            Self::Button => "observe_hidden_button",
            Self::Frame => "capture_hidden_text",
            Self::Visible => "capture_visible_control",
            #[cfg(feature = "owned-png")]
            Self::Png => "capture_visible_png",
            #[cfg(feature = "owned-lifecycle")]
            Self::Lifecycle => "check_capture_lifecycle",
        }
    }
}

// The parent binds one capability before spawn. The request must be the
// exact canonical echo over the private pipe, not an independent grant.
fn parse(binding: &str) -> Option<(Operation, Grant)> {
    fn id(field: &str) -> Option<NonZeroU128> {
        if field.len() != 32
            || !field
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return None;
        }
        NonZeroU128::new(u128::from_str_radix(field, 16).ok()?)
    }
    let mut fields = binding.split('.');
    let op = match fields.next()? {
        "text" => Operation::Text,
        "button" => Operation::Button,
        "frame" => Operation::Frame,
        "visible" => Operation::Visible,
        #[cfg(feature = "owned-png")]
        "png" => Operation::Png,
        #[cfg(feature = "owned-lifecycle")]
        "lifecycle" => Operation::Lifecycle,
        _ => return None,
    };
    let owner = id(fields.next()?)?;
    let session = id(fields.next()?)?;
    let worker = id(fields.next()?)?;
    let number = fields.next()?;
    let generation = number.parse::<NonZeroU64>().ok()?;
    if fields.next().is_some()
        || generation.get() > 9_007_199_254_740_991
        || generation.to_string() != number
    {
        return None;
    }
    let capability = match op {
        Operation::Frame => Capability::Capture,
        Operation::Visible => Capability::VisibleCapture,
        #[cfg(feature = "owned-png")]
        Operation::Png => Capability::VisiblePng,
        #[cfg(feature = "owned-lifecycle")]
        Operation::Lifecycle => Capability::Lifecycle,
        _ => Capability::Observe,
    };
    Some((
        op,
        Grant {
            owner,
            session,
            worker,
            generation,
            capability,
        },
    ))
}

fn request(op: Operation, binding: &str) -> String {
    format!(
        "{{\"v\":1,\"id\":\"1\",\"method\":\"{}\",\"params\":{{\"binding\":\"{binding}\"}}}}\n",
        op.method()
    )
}

fn execute(op: Operation, grant: Grant) -> String {
    // This single-use local lease can shorten but cannot extend the parent
    // deadline. The manager re-authorizes on dispatch and on result admission.
    // Its watchdog stops the process on revocation; this is not a DB reader.
    let started = Instant::now();
    let current = || (started.elapsed() < Duration::from_secs(2)).then_some(grant);
    let result = match op {
        Operation::Text | Operation::Frame => run_hidden_fixture(grant, &current),
        Operation::Button => observe_hidden_button(grant, &current),
        #[cfg(feature = "owned-png")]
        Operation::Png => {
            match synapse_owned_desktop::capture_visible_png(grant, &current, fixture_png::encode) {
                Ok(verified) => return verified,
                Err(failure) => Err(failure),
            }
        }
        #[cfg(feature = "owned-lifecycle")]
        Operation::Lifecycle => match synapse_owned_desktop::capture_lifecycle(grant, &current) {
            Ok(dpi) => {
                return format!(
                    r#"{{"kind":"lifecycle","width":320,"height":180,"dpi":{dpi},"verified_frames":2,"resize_rejected":true,"stale_marker_rejected":true,"owned_overlap_verified":true,"closed_frame_rejected":true,"windows_destroyed":2}}"#
                );
            }
            Err(reason) => Err(reason),
        },
        Operation::Visible => match synapse_owned_desktop::capture_visible_control(grant, &current)
        {
            Ok(matches) => {
                return format!(
                    r#"{{"kind":"visible_frame","width":320,"height":180,"bytes":230400,"pattern_verified":{matches}}}"#
                );
            }
            Err(failure) => Err(failure),
        },
    };
    let failure = match result {
        Ok(Evidence::Root { role, enabled }) if op != Operation::Frame => {
            let role = match role {
                Role::Button => "button",
                Role::Text => "text",
                Role::Pane => "pane",
                Role::Window => "window",
            };
            let provider = match enabled.provider() {
                ProviderEnabled::Enabled => "enabled",
                ProviderEnabled::Disabled => "disabled",
                ProviderEnabled::Unsupported => "unsupported",
                ProviderEnabled::Inconsistent => "inconsistent",
            };
            return format!(
                r#"{{"kind":"uia","role":"{role}","provider":"{provider}","native_enabled":{}}}"#,
                enabled.win32_enabled()
            );
        }
        Ok(Evidence::Frame {
            width: 320,
            height: 180,
            bgra,
        }) if op == Operation::Frame && bgra.len() == 230_400 => {
            // Raw pixels stay in the worker. Nonuniformity is not authentication
            // of their contents, nor proof of image delivery.
            let varied = bgra.chunks_exact(4).any(|p| p[..3] != bgra[..3]);
            return format!(
                r#"{{"kind":"frame","width":320,"height":180,"bytes":230400,"varied":{varied}}}"#
            );
        }
        Ok(_) => "unexpected",
        Err(Failure::Denied) => "denied",
        Err(Failure::Busy) => "busy",
        Err(Failure::Deadline) => "deadline",
        Err(Failure::Identity) => "identity",
        Err(Failure::Bounds) => "bounds",
        Err(Failure::Unavailable) => "unavailable",
        Err(Failure::PixelMismatch) => "pixel_mismatch",
        Err(Failure::Codec) => "codec",
        Err(Failure::Wgc(stage, hr)) => {
            return format!(
                r#"{{"kind":"wgc_error","stage":"{stage}","hresult":"0x{:08X}"}}"#,
                hr as u32
            );
        }
        Err(Failure::Cleanup) => "cleanup_unverified",
    };
    format!(r#"{{"kind":"refused","reason":"{failure}"}}"#)
}

fn run() -> io::Result<()> {
    let invalid = io::ErrorKind::InvalidInput;
    if io::stdin().is_terminal() || io::stdout().is_terminal() {
        return Err(invalid.into());
    }
    let binding = std::env::var("SYNAPSE_DESKTOP_BINDING").map_err(|_| invalid)?;
    let (op, grant) = parse(&binding).ok_or(invalid)?;
    let flag = match op {
        #[cfg(feature = "owned-png")]
        Operation::Png => "--owned-visible-png",
        #[cfg(feature = "owned-lifecycle")]
        Operation::Lifecycle => "--owned-capture-lifecycle",
        Operation::Visible => "--owned-visible-control",
        _ => "--owned-desktop-worker",
    };
    if !std::env::args_os().skip(1).eq([flag]) {
        return Err(invalid.into());
    }
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    writeln!(
        output,
        r#"{{"v":1,"event":"ready","worker_id":"owned-desktop-{:032x}"}}"#,
        grant.worker
    )?;
    output.flush()?;
    let mut line = Vec::new();
    input.by_ref().take(256).read_until(b'\n', &mut line)?;
    if line != request(op, &binding).as_bytes() {
        return Err(invalid.into());
    }
    let result = execute(op, grant);
    writeln!(output, r#"{{"v":1,"id":"1","ok":true,"result":{result}}}"#)?;
    output.flush()?;
    // Hold the pipe until the launcher closes the job. Never dispatch twice.
    let _ = input.read(&mut [0])?;
    Ok(())
}

fn main() {
    if run().is_err() {
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_ephemeral_binding_and_distinct_methods() {
        let fields = format!("{:032x}.{:032x}.{:032x}.9007199254740991", 10, 20, 30);
        for name in ["text", "button", "frame", "visible"] {
            let raw = format!("{name}.{fields}");
            let (op, grant) = parse(&raw).unwrap();
            assert!((op == Operation::Frame) == (grant.capability == Capability::Capture));
            assert!((op == Operation::Visible) == (grant.capability == Capability::VisibleCapture));
            assert_eq!(grant.generation.get(), 9_007_199_254_740_991);
            assert_eq!(grant.owner.get(), 10);
            assert_eq!(grant.session.get(), 20);
            assert_eq!(grant.worker.get(), 30);
            assert!(request(op, &raw).len() < 256);
        }
        #[cfg(feature = "owned-png")]
        {
            let raw = format!("png.{fields}");
            let (op, grant) = parse(&raw).unwrap();
            assert!(op == Operation::Png && grant.capability == Capability::VisiblePng);
            assert_ne!(request(op, &raw), request(Operation::Visible, &raw));
        }
        #[cfg(feature = "owned-lifecycle")]
        {
            let raw = format!("lifecycle.{fields}");
            let (op, grant) = parse(&raw).unwrap();
            assert!(op == Operation::Lifecycle && grant.capability == Capability::Lifecycle);
            assert_ne!(request(op, &raw), request(Operation::Visible, &raw));
            assert!(request(op, &raw).len() < 256);
        }
        #[cfg(not(feature = "owned-lifecycle"))]
        assert!(parse(&format!("lifecycle.{fields}")).is_none());
        #[cfg(not(feature = "owned-png"))]
        assert!(parse(&format!("png.{fields}")).is_none());
        for raw in [
            format!("other.{fields}"),
            format!("button.{fields}."),
            format!("text.{}", fields.to_uppercase()),
            format!("frame.{fields}0"),
            format!("button.{}", fields.replace("9007199254740991", "01")),
            format!("text.{}", fields.replace("9007199254740991", "0")),
            format!("frame.{}", fields.replace("0a.", "00.")),
        ] {
            assert!(parse(&raw).is_none());
        }
    }

    #[test]
    fn button_does_not_accept_the_frame_grant() {
        let (_, g) = parse(&format!("frame.{:032x}.{:032x}.{:032x}.1", 1, 2, 3)).unwrap();
        assert!(matches!(
            observe_hidden_button(g, &|| panic!("not admitted")),
            Err(Failure::Denied)
        ));
    }
}
