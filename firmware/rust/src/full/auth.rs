use alloc::{format, string::String};
use core::fmt::Write;
pub type Key = [u8; 32];

use super::driver::{fd_hash, fd_hash_add, fd_hash_end, fd_hash_start, fd_hash_stop};
pub fn hash(bytes: &[u8]) -> Option<Key> {
    let mut out = [0; 32];
    unsafe { fd_hash(bytes.as_ptr(), bytes.len(), out.as_mut_ptr()) }.then_some(out)
}
pub fn same(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut different = 0;
    for (&x, &y) in a.iter().zip(b) {
        different |= core::hint::black_box(x ^ y)
    }
    different == 0
}
pub fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(s, "{b:02x}");
    }
    s
}
pub fn is_hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}
pub fn pad<const N: usize>(key: &Key, byte: u8) -> [u8; N] {
    let mut p = [byte; N];
    for (x, k) in p.iter_mut().zip(key) {
        *x ^= k
    }
    p
}
fn outer(key: &Key, inside: Key) -> Option<Key> {
    let mut b = pad::<96>(key, 0x5c);
    b[64..].copy_from_slice(&inside);
    hash(&b)
}
pub fn hmac(key: &Key, text: &[u8]) -> Option<Key> {
    if text.len() > 320 {
        return None;
    }
    let mut b = pad::<384>(key, 0x36);
    b[64..64 + text.len()].copy_from_slice(text);
    outer(key, hash(&b[..64 + text.len()])?)
}
pub fn sign(key: &Key, path: &mut String) -> bool {
    if path.len() + 70 > 320 {
        return false;
    }
    let Some(mac) = hmac(key, path.as_bytes()) else {
        return false;
    };
    path.push_str("&sig=");
    path.push_str(&hex(&mac));
    true
}
pub fn keys(key: &Key, id: &str, nonce: &str, mine: &str) -> Option<(Key, Key)> {
    if !is_hex(id, 6) || !is_hex(nonce, 32) || !is_hex(mine, 16) {
        return None;
    }
    let derive = |label| hmac(key, format!("{label}\n{id}\n{nonce}\n{mine}").as_bytes());
    Some((derive("server")?, derive("session")?))
}

pub struct Digest(());
impl Digest {
    pub fn start() -> Option<Self> {
        unsafe { fd_hash_start() }.then_some(Self(()))
    }
    pub fn add(&mut self, bytes: &[u8]) -> Option<()> {
        unsafe { fd_hash_add(bytes.as_ptr(), bytes.len()) }.then_some(())
    }
    pub fn finish(self) -> Option<Key> {
        let mut out = [0; 32];
        unsafe { fd_hash_end(out.as_mut_ptr()) }.then_some(out)
    }
    pub fn tag(key: &Key, number: u32, head: &[u8]) -> Option<Self> {
        let mut d = Self::start()?;
        d.add(&pad::<64>(key, 0x36))?;
        d.add(&number.to_le_bytes())?;
        d.add(head)?;
        Some(d)
    }
    pub fn seal(self, key: &Key) -> Option<[u8; 16]> {
        Some(outer(key, self.finish()?)?[..16].try_into().ok()?)
    }
}
impl Drop for Digest {
    fn drop(&mut self) {
        unsafe { fd_hash_stop() }
    }
}
