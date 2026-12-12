//! The one place that talks to the site: `System32\curl.exe`, run hidden, with every setting on stdin (`curl -q --config -`).
//! Another process of the user can read a command line, so the argv is always the same three words; the password (the login's JSON
//! body), the token (the Authorization header) and the form fields go into the config text that is written to curl's stdin. A file
//! to upload is named in that text by its path (it holds no secret). Nothing is logged, and a failure carries no text from curl.
//! Swapping curl for another client means replacing `send`; `config_text` and `parse_output` stay.
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde_json::Value;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DEFAULT_BASE: &str = "https://kartweb.app";
/// curl's argv: `-q` first (no .curlrc), then the config from stdin. Never anything else.
const CURL_ARGS: [&str; 3] = ["-q", "--config", "-"];
/// Printed after the body by `write-out`, so the status code is the last line of curl's stdout.
const MARK: &str = "\n__HTTP__";
const AGENT: &str = concat!("kartsim-tas-tool/", env!("CARGO_PKG_VERSION"));

pub enum Field {
    Text { name: &'static str, value: String },
    File { name: &'static str, path: PathBuf, filename: String, mime: &'static str },
}

pub enum Body {
    Json(String),
    Form(Vec<Field>),
}

pub struct Call {
    pub url: String,
    pub bearer: Option<String>,
    pub body: Body,
    pub max_secs: u32,
}

/// An answer of the site: its HTTP status and its JSON body (Null when it was not JSON).
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

/// The site's address. Only a run with KARTSIM_TAS_TEST set may point KARTSIM_UPSTREAM_URL at a stand-in; otherwise it is ignored.
pub fn base_url() -> String {
    base_url_from(std::env::var_os("KARTSIM_TAS_TEST").is_some(), std::env::var("KARTSIM_UPSTREAM_URL").ok().as_deref())
}

fn base_url_from(test_mode: bool, over: Option<&str>) -> String {
    match over.map(str::trim).filter(|u| test_mode && !u.is_empty()) {
        Some(url) => url.trim_end_matches('/').to_owned(),
        None => DEFAULT_BASE.to_owned(),
    }
}

/// A value as curl's config file reads it: in double quotes, with \ " and the control characters escaped.
fn quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn put(config: &mut String, key: &str, value: &str) {
    config.push_str(key);
    config.push_str(" = ");
    config.push_str(&quote(value));
    config.push('\n');
}

/// A name curl may put in `filename="..."`: no quote, backslash, semicolon or control character.
fn safe_filename(name: &str) -> String {
    name.chars().map(|c| if c.is_control() || matches!(c, '"' | '\\' | ';') { '_' } else { c }).collect()
}

/// Everything curl is told, as the text for its stdin. This text holds the secrets, so it only ever goes to curl's stdin.
pub fn config_text(call: &Call) -> String {
    let mut c = String::from("silent\nshow-error\n");
    put(&mut c, "max-time", &call.max_secs.to_string());
    put(&mut c, "connect-timeout", "20");
    put(&mut c, "noproxy", "127.0.0.1,localhost");
    put(&mut c, "user-agent", AGENT);
    put(&mut c, "write-out", &format!("{MARK}%{{http_code}}"));
    put(&mut c, "url", &call.url);
    put(&mut c, "header", "Accept: application/json");
    if let Some(token) = &call.bearer { put(&mut c, "header", &format!("Authorization: Bearer {token}")); }
    match &call.body {
        Body::Json(json) => {
            put(&mut c, "header", "Content-Type: application/json");
            put(&mut c, "data-binary", json);
        }
        Body::Form(fields) => {
            for field in fields {
                match field {
                    Field::Text { name, value } => put(&mut c, "form-string", &format!("{name}={value}")),
                    Field::File { name, path, filename, mime } => {
                        let path = path.to_string_lossy().replace('\\', "/");
                        put(&mut c, "form", &format!("{name}=@\"{path}\";type={mime};filename=\"{}\"", safe_filename(filename)));
                    }
                }
            }
        }
    }
    c
}

/// curl's stdout (the body, then `\n__HTTP__<code>`) as an answer; None when curl got no answer (code 000).
fn parse_output(stdout: &[u8]) -> Option<Reply> {
    let text = String::from_utf8_lossy(stdout);
    let at = text.rfind(MARK)?;
    let status: u16 = text[at + MARK.len()..].trim().parse().ok().filter(|s| *s != 0)?;
    Some(Reply { status, body: serde_json::from_str(&text[..at]).unwrap_or(Value::Null) })
}

/// Sends the call; None when no answer came (no network, a timeout, curl missing).
pub fn send(call: &Call) -> Option<Reply> {
    let config = config_text(call);
    let mut child = Command::new(crate::install::system32("curl.exe")).args(CURL_ARGS).creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut stdin = child.stdin.take()?;
    if stdin.write_all(config.as_bytes()).is_err() {
        let _ = child.kill();
        return None;
    }
    drop(stdin);
    parse_output(&child.wait_with_output().ok()?.stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASSWORD: &str = "pw-dummy-123";
    const TOKEN: &str = "tok-dummy-abcdefghijklmnopqrstuvwxyz0123456";

    fn call(bearer: Option<&str>, body: Body) -> Call {
        Call { url: "https://example.test/x".into(), bearer: bearer.map(str::to_owned), body, max_secs: 30 }
    }

    #[test]
    fn the_secrets_are_in_the_config_text_and_never_in_the_argv() {
        let login = call(None, Body::Json(serde_json::json!({ "username": "u", "password": PASSWORD }).to_string()));
        let authed = call(Some(TOKEN), Body::Json("{}".into()));
        let text = config_text(&login);
        assert!(text.contains(PASSWORD) && !text.contains(TOKEN));
        assert!(config_text(&authed).contains(&format!("Authorization: Bearer {TOKEN}")));
        let argv = CURL_ARGS.join(" ");
        assert_eq!(argv, "-q --config -");
        assert!(!argv.contains(PASSWORD) && !argv.contains(TOKEN) && !argv.contains("example.test"));
    }

    #[test]
    fn json_body_is_escaped_for_curls_config_reader() {
        let body = serde_json::json!({ "username": "a\"b", "password": "p\\q\nr" }).to_string();
        let text = config_text(&call(None, Body::Json(body.clone())));
        let line = text.lines().find(|l| l.starts_with("data-binary = ")).unwrap();
        // curl reads \\ \" \n back to one character each: the unescaped line is the body again
        let inner = &line["data-binary = ".len()..];
        let (mut unescaped, mut chars) = (String::new(), inner[1..inner.len() - 1].chars());
        while let Some(c) = chars.next() {
            unescaped.push(if c == '\\' { match chars.next() { Some('n') => '\n', Some('r') => '\r', Some('t') => '\t', Some(other) => other, None => c } } else { c });
        }
        assert_eq!(unescaped, body);
        assert!(!text.contains("p\\q\nr"), "a raw newline would end the config line");
        assert!(text.contains("Content-Type: application/json"));
    }

    #[test]
    fn a_form_names_files_by_path_and_cleans_the_file_name() {
        let form = Body::Form(vec![
            Field::Text { name: "requestId", value: "11111111-2222-3333-4444-555555555555".into() },
            Field::Text { name: "selection", value: "{\"trackId\":\"forest_I04\"}".into() },
            Field::File { name: "file", path: PathBuf::from(r"C:\store\upstream-runs\x\input.json"), filename: "a\"b;c\\d.json".into(), mime: "application/json" },
        ]);
        let text = config_text(&call(Some(TOKEN), form));
        assert!(text.contains("form-string = \"requestId=11111111-2222-3333-4444-555555555555\""));
        assert!(text.contains("form-string = \"selection={\\\"trackId\\\":\\\"forest_I04\\\"}\""));
        assert!(text.contains(r#"form = "file=@\"C:/store/upstream-runs/x/input.json\";type=application/json;filename=\"a_b_c_d.json\"""#), "{text}");
        assert!(text.contains("max-time = \"30\"") && text.contains("connect-timeout"));
    }

    #[test]
    fn curls_output_is_the_body_then_the_status() {
        let ok = parse_output(b"{\"a\":1}\n__HTTP__200").unwrap();
        assert_eq!((ok.status, ok.body["a"].as_i64()), (200, Some(1)));
        let err = parse_output("{\"error\":\"X\"}\n__HTTP__409\n".as_bytes()).unwrap();
        assert_eq!((err.status, err.body["error"].as_str()), (409, Some("X")));
        let html = parse_output(b"<html>bad gateway</html>\n__HTTP__502").unwrap();
        assert_eq!((html.status, html.body.is_null()), (502, true));
        assert!(parse_output(b"\n__HTTP__000").is_none(), "no answer at all");
        assert!(parse_output(b"").is_none());
    }

    #[test]
    fn only_a_test_run_may_change_the_address() {
        assert_eq!(base_url_from(false, Some("http://127.0.0.1:8880")), "https://kartweb.app");
        assert_eq!(base_url_from(false, None), "https://kartweb.app");
        assert_eq!(base_url_from(true, None), "https://kartweb.app");
        assert_eq!(base_url_from(true, Some("")), "https://kartweb.app");
        assert_eq!(base_url_from(true, Some(" http://127.0.0.1:8880/ ")), "http://127.0.0.1:8880");
    }
}
