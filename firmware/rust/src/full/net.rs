#[cfg(feature = "bench")]
use super::{bench, scripted};
use super::{c, delay, now, watchdog};
use alloc::{format, string::String, vec::Vec};

pub fn safe(s: &str) -> bool {
    s.as_bytes()
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"https://"))
}
pub fn bare(s: &str) -> &str {
    if safe(s) { &s[8..] } else { s }
}
pub fn split(s: &str) -> Option<(&str, u16)> {
    let tls = safe(s);
    let addr = bare(s);
    let (host, port) = match addr.split_once(':') {
        Some((h, p)) if p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()) => {
            (h, p.parse().ok()?)
        }
        Some(_) => return None,
        None => (addr, if tls { 443 } else { 8770 }),
    };
    if host.is_empty()
        || host.len() > 64
        || port == 0
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return None;
    }
    if tls
        && host
            .rsplit_once('.')
            .is_none_or(|(_, suffix)| suffix.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    Some((host, port))
}
#[derive(Default)]
pub struct Reply {
    pub code: i32,
    pub length: Option<usize>,
    lines: usize,
    total: usize,
    line: Vec<u8>,
    cut: bool,
}
impl Reply {
    fn take(&mut self, b: u8) -> Option<bool> {
        self.total += 1;
        if self.total > 2048 {
            return None;
        }
        if b != b'\n' {
            if self.line.len() < 47 {
                self.line.push(b)
            } else {
                self.cut = true
            }
            return Some(false);
        }
        if !self.cut && self.line.last() == Some(&b'\r') {
            self.line.pop();
        }
        let l = &self.line;
        if self.lines == 0 {
            if l.len() < 12
                || !l.starts_with(b"HTTP/1.")
                || !l[7].is_ascii_digit()
                || l[8] != b' '
                || !l[9..12].iter().all(u8::is_ascii_digit)
                || l.len() > 12 && l[12] != b' '
            {
                return None;
            }
            self.code = core::str::from_utf8(&l[9..12]).ok()?.parse().ok()?;
        } else if l.is_empty() {
            return Some(true);
        } else if self.lines >= 48 {
            return None;
        } else if l
            .get(..15)
            .is_some_and(|s| s.eq_ignore_ascii_case(b"content-length:"))
        {
            let n = core::str::from_utf8(&l[15..])
                .ok()?
                .trim_matches([' ', '\t']);
            if self.cut || n.len() > 9 || !n.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let n = n.parse().ok()?;
            if self.length.is_some_and(|old| old != n) {
                return None;
            }
            self.length = Some(n);
        }
        self.line.clear();
        self.lines += 1;
        self.cut = false;
        Some(false)
    }
}
use super::driver::{
    fd_available, fd_connect, fd_connected, fd_read, fd_read_byte, fd_resolve, fd_stop, fd_tls,
    fd_write_socket,
};
#[derive(Copy, Clone)]
pub struct Cable(pub u8);
pub const SERVER: Cable = Cable(0);
pub const CARRIER: Cable = Cable(1);
pub const REQUEST: Cable = Cable(2);
impl Cable {
    pub fn stop(self) {
        #[cfg(feature = "bench")]
        if scripted() {
            return unsafe { bench::fd_cut_line(self.0) };
        }
        unsafe { fd_stop(self.0) }
    }
    pub fn connected(self) -> bool {
        #[cfg(feature = "bench")]
        if scripted() {
            return self.0 == 0 && unsafe { bench::fd_open_line() };
        }
        unsafe { fd_connected(self.0) }
    }
    pub fn available(self) -> usize {
        #[cfg(feature = "bench")]
        if scripted() {
            return if self.0 == 0 {
                (unsafe { bench::fd_pending() }) as usize
            } else {
                0
            };
        }
        unsafe { fd_available(self.0) }.max(0) as usize
    }
    pub fn read(self, buf: &mut [u8]) -> usize {
        #[cfg(feature = "bench")]
        if scripted() {
            return unsafe { bench::fd_pull(buf.as_mut_ptr(), buf.len()) } as usize;
        }
        unsafe { fd_read(self.0, buf.as_mut_ptr(), buf.len()) }.max(0) as usize
    }
    pub fn say(self, text: &str, ms: u32) -> bool {
        unsafe { fd_write_socket(self.0, text.as_ptr(), text.len(), ms) == text.len() }
    }
    fn byte(self, start: u32, ms: u32) -> Option<u8> {
        while now().wrapping_sub(start) < ms {
            let b = unsafe { fd_read_byte(self.0) };
            if b >= 0 {
                return Some(b as u8);
            }
            if !self.connected() && self.available() == 0 {
                return None;
            }
            delay(1)
        }
        None
    }
    pub fn open(self, address: &str, path: &str, ms: u32, upgrade: bool) -> Option<Reply> {
        self.stop();
        let result = self.dial(address, path, ms, upgrade);
        if result.is_none() {
            self.stop()
        }
        result
    }
    fn dial(self, address: &str, path: &str, ms: u32, upgrade: bool) -> Option<Reply> {
        #[cfg(feature = "bench")]
        if scripted() {
            let code = unsafe { bench::fd_dial(c(path).as_ptr(), ms) };
            return Some(Reply {
                code,
                ..Reply::default()
            });
        }
        let (host, port) = split(address)?;
        let host = c(host);
        if safe(address) {
            let mut ip = 0;
            if !unsafe { fd_resolve(host.as_ptr(), &mut ip) } {
                return None;
            }
            let opened = unsafe { fd_tls(self.0, ip, host.as_ptr(), port, 4, 6) };
            watchdog();
            if !opened {
                return None;
            }
        } else if !unsafe { fd_connect(self.0, host.as_ptr(), port, ms) } {
            return None;
        }
        let version = if upgrade {
            "HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: flightdeck-wall"
        } else {
            "HTTP/1.0"
        };
        if !self.say(
            &format!("GET {path} {version}\r\nHost: {}\r\n\r\n", bare(address)),
            ms,
        ) {
            return None;
        }
        let mut reply = Reply::default();
        let start = now();
        while !reply.take(self.byte(start, ms)?)? {}
        Some(reply)
    }
}
pub fn get(address: &str, path: &str, limit: usize, ms: u32) -> (i32, String) {
    #[cfg(feature = "bench")]
    if scripted() {
        let code = unsafe { bench::fd_dial(c(path).as_ptr(), ms) };
        return (code, "0123456789abcdef0123456789abcdef".into());
    }
    let result = (|| {
        let r = REQUEST.open(address, path, ms, false)?;
        let mut body = Vec::new();
        if limit != 0 && r.code == 200 {
            let n = r.length.filter(|&n| n <= limit)?;
            let start = now();
            for _ in 0..n {
                body.push(REQUEST.byte(start, ms)?);
            }
        }
        Some((r.code, String::from_utf8(body).ok()?))
    })();
    REQUEST.stop();
    result.unwrap_or((-1, String::new()))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn addresses() {
        assert_eq!(split("foo.local"), Some(("foo.local", 8770)));
        assert_eq!(split("HTTPS://wall.test"), Some(("wall.test", 443)));
        for bad in [
            "https://127.0.0.1",
            "host:0",
            "a:65536",
            "x\r\n",
            "https://host",
            "http://host",
            "https://a.test/a",
        ] {
            assert!(split(bad).is_none())
        }
    }
    #[test]
    fn headers() {
        let parse = |b: &[u8]| {
            let mut r = Reply::default();
            for &x in b {
                if r.take(x)? {
                    return Some((r.code, r.length));
                }
            }
            None
        };
        assert_eq!(
            parse(b"HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nok"),
            Some((200, Some(2)))
        );
        for s in [
            "HTTP/1.0 200\nContent-Length: 4\nContent-Length: 5\n\n",
            "HTTP/1.0 200 X\nContent-length: -1\n\n",
            "HTTP/1.1 101",
            "HTTP/1.0 2000\n\n",
        ] {
            assert!(parse(s.as_bytes()).is_none())
        }
    }
}
