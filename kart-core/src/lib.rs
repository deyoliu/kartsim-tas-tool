//! Rust port of the KartSim physics core (issue #8). Every function must
//! return the same bits as the JavaScript it replaces under Node's V8.

pub mod math;
pub mod physics;
pub mod resources;
pub mod tas;

#[cfg(windows)]
#[repr(C)]
#[derive(Default)]
struct Counters { cb: u32, page_faults: u32, peak_working_set: usize, working_set: usize, pool: [usize; 4], private: usize, peak_private: usize }

#[cfg(windows)]
fn counters() -> Counters {
    unsafe extern "system" {
        fn GetCurrentProcess() -> isize;
        fn K32GetProcessMemoryInfo(process: isize, counters: *mut Counters, cb: u32) -> i32;
    }
    let mut c = Counters { cb: size_of::<Counters>() as u32, ..Default::default() };
    unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb) };
    c
}

/// The process's peak working set in bytes (Windows; 0 elsewhere), for the memory targets.
#[cfg(windows)]
pub fn peak_memory_bytes() -> usize { counters().peak_working_set }
#[cfg(not(windows))]
pub fn peak_memory_bytes() -> usize { 0 }

/// The process's private bytes now (Windows; 0 elsewhere): what it holds, paged in or not.
#[cfg(windows)]
pub fn private_bytes() -> usize { counters().private }
#[cfg(not(windows))]
pub fn private_bytes() -> usize { 0 }
