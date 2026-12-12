//! KartSim's .ksv codec (client/src/game/ghost/ksv-codec.ts): the length prefix, the KRData envelope (level-9 zlib,
//! XOR, Adler variant) and the v11/v12 record body. The body bytes are exactly KartSim's. The deflate stream is
//! flate2's, not pako's: any valid zlib stream reads back, so only the uncompressed body is compared with the JS.
use crate::math::to_int32;
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use serde::Serialize;
use std::io::{Read, Write};

const KRDATA_MARKER: u8 = 83;
const ENCRYPTION_SEED: u32 = 912888630;

/// The release client's Adler variant: both sums start at zero.
pub fn adler32(bytes: &[u8]) -> u32 {
    let (mut low, mut high) = (0u32, 0u32);
    for &b in bytes { low = (low + b as u32) % 65521; high = (high + low) % 65521; }
    (high << 16) | low
}

pub fn version_hash(version: u32, header: bool) -> u32 {
    adler32(format!("KartRecord{version}{}", if header { "Header" } else { "" }).as_bytes())
}

/// The release KRData XOR stream: a repeating 64-byte key derived from its seed.
pub fn xor_krdata(bytes: &[u8], seed: u32) -> Vec<u8> {
    let mut key = [0u8; 64];
    let mut word = seed ^ 2222193601;
    for i in 0..16 {
        key[i * 4..i * 4 + 4].copy_from_slice(&word.to_le_bytes());
        word = word.wrapping_sub(2072773695);
    }
    bytes.iter().enumerate().map(|(i, b)| b ^ key[i & 63]).collect()
}

fn u32_at(bytes: &[u8], at: usize) -> Result<u32, String> {
    bytes.get(at..at + 4).map(|b| u32::from_le_bytes(b.try_into().unwrap())).ok_or_else(|| "KSV read out of range.".to_owned())
}

/// decodeKrData: the body of a KRData envelope, whatever its raw/compressed and clear/XOR flags.
pub fn decode_krdata(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 6 { return Err("KSV KRData has no header.".into()); }
    if bytes[0] != KRDATA_MARKER { return Err("KSV is not KRData.".into()); }
    let flags = bytes[1];
    let checksum = u32_at(bytes, 2)?;
    let mut offset = 6;
    let (encrypted, compressed) = (flags & 2 == 2, flags & 1 == 1);
    let seed = if encrypted { u32_at(bytes, offset)? } else { 0 };
    if encrypted { offset += 4; }
    let expected = if compressed { u32_at(bytes, offset)? as i32 } else { 0 };
    if compressed { offset += 4; }
    let tail = bytes.get(offset..).ok_or("KSV read out of range.")?;
    let payload = if encrypted { xor_krdata(tail, seed) } else { tail.to_vec() };
    let decoded = if compressed {
        let mut out = Vec::new();
        ZlibDecoder::new(&payload[..]).read_to_end(&mut out).map_err(|e| format!("KSV inflate: {e}"))?;
        out
    } else { payload };
    if compressed && decoded.len() as i64 != expected as i64 {
        return Err(format!("KSV inflated length {} does not match header {expected}.", decoded.len()));
    }
    if adler32(&decoded) != checksum { return Err("KSV KRData checksum failed.".into()); }
    Ok(decoded)
}

/// encodeKrData: level-9 zlib, XOR, length and checksum.
pub fn encode_krdata(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::new(9));
    encoder.write_all(bytes).expect("write to memory");
    let payload = xor_krdata(&encoder.finish().expect("finish in memory"), ENCRYPTION_SEED);
    let mut out = vec![KRDATA_MARKER, 3];
    out.extend_from_slice(&adler32(bytes).to_le_bytes());
    out.extend_from_slice(&ENCRYPTION_SEED.to_le_bytes());
    out.extend_from_slice(&(bytes.len() as i32).to_le_bytes());
    out.extend_from_slice(&payload);
    out
}

/// One stamp as it is stored (ghost frame): the quantised pose at a 100 ms grid point.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Stamp { pub time: i16, pub x: i16, pub y: i16, pub z: i32, pub w: i16, pub qx: i16, pub qy: i16, pub qz: i16, pub status: u16 }

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Equipment {
    pub character: i16, pub kart_paint: i16, pub character_color: i16, pub kart: i16, pub plate: i16, pub goggle: i16,
    pub balloon: i16, pub equ2: i16, pub headband: i16, pub replay: i16, pub cane: i16, pub equ3: i16, pub apparel: i16,
    pub equ4: i16, pub plate_text: String, pub start_slot: u8, pub unknown_player_flag: u8,
    pub equ5: i16, pub equ6: i16, pub equ7: i16, pub equ8: i16, pub equ9: i16, pub equ10: i16, pub equ11: i16, pub equ12: i16,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Player { pub player_name: String, pub club_name: String, pub equipment: Equipment }

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Record { pub stamps: Vec<Stamp> }

/// KsvRecording: the header and its records (the same field names as the JS object).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recording {
    pub header_version: u32, pub record_title: String, pub region_code: i16,
    #[serde(rename = "unknown1_1")] pub unknown1_1: u8,
    pub contest_type: u8, pub player_name_hash: u32,
    #[serde(rename = "unknown1_2")] pub unknown1_2: u32,
    pub recorder_account: String, pub recorder_name: String, pub recording_date_days: u16, pub recording_date_time: u16,
    pub record_checksum: u32, pub is_official: bool, pub description: String, pub track_name: String, pub unknown3: i32,
    pub best_time_ms: i32, pub contest_img: String, pub opaque_blob: Vec<u8>, pub unknown6: u8, pub speed: Option<u8>,
    pub unknown7: u8, pub players: Vec<Player>, pub record_version: u32, pub records: Vec<Record>,
}

struct Reader<'a> { bytes: &'a [u8], at: usize }

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.at.checked_add(n).filter(|&e| e <= self.bytes.len()).ok_or("KSV read out of range.")?;
        let out = &self.bytes[self.at..end];
        self.at = end;
        Ok(out)
    }
    fn u8(&mut self) -> Result<u8, String> { Ok(self.take(1)?[0]) }
    fn i16(&mut self) -> Result<i16, String> { Ok(i16::from_le_bytes(self.take(2)?.try_into().unwrap())) }
    fn u16(&mut self) -> Result<u16, String> { Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap())) }
    fn i32(&mut self) -> Result<i32, String> { Ok(i32::from_le_bytes(self.take(4)?.try_into().unwrap())) }
    fn u32(&mut self) -> Result<u32, String> { Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap())) }
    fn blob(&mut self) -> Result<Vec<u8>, String> { let n = self.u32()? as usize; Ok(self.take(n)?.to_vec()) }
    fn string(&mut self) -> Result<String, String> {
        let n = self.i32()?;
        if n < 0 { return Err("KSV string length is invalid.".into()); }
        let units: Vec<u16> = self.take(n as usize * 2)?.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        Ok(String::from_utf16_lossy(&units))
    }
}

#[derive(Default)]
struct Writer(Vec<u8>);

/// JS `value & 65535` on a number.
fn low16(value: f64) -> u16 { (to_int32(value) & 65535) as u16 }

impl Writer {
    fn u8(&mut self, v: u8) { self.0.push(v); }
    fn i16(&mut self, v: u16) { self.0.extend_from_slice(&v.to_le_bytes()); }
    fn i32(&mut self, v: i32) { self.0.extend_from_slice(&v.to_le_bytes()); }
    fn u32(&mut self, v: u32) { self.0.extend_from_slice(&v.to_le_bytes()); }
    fn blob(&mut self, b: &[u8]) { self.u32(b.len() as u32); self.0.extend_from_slice(b); }
    fn string(&mut self, s: &str) {
        let units: Vec<u16> = s.encode_utf16().collect();
        self.i32(units.len() as i32);
        for u in units { self.0.extend_from_slice(&u.to_le_bytes()); }
    }
}

const SUPPORTED: [u32; 2] = [11, 12];

fn version_from(hash: u32, header: bool) -> Result<u32, String> {
    (0..=20).find(|&v| version_hash(v, header) == hash).filter(|v| SUPPORTED.contains(v))
        .ok_or_else(|| format!("KSV {} version {hash:x} is not supported by this port (v11 and v12 only).", if header { "header" } else { "record" }))
}

/// decodeKsvBody: the uncompressed KartRecord body.
pub fn decode_body(bytes: &[u8], z_ceiling: f64) -> Result<Recording, String> {
    let mut r = Reader { bytes, at: 0 };
    let header_version = version_from(r.u32()?, true)?;
    let record_title = r.string()?;
    let region_code = r.i16()?;
    let (unknown1_1, contest_type) = (r.u8()?, r.u8()?);
    let player_name_hash = r.u32()?;
    let unknown1_2 = r.u32()?;
    let (recorder_account, recorder_name) = (r.string()?, r.string()?);
    let (recording_date_days, recording_date_time) = (r.u16()?, r.u16()?);
    let record_checksum = r.u32()?;
    let is_official = r.u8()? == 1;
    let (description, track_name) = (r.string()?, r.string()?);
    let (unknown3, best_time_ms) = (r.i32()?, r.i32()?);
    let contest_img = r.string()?;
    let opaque_blob = if header_version >= 12 { r.blob()? } else { r.take(8)?.to_vec() };
    let unknown6 = r.u8()?;
    let speed = Some(r.u8()?);
    let unknown7 = if header_version >= 12 { r.u8()? } else { 0 };
    let mut players = Vec::new();
    for _ in 0..r.u32()? {
        let (player_name, club_name) = (r.string()?, r.string()?);
        let mut e = [0i16; 14];
        for slot in e.iter_mut() { *slot = r.i16()?; }
        let plate_text = r.string()?;
        let (start_slot, unknown_player_flag) = (r.u8()?, r.u8()?);
        let mut x = [0i16; 8];
        for slot in x.iter_mut() { *slot = r.i16()?; }
        players.push(Player { player_name, club_name, equipment: Equipment {
            character: e[0], kart_paint: e[1], character_color: e[2], kart: e[3], plate: e[4], goggle: e[5], balloon: e[6], equ2: e[7],
            headband: e[8], replay: e[9], cane: e[10], equ3: e[11], apparel: e[12], equ4: e[13], plate_text, start_slot, unknown_player_flag,
            equ5: x[0], equ6: x[1], equ7: x[2], equ8: x[3], equ9: x[4], equ10: x[5], equ11: x[6], equ12: x[7],
        } });
    }
    let record_version = version_from(r.u32()?, false)?;
    if record_version != header_version { return Err(format!("KSV header v{header_version} and record v{record_version} do not match.")); }
    let count = r.i32()?;
    if count < 0 { return Err("KSV record count is invalid.".into()); }
    let mut records = Vec::new();
    for _ in 0..count {
        let frames = r.i32()?;
        if frames < 0 { return Err("KSV frame count is invalid.".into()); }
        let mut stamps = Vec::new();
        for _ in 0..frames {
            let (time, x, y) = (r.i16()?, r.i16()?, r.i16()?);
            let z = if z_ceiling > 1500.0 { r.i32()? } else { r.i16()? as i32 };
            stamps.push(Stamp { time, x, y, z, w: r.i16()?, qx: r.i16()?, qy: r.i16()?, qz: r.i16()?, status: r.u16()? });
        }
        records.push(Record { stamps });
    }
    if r.at != bytes.len() { return Err("KSV has bytes left after the body.".into()); }
    Ok(Recording { header_version, record_title, region_code, unknown1_1, contest_type, player_name_hash, unknown1_2, recorder_account,
        recorder_name, recording_date_days, recording_date_time, record_checksum, is_official, description, track_name, unknown3,
        best_time_ms, contest_img, opaque_blob, unknown6, speed, unknown7, players, record_version, records })
}

fn player_name_hash(players: &[Player]) -> u32 {
    players.iter().fold(0u32, |hash, p| {
        let bytes: Vec<u8> = p.player_name.encode_utf16().flat_map(u16::to_le_bytes).collect();
        hash.wrapping_add(adler32(&bytes))
    })
}

fn record_checksum(records: &[Record]) -> u32 {
    let (mut odd, mut even) = (0u32, 0u32);
    for record in records {
        for (i, s) in record.stamps.iter().enumerate() {
            if i & 1 == 1 { odd = odd.wrapping_add(s.status as u32); } else { even = even.wrapping_add(s.status as u32); }
        }
    }
    (odd << 16).wrapping_add(even)
}

/// encodeKsvBody for a v12 recording whose stamps are 16-bit z (zCeiling <= 1500). The two checksum fields are
/// recalculated, so `player_name_hash` and `record_checksum` of the input are ignored.
pub fn encode_body(rec: &Recording) -> Vec<u8> {
    let mut w = Writer::default();
    w.u32(version_hash(rec.header_version, true));
    w.string(&rec.record_title);
    w.i16(rec.region_code as u16);
    w.u8(rec.unknown1_1);
    w.u8(rec.contest_type);
    w.u32(player_name_hash(&rec.players));
    w.u32(rec.unknown1_2);
    w.string(&rec.recorder_account);
    w.string(&rec.recorder_name);
    w.i16(rec.recording_date_days);
    w.i16(rec.recording_date_time);
    w.u32(record_checksum(&rec.records));
    w.u8(rec.is_official as u8);
    w.string(&rec.description);
    w.string(&rec.track_name);
    w.i32(rec.unknown3);
    w.i32(rec.best_time_ms);
    w.string(&rec.contest_img);
    w.blob(&rec.opaque_blob);
    w.u8(rec.unknown6);
    w.u8(rec.speed.expect("a v12 header carries a speed byte"));
    w.u8(rec.unknown7);
    w.u32(rec.players.len() as u32);
    for p in &rec.players {
        w.string(&p.player_name);
        w.string(&p.club_name);
        let e = &p.equipment;
        for v in [e.character, e.kart_paint, e.character_color, e.kart, e.plate, e.goggle, e.balloon, e.equ2, e.headband, e.replay, e.cane, e.equ3, e.apparel, e.equ4] { w.i16(v as u16); }
        w.string(&e.plate_text);
        w.u8(e.start_slot);
        w.u8(e.unknown_player_flag);
        for v in [e.equ5, e.equ6, e.equ7, e.equ8, e.equ9, e.equ10, e.equ11, e.equ12] { w.i16(v as u16); }
    }
    w.u32(version_hash(rec.record_version, false));
    w.i32(rec.records.len() as i32);
    for record in &rec.records {
        w.i32(record.stamps.len() as i32);
        for s in &record.stamps {
            for v in [s.time, s.x, s.y] { w.i16(v as u16); }
            w.i16(low16(s.z as f64));
            for v in [s.w, s.qx, s.qy, s.qz] { w.i16(v as u16); }
            w.i16(s.status);
        }
    }
    w.0
}

/// encodeKsvFile: the 4-byte length, then the KRData envelope around the body.
pub fn encode_file(rec: &Recording) -> Vec<u8> {
    let wrapped = encode_krdata(&encode_body(rec));
    let mut out = (wrapped.len() as u32).to_le_bytes().to_vec();
    out.extend_from_slice(&wrapped);
    out
}

/// decodeKsvFile with zCeiling 1500, as exportRace reads it.
pub fn decode_file(bytes: &[u8], z_ceiling: f64) -> Result<Recording, String> {
    if bytes.len() < 4 { return Err("KSV file is under 4 bytes.".into()); }
    let expected = u32_at(bytes, 0)? as usize;
    if expected != bytes.len() - 4 { return Err(format!("KSV header length {expected} does not match file length {}.", bytes.len() - 4)); }
    decode_body(&decode_krdata(&bytes[4..])?, z_ceiling)
}

/// The uncompressed KartRecord body of a whole .ksv file, for comparing with the JS bytes.
pub fn body_of_file(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 4 { return Err("KSV file is under 4 bytes.".into()); }
    decode_krdata(&bytes[4..])
}
