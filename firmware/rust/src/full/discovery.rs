use super::{delay, now, portal, watchdog};
use alloc::{format, string::String, vec::Vec};
const QUESTION: &[u8] = b"FD\0\0\0\x01\0\0\0\0\0\0\x0b_flightdeck\x04_tcp\x05local\0\0\x0c\0\x01";
fn be(b: &[u8], i: usize) -> Option<u16> {
    Some(u16::from_be_bytes(b.get(i..i + 2)?.try_into().ok()?))
}
fn name(p: &[u8], mut pos: usize, out: &mut Vec<u8>) -> Option<usize> {
    out.clear();
    let mut low = pos;
    let mut next = None;
    let mut jumps = 0;
    loop {
        let len = *p.get(pos)? as usize;
        if len & 192 == 192 {
            let to = (be(p, pos)? & 16383) as usize;
            jumps += 1;
            if jumps > 16 || to >= low {
                return None;
            }
            next.get_or_insert(pos + 2);
            pos = to;
            low = to;
            continue;
        }
        pos += 1;
        if len == 0 {
            return Some(next.unwrap_or(pos));
        }
        if len > 63 || out.len() + len + 1 > 255 {
            return None;
        }
        if !out.is_empty() {
            out.push(b'.')
        }
        out.extend(p.get(pos..pos + len)?.iter().map(u8::to_ascii_lowercase));
        pos += len;
    }
}
fn answer(p: &[u8]) -> Option<u16> {
    if !(12..=1500).contains(&p.len()) || p[2] & 0xf8 != 0x80 || p[3] & 15 != 0 {
        return None;
    }
    let qs = be(p, 4)?;
    let rs = be(p, 6)? as usize + be(p, 8)? as usize + be(p, 10)? as usize;
    if qs > 4 || rs > 24 {
        return None;
    }
    let mut label = Vec::new();
    let mut at = 12;
    for _ in 0..qs {
        at = name(p, at, &mut label)? + 4;
    }
    for _ in 0..rs {
        at = name(p, at, &mut label)?;
        let n = be(p, at + 8)? as usize;
        let body = at + 10;
        if body + n > p.len() {
            return None;
        }
        let suffix = b"._flightdeck._tcp.local";
        if be(p, at)? == 33
            && be(p, at + 2)? & 32767 == 1
            && n >= 7
            && label.len() > suffix.len()
            && label.ends_with(suffix)
        {
            return be(p, body + 4).filter(|&port| port != 0);
        }
        at = body + n;
    }
    None
}
pub fn reply(q: &mut [u8; 540], n: usize, ip: u32) -> usize {
    if !(17..=512).contains(&n) || q[2] & 248 != 0 || q[4] != 0 || q[5] != 1 {
        return 0;
    }
    let mut end = 12;
    while end < n && q[end] != 0 {
        if q[end] > 63 {
            return 0;
        }
        end += 1 + q[end] as usize
    }
    end += 5;
    if end > n {
        return 0;
    }
    let ours = q[end - 4..end - 2] == [0, 1];
    q[2] = 132 | (q[2] & 1);
    q[3] = 128;
    q[6..12].fill(0);
    q[7] = ours as u8;
    if !ours {
        return end;
    }
    q[end..end + 12].copy_from_slice(&[192, 12, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4]);
    q[end + 12..end + 16].copy_from_slice(&ip.to_le_bytes());
    end + 16
}
use super::driver::{fd_ip, fd_subnet};
pub(crate) use super::driver::{fd_recv, fd_send, fd_udp_begin, fd_udp_stop};
pub fn find(buf: &mut [u8; 2048]) -> Vec<String> {
    let mut found = Vec::new();
    #[cfg(feature = "bench")]
    if super::scripted() {
        unsafe { super::bench::fd_seek_delay() }
        return found;
    }
    if !unsafe { fd_udp_begin(0, 53535) } {
        return found;
    }
    let (our, mask) = unsafe { (fd_ip(), fd_subnet()) };
    let start = now();
    let mut asked = None;
    while found.len() < 3 && now().wrapping_sub(start) < 1300 {
        if asked.is_none_or(|t| now().wrapping_sub(t) > 400) {
            asked = Some(now());
            unsafe {
                fd_send(
                    0,
                    u32::from_le_bytes([224, 0, 0, 251]),
                    5353,
                    QUESTION.as_ptr(),
                    QUESTION.len(),
                )
            }
        }
        let mut ip = 0;
        let mut port = 0;
        let n = unsafe { fd_recv(0, buf.as_mut_ptr(), 600, &mut ip, &mut port) };
        if n <= 0 {
            watchdog();
            portal::run();
            delay(10);
            continue;
        }
        if mask == 0 || (our ^ ip) & mask != 0 {
            continue;
        }
        if let Some(p) = answer(&buf[..n as usize]) {
            let [a, b, c, d] = ip.to_le_bytes();
            let address = format!("{a}.{b}.{c}.{d}:{p}");
            if !found.contains(&address) {
                found.push(address)
            }
        }
    }
    unsafe { fd_udp_stop(0) }
    found
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dns() {
        let mut q = [0; 540];
        q[..40].copy_from_slice(QUESTION);
        assert_eq!(reply(&mut q, 40, 1), 40);
        q[..40].copy_from_slice(QUESTION);
        q[37] = 1;
        assert_eq!(reply(&mut q, 40, 1), 56);
        assert_eq!(&q[52..56], &[1, 0, 0, 0]);
        let mut p = QUESTION.to_vec();
        p[2] = 128;
        p[7] = 1;
        p.extend([192, 40]);
        assert!(answer(&p).is_none());
        for n in 0..40 {
            assert!(answer(&p[..n]).is_none())
        }
    }
}
