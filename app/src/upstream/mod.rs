//! The exe's half of the upload to upstream KartSim's AI board (issue #11): the account kept for it, the login, the two requests that
//! put a run on the board, and the pending runs on disk. The game page races the AI input file and hands this part the result.
//!   account.rs  GET/POST /api/upstream/account    the account and password, sealed with DPAPI (the password never leaves the exe)
//!   session.rs  the login and the kept token       `upstream-token.bin`, one login per refused token, no retry loop
//!   http.rs     the only code that touches the net  curl.exe hidden, secrets only on its stdin, never in its argv
//!   errors.rs   typed errors and their sentences    every code of the site's source -> one short sentence for the page
//!   runs.rs     /api/upstream/runs...               the pending-run folders and the upload that resumes from their files
//!   prepare.rs  POST /api/upstream/prepare          the editor's keys made into the board's file and a pending run (the page's first step)
//! The site is https://kartweb.app; only a run with KARTSIM_TAS_TEST set may point KARTSIM_UPSTREAM_URL somewhere else (tools/upstream-standin.mjs).
mod account;
mod errors;
mod http;
mod prepare;
mod runs;
mod seal;
mod session;

pub use prepare::export_for_board;

/// Answers every /api/upstream/... request (main.rs sends them all here).
pub fn serve(req: tiny_http::Request, page_port: u16, races: &crate::race::Races) {
    let path = req.url().split('?').next().unwrap_or("").trim_end_matches('/').to_owned();
    let get = req.method() == &tiny_http::Method::Get;
    let post = req.method() == &tiny_http::Method::Post;
    let parts: Vec<&str> = path.split('/').skip(3).collect(); // "", "api", "upstream", then these
    match (get, post, parts.as_slice()) {
        (true, _, ["account"]) | (_, true, ["account"]) => account::serve(req, page_port),
        (_, true, ["prepare"]) => prepare::serve(req, page_port, races),
        (_, true, ["runs"]) => runs::create(req, page_port),
        (true, _, ["runs"]) => runs::list(req),
        (true, _, ["runs", id, "input"]) => runs::input(req, id),
        (_, true, ["runs", id, "result"]) => runs::result(req, page_port, id),
        (_, true, ["runs", id, "upload"]) => runs::upload(req, page_port, id),
        _ => drop(req.respond(crate::json_response(404, &serde_json::json!({ "error": "no such route" })))),
    }
}
