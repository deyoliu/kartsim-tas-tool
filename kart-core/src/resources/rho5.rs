//! Rho5 split archives (`DataPack*.rho5` in `mirror/p3553`), read through the archive index's `rho5` groups the way
//! `client/src/codecs/rho5.ts` does: a file's payload is ciphered (its first 1 KiB, then all of it) with a key derived from
//! the file's MD5, path and the region's secret, zlib-compressed, and checked with the MD5 of the plain bytes.
use super::rho::{fail, Error};
use flate2::read::ZlibDecoder;
use serde::{de::Error as _, Deserialize, Deserializer};
use std::{fs::File, io::{Read, Seek, SeekFrom}, path::Path, sync::OnceLock};

/// codecs/rho5.ts REGION_SECRET.
fn region_secret(region: &str) -> Option<&'static str> {
    match region.to_ascii_uppercase().as_str() {
        "KR" => Some("y&errfV6GRS!e8JL"),
        "CN" => Some("d$Bjgfc8@dH4TQ?k"),
        "TW" => Some("t5rHKg-g9BA7%=qD"),
        _ => None,
    }
}

/// One pack of the index (`DataPack3`): its parts and the files stored across them.
#[derive(Deserialize)]
pub struct Rho5Index { pub name: String, pub region: String, pub parts: Vec<Part>, pub files: Vec<Rho5File> }

#[derive(Deserialize)]
pub struct Part { pub id: u32, pub name: String, pub size: u64 }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rho5File {
    pub path: String,
    pub part_id: u32,
    pub pipeline_flags: u32,
    pub payload_start: u64,
    pub compressed_size: u64,
    pub decompressed_size: u64,
    #[serde(deserialize_with = "md5_bytes")]
    pub payload_md5: [u8; 16],
}

/// The index stores byte strings as `{"$u8": "<base64>"}`.
fn md5_bytes<'de, D: Deserializer<'de>>(deserializer: D) -> Result<[u8; 16], D::Error> {
    #[derive(Deserialize)]
    struct Encoded { #[serde(rename = "$u8")] data: String }
    let Encoded { data } = Encoded::deserialize(deserializer)?;
    let bytes = base64(&data).ok_or_else(|| D::Error::custom("payloadMd5 is not base64"))?;
    bytes.try_into().map_err(|_| D::Error::custom("payloadMd5 is not 16 bytes"))
}

fn base64(text: &str) -> Option<Vec<u8>> {
    let value = |c: u8| match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    };
    let data = text.trim_end_matches('=').as_bytes();
    let mut out = Vec::with_capacity(data.len() * 3 / 4);
    let (mut bits, mut count) = (0u32, 0);
    for &c in data {
        bits = (bits << 6) | value(c)? as u32;
        count += 6;
        if count >= 8 { count -= 8; out.push((bits >> count) as u8); bits &= (1 << count) - 1; }
    }
    Some(out)
}

// ---- the stream cipher (codecs/rho5.ts Rho5Stream) ----

fn double_field(value: u8, reduction: u8) -> u8 { (value << 1) ^ if value & 128 != 0 { reduction } else { 0 } }

fn multiply_field(mut a: u8, mut b: u8) -> u8 {
    let mut result = 0;
    for _ in 0..8 {
        if b & 1 != 0 { result ^= a; }
        a = double_field(a, 27);
        b >>= 1;
    }
    result
}

fn power_field(mut value: u8, mut exponent: u32) -> u8 {
    let mut result = 1;
    while exponent > 0 {
        if exponent & 1 != 0 { result = multiply_field(result, value); }
        value = multiply_field(value, value);
        exponent >>= 1;
    }
    result
}

fn substitute(value: u8) -> u8 {
    let inverse = if value == 0 { 0 } else { power_field(value, 254) };
    inverse ^ inverse.rotate_left(1) ^ inverse.rotate_left(2) ^ inverse.rotate_left(3) ^ inverse.rotate_left(4) ^ 99
}

fn iterate_field(mut value: u8, times: u32) -> u8 {
    for _ in 0..times { value = double_field(value, 169); }
    value
}

fn tables() -> &'static [[u32; 256]; 6] {
    static TABLES: OnceLock<[[u32; 256]; 6]> = OnceLock::new();
    TABLES.get_or_init(|| {
        let mut t = [[0u32; 256]; 6];
        for value in 0..=255u8 {
            let s = substitute(value);
            let doubled = double_field(s, 27);
            let word = ((doubled as u32) << 24) | (((doubled ^ s) as u32) << 16) | ((s as u32) << 8) | s as u32;
            let i = value as usize;
            t[0][i] = word;
            t[1][i] = word.rotate_right(8);
            t[2][i] = word.rotate_right(16);
            t[3][i] = word.rotate_right(24);
            t[4][i] = ((iterate_field(value, 16) as u32) << 24) | ((iterate_field(value, 39) as u32) << 16) | ((iterate_field(value, 6) as u32) << 8) | iterate_field(value, 64) as u32;
            t[5][i] = ((iterate_field(value, 23) as u32) << 24) | ((iterate_field(value, 245) as u32) << 16) | ((iterate_field(value, 48) as u32) << 8) | iterate_field(value, 239) as u32;
        }
        t
    })
}

fn cipher_c(value: u32) -> u32 {
    let t = tables();
    t[0][(value >> 24) as usize] ^ t[1][((value >> 16) & 255) as usize] ^ t[2][((value >> 8) & 255) as usize] ^ t[3][(value & 255) as usize]
}
fn cipher_l(value: u32) -> u32 { (value << 8) ^ tables()[5][(value >> 24) as usize] }
fn cipher_u(value: u32) -> u32 { (value >> 8) ^ tables()[4][(value & 255) as usize] }

/// Each source byte is read as signed before it is OR-ed into the word, so a byte of 128 or more sets every bit above it.
fn signed_big_endian_word(key: &[u8], offset: usize) -> u32 {
    let mut word = 0u32;
    for i in 0..4 { word = (word << 8) | (key[offset + i] as i8 as i32 as u32); }
    word
}

struct Stream { state: [u32; 16], r1: u32, r2: u32 }

impl Stream {
    fn new(key: &[u8]) -> Result<Stream, Error> {
        if key.len() < 16 { return fail("Rho5 key is shorter than 16 bytes"); }
        let mut stream = Stream { state: [0; 16], r1: 0, r2: 0 };
        for i in 0..4 {
            let word = signed_big_endian_word(key, i * 4);
            stream.state[15 - i] = word;
            stream.state[11 - i] = !word;
            stream.state[7 - i] = word;
            stream.state[3 - i] = !word;
        }
        for _ in 0..32 { stream.clock(true); }
        Ok(stream)
    }

    fn clock(&mut self, warming: bool) -> u32 {
        let feedback = if warming { self.r1.wrapping_add(self.state[15]) ^ self.r2 } else { 0 };
        let next = cipher_l(self.state[0]) ^ self.state[2] ^ cipher_u(self.state[11]) ^ feedback;
        let r1 = self.r2.wrapping_add(self.state[5]);
        let r2 = cipher_c(self.r1);
        self.state.copy_within(1.., 0);
        self.state[15] = next;
        self.r1 = r1;
        self.r2 = r2;
        r1.wrapping_add(next) ^ r2 ^ self.state[0]
    }
}

/// `decipher`: little-endian words (the last one may be partial) minus the stream's next word.
fn decipher(bytes: &[u8], key: &[u8]) -> Result<Vec<u8>, Error> {
    let mut stream = Stream::new(key)?;
    let mut out = Vec::with_capacity(bytes.len());
    for chunk in bytes.chunks(4) {
        let mut word = 0u32;
        for (i, &b) in chunk.iter().enumerate() { word |= (b as u32) << (8 * i); }
        word = word.wrapping_sub(stream.clock(false));
        out.extend((0..chunk.len()).map(|i| (word >> (8 * i)) as u8));
    }
    Ok(out)
}

fn fnv1a(text: &str) -> u32 {
    let mut hash = 2166136261u32;
    for unit in text.encode_utf16() { hash = (hash ^ unit as u32).wrapping_mul(16777619); }
    hash
}

/// `payloadKey`: 128 bytes from the file's MD5, its path (UTF-16 units) and the digits of the secret's FNV-1a hash.
fn payload_key(md5: &[u8; 16], secret: &str, path: &str) -> Vec<u8> {
    let digits: Vec<usize> = fnv1a(secret).to_string().bytes().map(|b| (b - b'0') as usize).collect();
    let units: Vec<u16> = path.encode_utf16().collect();
    (0..128usize).map(|index| {
        let first = digits[index % digits.len()] & 1;
        let second = digits[(index + 1) % digits.len()];
        let md5_index = (digits[(index + 2) % digits.len()] + index) & 15;
        let value = (((second + index) % 5) + md5[md5_index] as usize + first) & 255;
        let path_byte = (units[index % units.len()] & 255) as usize;
        ((value * path_byte + index) & 255) as u8
    }).collect()
}

/// One file of the pack, its part read from `part_path` (only the payload's bytes are read).
pub fn read_file(pack: &Rho5Index, record: &Rho5File, part_path: &Path) -> Result<Vec<u8>, Error> {
    let Some(part) = pack.parts.iter().find(|p| p.id == record.part_id) else { return fail(format!("{} points at a missing part", record.path)); };
    let Some(secret) = region_secret(&pack.region) else { return fail(format!("unknown Rho5 region {}", pack.region)); };
    if record.pipeline_flags & !7 != 0 || record.decompressed_size > 512 * 1024 * 1024 { return fail(format!("{}: Rho5 payload range or flags are invalid", record.path)); }
    let mut file = File::open(part_path).map_err(|e| Error(format!("{}: {e}", part_path.display())))?;
    let size = file.metadata().map_err(|e| Error(format!("{}: {e}", part_path.display())))?.len();
    if size != part.size { return fail(format!("{} does not match its index", part.name)); }
    if record.payload_start + record.compressed_size > size { return fail(format!("{}: Rho5 payload out of range", record.path)); }
    let mut bytes = vec![0u8; record.compressed_size as usize];
    file.seek(SeekFrom::Start(record.payload_start)).and_then(|_| file.read_exact(&mut bytes)).map_err(|e| Error(format!("{}: {e}", part.name)))?;
    let key = payload_key(&record.payload_md5, secret, &record.path);
    if record.pipeline_flags & 4 != 0 {
        let head = bytes.len().min(1024);
        let deciphered = decipher(&bytes[..head], &key)?;
        bytes[..head].copy_from_slice(&deciphered);
    }
    if record.pipeline_flags & 2 != 0 { bytes = decipher(&bytes, &key)?; }
    if record.pipeline_flags & 1 != 0 {
        let mut out = Vec::with_capacity(record.decompressed_size as usize);
        ZlibDecoder::new(&bytes[..]).take(record.decompressed_size + 1).read_to_end(&mut out).map_err(|e| Error(format!("{}: {e}", record.path)))?;
        bytes = out;
    }
    if bytes.len() as u64 != record.decompressed_size { return fail(format!("{}: Rho5 length does not match the index", record.path)); }
    if md5(&bytes) != record.payload_md5 { return fail(format!("{}: Rho5 MD5 check failed", record.path)); }
    Ok(bytes)
}

/// codecs/md5.ts md5.
fn md5(bytes: &[u8]) -> [u8; 16] {
    const SHIFTS: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    let table: Vec<u32> = (0..64).map(|i| ((i as f64 + 1.0).sin().abs() * 4294967296.0).floor() as u32).collect();
    let mut state = [0x67452301u32, 0xefcdab89, 0x98badcfe, 0x10325476];
    let mut process = |block: &[u8]| {
        let words: Vec<u32> = block.chunks_exact(4).map(|w| u32::from_le_bytes([w[0], w[1], w[2], w[3]])).collect();
        let [mut a, mut b, mut c, mut d] = state;
        for i in 0..64 {
            let (f, index) = match i / 16 {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let sum = a.wrapping_add(f).wrapping_add(table[i]).wrapping_add(words[index]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(sum.rotate_left(SHIFTS[i]));
        }
        state = [state[0].wrapping_add(a), state[1].wrapping_add(b), state[2].wrapping_add(c), state[3].wrapping_add(d)];
    };
    let whole = bytes.len() / 64 * 64;
    for block in bytes[..whole].chunks_exact(64) { process(block); }
    let mut tail = bytes[whole..].to_vec();
    tail.push(0x80);
    while tail.len() % 64 != 56 { tail.push(0); }
    tail.extend_from_slice(&((bytes.len() as u64) * 8).to_le_bytes());
    for block in tail.chunks_exact(64) { process(block); }
    let mut out = [0u8; 16];
    for (i, word) in state.iter().enumerate() { out[i * 4..i * 4 + 4].copy_from_slice(&word.to_le_bytes()); }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{b:02x}")).collect() }

    #[test]
    fn md5_of_the_rfc_1321_samples() {
        assert_eq!(hex(&md5(b"")), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hex(&md5(b"abc")), "900150983cd24fb0d6963f7d28e17f72");
        let long = b"12345678901234567890123456789012345678901234567890123456789012345678901234567890";
        assert_eq!(hex(&md5(long)), "57edf4a22be3c955ac49da2e2107b67a");
    }

    #[test]
    fn base64_of_an_index_digest() {
        // the first record of the DataPack1 group: payloadMd5 {"$u8": "bN2H0E4WaE7Jluxai/WZJg=="}
        assert_eq!(hex(&base64("bN2H0E4WaE7Jluxai/WZJg==").unwrap()), "6cdd87d04e16684ec996ec5a8bf59926");
        assert!(base64("a$b=").is_none());
    }
}
