//! Read-only, fixed-generation storage accounting. The parent owns authorization.
use serde_json::{Value, json};
use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, Read, Write},
    mem::{offset_of, size_of},
    os::windows::{
        ffi::OsStringExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION as Info, FILE_ATTRIBUTE_DIRECTORY as DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT as REPARSE, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_BOTH_DIR_INFO as Entry, FILE_LIST_DIRECTORY,
    FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    FileIdBothDirectoryInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
};
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScanStage {
    Root,
    DirectoryOpen,
    DirectoryInfo,
    Canonical,
    Enumerate,
    FileOpen,
    FileInfo,
    DirectoryReopen,
    DirectoryRecheck,
}
thread_local! {
    static STAGE: std::cell::Cell<(ScanStage, u32)> = const { std::cell::Cell::new((ScanStage::Root, 0)) };
}
fn mark(stage: ScanStage, depth: u32) {
    STAGE.with(|s| s.set((stage, depth)));
}
const FRAME: usize = 4096;
const MAX_BYTES: u64 = 128 * 1024 * 1024;
fn bad(s: &str) -> io::Error {
    io::Error::other(s)
}
fn open_meta(path: &Path, dir: bool) -> io::Result<File> {
    OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES | if dir { FILE_LIST_DIRECTORY } else { 0 })
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}
fn info(f: &File) -> io::Result<Info> {
    let mut i = Info::default();
    // SAFETY: the file handle is live and i is writable for the full structure.
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut i) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(i)
}
fn id(i: &Info) -> u64 {
    (u64::from(i.nFileIndexHigh) << 32) | u64::from(i.nFileIndexLow)
}
type Identity = (u32, u64, u32, u32);
fn identity(i: &Info) -> Identity {
    (
        i.dwVolumeSerialNumber,
        id(i),
        i.ftCreationTime.dwHighDateTime,
        i.ftCreationTime.dwLowDateTime,
    )
}
fn missing(e: &io::Error) -> bool {
    matches!(e.raw_os_error(), Some(2 | 3))
}
#[derive(Default)]
struct Usage {
    bytes: u64,
    files: u64,
    entries: u64,
    truncated: bool,
}
struct Limits {
    bytes: u64,
    files: u64,
    entries: u64,
}
fn unstable() -> io::Error {
    io::Error::new(
        io::ErrorKind::Interrupted,
        "profile changed during accounting",
    )
}
fn retryable(e: &io::Error, stage: (ScanStage, u32)) -> bool {
    e.kind() == io::ErrorKind::Interrupted || matches!(e.raw_os_error(), Some(32 | 33 | 303))
        // Windows may report ACCESS_DENIED while an enumerated child is being
        // removed. Retry the entire accounting pass; persistent denial remains fatal.
        || (e.raw_os_error() == Some(5) && stage.1 > 0
            && matches!(stage.0, ScanStage::FileOpen | ScanStage::DirectoryOpen | ScanStage::DirectoryReopen))
}
fn canonical(path: &Path, depth: u32) -> io::Result<PathBuf> {
    fs::canonicalize(path).map_err(|e| {
        if depth > 0 && missing(&e) {
            unstable()
        } else {
            e
        }
    })
}
fn read_field<T: Copy>(buf: &[u8], pos: usize) -> io::Result<T> {
    if pos
        .checked_add(size_of::<T>())
        .is_none_or(|end| end > buf.len())
    {
        return Err(bad("invalid enumeration field"));
    }
    // SAFETY: bounds checked above; callers use only integer types.
    Ok(unsafe { std::ptr::read_unaligned(buf.as_ptr().add(pos).cast::<T>()) })
}
fn visit(
    path: &Path,
    depth: u32,
    expected: Option<(u32, u64)>,
    lim: &Limits,
    u: &mut Usage,
) -> io::Result<()> {
    if depth > 24 {
        u.truncated = true;
        return Ok(());
    }
    mark(ScanStage::DirectoryOpen, depth);
    let dir = match open_meta(path, true) {
        Ok(f) => f,
        Err(e) if depth > 0 && missing(&e) => return Ok(()),
        Err(e) => return Err(e),
    };
    mark(ScanStage::DirectoryInfo, depth);
    let di = info(&dir)?;
    if di.dwFileAttributes & REPARSE != 0
        || di.dwFileAttributes & DIRECTORY == 0
        || expected.is_some_and(|e| e.0 != di.dwVolumeSerialNumber)
    {
        u.truncated = true;
        return Ok(());
    }
    mark(ScanStage::Canonical, depth);
    if canonical(path, depth)? != path {
        u.truncated = true;
        return Ok(());
    }
    if expected.is_some_and(|e| e.1 != id(&di)) && depth > 0 {
        return Err(unstable());
    }
    if expected.is_some_and(|e| e.1 != id(&di)) {
        u.truncated = true;
        return Ok(());
    }
    let mut words = vec![0u64; 8192];
    let name_offset = offset_of!(Entry, FileName);
    loop {
        mark(ScanStage::Enumerate, depth); // SAFETY: live directory handle, aligned 64KiB buffer.
        if unsafe {
            GetFileInformationByHandleEx(
                dir.as_raw_handle(),
                FileIdBothDirectoryInfo,
                words.as_mut_ptr().cast(),
                (words.len() * 8) as u32,
            )
        } == 0
        {
            let e = io::Error::last_os_error();
            if e.raw_os_error() == Some(18) {
                break;
            }
            return Err(e);
        }
        // SAFETY: initialized u64 buffer, viewed as bytes for checked integer reads.
        let buf =
            unsafe { std::slice::from_raw_parts(words.as_ptr().cast::<u8>(), words.len() * 8) };
        let mut pos = 0usize;
        loop {
            let next = read_field::<u32>(buf, pos + offset_of!(Entry, NextEntryOffset))? as usize;
            let n = read_field::<u32>(buf, pos + offset_of!(Entry, FileNameLength))? as usize;
            let a = read_field::<u32>(buf, pos + offset_of!(Entry, FileAttributes))?;
            let fileid = read_field::<i64>(buf, pos + offset_of!(Entry, FileId))? as u64;
            let end = pos
                .checked_add(name_offset)
                .and_then(|x| x.checked_add(n))
                .ok_or_else(|| bad("record overflow"))?;
            if n == 0
                || !n.is_multiple_of(2)
                || end > buf.len()
                || (next != 0 && (next < name_offset + n || pos + next >= buf.len()))
            {
                return Err(bad("invalid directory record"));
            }
            let name = OsString::from_wide(
                &buf[pos + name_offset..end]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|p| u16::from_le_bytes([p[0], p[1]]))
                    .collect::<Vec<_>>(),
            );
            if name != "." && name != ".." {
                if Path::new(&name).components().count() != 1
                    || name.to_string_lossy().contains(['\\', '/', ':', '\0'])
                {
                    return Err(bad("invalid child name"));
                }
                u.entries += 1;
                if u.entries >= lim.entries || a & REPARSE != 0 {
                    u.truncated = true;
                    return Ok(());
                }
                let child = path.join(name);
                if a & DIRECTORY != 0 {
                    visit(
                        &child,
                        depth + 1,
                        Some((di.dwVolumeSerialNumber, fileid)),
                        lim,
                        u,
                    )?;
                } else {
                    mark(ScanStage::FileOpen, depth + 1);
                    match open_meta(&child, false) {
                        Ok(f) => {
                            mark(ScanStage::FileInfo, depth + 1);
                            let fi = info(&f)?;
                            if fi.dwFileAttributes & (REPARSE | DIRECTORY) != 0
                                || fi.nNumberOfLinks != 1
                                || fi.dwVolumeSerialNumber != di.dwVolumeSerialNumber
                            {
                                u.truncated = true;
                                return Ok(());
                            }
                            if id(&fi) != fileid {
                                return Err(unstable());
                            }
                            u.files += 1;
                            u.bytes = u
                                .bytes
                                .checked_add(
                                    (u64::from(fi.nFileSizeHigh) << 32)
                                        | u64::from(fi.nFileSizeLow),
                                )
                                .ok_or_else(|| bad("byte overflow"))?;
                        }
                        Err(e) if missing(&e) => {}
                        Err(e) => return Err(e),
                    }
                }
                if u.truncated || u.files > lim.files || u.bytes > lim.bytes {
                    u.truncated = true;
                    return Ok(());
                }
            }
            if next == 0 {
                break;
            }
            pos += next;
        }
    }
    // Refuse to return complete accounting if the directory path no longer refers
    // to the handle enumerated above.
    mark(ScanStage::DirectoryReopen, depth);
    let after = open_meta(path, true).map_err(|e| {
        if depth > 0 && missing(&e) {
            unstable()
        } else {
            e
        }
    })?;
    mark(ScanStage::DirectoryRecheck, depth);
    let ai = info(&after)?;
    if ai.dwFileAttributes & REPARSE != 0
        || ai.dwFileAttributes & DIRECTORY == 0
        || ai.dwVolumeSerialNumber != di.dwVolumeSerialNumber
        || canonical(path, depth)? != path
    {
        u.truncated = true;
    } else if identity(&ai) != identity(&di) {
        if depth > 0 {
            return Err(unstable());
        }
        u.truncated = true;
    }
    Ok(())
}
struct Scanner {
    root: PathBuf,
    root_id: Identity,
    limits: Limits,
}
impl Scanner {
    fn new(args: Vec<OsString>) -> io::Result<Self> {
        if args.len() != 4 {
            return Err(bad("invalid scanner arguments"));
        }
        let p = PathBuf::from(&args[0]);
        let num = |i: usize| {
            args[i]
                .to_str()
                .and_then(|v| v.parse::<u64>().ok())
                .filter(|n| *n > 0)
                .ok_or_else(|| bad("invalid limit"))
        };
        let limits = Limits {
            bytes: num(1)?,
            files: num(2)?,
            entries: num(3)?,
        };
        if !p.is_absolute()
            || limits.bytes > MAX_BYTES
            || limits.files > 2048
            || limits.entries > 4096
        {
            return Err(bad("invalid scanner bounds"));
        }
        if fs::symlink_metadata(&p)?.file_attributes() & REPARSE != 0 {
            return Err(bad("redirected root"));
        }
        let root = fs::canonicalize(&p)?;
        let i = info(&open_meta(&root, true)?)?;
        if i.dwFileAttributes & REPARSE != 0 || i.dwFileAttributes & DIRECTORY == 0 {
            return Err(bad("invalid root"));
        }
        Ok(Self {
            root,
            root_id: identity(&i),
            limits,
        })
    }
    fn check_root(&self) -> io::Result<()> {
        mark(ScanStage::Root, 0);
        let i = info(&open_meta(&self.root, true)?)?;
        if i.dwFileAttributes & REPARSE != 0
            || i.dwFileAttributes & DIRECTORY == 0
            || identity(&i) != self.root_id
            || fs::canonicalize(&self.root)? != self.root
        {
            return Err(bad("root identity changed"));
        }
        Ok(())
    }
    fn scan(&self) -> io::Result<Usage> {
        // A live cache can replace ordinary entries during enumeration.
        // Retry the ENTIRE scan, not just a changed file. Never retry a
        // confirmed quota/link/reparse/volume rejection or root replacement.
        for attempt in 0..3 {
            self.check_root()?;
            match self.scan_once() {
                Err(e) if attempt < 2 && retryable(&e, STAGE.with(|s| s.get())) => {
                    self.check_root()?;
                    std::thread::sleep(std::time::Duration::from_millis(10 * (attempt + 1)));
                }
                result => return result,
            }
        }
        unreachable!("bounded scan attempts")
    }
    fn scan_once(&self) -> io::Result<Usage> {
        self.check_root()?;
        let mut u = Usage::default();
        visit(
            &self.root,
            0,
            Some((self.root_id.0, self.root_id.1)),
            &self.limits,
            &mut u,
        )?;
        self.check_root()?;
        Ok(u)
    }
}
fn request(line: &[u8]) -> io::Result<String> {
    let v: Value = serde_json::from_slice(line).map_err(|_| bad("malformed scanner frame"))?;
    let o = v
        .as_object()
        .ok_or_else(|| bad("invalid scanner request"))?;
    if o.len() != 4
        || v["v"] != 1
        || v["method"] != "scan"
        || !v["params"].as_object().is_some_and(|p| p.is_empty())
    {
        return Err(bad("invalid scanner request"));
    }
    let id = v["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| bad("invalid request id"))?;
    Ok(id.to_owned())
}
fn send(out: &mut impl Write, v: Value) -> io::Result<()> {
    serde_json::to_writer(&mut *out, &v).map_err(io::Error::other)?;
    out.write_all(b"\n")?;
    out.flush()
}
fn main() -> io::Result<()> {
    let scanner = Scanner::new(std::env::args_os().skip(1).collect())?;
    let mut out = io::stdout().lock();
    let mut input = io::stdin().lock();
    send(
        &mut out,
        json!({"v":1,"event":"ready","worker_id":format!("profile-scanner-{}",std::process::id())}),
    )?;
    loop {
        let mut line = Vec::with_capacity(256);
        let n = (&mut input)
            .take((FRAME + 1) as u64)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            return Ok(());
        }
        if n > FRAME || line.last() != Some(&b'\n') {
            return Err(bad("scanner frame exceeded budget"));
        }
        let id = request(&line)?;
        let result = match scanner.scan() {
            Ok(u) => {
                json!({"v":1,"id":id,"ok":true,"result":{"bytes":u.bytes,"files":u.files,"entries":u.entries,"truncated":u.truncated}})
            }
            Err(e) => {
                json!({"v":1,"id":id,"ok":false,"error":{"code":"visual_scan_failed","message":format!("Native profile accounting unavailable ({:?}; OS {:?}; stage {:?})",e.kind(),e.raw_os_error(),STAGE.with(|s| s.get()))}})
            }
        };
        send(&mut out, result)?;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn access_denied_retry_is_child_open_only() {
        let e = io::Error::from_raw_os_error(5);
        assert!(retryable(&e, (ScanStage::FileOpen, 1)));
        assert!(retryable(&e, (ScanStage::DirectoryOpen, 2)));
        assert!(retryable(&e, (ScanStage::DirectoryReopen, 2)));
        assert!(!retryable(&e, (ScanStage::DirectoryOpen, 0)));
        assert!(!retryable(&e, (ScanStage::Root, 0)));
        assert!(!retryable(&e, (ScanStage::Canonical, 1)));
        assert!(!retryable(&e, (ScanStage::FileInfo, 1)));
        assert!(!retryable(&e, (ScanStage::Enumerate, 1)));
    }
    #[test]
    fn strict_envelope() {
        assert_eq!(
            request(br#"{"v":1,"id":"123","method":"scan","params":{}}"#).unwrap(),
            "123"
        );
        for bad in [
            r#"{"v":1,"id":"1","method":"scan","params":{"path":"elsewhere"}}"#,
            r#"{"v":2,"id":"1","method":"scan","params":{}}"#,
            r#"{"v":1,"id":"1","method":"scan","params":{},"extra":true}"#,
            r#"{"v":1,"id":"x","method":"scan","params":{}}"#,
        ] {
            assert!(request(bad.as_bytes()).is_err());
        }
    }
    #[test]
    fn checked_field() {
        assert!(read_field::<u64>(&[0; 4], 0).is_err());
        assert!(read_field::<u32>(&[0; 4], 1).is_err());
        assert_eq!(read_field::<u32>(&[1, 0, 0, 0], 0).unwrap(), 1);
    }
}
