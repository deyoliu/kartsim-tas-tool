//! Why an upload did not happen, as a small set of typed errors with one short Traditional Chinese sentence each (the page shows the
//! sentence in a toast). The codes the site answers come from upstream's source (server-go `apierr` codes in ai_runs.go, accounts.go,
//! limits.go, economy.go, api.go; the client's table in ai-runs-api.ts); a code this table does not know is `Other`.
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpErr {
    /// No account or no password saved in Settings.
    NoAccount,
    /// The site refused the login (INVALID_CREDENTIALS, INVALID_ACCOUNT_FIELDS).
    BadLogin,
    /// ACCOUNT_BANNED.
    Banned,
    /// TOO_MANY_ATTEMPTS or an HTTP 429.
    RateLimited,
    /// No usable answer: curl failed or timed out, the site was down or busy (5xx, DATA_SERVICE_UNAVAILABLE, SERVER_BUSY).
    Offline,
    /// AI_RUN_DUPLICATE: the same keys in the same race are already on the board; `mine` says the record in the way is this account's.
    Duplicate { mine: bool },
    /// AI_RUN_CONFLICT: the site holds another file or result under this request.
    Conflict,
    /// INVALID_TRACK.
    TrackRefused,
    /// AI_KART_NOT_ALLOWED.
    KartRefused,
    /// INVALID_AI_INPUT, REQUEST_TOO_LARGE.
    InputRefused,
    /// INVALID_AI_RESULT.
    ResultRefused,
    /// AI_RUN_NOT_FOUND.
    SiteRunMissing,
    /// LOGIN_REQUIRED or SESSION_REPLACED even after the one new login.
    LoginLost,
    /// The result of the run is not `finished`.
    NotFinished,
    /// `finished`, but the numbers or the replay are not what the site accepts, so nothing is sent.
    Incomplete,
    /// The editor's keys do not finish a race in the tool's own physics (prepare: nothing to upload yet).
    NotRaced,
    /// The keys finish in the tool, but the board's race would not end at the same frame.
    BoardDiffers,
    /// The Rust core cannot make the board's file for this track or lap count.
    NoExport,
    /// This run is being uploaded right now.
    Busy,
    /// The page's request had no usable data.
    BadInput,
    /// No folder of this run here (never made, deleted after the upload, or older than the newest 20).
    NoRun,
    /// A file of the run could not be read or written.
    Local,
    Other,
}

impl UpErr {
    pub fn sentence(&self) -> &'static str {
        match self {
            UpErr::NoAccount => "請先在設定填上游帳號",
            UpErr::BadLogin => "帳號或密碼不對",
            UpErr::Banned => "這個帳號被網站停用了",
            UpErr::RateLimited => "太頻繁了，等一下再試",
            UpErr::Offline => "網站沒有回應",
            UpErr::Duplicate { mine: true } => "這場已經傳過",
            UpErr::Duplicate { mine: false } => "網站上已經有這份按鍵",
            UpErr::Conflict => "網站上這場已經有別的結果",
            UpErr::TrackRefused => "網站不收這張賽道",
            UpErr::KartRefused => "這台車不能上榜",
            UpErr::InputRefused => "網站不收這份按鍵",
            UpErr::ResultRefused => "網站不收這場的結果",
            UpErr::SiteRunMissing => "網站上找不到這場",
            UpErr::LoginLost => "登入沒有成功，請再試一次",
            UpErr::NotFinished => "這場沒有完賽，不能上傳",
            UpErr::Incomplete => "這場的結果不完整，不能上傳",
            UpErr::NotRaced => "這場還沒有完賽",
            UpErr::BoardDiffers => "這場在榜上跑不出同樣的成績",
            UpErr::NoExport => "這張賽道還不能上傳",
            UpErr::Busy => "這場正在上傳",
            UpErr::BadInput => "上傳的資料不完整",
            UpErr::NoRun => "找不到這場的資料",
            UpErr::Local => "這台電腦存不了上傳的資料",
            UpErr::Other => "上傳沒有成功",
        }
    }
}

/// The error code of a site answer's JSON body (`{"error": "CODE", ...}`), empty when there is none.
pub fn code_of(body: &Value) -> &str {
    body["error"].as_str().unwrap_or("")
}

/// The login of this token is over: the site answers 401 with one of these, and only then is a new login right.
pub fn is_session_over(status: u16, body: &Value) -> bool {
    status == 401 && matches!(code_of(body), "LOGIN_REQUIRED" | "SESSION_REPLACED")
}

/// The typed error of an answer that was not a success. `body` is the answer's JSON (Null when it was not JSON).
pub fn from_reply(status: u16, body: &Value) -> UpErr {
    match code_of(body) {
        "INVALID_CREDENTIALS" | "INVALID_ACCOUNT_FIELDS" => UpErr::BadLogin,
        "ACCOUNT_BANNED" => UpErr::Banned,
        "TOO_MANY_ATTEMPTS" => UpErr::RateLimited,
        "AI_RUN_DUPLICATE" => UpErr::Duplicate { mine: body["self"] == Value::Bool(true) },
        "AI_RUN_CONFLICT" => UpErr::Conflict,
        "INVALID_TRACK" => UpErr::TrackRefused,
        "AI_KART_NOT_ALLOWED" => UpErr::KartRefused,
        "INVALID_AI_INPUT" | "REQUEST_TOO_LARGE" => UpErr::InputRefused,
        "INVALID_AI_RESULT" => UpErr::ResultRefused,
        "AI_RUN_NOT_FOUND" => UpErr::SiteRunMissing,
        "LOGIN_REQUIRED" | "SESSION_REPLACED" => UpErr::LoginLost,
        "DATA_SERVICE_UNAVAILABLE" | "SERVER_BUSY" | "INTERNAL_ERROR" => UpErr::Offline,
        _ if status == 429 => UpErr::RateLimited,
        _ if status >= 500 => UpErr::Offline,
        _ => UpErr::Other,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn kind(status: u16, body: Value) -> UpErr { from_reply(status, &body) }

    #[test]
    fn every_code_of_the_sources_maps_to_one_typed_error() {
        assert_eq!(kind(401, json!({ "error": "INVALID_CREDENTIALS" })), UpErr::BadLogin);
        assert_eq!(kind(400, json!({ "error": "INVALID_ACCOUNT_FIELDS" })), UpErr::BadLogin);
        assert_eq!(kind(403, json!({ "error": "ACCOUNT_BANNED", "until": 5, "reason": "x" })), UpErr::Banned);
        assert_eq!(kind(429, json!({ "error": "TOO_MANY_ATTEMPTS" })), UpErr::RateLimited);
        assert_eq!(kind(409, json!({ "error": "AI_RUN_DUPLICATE", "self": true })), UpErr::Duplicate { mine: true });
        assert_eq!(kind(409, json!({ "error": "AI_RUN_DUPLICATE", "self": false })), UpErr::Duplicate { mine: false });
        assert_eq!(kind(409, json!({ "error": "AI_RUN_DUPLICATE" })), UpErr::Duplicate { mine: false });
        assert_eq!(kind(409, json!({ "error": "AI_RUN_CONFLICT" })), UpErr::Conflict);
        assert_eq!(kind(400, json!({ "error": "INVALID_TRACK" })), UpErr::TrackRefused);
        assert_eq!(kind(400, json!({ "error": "AI_KART_NOT_ALLOWED" })), UpErr::KartRefused);
        assert_eq!(kind(400, json!({ "error": "INVALID_AI_INPUT" })), UpErr::InputRefused);
        assert_eq!(kind(413, json!({ "error": "REQUEST_TOO_LARGE" })), UpErr::InputRefused);
        assert_eq!(kind(400, json!({ "error": "INVALID_AI_RESULT" })), UpErr::ResultRefused);
        assert_eq!(kind(404, json!({ "error": "AI_RUN_NOT_FOUND" })), UpErr::SiteRunMissing);
        assert_eq!(kind(401, json!({ "error": "LOGIN_REQUIRED" })), UpErr::LoginLost);
        assert_eq!(kind(401, json!({ "error": "SESSION_REPLACED" })), UpErr::LoginLost);
        for code in ["DATA_SERVICE_UNAVAILABLE", "SERVER_BUSY", "INTERNAL_ERROR"] { assert_eq!(kind(503, json!({ "error": code })), UpErr::Offline); }
    }

    #[test]
    fn unknown_codes_and_bodies_that_are_not_json_fall_back_by_status() {
        assert_eq!(kind(400, json!({ "error": "INVALID_REQUEST_ID" })), UpErr::Other);
        assert_eq!(kind(400, json!({ "error": "SOMETHING_NEW" })), UpErr::Other);
        assert_eq!(kind(418, Value::Null), UpErr::Other);
        assert_eq!(kind(429, Value::Null), UpErr::RateLimited);
        assert_eq!(kind(502, Value::Null), UpErr::Offline);
        assert_eq!(kind(200, json!({ "error": 5 })), UpErr::Other);
    }

    #[test]
    fn only_a_refused_login_session_asks_for_a_new_login() {
        assert!(is_session_over(401, &json!({ "error": "LOGIN_REQUIRED" })));
        assert!(is_session_over(401, &json!({ "error": "SESSION_REPLACED" })));
        assert!(!is_session_over(401, &json!({ "error": "INVALID_CREDENTIALS" })));
        assert!(!is_session_over(403, &json!({ "error": "LOGIN_REQUIRED" })));
        assert!(!is_session_over(429, &json!({ "error": "TOO_MANY_ATTEMPTS" })));
    }

    #[test]
    fn sentences_are_short_plain_and_free_of_parentheses() {
        let all = [UpErr::NoAccount, UpErr::BadLogin, UpErr::Banned, UpErr::RateLimited, UpErr::Offline, UpErr::Duplicate { mine: true },
            UpErr::Duplicate { mine: false }, UpErr::Conflict, UpErr::TrackRefused, UpErr::KartRefused, UpErr::InputRefused, UpErr::ResultRefused,
            UpErr::SiteRunMissing, UpErr::LoginLost, UpErr::NotFinished, UpErr::Incomplete, UpErr::NotRaced, UpErr::BoardDiffers, UpErr::NoExport, UpErr::Busy, UpErr::BadInput, UpErr::NoRun, UpErr::Local, UpErr::Other];
        for e in all {
            let s = e.sentence();
            assert!(!s.is_empty() && s.chars().count() <= 16, "{e:?}: {s}");
            assert!(!s.contains(['(', ')', '（', '）']) && !s.is_ascii(), "{e:?}: {s}");
        }
        assert_eq!(UpErr::Other.sentence(), "上傳沒有成功");
        assert_eq!(UpErr::Duplicate { mine: true }.sentence(), "這場已經傳過");
    }
}
