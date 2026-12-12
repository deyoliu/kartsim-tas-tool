//! What the upstream files in the store folder share: where the folder is, sealing bytes with Windows DPAPI for the current user
//! (CryptProtectData, no UI), and writing a file so a crash never leaves half of it.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData};

/// Mixed into every seal: another program that unseals with the user's key alone gets nothing.
const ENTROPY: &[u8] = b"kartsim-tas upstream account";

/// The folder of upstream-account.bin, upstream-token.bin and upstream-runs/: `app_dir()`, or KARTSIM_TAS_TEST=<dir> in that dir,
/// so a check never reads or overwrites the owner's own.
pub fn store_dir() -> PathBuf {
    std::env::var_os("KARTSIM_TAS_TEST").map(PathBuf::from).unwrap_or_else(crate::app_dir)
}

pub fn blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_ptr().cast_mut() }
}

/// The bytes of a blob DPAPI allocated, copied out, and the blob freed.
pub fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
    let bytes = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
    unsafe { LocalFree(out.pbData.cast()) };
    bytes
}

pub fn seal(plain: &[u8]) -> Option<Vec<u8>> {
    let (input, entropy) = (blob(plain), blob(ENTROPY));
    let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let done = unsafe { CryptProtectData(&input, std::ptr::null(), &entropy, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
    (done != 0).then(|| take(out))
}

pub fn unseal(sealed: &[u8]) -> Option<Vec<u8>> {
    if sealed.is_empty() { return None; }
    let (input, entropy) = (blob(sealed), blob(ENTROPY));
    let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let done = unsafe { CryptUnprotectData(&input, std::ptr::null_mut(), &entropy, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
    (done != 0).then(|| take(out))
}

/// A new empty folder under the temp dir for a unit test.
#[cfg(test)]
pub fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("kartsim-tas-upstream-test-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

static PARTS: AtomicU64 = AtomicU64::new(0);

/// Writes `bytes` beside `path` and renames them over it (the folder is made when missing).
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let part = path.with_file_name(format!("{name}.{}-{}.part", std::process::id(), PARTS.fetch_add(1, Ordering::Relaxed)));
    if let Some(dir) = path.parent() { fs::create_dir_all(dir)?; }
    fs::write(&part, bytes).and_then(|()| fs::rename(&part, path)).inspect_err(|_| { let _ = fs::remove_file(&part); })
}
