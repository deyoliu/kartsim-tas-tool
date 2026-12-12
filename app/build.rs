// The page is embedded with include_dir!, which cargo does not track: rebuild when tas/dist changes.
// The exe's icon (#16) is the game's own, made by tools/tas-icon.ps1 from the owner's KartRider.exe and kept out of
// git: with app/icon.ico it becomes icon resource 1 (Explorer; main.rs loads it for the window), without it the exe
// builds with no icon.
fn main() {
    println!("cargo:rerun-if-changed=../tas/dist");
    println!("cargo:rerun-if-changed=icon.ico");
    if std::path::Path::new("icon.ico").exists() {
        embed_resource::compile("icon.rc", embed_resource::NONE).manifest_optional().unwrap();
    }
}
