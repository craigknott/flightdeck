use super::{c_char, c_void, ptr, vendor as v};
use crate::full::app;

static TCP: [v::Tcp; 3] = [const { v::Tcp::new() }; 3];
static UDP: [v::Udp; 2] = [const { v::Udp::new() }; 2];
static mut SECURE: Option<(u8, *mut c_void)> = None;
static ROOTS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/roots.pem"));

pub(super) unsafe fn init() {
    for socket in &TCP {
        unsafe { v::client_init(socket.ptr()) }
    }
    for socket in &UDP {
        unsafe { v::udp_init(socket.ptr()) }
    }
}

unsafe extern "C" fn event(e: *mut c_void) {
    unsafe {
        let id = v::event_id(e);
        if id == v::disconnect_event() {
            app::fd_event(0, v::reason(e));
            return;
        }
        let events = [
            v::got_ip_event(),
            v::ap_start_event(),
            v::ap_stop_event(),
            v::ap_join_event(),
            v::ap_left_event(),
            v::ap_ip_event(),
        ];
        if let Some(i) = events.iter().position(|&code| code == id) {
            app::fd_event(i as i32 + 1, 0)
        }
    }
}
#[unsafe(no_mangle)]
#[inline(never)]
pub(crate) unsafe extern "C" fn fd_wifi(
    host: *const c_char,
    persistent: bool,
    sleep: bool,
    all: bool,
    signal: bool,
) {
    unsafe {
        v::persistent(persistent);
        v::hostname(host);
        v::sleep(sleep);
        v::scan_method(if all {
            v::all_channels()
        } else {
            v::fast_scan()
        });
        v::sort_method(if signal {
            v::by_signal()
        } else {
            v::by_security()
        });
        v::on_event(event);
        v::wifi_info()
    }
}
pub(crate) unsafe fn fd_station(ap: bool) {
    unsafe { v::mode(if ap { v::ap_sta_mode() } else { v::sta_mode() }) }
}
pub(crate) unsafe fn fd_disconnect() {
    unsafe { v::disconnect() }
}
pub(crate) unsafe fn fd_join(name: *const c_char, pass: *const c_char) {
    unsafe { v::join(name, pass) }
}
pub(crate) unsafe fn fd_online() -> bool {
    unsafe { v::status() == v::connected_status() }
}
pub(crate) unsafe fn fd_ip() -> u32 {
    unsafe { v::ip() }
}
pub(crate) unsafe fn fd_subnet() -> u32 {
    unsafe { v::subnet() }
}
pub(crate) unsafe fn fd_signal() -> i32 {
    unsafe { v::signal() }
}
pub(crate) unsafe fn fd_channel() -> i32 {
    unsafe { v::channel() }
}
pub(crate) unsafe fn fd_ssid(out: *mut u8, n: usize) {
    unsafe { v::ssid(out, n) }
}
pub(crate) unsafe fn fd_auto(on: bool) {
    unsafe { v::auto_reconnect(on) }
}
pub(crate) unsafe fn fd_scan_delete() {
    unsafe { v::scan_delete() }
}
pub(crate) unsafe fn fd_scan_start(ms: u32) {
    unsafe {
        v::scan(true, false, false, ms, 0, ptr::null());
    }
}
pub(crate) unsafe fn fd_scan_find(name: *const c_char, ms: u32) -> i32 {
    unsafe { v::scan(false, true, false, ms, 0, name) }
}
pub(crate) unsafe fn fd_scan_complete() -> i32 {
    unsafe { v::scan_complete() }
}
pub(crate) unsafe fn fd_scan_entry(
    i: i32,
    out: *mut u8,
    n: usize,
    rssi: *mut i32,
    open: *mut bool,
) {
    unsafe {
        v::scan_name(i, out, n);
        *rssi = v::scan_signal(i);
        *open = v::scan_auth(i) == v::open_auth();
    }
}
pub(crate) unsafe fn fd_ap(name: *const c_char, pass: *const c_char, ch: u8, clients: u8) {
    unsafe { v::ap(name, pass, ch, 0, clients) }
}
pub(crate) unsafe fn fd_ap_off() {
    unsafe { v::ap_off(true) }
}
pub(crate) unsafe fn fd_ap_ip() -> u32 {
    unsafe { v::ap_ip() }
}
pub(crate) unsafe fn fd_phones() -> u8 {
    unsafe { v::phones() }
}

unsafe fn secure(i: u8) -> Option<*mut c_void> {
    unsafe { SECURE }
        .filter(|(owner, _)| *owner == i)
        .map(|(_, p)| p)
}
unsafe fn socket(i: u8) -> *mut c_void {
    match unsafe { secure(i) } {
        Some(p) => unsafe { v::tls_client(p) },
        None => TCP[i as usize].ptr(),
    }
}
pub(crate) unsafe fn fd_stop(i: u8) {
    unsafe {
        v::stop(socket(i));
        if let Some(p) = secure(i) {
            SECURE = None;
            v::tls_delete(p);
        }
    }
}
pub(crate) unsafe fn fd_connect(i: u8, host: *const c_char, port: u16, ms: u32) -> bool {
    let p = TCP[i as usize].ptr();
    unsafe {
        if !v::connect(p, host, port, ms) {
            return false;
        }
        v::no_delay(p, true)
    }
    true
}
pub(crate) unsafe fn fd_resolve(host: *const c_char, out: *mut u32) -> bool {
    let ip = v::Ip::new();
    unsafe {
        v::ip_init(ip.ptr());
        let ok = v::resolve(host, ip.ptr());
        if ok {
            *out = v::address(ip.ptr())
        }
        v::ip_drop(ip.ptr());
        ok
    }
}
#[unsafe(no_mangle)]
#[inline(never)]
pub(crate) unsafe extern "C" fn fd_tls(
    i: u8,
    ip: u32,
    host: *const c_char,
    port: u16,
    knock: u32,
    shake: u32,
) -> bool {
    unsafe {
        if let Some(_) = SECURE {
            return false;
        }
        let p = v::tls_new();
        if p.is_null() {
            return false;
        }
        v::tls_timeout(p, knock);
        v::tls_handshake(p, shake);
        if !v::tls_connect(
            p,
            ip,
            port,
            host,
            ROOTS.as_ptr().cast(),
            ptr::null(),
            ptr::null(),
        ) {
            v::tls_delete(p);
            return false;
        }
        SECURE = Some((i, p));
        true
    }
}
pub(crate) unsafe fn fd_write_socket(i: u8, b: *const u8, n: usize, ms: u32) -> usize {
    unsafe {
        if let Some(p) = secure(i) {
            v::tls_write_ms(p, ms)
        }
        v::write_socket(socket(i), b, n)
    }
}
pub(crate) unsafe fn fd_available(i: u8) -> i32 {
    unsafe { v::available(socket(i)) }
}
pub(crate) unsafe fn fd_connected(i: u8) -> bool {
    unsafe { v::connected(socket(i)) }
}
pub(crate) unsafe fn fd_read(i: u8, b: *mut u8, n: usize) -> i32 {
    unsafe { v::read(socket(i), b, n) }
}
pub(crate) unsafe fn fd_read_byte(i: u8) -> i32 {
    unsafe { v::read_byte(socket(i)) }
}
pub(crate) unsafe fn fd_udp_begin(i: u8, port: u16) -> bool {
    unsafe { v::udp_begin(UDP[i as usize].ptr(), port) }
}
pub(crate) unsafe fn fd_udp_stop(i: u8) {
    unsafe { v::udp_stop(UDP[i as usize].ptr()) }
}
pub(crate) unsafe fn fd_send(i: u8, ip: u32, port: u16, b: *const u8, n: usize) {
    let p = UDP[i as usize].ptr();
    unsafe {
        if v::packet(p, ip, port) {
            v::udp_write(p, b, n);
            v::udp_end(p);
        }
    }
}
pub(crate) unsafe fn fd_recv(i: u8, b: *mut u8, n: usize, ip: *mut u32, port: *mut u16) -> i32 {
    let p = UDP[i as usize].ptr();
    unsafe {
        if v::parse(p) <= 0 {
            return 0;
        }
        let count = v::udp_read(p, b, n);
        *ip = v::remote(p);
        *port = v::port(p);
        v::flush(p);
        count
    }
}
