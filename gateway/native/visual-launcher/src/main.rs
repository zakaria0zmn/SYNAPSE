//! Internal Windows visual-worker launcher. No shell, existing process attachment,
//! or arbitrary public tool dispatch. Only the gateway chooses worker argv.
#![cfg(windows)]
use std::{
    ffi::{OsStr, OsString, c_void},
    io,
    mem::{size_of, zeroed},
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_ALREADY_EXISTS, FILETIME,
        GetLastError, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    System::{
        Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
        JobObjects::*,
        Threading::*,
    },
};
type Result<T> = io::Result<T>;
fn invalid(message: &str) -> io::Error {
    io::Error::other(message)
}
fn check(ok: i32) -> Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
struct Owned(HANDLE);
impl Owned {
    fn new(h: HANDLE) -> Result<Self> {
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(h))
        }
    }
}
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
fn wide(s: &OsStr) -> Result<Vec<u16>> {
    let mut v: Vec<_> = s.encode_wide().collect();
    if v.contains(&0) {
        return Err(invalid("embedded NUL"));
    }
    v.push(0);
    Ok(v)
}
fn quote(s: &OsStr) -> Vec<u16> {
    // Windows CRT argv rules: double backslashes before a quote and closing quote.
    let mut result = vec![34];
    let mut slashes = 0;
    for c in s.encode_wide() {
        if c == 92 {
            slashes += 1;
            continue;
        }
        if c == 34 {
            result.extend(std::iter::repeat_n(92, slashes * 2 + 1));
        } else {
            result.extend(std::iter::repeat_n(92, slashes));
        }
        slashes = 0;
        result.push(c);
    }
    result.extend(std::iter::repeat_n(92, slashes * 2));
    result.push(34);
    result
}
fn event_name(token: &OsStr) -> Result<Vec<u16>> {
    let t = token.to_str().ok_or_else(|| invalid("invalid token"))?;
    if t.len() != 32 || !t.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid("invalid token"));
    }
    wide(OsStr::new(&format!("Local\\SYNAPSE-Visual-Stop-{t}")))
}
fn creation(h: HANDLE) -> Result<u64> {
    unsafe {
        let (mut c, mut e, mut k, mut u): (FILETIME, FILETIME, FILETIME, FILETIME) = zeroed();
        check(GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u))?;
        Ok((u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime))
    }
}
fn duplicate_std(id: u32) -> Result<Owned> {
    unsafe {
        let source = GetStdHandle(id);
        if source.is_null() || source == INVALID_HANDLE_VALUE {
            return Err(invalid("missing standard pipe"));
        }
        let mut target = null_mut();
        let me = GetCurrentProcess();
        check(DuplicateHandle(
            me,
            source,
            me,
            &mut target,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        ))?;
        Owned::new(target)
    }
}
struct Attributes {
    memory: Vec<usize>,
    list: LPPROC_THREAD_ATTRIBUTE_LIST,
}
impl Attributes {
    fn new() -> Result<Self> {
        unsafe {
            let mut bytes = 0;
            InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
            if bytes == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut memory = vec![0usize; bytes.div_ceil(size_of::<usize>())];
            let list = memory.as_mut_ptr().cast();
            check(InitializeProcThreadAttributeList(list, 2, 0, &mut bytes))?;
            Ok(Self { memory, list })
        }
    }
    fn set<T>(&self, kind: u32, value: &[T]) -> Result<()> {
        unsafe {
            check(UpdateProcThreadAttribute(
                self.list,
                0,
                kind as usize,
                value.as_ptr().cast(),
                std::mem::size_of_val(value),
                null_mut(),
                null(),
            ))
        }
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe {
            DeleteProcThreadAttributeList(self.list);
        }
        let _ = &self.memory;
    }
}
fn active(job: HANDLE) -> Result<u32> {
    unsafe {
        let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
        check(QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            null_mut(),
        ))?;
        Ok(accounting.ActiveProcesses)
    }
}
fn empty_job(job: HANDLE) -> Result<()> {
    unsafe {
        check(TerminateJobObject(job, 1))?;
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if active(job)? == 0 {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(invalid("owned job did not become empty"));
        }
        thread::sleep(Duration::from_millis(10));
    }
}
fn launch(parent_pid: u32, token: &OsStr, receipt: Option<&Path>, argv: &[OsString]) -> Result<()> {
    if let Some(path) = receipt
        && (!path.is_absolute()
            || !matches!(
                path.file_name().and_then(OsStr::to_str),
                Some("native-stop.json" | "scanner-stop.json")
            )
            || path.exists())
    {
        return Err(invalid("invalid or existing native receipt path"));
    }
    if argv.is_empty() || !Path::new(&argv[0]).is_absolute() {
        return Err(invalid("absolute worker executable required"));
    }
    let name = event_name(token)?;
    unsafe {
        // Retain the original parent process object. Reject a PID reused after
        // this launcher was created. No parent handle is given to the worker.
        let parent = Owned::new(OpenProcess(
            PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            parent_pid,
        ))?;
        if creation(parent.0)? > creation(GetCurrentProcess())?
            || WaitForSingleObject(parent.0, 0) != WAIT_TIMEOUT
        {
            return Err(invalid("gateway parent no longer live"));
        }
        let event_raw = CreateEventW(null(), 1, 0, name.as_ptr());
        let already = GetLastError() == ERROR_ALREADY_EXISTS;
        let stop = Owned::new(event_raw)?;
        if already {
            return Err(invalid("stop event already exists"));
        }
        let job = Owned::new(CreateJobObjectW(null(), null()))?;
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        check(SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ))?;
        let input = duplicate_std(STD_INPUT_HANDLE)?;
        let output = duplicate_std(STD_OUTPUT_HANDLE)?;
        let error = duplicate_std(STD_ERROR_HANDLE)?;
        let handles = [input.0, output.0, error.0];
        let jobs = [job.0];
        let attrs = Attributes::new()?;
        attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
        attrs.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
        let mut si: STARTUPINFOEXW = zeroed();
        si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = input.0;
        si.StartupInfo.hStdOutput = output.0;
        si.StartupInfo.hStdError = error.0;
        si.lpAttributeList = attrs.list;
        let executable = wide(&argv[0])?;
        let mut command = Vec::new();
        for arg in argv {
            if !command.is_empty() {
                command.push(32);
            }
            if arg.encode_wide().any(|c| c == 0) {
                return Err(invalid("embedded NUL"));
            }
            command.extend(quote(arg));
        }
        command.push(0);
        if command.len() > 32767 {
            return Err(invalid("worker command too long"));
        }
        let mut pi: PROCESS_INFORMATION = zeroed();
        check(CreateProcessW(
            executable.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
            null::<c_void>(),
            null(),
            &si.StartupInfo,
            &mut pi,
        ))?;
        let child = Owned::new(pi.hProcess)?;
        let initial = Owned::new(pi.hThread)?;
        drop(attrs);
        drop(input);
        drop(output);
        drop(error);
        let mut member = 0;
        check(IsProcessInJob(child.0, job.0, &mut member))?;
        if member == 0 {
            return Err(invalid("worker not associated at creation"));
        }
        // The gateway sees this trusted envelope before worker stdout can run.
        {
            use std::io::Write;
            let mut out = io::stdout().lock();
            writeln!(
                out,
                "{{\"v\":1,\"event\":\"launcher_ready\",\"pid\":{}}}",
                pi.dwProcessId
            )?;
            out.flush()?;
        }
        let waiting = [parent.0, stop.0, child.0];
        // If cancellation or parent death occurred during creation, never resume.
        if WaitForMultipleObjects(3, waiting.as_ptr(), 0, 0) == WAIT_TIMEOUT {
            if ResumeThread(initial.0) == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            let state = WaitForMultipleObjects(3, waiting.as_ptr(), 0, INFINITE);
            if !(WAIT_OBJECT_0..WAIT_OBJECT_0 + 3).contains(&state) {
                return Err(io::Error::last_os_error());
            }
        }
        // Exit code zero is a receipt for job emptiness, NOT worker success.
        empty_job(job.0)?;
        if let Some(path) = receipt {
            use std::io::Write;
            // Exclusive creation, no replacement of evidence. A partial write is
            // intentionally unrecognized by recovery, never inferred as success.
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)?;
            writeln!(
                file,
                "SYNAPSE-JOB-EMPTY-V1\n{}",
                token.to_str().ok_or_else(|| invalid("invalid token"))?
            )?;
            file.sync_all()?;
        }
        Ok(())
    }
}
fn run() -> Result<()> {
    let a: Vec<OsString> = std::env::args_os().skip(1).collect();
    if a.len() == 2 && a[0] == "stop" {
        let name = event_name(&a[1])?;
        unsafe {
            let event = Owned::new(OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()))?;
            return check(SetEvent(event.0));
        }
    }
    let (receipt, argv) = if a.len() >= 6 && a[0] == "run-receipt" && a[4] == "--" {
        (Some(Path::new(&a[3])), &a[5..])
    } else if a.len() >= 5 && a[0] == "run" && a[3] == "--" {
        (None, &a[4..])
    } else {
        return Err(invalid("internal launcher argument contract"));
    };
    let parent = a[1]
        .to_str()
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| invalid("invalid parent"))?;
    launch(parent, &a[2], receipt, argv)
}
fn main() {
    if let Err(e) = run() {
        eprintln!("[native launcher] {e}");
        std::process::exit(1);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quoting() {
        for (input, expected) in [
            ("", r#""""#),
            ("a b", r#""a b""#),
            (r"a\", r#""a\\""#),
            (r#"a"b"#, r#""a\"b""#),
        ] {
            assert_eq!(
                String::from_utf16(&quote(OsStr::new(input))).unwrap(),
                expected
            );
        }
    }
    #[test]
    fn tokens() {
        assert!(event_name(OsStr::new("0123456789abcdef0123456789abcdef")).is_ok());
        assert!(event_name(OsStr::new("Local\\other")).is_err());
    }
}
