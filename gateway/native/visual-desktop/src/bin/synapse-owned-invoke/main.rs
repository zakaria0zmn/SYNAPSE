//! Single-use owned button endpoint. The binary is inert outside explicit fixture builds.
mod fixture;

fn main() {
    if channel::run().is_err() {
        std::process::exit(1);
    }
}

mod channel {
    use super::fixture;
    use std::io::{self, BufRead, IsTerminal, Read, Write};

    // Process-private aliases, never the real owner credential. The invocation
    // nonce is not disclosed by readiness, observation, or the audit trail.
    struct Binding<'a> {
        worker: &'a str,
        reference: &'a str,
        nonce: &'a str,
    }

    fn parse(raw: &str) -> Option<Binding<'_>> {
        let mut fields = raw.split('.');
        let [worker, reference, nonce] = [fields.next()?, fields.next()?, fields.next()?];
        if fields.next().is_some()
            || worker == reference
            || reference == nonce
            || nonce == worker
            || ![worker, reference, nonce].iter().all(|v| {
                v.len() == 32
                    && v.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                    && v.bytes().any(|b| b != b'0')
            })
        {
            return None;
        }
        Some(Binding {
            worker,
            reference,
            nonce,
        })
    }

    fn next(input: impl BufRead, expected: &str) -> Result<(), ()> {
        let mut buf = Vec::new();
        input
            .take(512)
            .read_until(b'\n', &mut buf)
            .map_err(|_| ())?;
        (buf == expected.as_bytes()).then_some(()).ok_or(())
    }

    fn send(message: String) -> Result<(), ()> {
        let mut out = io::stdout().lock();
        writeln!(out, "{message}")
            .and_then(|_| out.flush())
            .map_err(|_| ())
    }

    pub(super) fn run() -> Result<(), ()> {
        if io::stdin().is_terminal()
            || io::stdout().is_terminal()
            || !std::env::args_os().skip(1).eq(["--private-owned-button"])
        {
            return Err(());
        }
        let raw = std::env::var("SYNAPSE_INVOKE_BINDING").map_err(|_| ())?;
        let Binding {
            worker,
            reference,
            nonce,
        } = parse(&raw).ok_or(())?;
        send(format!(
            r#"{{"v":1,"event":"ready","worker_id":"owned-invoke-{worker}"}}"#
        ))?;
        next(
            io::stdin().lock(),
            &format!(
                "{{\"v\":1,\"id\":\"1\",\"method\":\"owned_button_observe\",\"params\":{{\"ref\":\"{reference}\"}}}}\n"
            ),
        )?;
        let result = fixture::once(|| {
            send(format!(
                r#"{{"v":1,"id":"1","ok":true,"result":{{"kind":"ready_button","ref":"{reference}","revision":1,"clicks":0,"enabled":true}}}}"#
            ))?;
            next(
                io::stdin().lock(),
                &format!(
                    "{{\"v\":1,\"id\":\"2\",\"method\":\"owned_button_invoke\",\"params\":{{\"ref\":\"{reference}\",\"expected_revision\":1,\"nonce\":\"{nonce}\"}}}}\n"
                ),
            )
        });
        match result {
            Ok(()) => send(format!(
                r#"{{"v":1,"id":"2","ok":true,"result":{{"kind":"applied_button","ref":"{reference}","previous_revision":1,"revision":2,"clicks":1,"enabled":true}}}}"#
            ))?,
            Err(reason) => {
                send(format!(
                    r#"{{"v":1,"id":"{}","ok":false,"error":{{"code":"{}"}}}}"#,
                    reason.id, reason.code
                ))?;
            }
        }
        // A second action is never parsed. The supervising Job owns teardown.
        let _ = io::stdin().read(&mut [0]);
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn independent_aliases_and_exact_bounded_frame() {
            let valid = format!("{:032x}.{:032x}.{:032x}", 1, 2, 10);
            assert!(parse(&valid).is_some());
            for bad in [
                valid.to_uppercase(),
                format!("{valid}."),
                valid.replace('a', "2"),
                valid.replace('1', "0"),
                String::new(),
            ] {
                assert!(parse(&bad).is_none());
            }
            assert!(next("x\n".as_bytes(), "x\n").is_ok());
            for bad in ["y\n", "x", "x \n", "x\r\n"] {
                assert!(next(bad.as_bytes(), "x\n").is_err());
            }
            let long = "x".repeat(512) + "\n";
            assert!(next(long.as_bytes(), &long).is_err());
        }
    }
}
