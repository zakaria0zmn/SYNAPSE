use super::*;
use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt, path::PathBuf};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY,
    FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
};

fn session(id: &str) -> Session<'_> {
    Session {
        id,
        generation: 1,
        owner: "qualification",
        created_at_ms: 1,
    }
}

#[test]
fn exact_names_safe_integers_and_encoded_sizes() {
    const ID: &str = "vs_0123456789abcdef01234567";
    let mut s = session(ID);
    s.created_at_ms = 0;
    for bad in [
        "",
        "vs_0123456789abcdef0123456",
        "vs_0123456789abcdef012345678",
        "vs_0123456789abcdef0123456F",
        "vs_0123456789abcdef0123456/",
        "vs_0123456789abcdef0123456\\",
        "vs_0123456789abcdef0123456:",
        "vs_0123456789abcdef0123456\0",
        "..",
    ] {
        assert!(Session { id: bad, ..s }.manifest().is_err());
    }
    for n in [0, MAX_SAFE + 1, u64::MAX] {
        assert!(Session { generation: n, ..s }.manifest().is_err());
    }
    assert!(
        Session {
            created_at_ms: MAX_SAFE,
            ..s
        }
        .manifest()
        .is_err()
    );
    assert!(Session { owner: "", ..s }.manifest().is_err());
    assert!(
        Session {
            owner: &"🟠".repeat(513),
            ..s
        }
        .manifest()
        .is_err()
    );
    assert!(
        Session {
            owner: &"🟠".repeat(512),
            generation: MAX_SAFE,
            ..s
        }
        .manifest()
        .is_ok()
    );

    let room = MAX_BYTES - (s.manifest().unwrap().len() - s.owner.len());
    let owner = "\0".repeat(room / 6) + &"x".repeat(room % 6);
    assert_eq!(
        Session { owner: &owner, ..s }.manifest().unwrap().len(),
        MAX_BYTES
    );
    assert!(
        Session {
            owner: &(owner + "x"),
            ..s
        }
        .manifest()
        .is_err()
    );
}

// Test-only caller: use the local crate's disposable Cargo target as the
// trusted fixture boundary. Synthetic evidence intentionally stays there.
fn fixture() -> (PathBuf, File, Identity, String) {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("debug");
    let file = OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&path)
        .unwrap();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let scratch = format!("vs_{nanos:024x}");
    let root = create_child(&file, Child::Session(&scratch)).unwrap();
    let key = identity(&root, None).unwrap();
    (
        path.join(scratch),
        root,
        key,
        "vs_0123456789abcdef01234567".to_owned(),
    )
}

#[test]
fn native_lease_binds_create_handles_and_synced_manifest() {
    let (path, root, key, id) = fixture();
    let mut s = session(&id);
    s.owner = "fixture\"\\\nΩ";
    s.generation = MAX_SAFE;
    s.created_at_ms = 1;
    let mut wrong = key;
    wrong.file_id[0] ^= 1;
    assert!(create(&root, wrong, &s).is_err());
    assert!(
        create(
            &root,
            key,
            &Session {
                owner: &"\0".repeat(1024),
                ..s
            }
        )
        .is_err()
    );

    let mut lease = create(&root, key, &s).unwrap();
    let p = lease.pin().unwrap();
    assert_eq!(p.root, key);
    assert_eq!(p.session_id, id);
    assert_eq!(p.generation, MAX_SAFE);
    let expected = s.manifest().unwrap();
    assert_eq!(p.manifest_bytes as usize, expected.len());
    assert_eq!(p.manifest_sha256, sha256(&expected).unwrap());
    let expected_key = p.manifest;
    let name = path
        .join(&id)
        .join("g9007199254740991")
        .join("session.json");
    assert_eq!(File::open(&name).unwrap_err().raw_os_error(), Some(32));
    assert!(create(&root, key, &s).is_err());
    assert!(create_child(&lease.session_dir, Child::Generation(MAX_SAFE)).is_err());
    assert!(create_child(&lease.generation_dir, Child::Manifest).is_err());
    assert_eq!(lease.pin().unwrap().manifest, expected_key);
    drop(lease);

    // Independent observation only. These handles never establish authority.
    let mut file = File::open(&name).unwrap();
    assert_eq!(
        identity(&file, Some(expected.len() as u32)).unwrap(),
        expected_key
    );
    let mut actual = vec![0; expected.len()];
    file.read_exact(&mut actual).unwrap();
    assert_eq!(actual, expected);
    let json: serde_json::Value = serde_json::from_slice(&actual).unwrap();
    assert_eq!(
        json,
        serde_json::json!({
            "session_id": id, "v": 1, "created_at": 1, "purpose": "visual_temp",
            "generation": MAX_SAFE, "owner": s.owner
        })
    );
    assert!(create(&root, key, &Session { generation: 2, ..s }).is_err());
}

#[test]
fn incomplete_native_namespace_is_never_adopted() {
    let (_, root, key, id) = fixture();
    let original = create_child(&root, Child::Session(&id)).unwrap();
    let evidence = identity(&original, None).unwrap();
    drop(original);
    assert!(create(&root, key, &session(&id)).is_err());
    assert!(create_child(&root, Child::Session(&id)).is_err());
    assert_ne!(evidence.file_id, key.file_id);
}

#[test]
fn windows_sha256_known_answer() {
    assert_eq!(
        sha256(b"abc").unwrap(),
        [
            0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde, 0x5d, 0xae,
            0x22, 0x23, 0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c, 0xb4, 0x10, 0xff, 0x61,
            0xf2, 0x00, 0x15, 0xad,
        ]
    );
}

#[test]
fn repeated_unfenced_observation_does_not_change_the_lease() {
    let (_, root, key, id) = fixture();
    let mut lease = create(&root, key, &session(&id)).unwrap();
    let digest = lease.pin().unwrap().manifest_sha256;
    for _ in 0..2 {
        assert_eq!(lease.inspect_manifest_only(), Inspection::ObservedUnfenced);
        assert_eq!(lease.pin().unwrap().manifest_sha256, digest);
    }
    lease.pin.manifest_sha256[0] ^= 1;
    assert_eq!(lease.inspect_manifest_only(), Inspection::Unavailable);
}

#[test]
fn extra_generation_or_nested_payload_refuses_observation_without_descent() {
    for sibling in [true, false] {
        let (_, root, key, id) = fixture();
        let mut lease = create(&root, key, &session(&id)).unwrap();
        let parent = if sibling {
            &lease.session_dir
        } else {
            &lease.generation_dir
        };
        let extra = create_child(parent, Child::Generation(2)).unwrap();
        let before = identity(&extra, None).unwrap();
        assert_eq!(lease.inspect_manifest_only(), Inspection::Changed);
        assert_eq!(identity(&extra, None).unwrap(), before);
        assert!(lease.pin().is_ok());
    }
}
