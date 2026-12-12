use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
const STALE_AFTER: f64 = 15.0;
const PLAN_TTL: Duration = Duration::from_secs(20);
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetDiskFreeSpaceExW(directory: *const u16, available: *mut u64, total: *mut u64, free: *mut u64) -> i32;
}

/// For the install check only (tools/tas-install-check.mjs): pretends this many bytes are free, so the "not enough room" screen can be shown. Honoured only in the test mode (KARTSIM_TAS_TEST).
fn fake_free_bytes() -> Option<u64> {
    std::env::var_os("KARTSIM_TAS_TEST")?;
    std::env::var("KARTSIM_TEST_FAKE_FREE_BYTES").ok()?.parse().ok()
}

fn free_bytes(path: &Path) -> Option<u64> {
    if let Some(fake) = fake_free_bytes() { return Some(fake); }
    let mut p = path;
    while !p.exists() {
        p = p.parent()?;
    }
    let wide: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut available = 0u64;
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, std::ptr::null_mut(), std::ptr::null_mut()) };
    (ok != 0).then_some(available)
}

fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn stamp() -> String {
    let secs = now() as i64;
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9)
}

pub(crate) fn system32(exe: &str) -> PathBuf {
    std::env::var_os("SystemRoot").map(|r| PathBuf::from(r).join("System32").join(exe)).filter(|p| p.is_file()).unwrap_or_else(|| PathBuf::from(exe))
}

pub struct Install {
    training: PathBuf,
    runtime: PathBuf,
    dir: PathBuf,
    pins: Value,
    busy: AtomicBool,
    resumed: AtomicBool,
    plan: Mutex<Option<(Instant, Value)>>,
}

impl Install {
    pub fn new(project: &Path) -> Option<Arc<Install>> {
        let training = project.join("training");
        if training.join("trainer.json").is_file() || training.join(".venv/Scripts/python.exe").is_file() {
            return None;
        }
        let pins: Value = serde_json::from_str(&fs::read_to_string(training.join("install/pins.json")).ok()?).ok()?;
        let runtime = training.join("runtime");
        Some(Arc::new(Install { dir: runtime.join("install"), training, runtime, pins, busy: AtomicBool::new(false), resumed: AtomicBool::new(false), plan: Mutex::new(None) }))
    }

    pub fn python(&self) -> PathBuf { self.runtime.join("python/python.exe") }

    fn revision(&self) -> &str { self.pins["revision"].as_str().unwrap_or("") }

    pub fn complete(&self) -> bool {
        fs::read_to_string(self.dir.join("complete.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .is_some_and(|v| v["revision"].as_str() == Some(self.revision()))
    }

    fn log(&self, text: &str) {
        let _ = fs::create_dir_all(&self.dir);
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(self.dir.join("install.log")) {
            let _ = writeln!(f, "{} [exe] {text}", stamp());
        }
    }

    fn read_progress(&self) -> Option<Value> {
        serde_json::from_str(&fs::read_to_string(self.dir.join("progress.json")).ok()?).ok()
    }

    fn running(progress: &Option<Value>) -> bool {
        progress.as_ref().is_some_and(|p| p["phase"] == "running" && now() - p["updated"].as_f64().unwrap_or(0.0) < STALE_AFTER)
    }

    fn put(&self, phase: &str, step: Option<&str>, note: &str, done: u64, total: u64, error: Option<&str>) {
        let t = now();
        let value = json!({ "revision": self.revision(), "pid": std::process::id(), "phase": phase, "step": step, "note": note,
            "stepDone": done, "stepTotal": total, "error": error, "startedAt": t, "updated": t, "log": self.dir.join("install.log").to_string_lossy() });
        let _ = fs::create_dir_all(&self.dir);
        let tmp = self.dir.join("progress.json.tmp");
        if fs::write(&tmp, value.to_string()).is_ok() {
            let _ = fs::rename(&tmp, self.dir.join("progress.json"));
        }
    }

    fn pins_plan(&self) -> Value {
        let steps: Vec<Value> = self.pins["steps"].as_array().cloned().unwrap_or_default().into_iter()
            .map(|s| json!({ "id": s["id"], "label": s["label"], "download": s["download"], "disk": s["disk"], "done": false, "remaining": s["download"] })).collect();
        let download: u64 = steps.iter().filter_map(|s| s["download"].as_u64()).sum();
        let disk: u64 = steps.iter().filter_map(|s| s["disk"].as_u64()).sum::<u64>() + self.pins["marginBytes"].as_u64().unwrap_or(0);
        let free = free_bytes(&self.runtime).unwrap_or(0);
        json!({ "revision": self.revision(), "steps": steps, "downloadBytes": download, "diskBytes": disk, "diskFree": free,
            "enough": free >= disk, "missingBytes": disk.saturating_sub(free), "complete": false })
    }

    fn plan(&self, running: bool, fresh: bool) -> Value {
        let mut cache = self.plan.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, plan)) = cache.as_ref() {
            if (running || !fresh) && (running || at.elapsed() < PLAN_TTL) { return plan.clone(); }
        }
        let asked = if running || !self.python().is_file() { None } else {
            Command::new(self.python()).args(["-X", "utf8"]).arg(self.training.join("install/install.py")).args(["plan", "--runtime"]).arg(&self.runtime)
                .current_dir(&self.training).creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()
                .filter(|o| o.status.success()).and_then(|o| serde_json::from_slice::<Value>(&o.stdout).ok())
        };
        let plan = asked.unwrap_or_else(|| self.pins_plan());
        *cache = Some((Instant::now(), plan.clone()));
        plan
    }

    pub fn state(&self) -> Value {
        let progress = self.read_progress();
        let running = Self::running(&progress);
        let plan = self.plan(running, false);
        let current = progress.as_ref().filter(|_| running).and_then(|p| p["step"].as_str().map(str::to_owned));
        let failed = progress.as_ref().filter(|p| !running && p["phase"] == "failed");
        let failed_step = failed.and_then(|p| p["step"].as_str().map(str::to_owned));
        let list = plan["steps"].as_array().cloned().unwrap_or_default();
        let at = current.as_ref().and_then(|c| list.iter().position(|s| s["id"].as_str() == Some(c)));
        let (mut done_bytes, mut total_bytes) = (0u64, 0u64);
        let steps: Vec<Value> = list.iter().enumerate().map(|(i, s)| {
            let id = s["id"].as_str().unwrap_or("");
            let download = s["download"].as_u64().unwrap_or(0);
            let finished = s["done"].as_bool().unwrap_or(false) || at.is_some_and(|a| i < a);
            let state = if finished { "done" } else if at == Some(i) { "running" } else if failed_step.as_deref() == Some(id) { "failed" } else { "todo" };
            total_bytes += download;
            if finished { done_bytes += download; }
            json!({ "id": id, "label": s["label"], "download": download, "state": state })
        }).collect();
        let step_total = progress.as_ref().and_then(|p| p["stepTotal"].as_u64()).unwrap_or(0);
        let step_done = progress.as_ref().and_then(|p| p["stepDone"].as_u64()).unwrap_or(0).min(step_total);
        if running { done_bytes += step_done; }
        let label = at.and_then(|a| list[a]["label"].as_str()).unwrap_or("");
        let phase = if running { "running" } else if failed.is_some() { "failed" } else { "idle" };
        json!({
            "phase": phase,
            "steps": steps,
            "current": current.map(|c| json!({ "id": c, "label": label, "note": progress.as_ref().map(|p| p["note"].clone()).unwrap_or(Value::Null),
                "done": step_done, "total": step_total })),
            "doneBytes": done_bytes, "totalBytes": total_bytes,
            "downloadBytes": plan["downloadBytes"], "diskBytes": plan["diskBytes"], "diskFree": free_bytes(&self.runtime).unwrap_or(0),
            "enough": plan["enough"], "missingBytes": plan["missingBytes"],
            "error": failed.and_then(|p| p["error"].as_str().map(str::to_owned)),
            "log": self.dir.join("install.log").to_string_lossy(),
            "confirmed": self.dir.join("confirmed").is_file(),
        })
    }

    pub fn start(this: &Arc<Install>) -> Result<(), String> {
        if this.complete() || Self::running(&this.read_progress()) { return Ok(()); }
        let plan = this.plan(false, true);
        if plan["enough"] == false {
            let (need, free, missing) = (plan["diskBytes"].as_u64().unwrap_or(0), plan["diskFree"].as_u64().unwrap_or(0), plan["missingBytes"].as_u64().unwrap_or(0));
            return Err(format!("硬碟空間不夠：需要約 {}，現在剩 {}，還差約 {}。", gb(need), gb(free), gb(missing)));
        }
        if this.busy.swap(true, Ordering::SeqCst) { return Ok(()); }
        let _ = fs::create_dir_all(&this.dir);
        let _ = fs::write(this.dir.join("confirmed"), b"1");
        this.log(&format!("開始（版本 {}，還要下載 {}，需要磁碟 {}，剩 {}）", this.revision(),
            gb(plan["downloadBytes"].as_u64().unwrap_or(0)), gb(plan["diskBytes"].as_u64().unwrap_or(0)), gb(plan["diskFree"].as_u64().unwrap_or(0))));
        this.put("running", Some("python"), "準備中", 0, 0, None);
        let me = this.clone();
        thread::spawn(move || {
            if let Err(e) = me.run_first_steps() {
                me.log(&format!("!! 失敗：{e}"));
                me.put("failed", Some("python"), "", 0, 0, Some(&e));
            }
            me.busy.store(false, Ordering::SeqCst);
        });
        Ok(())
    }

    pub fn auto_resume(this: &Arc<Install>) {
        if this.resumed.load(Ordering::SeqCst) || this.complete() || !this.dir.join("confirmed").is_file() { return; }
        if Self::running(&this.read_progress()) { return; }
        if this.resumed.swap(true, Ordering::SeqCst) { return; }
        if let Err(e) = Self::start(this) { this.put("failed", None, "", 0, 0, Some(&e)); }
    }

    fn python_ready(&self) -> bool {
        self.python().is_file() && fs::read_to_string(self.runtime.join("python/.pin")).is_ok_and(|t| Some(t.trim()) == self.pins["python"]["version"].as_str())
    }

    fn run_first_steps(&self) -> Result<(), String> {
        if !self.python_ready() { self.step_python()?; }
        self.put("running", Some("python"), "啟動安裝程式", 0, 0, None);
        let log = OpenOptions::new().create(true).append(true).open(self.dir.join("install.log")).map_err(|e| format!("寫不了記錄檔：{e}"))?;
        let spawn = |flags: u32| -> std::io::Result<std::process::Child> {
            Command::new(self.python()).args(["-X", "utf8"]).arg(self.training.join("install/install.py")).args(["run", "--runtime"]).arg(&self.runtime)
                .current_dir(&self.training).creation_flags(flags).stdin(Stdio::null())
                .stdout(log.try_clone()?).stderr(log.try_clone()?).spawn()
        };
        // leave a job object of the parent when it allows it, so that closing the tool does not end the install
        let mut child = spawn(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB)
            .or_else(|_| spawn(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)).map_err(|e| format!("安裝程式開不起來：{e}"))?;
        self.log(&format!("安裝程式已啟動（程序 {}）", child.id()));
        thread::sleep(Duration::from_millis(2500));
        match child.try_wait() {
            Ok(Some(status)) if !status.success() && status.code() != Some(3) => Err(format!("安裝程式一啟動就結束了（代碼 {}），詳細在記錄檔。", status.code().unwrap_or(-1))),
            _ => Ok(()),
        }
    }

    fn step_python(&self) -> Result<(), String> {
        let pin = &self.pins["python"];
        let (file, size, sha, version) = (pin["file"].as_str().unwrap_or(""), pin["size"].as_u64().unwrap_or(0), pin["sha256"].as_str().unwrap_or(""), pin["version"].as_str().unwrap_or(""));
        let urls: Vec<String> = pin["urls"].as_array().cloned().unwrap_or_default().iter().filter_map(|u| u.as_str().map(str::to_owned)).collect();
        let package = self.runtime.join("downloads").join(file);
        self.download(&urls, &package, size, sha)?;
        self.put("running", Some("python"), "解壓縮中", size, size, None);
        let staging = self.runtime.join(".python.unpacking");
        let _ = fs::remove_dir_all(&staging);
        fs::create_dir_all(&staging).map_err(|e| format!("建不了資料夾：{e}"))?;
        let out = Command::new(system32("tar.exe")).arg("-xf").arg(&package).arg("-C").arg(&staging).creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null()).output().map_err(|e| format!("解壓縮程式開不起來：{e}"))?;
        if !out.status.success() {
            self.log(&format!("tar 失敗：{}", String::from_utf8_lossy(&out.stderr)));
            let _ = fs::remove_file(&package);
            return Err("Python 的壓縮檔解不開，多半是硬碟空間不夠。清出空間後再開一次工具。".into());
        }
        let tools = staging.join("tools");
        if !tools.join("python.exe").is_file() { return Err("Python 的壓縮檔裡找不到 python.exe。".into()); }
        fs::write(tools.join(".pin"), version).map_err(|e| format!("寫不了標記檔：{e}"))?;
        let dest = self.runtime.join("python");
        let _ = fs::remove_dir_all(&dest);
        fs::rename(&tools, &dest).map_err(|e| format!("Python 放不到位：{e}"))?;
        let _ = fs::remove_dir_all(&staging);
        let _ = fs::remove_file(&package);
        let said = Command::new(self.python()).arg("--version").creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).output().map_err(|e| format!("Python 跑不起來：{e}"))?;
        let text = String::from_utf8_lossy(&said.stdout).to_string();
        self.log(&format!("python --version：{}", text.trim()));
        if !text.contains(version.split('+').next().unwrap_or(version)) { return Err("Python 裝好了，但跑起來的版本不對。".into()); }
        Ok(())
    }

    fn download(&self, urls: &[String], dest: &Path, size: u64, sha: &str) -> Result<(), String> {
        if dest.metadata().is_ok_and(|m| m.is_file() && m.len() == size) { return Ok(()); }
        fs::create_dir_all(dest.parent().unwrap_or(Path::new("."))).map_err(|e| format!("建不了資料夾：{e}"))?;
        let part = PathBuf::from(format!("{}.part", dest.display()));
        let curl_err = self.dir.join("curl.err");
        let len = |p: &Path| p.metadata().map(|m| m.len()).unwrap_or(0);
        for url in urls {
            for attempt in 1..=3 {
                if len(&part) > size { let _ = fs::remove_file(&part); }
                self.log(&format!("下載 {} 從 {url}（第 {attempt} 次，已有 {} 位元組）", dest.display(), len(&part)));
                if len(&part) != size {
                    let err = File::create(&curl_err).map_err(|e| format!("寫不了檔案：{e}"))?;
                    let mut child = Command::new(system32("curl.exe"))
                        .args(["-sS", "--fail", "--location", "--connect-timeout", "20", "--speed-limit", "20480", "--speed-time", "60", "-C", "-", "-A", UA, "-o"])
                        .arg(&part).arg(url).creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::from(err))
                        .spawn().map_err(|e| format!("下載程式（curl.exe）開不起來：{e}"))?;
                    let status = loop {
                        match child.try_wait() {
                            Ok(Some(s)) => break s,
                            Ok(None) => { self.put("running", Some("python"), "下載中", len(&part), size, None); thread::sleep(Duration::from_millis(500)); }
                            Err(e) => return Err(format!("下載程式出了問題：{e}")),
                        }
                    };
                    if !status.success() {
                        let said = fs::read_to_string(&curl_err).unwrap_or_default();
                        self.log(&format!("  curl 失敗（代碼 {}）：{}", status.code().unwrap_or(-1), said.trim()));
                        if said.contains("No space") || said.contains("Failure writing") { return Err("硬碟空間不夠了。清出空間後再開一次工具。".into()); }
                        if matches!(status.code(), Some(22 | 33)) { let _ = fs::remove_file(&part); break; } // an HTTP error, or a range it cannot serve: next source
                        thread::sleep(Duration::from_secs(2 * attempt));
                        continue;
                    }
                }
                if len(&part) != size { continue; }
                if Self::sha256(&part)?.eq_ignore_ascii_case(sha) {
                    fs::rename(&part, dest).map_err(|e| format!("檔案放不到位：{e}"))?;
                    return Ok(());
                }
                self.log("  內容的雜湊和預期不同，刪掉換下一個來源");
                let _ = fs::remove_file(&part);
                break;
            }
        }
        Err("連不上下載來源，或下載到一半一直斷線。確認網路後再開一次工具，已經下載好的部分不會重來。".into())
    }

    fn sha256(path: &Path) -> Result<String, String> {
        let out = Command::new(system32("certutil.exe")).arg("-hashfile").arg(path).arg("SHA256").creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null())
            .output().map_err(|e| format!("算雜湊的程式開不起來：{e}"))?;
        String::from_utf8_lossy(&out.stdout).lines().map(|l| l.replace(' ', "")).find(|l| l.len() == 64 && l.bytes().all(|b| b.is_ascii_hexdigit()))
            .map(|l| l.to_lowercase()).ok_or_else(|| "算不出下載檔的雜湊。".to_string())
    }
}
