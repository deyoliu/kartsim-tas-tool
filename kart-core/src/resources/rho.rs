//! Rho 1.0/1.1 containers (`mirror/p3553/*.rho`), read through the mirror's archive index the way
//! `client/src/codecs/rho.ts` does: a file lives in one block that may be zlib-compressed, XOR-masked with
//! the file's key and checked with the client's Adler-32 (which starts at a = 0).
use flate2::read::ZlibDecoder;
use serde::Deserialize;
use std::{fs, io::Read, path::{Path, PathBuf}};

#[derive(Debug)]
pub struct Error(pub String);
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.0) }
}
impl std::error::Error for Error {}
pub(super) fn fail<T>(message: impl Into<String>) -> Result<T, Error> { Err(Error(message.into())) }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RhoIndex { pub name: String, pub media_size: u64, blocks: Vec<Block>, files: Vec<FileRecord> }

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
struct Block { index: u32, offset: u64, stored_size: u64, logical_size: u64, processing_flags: u32, checksum: u32 }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRecord { pub path: String, pub size: u64, data_index: u32, data_key: u32 }

/// The first of `dirs` that holds the file `name` for real (present, not a Git LFS pointer).
/// The game's files live in the mirror and, for what the mirror lacks, in the trainer's own copy.
pub fn real_file(dirs: &[&Path], name: &str) -> Option<PathBuf> {
    let holds = |dir: &Path| {
        let mut head = [0u8; 23];
        fs::File::open(dir.join(name)).is_ok_and(|mut f| f.read(&mut head).is_ok_and(|n| n < head.len() || !head.starts_with(b"version https://git-lfs")))
    };
    dirs.iter().copied().find(|d| holds(d)).map(|d| d.join(name))
}

/// One container: its bytes in memory and its index entry.
pub struct RhoReader<'a> { bytes: Vec<u8>, index: &'a RhoIndex }

impl<'a> RhoReader<'a> {
    pub fn open(path: &Path, index: &'a RhoIndex) -> Result<Self, Error> {
        let bytes = fs::read(path).map_err(|e| Error(format!("{}: {e}", path.display())))?;
        if bytes.starts_with(b"version https://git-lfs") { return fail(format!("{} is still a Git LFS pointer", path.display())); }
        if bytes.len() as u64 != index.media_size { return fail(format!("{} does not match its index", index.name)); }
        Ok(Self { bytes, index })
    }

    pub fn files(&self) -> &[FileRecord] { &self.index.files }

    /// A file by path, case-insensitive.
    pub fn read(&self, path: &str) -> Result<Vec<u8>, Error> {
        let Some(record) = self.index.files.iter().find(|f| f.path.eq_ignore_ascii_case(path)) else {
            return fail(format!("{} has no {path}", self.index.name));
        };
        let block = self.block(record.data_index)?;
        let bytes = if block.processing_flags == 4 {
            // XOR-masked and stored as is; a longer file continues in the next block, unmasked
            let mut bytes = xor(self.slice(block)?, record.data_key);
            if record.size > bytes.len() as u64 {
                let next = self.block(record.data_index.wrapping_add(1))?;
                if next.processing_flags != 0 { return fail(format!("{} lacks its plain continuation block", record.path)); }
                bytes.extend_from_slice(self.slice(next)?);
            }
            bytes
        } else {
            self.decode_block(block, record.data_key)?
        };
        if bytes.len() as u64 != record.size { return fail(format!("{}: length does not match the index", record.path)); }
        Ok(bytes)
    }

    fn block(&self, index: u32) -> Result<Block, Error> {
        match self.index.blocks.iter().find(|b| b.index == index) {
            Some(b) => Ok(*b),
            None => fail(format!("{}: no block {index}", self.index.name)),
        }
    }

    fn slice(&self, block: Block) -> Result<&[u8], Error> {
        let (start, end) = (block.offset as usize, (block.offset + block.stored_size) as usize);
        if block.offset < 256 || block.offset % 256 != 0 || end > self.bytes.len() { return fail(format!("{}: block out of range", self.index.name)); }
        Ok(&self.bytes[start..end])
    }

    fn decode_block(&self, block: Block, key: u32) -> Result<Vec<u8>, Error> {
        if block.processing_flags & 8 != 0 { return fail(format!("{} uses Rho's second-level encryption", self.index.name)); }
        let mut bytes = self.slice(block)?.to_vec();
        if block.processing_flags & 2 != 0 {
            let mut out = Vec::with_capacity(block.logical_size as usize);
            ZlibDecoder::new(&bytes[..]).read_to_end(&mut out).map_err(|e| Error(format!("{}: {e}", self.index.name)))?;
            bytes = out;
        }
        if block.processing_flags & 4 != 0 { bytes = xor(&bytes, key); }
        if bytes.len() as u64 != block.logical_size { return fail(format!("{}: block length does not match", self.index.name)); }
        if block.processing_flags & 1 != 0 && adler32(&bytes) != block.checksum {
            return fail(format!("{}: Adler-32 mismatch", self.index.name));
        }
        Ok(bytes)
    }
}

/// codecs/mount-manifest.ts rhoXor: a 64-byte mask of little-endian words derived from the key.
pub fn xor(bytes: &[u8], key: u32) -> Vec<u8> {
    let mut mask = [0u8; 64];
    let mut word = key ^ 2222193601;
    for chunk in mask.chunks_exact_mut(4) {
        chunk.copy_from_slice(&word.to_le_bytes());
        word = word.wrapping_sub(2072773695);
    }
    bytes.iter().enumerate().map(|(i, b)| b ^ mask[i % 64]).collect()
}

/// codecs/common.ts rhoAdler32: Adler-32 starting from a = 0, b = 0.
pub fn adler32(bytes: &[u8]) -> u32 {
    let (mut a, mut b) = (0u32, 0u32);
    for &v in bytes {
        a = (a + v as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}
