//! codecs/binary-xml.ts decodeBinaryXml: the game's binary XML (BML), a tree of nodes with text, attributes and children, every string
//! a u32 length in UTF-16 code units and then those units, little endian.
use super::rho::Error;

#[derive(Debug)]
pub struct BmlNode { pub name: String, pub text: String, pub attributes: Vec<(String, String)>, pub children: Vec<BmlNode> }

impl BmlNode {
    pub fn attribute(&self, name: &str) -> Option<&str> { self.attributes.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str()) }
}

struct Reader<'a> { bytes: &'a [u8], at: usize, nodes: usize, attributes: usize }

fn fail<T>(message: &str) -> Result<T, Error> { Err(Error(message.to_owned())) }

impl Reader<'_> {
    fn uint32(&mut self) -> Result<u32, Error> {
        let Some(chunk) = self.bytes.get(self.at..self.at + 4) else { return fail("BML integer is incomplete") };
        self.at += 4;
        Ok(u32::from_le_bytes(chunk.try_into().expect("four bytes")))
    }

    fn string(&mut self) -> Result<String, Error> {
        let characters = self.uint32()? as usize;
        if characters > 1_000_000 { return fail("BML string is over the limit"); }
        let Some(chunk) = self.bytes.get(self.at..self.at + characters * 2) else { return fail("BML string is incomplete") };
        self.at += characters * 2;
        let units: Vec<u16> = chunk.chunks_exact(2).map(|u| u16::from_le_bytes([u[0], u[1]])).collect();
        String::from_utf16(&units).map_err(|_| Error("BML string is not valid UTF-16".to_owned()))
    }

    fn node(&mut self, depth: usize) -> Result<BmlNode, Error> {
        self.nodes += 1;
        if depth > 128 || self.nodes > 1_000_000 { return fail("BML tree is too deep or too large"); }
        let name = self.string()?;
        let text = self.string()?;
        let attribute_count = self.uint32()? as usize;
        self.attributes += attribute_count;
        if attribute_count > 100_000 || self.attributes > 10_000_000 { return fail("BML attributes are over the limit"); }
        let mut attributes = Vec::with_capacity(attribute_count);
        for _ in 0..attribute_count { let key = self.string()?; attributes.push((key, self.string()?)); }
        let child_count = self.uint32()? as usize;
        if child_count > 1_000_000 { return fail("BML children are over the limit"); }
        let mut children = Vec::with_capacity(child_count);
        for _ in 0..child_count { children.push(self.node(depth + 1)?); }
        Ok(BmlNode { name, text, attributes, children })
    }
}

pub fn decode(bytes: &[u8]) -> Result<BmlNode, Error> {
    let mut reader = Reader { bytes, at: 0, nodes: 0, attributes: 0 };
    let root = reader.node(0)?;
    if reader.at != bytes.len() { return fail("BML has undecoded data at its end"); }
    Ok(root)
}
