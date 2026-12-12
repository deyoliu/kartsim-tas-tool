//! The account of the upstream KartSim site (issue #11), kept on this computer for the upload of a run to upstream's AI board.
//! This part only keeps it: no login, no request to the site.
//!
//! One file, `upstream-account.bin`, in the folder that holds folder.txt (`seal::store_dir()`; with KARTSIM_TAS_TEST=<dir> in that
//! dir, so a check never reads or overwrites the owner's own). Its bytes are the JSON `{account, password}` sealed by Windows
//! DPAPI for the current user (CryptProtectData, no UI): another Windows user, or a damaged file, reads as nothing saved.
//! The password leaves this part only through `credentials()`, for the login; the page's API never carries it.
//!   GET  /api/upstream/account  -> { available: true, account, hasPassword }
//!   POST /api/upstream/account { account, password } -> the same. Both empty deletes the file; an empty password with an account
//!        keeps the password already saved (the page shows an empty box for it); an account with no saved password saves the account only.
//!        Clearing the account, or changing its name or password, also deletes the kept login (`session::forget`).
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;

use serde_json::{json, Value};

use super::seal::{seal, store_dir, unseal, write_atomic};
use super::session;

const FILE: &str = "upstream-account.bin";
const MAX_FIELD: usize = 512;
static WRITING: Mutex<()> = Mutex::new(());

pub(super) struct Saved {
    account: String,
    password: String,
}

/// What the file in `dir` holds; nothing when it is missing, cannot be unsealed or is not what we wrote.
fn load(dir: &Path) -> Option<Saved> {
    let plain = unseal(&fs::read(dir.join(FILE)).ok()?)?;
    let v: Value = serde_json::from_slice(&plain).ok()?;
    Some(Saved { account: v["account"].as_str()?.to_owned(), password: v["password"].as_str()?.to_owned() })
}

/// Applies a save of the page to the file in `dir` and answers what is saved afterwards. The sentences are for the page's toast.
pub(super) fn update(dir: &Path, account: &str, password: &str) -> Result<Option<Saved>, &'static str> {
    let _one_writer = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(FILE);
    if account.is_empty() && password.is_empty() {
        let removed = match fs::remove_file(&path) {
            Ok(()) => Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err("清不掉"),
        };
        session::forget(dir);
        return removed;
    }
    if account.is_empty() { return Err("請填帳號"); }
    let before = load(dir);
    let kept_login = password.is_empty() && before.as_ref().is_some_and(|b| b.account == account);
    let password = if password.is_empty() { before.map(|s| s.password).unwrap_or_default() } else { password.to_owned() };
    let plain = json!({ "account": account, "password": password }).to_string().into_bytes();
    let sealed = seal(&plain).ok_or("沒存成")?;
    // Written beside the file and renamed over it: a crash never leaves half a file where the account was.
    write_atomic(&path, &sealed).map_err(|_| "沒存成")?;
    if !kept_login { session::forget(dir); }
    Ok(Some(Saved { account: account.to_owned(), password }))
}

fn answer(saved: Option<&Saved>) -> Value {
    json!({ "available": true, "account": saved.map_or("", |s| s.account.as_str()), "hasPassword": saved.is_some_and(|s| !s.password.is_empty()) })
}

/// The saved account and password, for the login of an upload; None when either is missing. Visible to the upstream part only.
pub(super) fn credentials_in(dir: &Path) -> Option<(String, String)> {
    load(dir).filter(|s| !s.account.is_empty() && !s.password.is_empty()).map(|s| (s.account, s.password))
}

/// Answers GET and POST /api/upstream/account.
pub(super) fn serve(mut req: tiny_http::Request, page_port: u16) {
    let respond = |req: tiny_http::Request, status: u16, body: Value| drop(req.respond(crate::json_response(status, &body)));
    if req.method() != &tiny_http::Method::Post {
        return respond(req, 200, answer(load(&store_dir()).as_ref()));
    }
    // a POST may only come from the page itself: another site's form could otherwise change the account
    if !crate::same_origin(&req, page_port) { return drop(req.respond(crate::text(403, "same origin only"))); }
    let mut bytes = Vec::new();
    if req.as_reader().take(16 * 1024).read_to_end(&mut bytes).is_err() { return respond(req, 400, json!({ "error": "讀不到請求內容" })); }
    let field = |v: &Value, key: &str| match &v[key] {
        Value::Null => Some(String::new()),
        Value::String(s) if s.chars().count() <= MAX_FIELD => Some(s.clone()),
        _ => None,
    };
    let fields = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| Some((field(&v, "account")?, field(&v, "password")?)));
    let Some((account, password)) = fields else { return respond(req, 400, json!({ "error": "帳號或密碼不能用"})) };
    match update(&store_dir(), account.trim(), &password) {
        Ok(saved) => respond(req, 200, answer(saved.as_ref())),
        Err(sentence) => respond(req, 400, json!({ "error": sentence })),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData};

    use super::super::seal::{blob, take};
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kartsim-tas-upstream-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn save_load_clear_round_trip() {
        let dir = scratch("round");
        assert!(load(&dir).is_none() && credentials_in(&dir).is_none());
        let saved = update(&dir, "test-user", "test-pass-123").unwrap().unwrap();
        assert_eq!((saved.account.as_str(), saved.password.as_str()), ("test-user", "test-pass-123"));
        assert_eq!(credentials_in(&dir), Some(("test-user".into(), "test-pass-123".into())));
        let raw = fs::read(dir.join(FILE)).unwrap();
        let has = |needle: &str| raw.windows(needle.len()).any(|w| w == needle.as_bytes());
        assert!(!has("test-user") && !has("test-pass-123") && !has("password"), "the file holds the account or password in clear");
        assert_eq!(answer(load(&dir).as_ref()), json!({ "available": true, "account": "test-user", "hasPassword": true }));
        // an empty password keeps the saved one and changes only the name
        update(&dir, "other-name", "").unwrap();
        assert_eq!(credentials_in(&dir), Some(("other-name".into(), "test-pass-123".into())));
        // both empty deletes the file
        assert!(update(&dir, "", "").unwrap().is_none());
        assert!(!dir.join(FILE).exists() && load(&dir).is_none());
        assert!(update(&dir, "", "").unwrap().is_none(), "clearing nothing is fine");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_only_has_no_credentials_and_a_password_needs_an_account() {
        let dir = scratch("account-only");
        update(&dir, "test-user", "").unwrap();
        assert_eq!(answer(load(&dir).as_ref()), json!({ "available": true, "account": "test-user", "hasPassword": false }));
        assert!(credentials_in(&dir).is_none());
        assert!(update(&dir, "", "test-pass-123").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unreadable_file_is_nothing_saved_and_saving_overwrites_it() {
        let dir = scratch("damaged");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(FILE), b"not a sealed blob").unwrap();
        assert!(load(&dir).is_none());
        update(&dir, "test-user", "test-pass-123").unwrap();
        assert_eq!(credentials_in(&dir), Some(("test-user".into(), "test-pass-123".into())));
        // a seal made without our entropy (the user's key alone) is not ours
        let alien = {
            let input = blob(br#"{"account":"a","password":"b"}"#);
            let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
            assert!(unsafe { CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) } != 0);
            take(out)
        };
        fs::write(dir.join(FILE), alien).unwrap();
        assert!(load(&dir).is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
