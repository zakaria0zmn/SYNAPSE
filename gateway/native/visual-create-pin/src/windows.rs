use super::{Identity, MAX_SAFE, valid_id};
use std::{
    fs::File,
    io,
    os::windows::io::{AsRawHandle, FromRawHandle},
    ptr::{from_mut, null, null_mut},
};
use windows_sys::{
    Wdk::{
        Foundation::OBJECT_ATTRIBUTES,
        Storage::FileSystem::{
            FILE_CREATE, FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE,
            FILE_SYNCHRONOUS_IO_NONALERT, NtCreateFile,
        },
    },
    Win32::{
        Foundation::{
            GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE, OBJ_CASE_INSENSITIVE,
            OBJ_DONT_REPARSE, RtlNtStatusToDosError, STATUS_SUCCESS, UNICODE_STRING,
        },
        Security::Cryptography::{BCRYPT_SHA256_ALG_HANDLE, BCryptHash},
        Storage::FileSystem::{
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_READONLY,
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO, FILE_ID_INFO, FILE_LIST_DIRECTORY,
            FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_STANDARD_INFO, FILE_TRAVERSE,
            FILE_TYPE_DISK, FileBasicInfo, FileIdInfo, FileStandardInfo,
            GetFileInformationByHandleEx, GetFileType, SYNCHRONIZE,
        },
        System::{IO::IO_STATUS_BLOCK, WindowsProgramming::FILE_CREATED},
    },
};

fn nt_error(status: i32) -> io::Error {
    // SAFETY: a scalar NTSTATUS, no memory or handles involved.
    io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32)
}

pub(super) enum Child<'a> {
    Session(&'a str),
    Generation(u64),
    Manifest,
}

pub(super) fn create_child(parent: &File, child: Child<'_>) -> io::Result<File> {
    // Exactly one nonempty ASCII component, checked here at the syscall boundary.
    let (name, directory) = match child {
        Child::Session(id) if valid_id(id) => (id.to_owned(), true),
        Child::Generation(n) if (1..=MAX_SAFE).contains(&n) => (format!("g{n}"), true),
        Child::Manifest => ("session.json".to_owned(), false),
        _ => return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid child")),
    };
    let mut wide: Vec<u16> = name.encode_utf16().collect();
    // UNICODE_STRING uses byte lengths (at most 27 ASCII characters here).
    let length = size_of_val(wide.as_slice()) as u16;
    let component = UNICODE_STRING {
        Length: length,
        MaximumLength: length,
        Buffer: wide.as_mut_ptr(),
    };
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.as_raw_handle(),
        ObjectName: &component,
        Attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        ..Default::default()
    };
    let (access, share, kind) = if directory {
        // Include directory data access so deny-delete sharing participates.
        (
            FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ,
            FILE_DIRECTORY_FILE,
        )
    } else {
        (GENERIC_READ | GENERIC_WRITE, 0, FILE_NON_DIRECTORY_FILE)
    };
    let mut handle = null_mut();
    let mut iosb = IO_STATUS_BLOCK::default();
    // SAFETY: parent, attributes and counted UTF-16 storage remain live during
    // synchronous creation. Outputs are writable; no allocation or EA pointers.
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            access | SYNCHRONIZE,
            &attributes,
            &mut iosb,
            null(),
            FILE_ATTRIBUTE_NORMAL,
            share,
            FILE_CREATE,
            kind | FILE_SYNCHRONOUS_IO_NONALERT,
            null(),
            0,
        )
    };
    if status < 0 {
        return Err(nt_error(status));
    }
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::other("missing visual creation handle"));
    }
    // SAFETY: successful synchronous NtCreateFile transferred this fresh
    // handle. It is owned exactly once, including on the evidence error path.
    let file = unsafe { File::from_raw_handle(handle) };
    if status != STATUS_SUCCESS || iosb.Information != FILE_CREATED as usize {
        return Err(io::Error::other("unproven visual creation"));
    }
    Ok(file)
}

// None means a directory. Some(n) requires a single-link n-byte regular file.
pub(super) fn identity(file: &File, size: Option<u32>) -> io::Result<Identity> {
    let h = file.as_raw_handle();
    // SAFETY: the borrowed File keeps this handle live.
    if unsafe { GetFileType(h) } != FILE_TYPE_DISK {
        return Err(io::Error::other("not a disk handle"));
    }
    let mut basic = FILE_BASIC_INFO::default();
    let mut standard = FILE_STANDARD_INFO::default();
    let mut id = FILE_ID_INFO::default();
    // SAFETY: each class is paired with its exact initialized output type,
    // size and alignment, and h remains open for all synchronous queries.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            h,
            FileBasicInfo,
            from_mut(&mut basic).cast(),
            size_of_val(&basic) as u32,
        ) != 0
            && GetFileInformationByHandleEx(
                h,
                FileStandardInfo,
                from_mut(&mut standard).cast(),
                size_of_val(&standard) as u32,
            ) != 0
            && GetFileInformationByHandleEx(
                h,
                FileIdInfo,
                from_mut(&mut id).cast(),
                size_of_val(&id) as u32,
            ) != 0
    };
    if !ok {
        return Err(io::Error::last_os_error());
    }
    if basic.CreationTime <= 0
        || id.FileId.Identifier == [0; 16]
        || basic.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_READONLY) != 0
        || (basic.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != size.is_none()
        || standard.Directory != size.is_none()
        || standard.DeletePending
        || standard.NumberOfLinks != 1
        || size.is_some_and(|n| standard.EndOfFile != i64::from(n))
    {
        return Err(io::Error::other("unsafe visual object metadata"));
    }
    Ok(Identity {
        volume_serial: id.VolumeSerialNumber,
        file_id: id.FileId.Identifier,
        creation_filetime: basic.CreationTime as u64,
    })
}

pub(super) fn sha256(bytes: &[u8]) -> io::Result<[u8; 32]> {
    let mut out = [0; 32];
    let len = u32::try_from(bytes.len()).map_err(io::Error::other)?;
    // SAFETY: Windows 10+ CNG pseudo-handle, no secret, exact input and
    // output sizes. BCryptHash neither modifies nor retains the input.
    let status = unsafe {
        BCryptHash(
            BCRYPT_SHA256_ALG_HANDLE,
            null(),
            0,
            bytes.as_ptr(),
            len,
            out.as_mut_ptr(),
            32,
        )
    };
    if status != STATUS_SUCCESS {
        return Err(nt_error(status));
    }
    Ok(out)
}
