//! `track.1s`: the game's serialized scene and track objects, read the way KartSim's generated/formats.js `y9`
//! does (resources/track-binary-reader.ts for the cursor and the object and field registries). Every class's
//! fields are read in order; what the physics never uses is read and dropped.
use super::rho::Error;
use std::{collections::HashMap, sync::Arc};

pub type V3 = [f32; 3];

#[derive(Debug, Default)]
pub struct Xml { pub name: String, pub text: String, pub attributes: Vec<(String, String)>, pub children: Vec<Xml> }

impl Xml {
    pub fn attribute(&self, name: &str) -> Option<&str> {
        self.attributes.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
    pub fn child(&self, name: &str) -> Option<&Xml> { self.children.iter().find(|c| c.name == name) }
}

/// A scene node (Relement and the classes built on it).
pub struct Node {
    pub class: &'static str,
    pub name: String,
    pub children: Vec<Arc<Node>>,
    pub transform: [V3; 3],
    pub position: V3,
    pub scale: V3,
    /// The 11 property slots; slot 4 is BackFaceProperty, slot 7 TexProperty.
    pub slots: [Option<Arc<Obj>>; 11],
    pub vertex_data: Option<Arc<VertexData>>,
    pub has_rigid_geometry: bool,
    /// The node's additional property XML (formats.js yH): `ob`, `press`, `inv`... markers are its children.
    pub additional_property: Option<Arc<Xml>>,
}

pub struct VertexData { pub positions: Option<Vec<V3>>, pub uvs: Vec<Vec<[f32; 2]>>, pub indices: Vec<u16> }

pub struct Texture { pub name: Option<Arc<String>>, pub property: Option<Arc<Xml>> }

pub struct RoadFrame { pub position: V3, pub stored_forward: V3, pub up: V3 }
pub struct RoadRecord { pub name: String, pub positions: Vec<V3>, pub gate_indices: Vec<[u16; 3]>, pub surface: String, pub frames: Vec<RoadFrame> }
pub struct Road { pub name: String, pub cyclic: bool, pub records: Vec<RoadRecord> }

/// A float or vector key track as stored: the key type and the raw records (the original keeps `Uint8Array` records and reads
/// the fields it needs at sampling time). Record sizes by key type: vector 40, 16, 28, 16; rotation 20, 20, 32, 20; float 16, 8, 20, 8.
#[derive(Debug)]
pub struct KeyTrack { pub kind: u32, pub record_size: usize, pub bytes: Vec<u8> }

impl KeyTrack {
    pub fn len(&self) -> usize { self.bytes.len() / self.record_size }
    pub fn is_empty(&self) -> bool { self.bytes.is_empty() }
    pub fn record(&self, i: usize) -> &[u8] { &self.bytes[i * self.record_size..(i + 1) * self.record_size] }
}

/// formats.js Ep: a position or scale track. Key type 5 (a track of three float tracks) is read and dropped: the game's
/// PRS validation refuses it (`validateVec3`), so the owner of it is never an obstacle.
#[derive(Debug)]
pub enum VecKeys { Records(KeyTrack), Components }

/// formats.js zH: a rotation track, quaternion records (key types 0 to 3) or the key type 4 composite of three float tracks.
#[derive(Debug)]
pub enum RotKeys { Records(KeyTrack), Composite { axes: [KeyTrack; 3] } }

/// formats.js L4, the controller base every animation controller starts with.
#[derive(Debug)]
pub struct ControllerBase { pub cycle_mode: u32, pub frequency: f32, pub phase_word: u32, pub start_time_word: u32, pub stop_time_word: u32 }

/// A PRS controller (class stamp 575341866): `kind: "prs"` in the original.
#[derive(Debug)]
pub struct PrsController {
    pub base: ControllerBase,
    pub position: Option<Arc<VecKeys>>,
    pub rotation: Option<Arc<RotKeys>>,
    pub scale: Option<Arc<VecKeys>>,
    pub first_last_cache: [u32; 6],
}

/// formats.js jG: a ToMovableObject's pose, which the game poses the object's root node with.
#[derive(Clone, Copy, Debug)]
pub struct Pose { pub basis: [V3; 3], pub position: V3, pub scale: V3 }

/// A ToMovableObject: name, property, its pose and its nested scene (None when the nested object is not a node).
#[derive(Clone, Debug)]
pub struct Movable { pub name: String, pub property: Option<Arc<Xml>>, pub pose: Pose, pub object: Option<Arc<Node>> }

pub enum Obj {
    Node(Arc<Node>),
    /// TrackObject and the To* classes other than ToRoad and ToMovableObject: kind, name, property.
    TrackObject { kind: &'static str, name: String, property: Option<Arc<Xml>> },
    Movable(Movable),
    Road(Road),
    Texture(Texture),
    Backface { cull: u32 },
    Prs(PrsController),
    /// A class the physics does not read (materials, the other controllers, cameras' data...).
    Other,
}

impl std::fmt::Debug for Node {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "Node({} {:?})", self.class, self.name) }
}

pub struct TrackContainer { pub name: String, pub scene: Arc<Node>, pub objects: Vec<Arc<Obj>> }

#[derive(Clone)]
enum Field { Xml(Arc<Xml>), Text(Arc<String>), Vertex(Arc<VertexData>), Vec(Arc<VecKeys>), Rot(Arc<RotKeys>), Unused }

struct Cursor<'a> { data: &'a [u8], at: usize }

impl Cursor<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8], Error> {
        if self.at + n > self.data.len() { return Err(Error(format!("track.1s ends early at 0x{:x}", self.at))); }
        let s = &self.data[self.at..self.at + n];
        self.at += n;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, Error> { Ok(self.take(1)?[0]) }
    fn flag(&mut self) -> Result<bool, Error> { Ok(self.u8()? != 0) }
    fn u16(&mut self) -> Result<u16, Error> { Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap())) }
    fn u32(&mut self) -> Result<u32, Error> { Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap())) }
    fn f32(&mut self) -> Result<f32, Error> { Ok(f32::from_le_bytes(self.take(4)?.try_into().unwrap())) }
    fn vec2(&mut self) -> Result<[f32; 2], Error> { Ok([self.f32()?, self.f32()?]) }
    fn vec3(&mut self) -> Result<V3, Error> { Ok([self.f32()?, self.f32()?, self.f32()?]) }
    fn vec3s(&mut self, n: usize) -> Result<Vec<V3>, Error> { (0..n).map(|_| self.vec3()).collect() }
    fn skip(&mut self, n: usize) -> Result<(), Error> { self.take(n).map(|_| ()) }
    fn count(&mut self, label: &str, limit: u32) -> Result<usize, Error> {
        let v = self.u32()?;
        if v > limit { return Err(Error(format!("{label} count {v} is invalid"))); }
        Ok(v as usize)
    }
    fn count16(&mut self, label: &str, limit: u16) -> Result<usize, Error> {
        let v = self.u16()?;
        if v > limit { return Err(Error(format!("{label} count {v} is invalid"))); }
        Ok(v as usize)
    }
    /// UTF-16LE with a u32 length in code units.
    fn string(&mut self) -> Result<String, Error> {
        let n = self.count("string", 100_000)?;
        let units: Vec<u16> = self.take(n * 2)?.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16(&units).map_err(|_| Error("track.1s has an invalid UTF-16LE string".into()))
    }
}

const NEW_OBJECT: u16 = 18346;
const OBJECT_REFERENCE: u16 = 18363;
const NEW_FIELD: u16 = 10154;
const FIELD_REFERENCE: u16 = 10171;

#[derive(Default)]
struct Registry { objects: HashMap<u16, Arc<Obj>>, fields: HashMap<u16, Field> }

impl Registry {
    fn object(&mut self, c: &mut Cursor) -> Result<Arc<Obj>, Error> {
        let at = c.at;
        let marker = c.u16()?;
        if marker == OBJECT_REFERENCE {
            let id = c.u16()?;
            return self.objects.get(&id).cloned().ok_or_else(|| Error(format!("unknown object reference {id}")));
        }
        if marker != NEW_OBJECT { return Err(Error(format!("0x{at:x} is not a KartObject (marker 0x{marker:x})"))); }
        let stamp = c.u32()?;
        let id = c.u16()?;
        if self.objects.contains_key(&id) { return Err(Error(format!("duplicate object index {id}"))); }
        let value = Arc::new(self.decode(stamp, c)?);
        self.objects.insert(id, value.clone());
        Ok(value)
    }

    fn optional_object(&mut self, c: &mut Cursor) -> Result<Option<Arc<Obj>>, Error> {
        if c.flag()? { self.object(c).map(Some) } else { Ok(None) }
    }

    fn field(&mut self, c: &mut Cursor, decode: fn(&mut Registry, &mut Cursor) -> Result<Field, Error>) -> Result<Field, Error> {
        let at = c.at;
        let marker = c.u16()?;
        if marker == FIELD_REFERENCE {
            let id = c.u16()?;
            return self.fields.get(&id).cloned().ok_or_else(|| Error(format!("0x{at:x}: unknown field reference {id}")));
        }
        if marker != NEW_FIELD { return Err(Error(format!("0x{at:x} is not an indexed field"))); }
        let id = c.u16()?;
        if self.fields.contains_key(&id) { return Err(Error(format!("duplicate field index {id}"))); }
        let value = decode(self, c)?;
        self.fields.insert(id, value.clone());
        Ok(value)
    }

    fn xml_field(&mut self, c: &mut Cursor) -> Result<Arc<Xml>, Error> {
        match self.field(c, |_, c| Ok(Field::Xml(Arc::new(xml(c, 0, &mut (0, 0))?))))? {
            Field::Xml(x) => Ok(x),
            _ => Err(Error("a property field is not XML".into())),
        }
    }

    fn decode(&mut self, stamp: u32, c: &mut Cursor) -> Result<Obj, Error> {
        Ok(match stamp {
            687408536 => return Err(Error("a TrackContainer inside the scene".into())),
            235340604 => Obj::Node(Arc::new(self.node(c, "Relement")?)),
            282329986 | 352060408 => {
                let class = if stamp == 282329986 { "ReTriList" } else { "ReTriStrip" };
                let mut node = self.node(c, class)?;
                c.f32()?; // sortDepthBias
                match self.field(c, vertex_data)? {
                    Field::Vertex(v) => node.vertex_data = Some(v),
                    _ => return Err(Error("vertex data field of another type".into())),
                }
                Obj::Node(Arc::new(node))
            }
            422184006 => {
                let mut node = self.node(c, "ReToonRigid")?;
                c.f32()?;
                self.field(c, toon_geometry)?;
                node.has_rigid_geometry = true;
                Obj::Node(Arc::new(node))
            }
            413074498 => { let node = self.node(c, "ReBillboard")?; c.u32()?; Obj::Node(Arc::new(node)) }
            217187072 => {
                let node = self.node(c, "ReCamera")?;
                c.u8()?; c.f32()?; self.optional_object(c)?; c.f32()?; self.optional_object(c)?; c.f32()?; self.optional_object(c)?;
                Obj::Node(Arc::new(node))
            }
            424870988 => { let (name, property) = self.track_object(c)?; Obj::TrackObject { kind: "TrackObject", name, property } }
            131990089 => self.road(c)?,
            444138646 => self.texture(c)?,
            593036619 => { c.u8()?; c.u32()?; c.u32()?; c.u8()?; c.u32()?; c.u8()?; Obj::Other }
            842597957 => Obj::Backface { cull: c.u32()? },
            441844882 => {
                for _ in 0..4 { c.u32()?; }
                c.f32()?; c.u8()?; c.u32()?;
                for _ in 0..4 { self.optional_object(c)?; }
                Obj::Other
            }
            501810396 => { c.u32()?; c.u8()?; Obj::Other }
            525010172 => { c.u8()?; Obj::Other }
            530318597 => { c.skip(2 + 9 * 4)?; Obj::Other }
            575341866 => {
                let base = controller_base(c)?;
                let position = if c.flag()? { Some(self.vec_keys(c)?) } else { None };
                let rotation = if c.flag()? { Some(self.rot_keys(c)?) } else { None };
                let scale = if c.flag()? { Some(self.vec_keys(c)?) } else { None };
                let mut first_last_cache = [0u32; 6];
                for word in &mut first_last_cache { *word = c.u32()?; }
                Obj::Prs(PrsController { base, position, rotation, scale, first_last_cache })
            }
            621610343 => { controller_base(c)?; self.field(c, |_, c| fixed_keys(c, "visibility", 5))?; Obj::Other }
            805242411 => { controller_base(c)?; self.field(c, |_, c| float_keys(c))?; Obj::Other }
            615187808 => { controller_base(c)?; self.field(c, |_, c| fixed_keys(c, "integer", 8))?; Obj::Other }
            812058164 => { controller_base(c)?; self.field(c, |_, c| sized_keys(c, "color", [16, 8, 20, 8]))?; Obj::Other }
            820577851 => { controller_base(c)?; self.field(c, morph_keys)?; Obj::Other }
            706020803 => {
                controller_base(c)?;
                if c.flag()? { self.field(c, vector_keys)?; }
                if c.flag()? { self.field(c, |_, c| float_keys(c))?; }
                c.u32()?; c.u32()?; c.u16()?; c.u32()?; c.u16()?; c.skip(5)?;
                Obj::Other
            }
            833422914 => { c.string()?; Obj::Other }
            430572673 => { c.u32()?; c.u32()?; c.u32()?; c.f32()?; c.f32()?; c.f32()?; Obj::Other }
            178782927 => self.placed(c, "ToDummy", false)?,
            486016144 => {
                let (name, property) = self.track_object(c)?;
                c.skip(5 * 12 + 4)?;
                Obj::TrackObject { kind: "ToBlackPlane", name, property }
            }
            289407886 => { let (name, property) = self.track_object(c)?; c.skip(3 * 4 + 3 * 4)?; Obj::TrackObject { kind: "ToMinimap", name, property } }
            347472849 => self.placed(c, "ToItemCube", true)?,
            177078963 => self.placed(c, "ToLucci", true)?,
            131334736 => { let (name, property) = self.mesh(c)?; Obj::TrackObject { kind: "ToMesh", name, property } }
            425395282 => { let (name, property) = self.mesh(c)?; c.string()?; Obj::TrackObject { kind: "ToEventMesh", name, property } }
            778110432 => {
                let (name, property) = self.track_object(c)?;
                let pose = Pose { basis: [c.vec3()?, c.vec3()?, c.vec3()?], position: c.vec3()?, scale: c.vec3()? };
                let object = match &*self.object(c)? { Obj::Node(node) => Some(node.clone()), _ => None };
                c.u32()?; // instanceOrdinal
                Obj::Movable(Movable { name, property, pose, object })
            }
            _ => return Err(Error(format!("unsupported ClassStamp 0x{stamp:x}"))),
        })
    }

    /// formats.js xr + yH: name, children, transform, bounds, slots, additional property.
    fn node(&mut self, c: &mut Cursor, class: &'static str) -> Result<Node, Error> {
        let name = c.string()?;
        let n = c.count("scene children", 1_000_000)?;
        let mut children = Vec::with_capacity(n);
        for i in 0..n {
            match &*self.object(c)? {
                Obj::Node(child) => children.push(child.clone()),
                _ => return Err(Error(format!("{class} child[{i}] is not a Relement"))),
            }
        }
        let transform = [c.vec3()?, c.vec3()?, c.vec3()?];
        let position = c.vec3()?;
        let scale = c.vec3()?;
        c.skip(24)?; // bounds0
        c.u8()?; c.u32()?; // serializedBoundsOverride, cullingTraversalMode
        c.skip(24)?; // bounds1
        c.f32()?; c.u8()?; // rawScalar, nodeEnabled
        let mut slots: [Option<Arc<Obj>>; 11] = Default::default();
        for slot in &mut slots { *slot = self.optional_object(c)?; }
        let additional_property = if c.flag()? { Some(self.xml_field(c)?) } else { None };
        Ok(Node { class, name, children, transform, position, scale, slots, vertex_data: None, has_rigid_geometry: false, additional_property })
    }

    fn vec_keys(&mut self, c: &mut Cursor) -> Result<Arc<VecKeys>, Error> {
        match self.field(c, vector_keys)? {
            Field::Vec(keys) => Ok(keys),
            _ => Err(Error("a vector key field is of another type".into())),
        }
    }

    fn rot_keys(&mut self, c: &mut Cursor) -> Result<Arc<RotKeys>, Error> {
        match self.field(c, rotation_keys)? {
            Field::Rot(keys) => Ok(keys),
            _ => Err(Error("a rotation key field is of another type".into())),
        }
    }

    /// formats.js k4: name and an optional property.
    fn track_object(&mut self, c: &mut Cursor) -> Result<(String, Option<Arc<Xml>>), Error> {
        let name = c.string()?;
        let property = if c.flag()? { Some(self.xml_field(c)?) } else { None };
        Ok((name, property))
    }

    /// formats.js bu: a track object with a transform and, for some classes, an instance ordinal.
    fn placed(&mut self, c: &mut Cursor, kind: &'static str, ordinal: bool) -> Result<Obj, Error> {
        let (name, property) = self.track_object(c)?;
        c.skip(5 * 12)?;
        if ordinal { c.u32()?; }
        Ok(Obj::TrackObject { kind, name, property })
    }

    /// formats.js KG (ToMesh).
    fn mesh(&mut self, c: &mut Cursor) -> Result<(String, Option<Arc<Xml>>), Error> {
        let object = self.track_object(c)?;
        let n = c.u16()? as usize;
        c.skip(n * 2)?;
        let positions = c.u16()? as usize;
        c.skip(positions * 12)?;
        Ok(object)
    }

    /// formats.js vH (ToRoad).
    fn road(&mut self, c: &mut Cursor) -> Result<Obj, Error> {
        let (name, _) = self.track_object(c)?;
        let cyclic = c.u8()? != 0;
        let n = c.count("ToRoad records", 1_000_000)?;
        let mut records = Vec::with_capacity(n);
        for _ in 0..n {
            let name = c.string()?;
            let count = c.count("ToRoad positions", 1_000_000)?;
            let positions = c.vec3s(count)?;
            let gates = c.count("ToRoad gates", 1_000_000)?;
            let gate_indices = (0..gates).map(|_| Ok([c.u16()?, c.u16()?, c.u16()?])).collect::<Result<_, Error>>()?;
            let surface = c.string()?;
            let surfaces = c.count("ToRoad surfaces", 1_000_000)?;
            c.skip(surfaces * 6)?;
            let frames = c.count("ToRoad frames", 1_000_000)?;
            let frames = (0..frames).map(|_| Ok(RoadFrame { position: c.vec3()?, stored_forward: c.vec3()?, up: c.vec3()? })).collect::<Result<_, Error>>()?;
            records.push(RoadRecord { name, positions, gate_indices, surface, frames });
        }
        Ok(Obj::Road(Road { name, cyclic, records }))
    }

    /// formats.js EH (TexProperty).
    fn texture(&mut self, c: &mut Cursor) -> Result<Obj, Error> {
        c.u32()?; // textureOp
        let name = if c.flag()? {
            match self.field(c, |_, c| Ok(Field::Text(Arc::new(c.string()?))))? {
                Field::Text(t) => Some(t),
                _ => return Err(Error("texture name field of another type".into())),
            }
        } else { None };
        c.skip(6 * 4)?; // address U/V, filters, anisotropy
        for _ in 0..5 { self.optional_object(c)?; } // uv controllers
        c.f32()?; // scalar
        self.optional_object(c)?; // alpha controller
        let property = if c.flag()? { Some(self.xml_field(c)?) } else { None };
        Ok(Obj::Texture(Texture { name, property }))
    }
}

/// formats.js L6: binary XML.
fn xml(c: &mut Cursor, depth: u32, totals: &mut (u32, u32)) -> Result<Xml, Error> {
    totals.0 += 1;
    if depth > 128 || totals.0 > 1_000_000 { return Err(Error("binary XML is too deep or too large".into())); }
    let name = c.string()?;
    let text = c.string()?;
    let n = c.count("XML attributes", 100_000)? as u32;
    totals.1 += n;
    if totals.1 > 10_000_000 { return Err(Error("binary XML has too many attributes".into())); }
    let attributes = (0..n).map(|_| Ok((c.string()?, c.string()?))).collect::<Result<_, Error>>()?;
    let kids = c.count("XML children", 1_000_000)?;
    let children = (0..kids).map(|_| xml(c, depth + 1, totals)).collect::<Result<_, Error>>()?;
    Ok(Xml { name, text, attributes, children })
}

/// formats.js XG: mesh vertex data.
fn vertex_data(registry: &mut Registry, c: &mut Cursor) -> Result<Field, Error> {
    let n = c.count16("mesh vertices", 65535)?;
    let positions = if c.flag()? { Some(c.vec3s(n)?) } else { None };
    if c.flag()? { c.skip(n * 12)?; } // normals
    if c.flag()? { c.skip(n * 4)?; } // diffuse colors
    let sets = c.count16("UV sets per vertex", 16)?;
    let uvs = (0..n).map(|_| (0..sets).map(|_| c.vec2()).collect()).collect::<Result<_, Error>>()?;
    registry.optional_object(c)?;
    let k = c.count16("mesh indices", 65535)?;
    let indices = (0..k).map(|_| c.u16()).collect::<Result<_, Error>>()?;
    Ok(Field::Vertex(Arc::new(VertexData { positions, uvs, indices })))
}

/// formats.js CH: toon rigid geometry (read and dropped).
fn toon_geometry(_: &mut Registry, c: &mut Cursor) -> Result<Field, Error> {
    let positions = c.count("toon vertices", 1_000_000)?; c.skip(positions * 12)?;
    let normals = c.count("toon normals", 1_000_000)?; c.skip(normals * 12)?;
    let uvs = c.count("toon UVs", 1_000_000)?; c.skip(uvs * 12)?;
    let faces = c.count("toon faces", 1_000_000)?; c.skip(faces * 20)?;
    Ok(Field::Unused)
}

/// formats.js L4: controller base.
fn controller_base(c: &mut Cursor) -> Result<ControllerBase, Error> {
    c.u32()?; // controllerBaseWord0
    let cycle_mode = c.u32()?;
    c.skip(2 * 4)?; // readerDiscardedWords
    let frequency = c.f32()?;
    let phase_word = c.u32()?;
    let start_time_word = c.u32()?;
    let stop_time_word = c.u32()?;
    Ok(ControllerBase { cycle_mode, frequency, phase_word, start_time_word, stop_time_word })
}

/// formats.js D6: record size by key type.
fn key_track(c: &mut Cursor, label: &str, sizes: [usize; 4]) -> Result<KeyTrack, Error> {
    let kind = c.u32()?;
    let n = c.count(label, 1_000_000)?;
    let Some(&record_size) = sizes.get(kind as usize) else { return Err(Error(format!("{label} key type {kind} has no reader"))) };
    Ok(KeyTrack { kind, record_size, bytes: c.take(n * record_size)?.to_vec() })
}

fn sized_keys(c: &mut Cursor, label: &str, sizes: [usize; 4]) -> Result<Field, Error> {
    key_track(c, label, sizes)?;
    Ok(Field::Unused)
}

/// formats.js Q5.
fn float_track(c: &mut Cursor) -> Result<KeyTrack, Error> { key_track(c, "float keys", [16, 8, 20, 8]) }
fn float_keys(c: &mut Cursor) -> Result<Field, Error> { float_track(c)?; Ok(Field::Unused) }

/// Visibility and integer keys: type must be 3.
fn fixed_keys(c: &mut Cursor, label: &str, size: usize) -> Result<Field, Error> {
    let kind = c.u32()?;
    if kind != 3 { return Err(Error(format!("{label} key type {kind} has no reader"))); }
    let n = c.count(label, 1_000_000)?;
    c.skip(n * size)?;
    Ok(Field::Unused)
}

/// formats.js Ep.
fn vector_keys(_: &mut Registry, c: &mut Cursor) -> Result<Field, Error> {
    let kind = c.u32()?;
    let n = c.count("vector keys", 1_000_000)?;
    if kind == 5 {
        c.skip(4 * 4)?;
        for _ in 0..3 { float_track(c)?; }
        return Ok(Field::Vec(Arc::new(VecKeys::Components)));
    }
    let Some(&record_size) = [40usize, 16, 28, 16].get(kind as usize) else { return Err(Error(format!("vector key type {kind} has no reader"))) };
    Ok(Field::Vec(Arc::new(VecKeys::Records(KeyTrack { kind, record_size, bytes: c.take(n * record_size)?.to_vec() }))))
}

/// formats.js zH.
fn rotation_keys(_: &mut Registry, c: &mut Cursor) -> Result<Field, Error> {
    let kind = c.u32()?;
    let n = c.count("rotation keys", 1_000_000)?;
    if kind == 4 {
        c.skip(5 * 4)?;
        let axes = [float_track(c)?, float_track(c)?, float_track(c)?];
        return Ok(Field::Rot(Arc::new(RotKeys::Composite { axes })));
    }
    let Some(&record_size) = [20usize, 20, 32, 20].get(kind as usize) else { return Err(Error(format!("rotation key type {kind} has no reader"))) };
    Ok(Field::Rot(Arc::new(RotKeys::Records(KeyTrack { kind, record_size, bytes: c.take(n * record_size)?.to_vec() }))))
}

/// formats.js VH: morph records.
fn morph_keys(registry: &mut Registry, c: &mut Cursor) -> Result<Field, Error> {
    let n = c.count("morph records", 1_000_000)?;
    for _ in 0..n {
        let v = c.u16()? as usize;
        if c.flag()? { c.skip(v * 12)?; }
        if c.flag()? { c.skip(v * 12)?; }
        if c.flag()? { c.skip(v * 4)?; }
        if c.flag()? { c.skip(v * 8)?; }
        registry.field(c, |_, c| float_keys(c))?;
    }
    Ok(Field::Unused)
}

/// formats.js y9 + fH: the root TrackContainer.
pub fn parse(bytes: &[u8]) -> Result<TrackContainer, Error> {
    let mut c = Cursor { data: bytes, at: 0 };
    let mut registry = Registry::default();
    if c.u16()? != NEW_OBJECT { return Err(Error("track.1s does not start with a new object".into())); }
    let stamp = c.u32()?;
    c.u16()?; // id
    if stamp != 687408536 { return Err(Error(".1s root is not a TrackContainer".into())); }
    let name = c.string()?;
    let scene = match &*registry.object(&mut c)? {
        Obj::Node(n) => n.clone(),
        _ => return Err(Error("TrackContainer's scene is not a Relement".into())),
    };
    let n = c.count("TrackObject", 1_000_000)?;
    let mut objects = Vec::with_capacity(n);
    for _ in 0..n {
        let object = registry.object(&mut c)?;
        if !matches!(&*object, Obj::TrackObject { .. } | Obj::Movable(_) | Obj::Road(_)) {
            return Err(Error("TrackContainer holds an invalid TrackObject".into()));
        }
        objects.push(object);
    }
    if c.at != bytes.len() { return Err(Error(format!("{} bytes left after the .1s root", bytes.len() - c.at))); }
    Ok(TrackContainer { name, scene, objects })
}
