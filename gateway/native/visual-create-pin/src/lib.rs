//! Private Windows qualification library. No path or command interface.
//!
//! The caller must already hold the fixed, trusted local visual-sessions root
//! (private ACL, no delete sharing) and independently know its identity. This
//! library checks that binding; it cannot establish trust from a pathname.
//! Reserve the attempt before calling. ANY error can leave partial evidence:
//! quarantine it, never retry by adoption, and never remove it based on a pin.
//! Keep the returned lease alive through a future coordinator's durable commit.
//! File IDs can be reused after close; pins alone never authorize recovery.
#![cfg(windows)]

mod inspect;
mod windows;
pub use inspect::Inspection;
use std::{
    fs::File,
    io::{self, Read, Seek, Write},
    time::{SystemTime, UNIX_EPOCH},
};
use windows::{Child, create_child, identity, sha256};

const MAX_SAFE: u64 = 9_007_199_254_740_991;
const MAX_BYTES: usize = 4096;

fn valid_id(id: &str) -> bool {
    id.len() == 27
        && id.starts_with("vs_")
        && id.as_bytes()[3..]
            .iter()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub struct Session<'a> {
    pub id: &'a str,
    pub generation: u64,
    pub owner: &'a str,
    pub created_at_ms: u64,
}

impl Session<'_> {
    // Match the existing VisualTempStore wire shape and both its size limits.
    fn manifest(&self) -> io::Result<Vec<u8>> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_millis();
        if !valid_id(self.id)
            || !(1..=MAX_SAFE).contains(&self.generation)
            || self.created_at_ms > MAX_SAFE
            || u128::from(self.created_at_ms) > now
            || self.owner.is_empty()
            || self.owner.len() > MAX_BYTES
            || self.owner.encode_utf16().count() > 1024
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid visual session",
            ));
        }
        let bytes = serde_json::to_vec(&serde_json::json!({
            "v": 1, "purpose": "visual_temp", "session_id": self.id,
            "owner": self.owner, "generation": self.generation, "created_at": self.created_at_ms
        }))?;
        if bytes.len() > MAX_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "manifest exceeds 4096 bytes",
            ));
        }
        Ok(bytes)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Identity {
    pub volume_serial: u64,
    pub file_id: [u8; 16],
    pub creation_filetime: u64,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Pin {
    pub session_id: String,
    pub generation: u64,
    pub created_at_ms: u64,
    pub root: Identity,
    pub session_dir: Identity,
    pub generation_dir: Identity,
    pub manifest: Identity,
    pub manifest_bytes: u32,
    pub manifest_sha256: [u8; 32],
}

// Only the original create handles live here. Drop closes them; it never
// attempts rollback. No API accepts a pin to reconstruct this lease.
#[must_use]
pub struct Lease<'a> {
    manifest: File,
    generation_dir: File,
    session_dir: File,
    root: &'a File,
    pin: Pin,
}

impl Lease<'_> {
    /// Re-attest the retained objects before handing off evidence. The manifest
    /// handle has no sharing; read only the exact bounded bytes through it.
    pub fn pin(&mut self) -> io::Result<&Pin> {
        let p = &self.pin;
        self.manifest.rewind()?;
        let mut bytes = [0; MAX_BYTES];
        let body = &mut bytes[..p.manifest_bytes as usize];
        self.manifest.read_exact(body)?;
        if sha256(body)? != p.manifest_sha256
            || identity(&self.manifest, Some(p.manifest_bytes))? != p.manifest
            || identity(&self.generation_dir, None)? != p.generation_dir
            || identity(&self.session_dir, None)? != p.session_dir
            || identity(self.root, None)? != p.root
        {
            return Err(io::Error::other("visual creation evidence changed"));
        }
        Ok(p)
    }
}

/// Fresh session only, including its parent. No reuse of even an empty folder.
/// The caller owns authorization, a pre-create reservation, and quarantine.
pub fn create<'a>(
    root: &'a File,
    expected_root: Identity,
    request: &Session<'_>,
) -> io::Result<Lease<'a>> {
    let bytes = request.manifest()?;
    let digest = sha256(&bytes)?;
    if identity(root, None)? != expected_root {
        return Err(io::Error::other("visual root binding mismatch"));
    }
    let session_dir = create_child(root, Child::Session(request.id))?;
    let session_key = identity(&session_dir, None)?;
    let generation_dir = create_child(&session_dir, Child::Generation(request.generation))?;
    let generation_key = identity(&generation_dir, None)?;
    let mut manifest = create_child(&generation_dir, Child::Manifest)?;
    let manifest_key = identity(&manifest, Some(0))?;
    let chain = [expected_root, session_key, generation_key, manifest_key];
    for (i, key) in chain.iter().enumerate() {
        if key.volume_serial != expected_root.volume_serial
            || chain[..i].iter().any(|other| other.file_id == key.file_id)
        {
            return Err(io::Error::other("inconsistent visual creation identity"));
        }
    }
    manifest.write_all(&bytes)?;
    manifest.sync_all()?;
    let mut lease = Lease {
        root,
        session_dir,
        generation_dir,
        manifest,
        pin: Pin {
            session_id: request.id.to_owned(),
            generation: request.generation,
            created_at_ms: request.created_at_ms,
            root: expected_root,
            session_dir: session_key,
            generation_dir: generation_key,
            manifest: manifest_key,
            manifest_bytes: bytes.len() as u32,
            manifest_sha256: digest,
        },
    };
    lease.pin()?;
    Ok(lease)
}

#[cfg(test)]
mod tests;
