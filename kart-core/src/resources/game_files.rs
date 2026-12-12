//! A file of a track folder (`track_/<folder>/<name>`), wherever the game keeps it: the folder's own container
//! (`track_<folder>.rho`) or, for the tracks that have none, a DataPack (`DataPack*.rho5`) found through the archive index.
//! tools/kart-tracks.mjs `folderFile`, over the same lookup order: the mirror's `p3553` first, then the trainer's own copy.
use super::rho::{fail, real_file, Error, RhoIndex, RhoReader};
use super::rho5::{self, Rho5Index};
use flate2::read::ZlibDecoder;
use serde::Deserialize;
use std::{collections::HashMap, fs, io::Read, path::{Path, PathBuf}};

/// `mirror/__<version>/archive-index`: zlib-compressed JSON, the Rho 1.x containers and the Rho5 packs.
#[derive(Deserialize)]
struct ArchiveIndex { rho: Vec<RhoIndex>, #[serde(default)] rho5: Vec<Rho5Index> }

pub struct GameFiles {
    rho: Vec<RhoIndex>,
    rho5: Vec<Rho5Index>,
    /// Lower-cased virtual path to (pack, file) in `rho5`.
    packed: HashMap<String, (usize, usize)>,
    dirs: Vec<PathBuf>,
}

pub struct FolderFile { pub name: String, pub bytes: Vec<u8> }

impl GameFiles {
    /// The index of `kartsim`'s mirror, with `more` (the trainer's `p3553`) searched for containers after the mirror's own.
    pub fn open(kartsim: &Path, more: &[PathBuf]) -> Result<GameFiles, Error> {
        let path = kartsim.join("mirror/__p3553/archive-index");
        let compressed = fs::read(&path).map_err(|e| Error(format!("{}: {e}", path.display())))?;
        let mut json = Vec::new();
        ZlibDecoder::new(&compressed[..]).read_to_end(&mut json).map_err(|e| Error(format!("archive index: {e}")))?;
        let ArchiveIndex { rho, rho5 } = serde_json::from_slice(&json).map_err(|e| Error(format!("archive index: {e}")))?;
        let mut packed = HashMap::new();
        for (p, pack) in rho5.iter().enumerate() {
            for (f, file) in pack.files.iter().enumerate() { packed.insert(file.path.to_lowercase(), (p, f)); }
        }
        let dirs = std::iter::once(kartsim.join("mirror/p3553")).chain(more.iter().cloned()).collect();
        Ok(GameFiles { rho, rho5, packed, dirs })
    }

    fn dir_refs(&self) -> Vec<&Path> { self.dirs.iter().map(PathBuf::as_path).collect() }

    /// The first of `names` that track folder `folder` holds: its own container when the game's files have it, else a DataPack.
    /// None when the folder holds none of them; Err when the files that would hold it are missing or damaged.
    pub fn folder_file(&self, folder: &str, names: &[&str]) -> Result<Option<FolderFile>, Error> {
        let container = format!("track_{folder}.rho");
        if let Some(path) = real_file(&self.dir_refs(), &container) {
            let index = self.rho.iter().find(|i| i.name == container).ok_or_else(|| Error(format!("no index for {container}")))?;
            let reader = RhoReader::open(&path, index)?;
            let Some(name) = names.iter().find(|n| reader.files().iter().any(|f| f.path.eq_ignore_ascii_case(n))) else { return Ok(None) };
            return Ok(Some(FolderFile { name: name.to_string(), bytes: reader.read(name)? }));
        }
        if self.dirs[0].join(&container).exists() { return fail(format!("{container} is still a Git LFS pointer")); }
        for name in names {
            if let Some(bytes) = self.read_packed(&format!("track_/{folder}/{name}"))? { return Ok(Some(FolderFile { name: name.to_string(), bytes })); }
        }
        Ok(None)
    }

    fn read_packed(&self, virtual_path: &str) -> Result<Option<Vec<u8>>, Error> {
        let Some(&(p, f)) = self.packed.get(&virtual_path.to_lowercase()) else { return Ok(None) };
        let (pack, record) = (&self.rho5[p], &self.rho5[p].files[f]);
        let part = pack.parts.iter().find(|part| part.id == record.part_id).ok_or_else(|| Error(format!("{virtual_path} points at a missing part")))?;
        let Some(path) = real_file(&self.dir_refs(), &part.name) else {
            return fail(format!("{} is not in the game's files (missing or a Git LFS pointer)", part.name));
        };
        rho5::read_file(pack, record, &path).map(Some)
    }
}
