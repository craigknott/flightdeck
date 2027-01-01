use super::{c, delay, discovery, net, now, random, text};
use alloc::{format, string::String, vec, vec::Vec};
use core::{cell::UnsafeCell, ffi::c_void, fmt::Write};
const FORM_TIMEOUT_MS: u32 = 12_000;
const PAGE: &[u8] = include_bytes!("../../../wall/src/page.html");
pub const NAME: &str = "Flightdeck-Setup";
#[derive(Default)]
pub struct Wish {
    pub ssid: String,
    pub pass: String,
    pub server: String,
    pub fresh: bool,
}
#[derive(Default)]
struct State {
    wish: Option<Wish>,
    reading: bool,
    looking: bool,
    finding: bool,
    rescan: bool,
    paired: bool,
    again: bool,
    state: &'static str,
    said: String,
    address: String,
    networks: String,
}
struct Shared(UnsafeCell<Option<State>>);
unsafe impl Sync for Shared {}
static STATE: Shared = Shared(UnsafeCell::new(None));
#[cfg(feature = "bench")]
unsafe extern "C" {
    fn fd_tell(state: *const core::ffi::c_char, message: *const core::ffi::c_char);
}
use super::driver::{
    fd_ap, fd_ap_ip, fd_ap_off, fd_auto, fd_http_start, fd_http_stop, fd_lock, fd_phones,
    fd_receive, fd_respond, fd_route, fd_scan_complete, fd_scan_delete, fd_scan_entry,
    fd_scan_find, fd_scan_start, fd_station, fd_unlock,
};
fn locked<T>(f: impl FnOnce(&mut Option<State>) -> T) -> T {
    unsafe { fd_lock() }
    let value = f(unsafe { &mut *STATE.0.get() });
    unsafe { fd_unlock() }
    value
}
fn with<T: Default>(f: impl FnOnce(&mut State) -> T) -> T {
    locked(|s| s.as_mut().map(f).unwrap_or_default())
}
fn quoted(s: &str) -> String {
    let mut out = String::from("\"");
    for ch in s.chars() {
        match ch {
            '"' | '\\' => {
                out.push('\\');
                out.push(ch)
            }
            '<' | '\x7f' | '\0'..='\x1f' => {
                let _ = write!(out, "\\u{:04x}", ch as u32);
            }
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}
fn form(body: &[u8], key: &str) -> Option<String> {
    let Some(value) = body
        .split(|b| *b == b'&')
        .find_map(|pair| pair.strip_prefix(key.as_bytes())?.strip_prefix(b"="))
    else {
        return Some(String::new());
    };
    let mut buf = Vec::new();
    let mut i = 0;
    while i < value.len() {
        let b = value[i];
        i += 1;
        if b == b'%'
            && let Some(pair) = value.get(i..i + 2)
            && pair.iter().all(u8::is_ascii_hexdigit)
        {
            buf.push(u8::from_str_radix(core::str::from_utf8(pair).ok()?, 16).ok()?);
            i += 2;
        } else {
            buf.push(if b == b'+' { b' ' } else { b })
        }
    }
    String::from_utf8(buf).ok().filter(|s| !s.contains('\0'))
}
fn tidy(s: &str) -> String {
    let s = s.trim_matches([' ', '\t', '\r', '\n']);
    let s = if s
        .as_bytes()
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"http://"))
    {
        &s[7..]
    } else {
        s
    };
    let s = s.trim_end_matches('/');
    if net::safe(s) {
        format!("https://{}", net::bare(s))
    } else {
        s.into()
    }
}
fn join(body: &[u8]) -> Result<Wish, &'static str> {
    let ssid = form(body, "ssid").unwrap_or_default();
    if ssid.is_empty() || ssid.len() > 32 {
        return Err("Choose a network first.");
    }
    let wrong = "A Wi-Fi password has 8 to 63 characters.";
    let pass = form(body, "pass").ok_or(wrong)?;
    if !pass.is_empty() && !(8..=63).contains(&pass.len()) {
        return Err(wrong);
    }
    let bad = "That server address doesn't look right. It should look like 192.168.1.5:8770 or https://wall.example.com, or stay empty.";
    let server = tidy(&form(body, "server").ok_or(bad)?);
    if !server.is_empty() && net::split(&server).is_none() {
        return Err(bad);
    }
    Ok(Wish {
        ssid,
        pass,
        server,
        fresh: form(body, "fresh").as_deref() == Some("1"),
    })
}
fn status(state: &str, said: &str) -> String {
    format!("{{\"state\":{},\"text\":{}}}", quoted(state), quoted(said))
}
fn networks(entries: Vec<(String, i32, bool)>) -> String {
    let mut out = String::new();
    for (i, (name, signal, open)) in entries.iter().enumerate() {
        if name.is_empty()
            || entries
                .iter()
                .enumerate()
                .any(|(j, (other, s, _))| other == name && (s > signal || s == signal && j < i))
        {
            continue;
        }
        if !out.is_empty() {
            out.push(',')
        }
        let _ = write!(
            out,
            "{{\"name\":{},\"signal\":{signal},\"open\":{open}}}",
            quoted(name)
        );
    }
    out
}
impl State {
    fn look(&mut self) {
        unsafe {
            fd_scan_delete();
            fd_scan_start(120)
        }
        self.looking = true;
    }
    fn found(&mut self) {
        if !self.looking {
            return;
        }
        let n = unsafe { fd_scan_complete() };
        if n == -1 {
            return;
        }
        if n < 0 {
            self.look();
            return;
        }
        let mut entries = Vec::new();
        for i in 0..n {
            let mut buf = [0; 33];
            let (mut signal, mut open) = (0, false);
            unsafe { fd_scan_entry(i, buf.as_mut_ptr(), buf.len(), &mut signal, &mut open) }
            entries.push((text(&buf), signal, open));
        }
        self.networks = networks(entries);
        unsafe { fd_scan_delete() }
        self.looking = false;
    }
    fn answer(&mut self, route: usize, again: bool, body: &[u8]) -> (bool, String) {
        if route == 0 {
            self.reading = true;
            if self.finding && again {
                self.rescan = true;
            } else if !self.looking && again {
                self.look()
            }
            self.found();
            let ready = !self.looking && !self.finding;
            return (
                true,
                format!(
                    "{{\"ready\":{},\"server\":{},\"paired\":{},\"again\":{},\"networks\":[{}]}}",
                    ready,
                    quoted(&self.address),
                    self.paired,
                    self.again,
                    if ready { &self.networks } else { "" }
                ),
            );
        }
        if route == 2 {
            if self.state == "busy" {
                return (
                    false,
                    status("error", "The wall is still busy with the last try."),
                );
            }
            match join(body) {
                Ok(w) => {
                    self.address = w.server.clone();
                    self.state = "busy";
                    self.said = format!("Joining {}...", w.ssid);
                    self.wish = Some(w);
                }
                Err(msg) => return (false, status("error", msg)),
            }
        }
        (true, status(self.state, &self.said))
    }
}
#[unsafe(no_mangle)]
pub(super) unsafe extern "C" fn fd_http(
    request: *mut c_void,
    route: usize,
    again: bool,
    size: usize,
) -> i32 {
    let send = |ok: bool, ty: &core::ffi::CStr, buf: &[u8]| unsafe {
        fd_respond(
            request,
            if ok { c"200 OK" } else { c"400 Bad Request" }.as_ptr(),
            ty.as_ptr(),
            c"no-store".as_ptr(),
            buf.as_ptr(),
            buf.len(),
        )
    };
    if route == 3 {
        return send(true, c"text/html; charset=utf-8", PAGE);
    }
    if route == 2 && size > 1200 {
        send(
            false,
            c"application/json",
            status("error", "Form too long.").as_bytes(),
        );
        return -1;
    }
    let mut body = vec![0; if route == 2 { size } else { 0 }];
    let started = now();
    let mut at = 0;
    while at < body.len() {
        let n = unsafe { fd_receive(request, body[at..].as_mut_ptr(), body.len() - at) };
        if n <= 0 || now().wrapping_sub(started) >= FORM_TIMEOUT_MS {
            return -1;
        }
        at += n as usize;
    }
    let (ok, out) = with(|s| s.answer(route, again, &body));
    send(ok, c"application/json", out.as_bytes())
}
pub fn say(state: &'static str, msg: &str) {
    with(|s| {
        s.state = state;
        s.said = msg.into()
    });
    #[cfg(feature = "bench")]
    unsafe {
        fd_tell(c(state).as_ptr(), c(msg).as_ptr())
    }
}
pub fn wish() -> Option<Wish> {
    with(|s| s.wish.take())
}
pub fn phone() -> u8 {
    with(|s| {
        if unsafe { fd_phones() } == 0 {
            s.reading = false;
            0
        } else if s.reading {
            2
        } else {
            1
        }
    })
}
pub fn finds(ssid: &str) -> bool {
    let reserved = with(|s| {
        s.found();
        if s.looking || s.finding {
            return false;
        }
        s.finding = true;
        true
    });
    if !reserved {
        return false;
    }
    let n = unsafe { fd_scan_find(c(ssid).as_ptr(), 120) };
    unsafe { fd_scan_delete() }
    with(|s| {
        s.finding = false;
        if s.rescan {
            s.rescan = false;
            s.look();
            return false;
        }
        n > 0
    })
}
#[derive(Default)]
pub struct Portal {
    pub code: String,
    web: bool,
}
impl Portal {
    pub fn start(&mut self, again: bool, paired: bool, server: &str) {
        if !self.code.is_empty() {
            return;
        }
        let mut state = State {
            address: server.into(),
            paired,
            again: again && paired,
            state: "idle",
            ..State::default()
        };
        unsafe {
            fd_auto(false);
            fd_station(false)
        }
        state.look();
        let t = now();
        while state.looking && now().wrapping_sub(t) < 4000 {
            delay(20);
            state.found()
        }
        unsafe { fd_station(true) }
        self.code = format!("{:08}", random() % 100000000);
        unsafe { fd_ap(c(NAME).as_ptr(), c(&self.code).as_ptr(), 6, 4) }
        delay(100);
        locked(|s| *s = Some(state));
        unsafe {
            discovery::fd_udp_begin(1, 53);
        }
        self.web = unsafe { fd_http_start(8192) };
        if self.web {
            for (i, path) in [c"/networks", c"/state", c"/join", c"/*"]
                .iter()
                .enumerate()
            {
                unsafe { fd_route(path.as_ptr(), i == 2, i) }
            }
        } else {
            super::log("the setup page didn't start")
        }
    }
    pub fn stop(&mut self) {
        if self.code.is_empty() {
            return;
        }
        if self.web {
            unsafe { fd_http_stop() }
        }
        locked(|s| *s = None);
        unsafe {
            discovery::fd_udp_stop(1);
            fd_scan_delete();
            fd_ap_off();
            fd_station(false);
            fd_auto(true)
        }
        self.code.clear();
        self.web = false;
    }
}
pub fn run() {
    if !locked(|s| s.is_some()) {
        return;
    }
    let mut q = [0; 540];
    for _ in 0..10 {
        let mut from = 0;
        let mut port = 0;
        let n = unsafe { discovery::fd_recv(1, q.as_mut_ptr(), 512, &mut from, &mut port) };
        if n <= 0 {
            break;
        }
        let len = discovery::reply(&mut q, n as usize, unsafe { fd_ap_ip() });
        if len > 0 {
            unsafe { discovery::fd_send(1, from, port, q.as_ptr(), len) }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn forms() {
        let w = join(b"ssid=A%26B+ok&pass=password&server=+HTTPS%3A%2F%2Fsite.test%2F&fresh=1")
            .unwrap();
        assert_eq!(w.ssid, "A&B ok");
        assert!(w.fresh);
        assert_eq!(w.server, "https://site.test");
        for bad in [
            "ssid=a%00b",
            "ssid=home&pass=short",
            "ssid=home&server=https://127.0.0.1",
        ] {
            assert!(join(bad.as_bytes()).is_err())
        }
    }
    #[test]
    fn scan() {
        let entries = vec![
            ("a<".into(), -91, false),
            ("a<".into(), -45, true),
            ("a<".into(), -45, false),
            ("".into(), -11, true),
        ];
        assert_eq!(
            networks(entries),
            r#"{"name":"a\u003c","signal":-45,"open":true}"#
        );
    }
}
