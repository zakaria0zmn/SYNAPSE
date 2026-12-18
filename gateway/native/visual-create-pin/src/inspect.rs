//! Read-only, bounded observations using the original synchronous create handles.
//! A directory's share mode does not freeze its children. Even a complete
//! enumeration is NOT a snapshot, deletion authority or proof of quiescence.
use super::{Identity, Lease};
use std::{
    fs::File,
    mem::offset_of,
    os::windows::io::AsRawHandle,
    ptr::{null, null_mut},
};
use windows_sys::{
    Wdk::Storage::FileSystem::{
        FILE_ID_EXTD_DIR_INFORMATION as Entry, FILE_STREAM_INFORMATION as Stream,
        FileIdExtdDirectoryInformation, FileStreamInformation, NtQueryDirectoryFile,
        NtQueryInformationFile,
    },
    Win32::{
        Foundation::{STATUS_NO_MORE_FILES, STATUS_SUCCESS},
        Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT},
        System::IO::IO_STATUS_BLOCK,
    },
};

#[derive(Debug, Eq, PartialEq)]
#[must_use]
pub enum Inspection {
    /// Only the expected entries were observed. A writer could still race.
    ObservedUnfenced,
    /// Extra, missing, or mismatched content. No entry names are exposed.
    Changed,
    /// Unsupported, malformed, incomplete or failed evidence.
    Unavailable,
}

use Inspection::{Changed, ObservedUnfenced, Unavailable};
type Check = Result<(), Inspection>;

impl Lease<'_> {
    /// Diagnostic only. Cannot be turned into a cleanup capability.
    pub fn inspect_manifest_only(&mut self) -> Inspection {
        self.observe().err().unwrap_or(ObservedUnfenced)
    }

    fn observe(&mut self) -> Check {
        self.pin().map_err(|_| Unavailable)?;
        let p = &self.pin;
        only_child(
            &self.session_dir,
            &format!("g{}", p.generation),
            p.generation_dir,
            true,
        )?;
        only_child(&self.generation_dir, "session.json", p.manifest, false)?;
        streams(&self.session_dir, None)?;
        streams(&self.generation_dir, None)?;
        streams(&self.manifest, Some(p.manifest_bytes))?;
        self.pin().map_err(|_| Unavailable)?;
        Ok(())
    }
}

#[repr(align(8))]
struct Page([u8; 1024]);

impl Page {
    // Integer fields are read by value, never cast a variable-length record
    // to a Rust reference. Retain the exact native byte count as the bound.
    fn data(&self, used: usize) -> Result<&[u8], Inspection> {
        self.0.get(..used).ok_or(Unavailable)
    }
}

fn bytes<const N: usize>(data: &[u8], start: usize) -> Result<[u8; N], Inspection> {
    data.get(start..start + N)
        .and_then(|s| s.try_into().ok())
        .ok_or(Unavailable)
}

fn number(data: &[u8], at: usize) -> Result<u32, Inspection> {
    Ok(u32::from_le_bytes(bytes(data, at)?))
}

fn name(data: &[u8], start: usize, len: u32) -> Result<&[u8], Inspection> {
    let end = start.checked_add(len as usize).ok_or(Unavailable)?;
    if len == 0
        || !len.is_multiple_of(2)
        || end > data.len()
        || data.len() > end.next_multiple_of(8)
    {
        return Err(Unavailable);
    }
    data.get(start..end).ok_or(Unavailable)
}

fn matches_name(raw: &[u8], expected: &str) -> bool {
    raw.iter()
        .copied()
        .eq(expected.encode_utf16().flat_map(u16::to_le_bytes))
}

fn only_child(dir: &File, expected: &str, id: Identity, directory: bool) -> Check {
    let mut seen = 0u8;
    // At most ".", "..", the expected child, and a distinct terminal read.
    // Never enumerate root, open an observed entry, or descend into payload.
    for index in 0..4 {
        let mut page = Page([0; 1024]);
        let mut io = IO_STATUS_BLOCK::default();
        // SAFETY: exclusively borrowed lease, synchronous original directory
        // handle, aligned live buffer, one unfiltered entry and no callback.
        let status = unsafe {
            NtQueryDirectoryFile(
                dir.as_raw_handle(),
                null_mut(),
                None,
                null(),
                &mut io,
                page.0.as_mut_ptr().cast(),
                page.0.len() as u32,
                FileIdExtdDirectoryInformation,
                true,
                null(),
                index == 0,
            )
        };
        if status == STATUS_NO_MORE_FILES && io.Information == 0 {
            return if seen & 4 != 0 { Ok(()) } else { Err(Changed) };
        }
        if status != STATUS_SUCCESS {
            return Err(Unavailable);
        }
        let data = page.data(io.Information)?;
        if number(data, offset_of!(Entry, NextEntryOffset))? != 0 {
            return Err(Unavailable);
        }
        let raw = name(
            data,
            offset_of!(Entry, FileName),
            number(data, offset_of!(Entry, FileNameLength))?,
        )?;
        let attrs = number(data, offset_of!(Entry, FileAttributes))?;
        let is_dir = attrs & FILE_ATTRIBUTE_DIRECTORY != 0;
        if attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || number(data, offset_of!(Entry, ReparsePointTag))? != 0
        {
            return Err(Changed);
        }
        let bit = if is_dir && matches_name(raw, ".") {
            1
        } else if is_dir && matches_name(raw, "..") {
            2
        } else if is_dir == directory
            && matches_name(raw, expected)
            && bytes::<16>(data, offset_of!(Entry, FileId))? == id.file_id
        {
            4
        } else {
            return Err(Changed);
        };
        if seen & bit != 0 {
            return Err(Changed);
        }
        seen |= bit;
    }
    Err(Unavailable)
}

fn streams(file: &File, expected_bytes: Option<u32>) -> Check {
    let mut page = Page([0; 1024]);
    let mut io = IO_STATUS_BLOCK::default();
    // SAFETY: retained synchronous create handle; the aligned output buffer
    // and writable status block outlive this call. Never retry a short page.
    let status = unsafe {
        NtQueryInformationFile(
            file.as_raw_handle(),
            &mut io,
            page.0.as_mut_ptr().cast(),
            page.0.len() as u32,
            FileStreamInformation,
        )
    };
    if status != STATUS_SUCCESS {
        return Err(Unavailable);
    }
    let data = page.data(io.Information)?;
    let Some(len) = expected_bytes else {
        return if data.is_empty() {
            Ok(())
        } else {
            Err(Changed)
        };
    };
    if number(data, offset_of!(Stream, NextEntryOffset))? != 0 {
        return Err(Changed);
    }
    let raw = name(
        data,
        offset_of!(Stream, StreamName),
        number(data, offset_of!(Stream, StreamNameLength))?,
    )?;
    if !matches_name(raw, "::$DATA")
        || i64::from_le_bytes(bytes(data, offset_of!(Stream, StreamSize))?) != i64::from(len)
    {
        return Err(Changed);
    }
    Ok(())
}

#[test]
fn rejects_oversized_name_before_alignment_rounding() {
    let start = offset_of!(Entry, FileName);
    // On 32-bit Windows this end fits usize, but rounding it up to 8 does not.
    let len = u32::MAX - 1 - start as u32;
    assert_eq!(name(&[0; 1024], start, len), Err(Unavailable));
}
