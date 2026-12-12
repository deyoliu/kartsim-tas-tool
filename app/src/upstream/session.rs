//! The login to the site. The token a login gives is kept sealed in `upstream-token.bin` beside the account (same DPAPI seal) and used
//! until the site says its session is over (401 LOGIN_REQUIRED or SESSION_REPLACED); then exactly one login and one more try.
//!
//! Why so careful: the site ends every other session of an account at each login (single sign-on), so every login of this tool signs
//! the owner out of kartweb.app in his browser, and his next browser login ends this tool's token. Rules that follow from it:
//!   - log in only when there is no token, or the token was refused (never to "check" it);
//!   - one login per upload; a second refusal after it is `LoginLost`, not another login;
//!   - two uploads at once share one login: the one that sees a token already newer than the refused one uses it;
//!   - a refused login (wrong password, rate limit, ban) is not tried again with the same account and password for a minute, so a
//!     page that retries cannot lock the account (the site allows 10 failed logins in 15 minutes);
//!   - clearing the account, or changing its name or password, deletes the token (`forget`).
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::account;
use super::errors::{self, UpErr};
use super::http::{self, Body, Call, Reply};
use super::seal::{seal, unseal, write_atomic};

const FILE: &str = "upstream-token.bin";
const COOLDOWN: Duration = Duration::from_secs(60);
static LOGIN: Mutex<()> = Mutex::new(());
/// When the site last refused a login, for which account and password (a hash, in memory only), and why.
static REFUSED: Mutex<Option<(Instant, u64, UpErr)>> = Mutex::new(None);

/// Deletes the kept token and forgets a refused login: the account in Settings changed or was cleared.
pub fn forget(dir: &Path) {
    let _ = fs::remove_file(dir.join(FILE));
    *REFUSED.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// The kept token of `account`; nothing when the file is missing, unreadable or was made for another account.
fn kept(dir: &Path, account: &str) -> Option<String> {
    let plain = unseal(&fs::read(dir.join(FILE)).ok()?)?;
    let v: Value = serde_json::from_slice(&plain).ok()?;
    (v["account"].as_str()? == account).then(|| v["token"].as_str().map(str::to_owned)).flatten().filter(|t| plausible(t))
}

fn keep(dir: &Path, account: &str, token: &str) {
    if let Some(sealed) = seal(json!({ "account": account, "token": token }).to_string().as_bytes()) {
        let _ = write_atomic(&dir.join(FILE), &sealed);
    }
}

/// The site's tokens are 43 characters of A-Za-z0-9_-; anything else is not one.
fn plausible(token: &str) -> bool {
    (16..=256).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn fingerprint(account: &str, password: &str) -> u64 {
    let mut h = DefaultHasher::new();
    (account, password).hash(&mut h);
    h.finish()
}

/// The saved account's session for one upload.
pub struct Auth {
    dir: PathBuf,
    account: String,
    password: String,
    relogged: bool,
}

impl Auth {
    /// Needs an account and a password saved in Settings; nothing is sent here.
    pub fn new(dir: &Path) -> Result<Auth, UpErr> {
        let (account, password) = account::credentials_in(dir).ok_or(UpErr::NoAccount)?;
        Ok(Auth { dir: dir.to_owned(), account, password, relogged: false })
    }

    /// Sends the call with the token (logging in first when there is none). A refused token (the session is over) is answered with one
    /// login and one more send; the answer, whatever its status, comes back for the caller to read.
    pub fn send(&mut self, mut call: Call) -> Result<Reply, UpErr> {
        let mut token = self.token(None)?;
        loop {
            call.bearer = Some(token.clone());
            let reply = http::send(&call).ok_or(UpErr::Offline)?;
            if !errors::is_session_over(reply.status, &reply.body) { return Ok(reply); }
            if self.relogged { return Err(UpErr::LoginLost); }
            self.relogged = true;
            token = self.token(Some(&token))?;
        }
    }

    /// A kept token other than the refused one, else a new login.
    fn token(&self, refused: Option<&str>) -> Result<String, UpErr> {
        let _one_login = LOGIN.lock().unwrap_or_else(|e| e.into_inner());
        match kept(&self.dir, &self.account) {
            Some(t) if Some(t.as_str()) != refused => Ok(t),
            dead => {
                // a refused token is no use to anyone: gone, so a later upload does not send it first
                if dead.is_some() { let _ = fs::remove_file(self.dir.join(FILE)); }
                self.login()
            }
        }
    }

    fn login(&self) -> Result<String, UpErr> {
        let who = fingerprint(&self.account, &self.password);
        if let Some((at, f, why)) = &*REFUSED.lock().unwrap_or_else(|e| e.into_inner()) {
            if *f == who && at.elapsed() < COOLDOWN { return Err(why.clone()); }
        }
        let call = Call {
            url: format!("{}/multiplayer/auth/login", http::base_url()),
            bearer: None,
            body: Body::Json(json!({ "username": self.account, "password": self.password }).to_string()),
            max_secs: 30,
        };
        let reply = http::send(&call).ok_or(UpErr::Offline)?;
        if reply.status == 200 {
            let token = reply.body["token"].as_str().filter(|t| plausible(t)).ok_or(UpErr::Other)?.to_owned();
            keep(&self.dir, &self.account, &token);
            return Ok(token);
        }
        let why = errors::from_reply(reply.status, &reply.body);
        if matches!(why, UpErr::BadLogin | UpErr::RateLimited | UpErr::Banned) {
            *REFUSED.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), who, why.clone()));
        }
        Err(why)
    }
}

#[cfg(test)]
mod tests {
    use super::super::seal::scratch;
    use super::*;

    const TOKEN: &str = "abcdefghijklmnopqrstuvwxyz0123456789_-ABCDE";

    #[test]
    fn a_kept_token_comes_back_only_for_its_own_account() {
        let dir = scratch("token-own");
        assert!(kept(&dir, "test-user").is_none());
        keep(&dir, "test-user", TOKEN);
        assert_eq!(kept(&dir, "test-user").as_deref(), Some(TOKEN));
        assert!(kept(&dir, "other-name").is_none());
        let raw = fs::read(dir.join(FILE)).unwrap();
        assert!(!raw.windows(TOKEN.len()).any(|w| w == TOKEN.as_bytes()), "the token is in the file in clear");
        fs::write(dir.join(FILE), b"not a sealed blob").unwrap();
        assert!(kept(&dir, "test-user").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_token_must_look_like_the_sites() {
        assert!(plausible(TOKEN));
        assert!(!plausible("") && !plausible("short") && !plausible(&"a b".repeat(10)) && !plausible(&"x".repeat(300)));
    }

    #[test]
    fn clearing_or_changing_the_account_deletes_the_token_and_keeping_it_does_not() {
        let dir = scratch("token-forget");
        let has = || kept(&dir, "test-user").is_some();
        account::update(&dir, "test-user", "test-pass-123").unwrap();
        keep(&dir, "test-user", TOKEN);
        assert!(has());
        account::update(&dir, "test-user", "").unwrap();
        assert!(has(), "saving the same account again with no new password keeps the login");
        account::update(&dir, "test-user", "new-pass-456").unwrap();
        assert!(!has(), "a new password deletes it");
        keep(&dir, "test-user", TOKEN);
        account::update(&dir, "renamed", "").unwrap();
        assert!(!dir.join(FILE).exists(), "a new name deletes it");
        keep(&dir, "renamed", TOKEN);
        account::update(&dir, "", "").unwrap();
        assert!(!dir.join(FILE).exists(), "clearing deletes it");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_saved_account_or_password_is_no_account() {
        let dir = scratch("token-noaccount");
        assert_eq!(Auth::new(&dir).err(), Some(UpErr::NoAccount));
        account::update(&dir, "test-user", "").unwrap();
        assert_eq!(Auth::new(&dir).err(), Some(UpErr::NoAccount));
        account::update(&dir, "test-user", "test-pass-123").unwrap();
        assert!(Auth::new(&dir).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }
}
