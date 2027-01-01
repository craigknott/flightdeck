use super::{c_char, c_void, ptr, vendor as v};
use crate::full::portal;

static mut SERVER: *mut c_void = ptr::null_mut();

unsafe extern "C" fn handle(request: *mut c_void) -> i32 {
    unsafe {
        portal::fd_http(
            request,
            v::context(request) as usize,
            v::query_size(request) != 0,
            v::content_len(request),
        )
    }
}
#[unsafe(no_mangle)]
#[inline(never)]
pub(crate) unsafe extern "C" fn fd_http_start(stack: u32) -> bool {
    let cfg = v::WebConfig::new();
    let p = cfg.ptr();
    unsafe {
        v::web_defaults(p);
        v::web_stack(p, stack);
        v::web_lru(p, true);
        v::web_wildcard(p);
        v::web_start(&raw mut SERVER, p) == 0
    }
}
pub(crate) unsafe fn fd_route(path: *const c_char, post: bool, index: usize) {
    let route = v::Uri::new();
    let p = route.ptr();
    unsafe {
        v::route_init(p);
        v::route_path(p, path);
        v::route_method(p, if post { v::post() } else { v::get() });
        v::route_handler(p, handle);
        v::route_context(p, index as *mut c_void);
        v::register(SERVER, p);
    }
}
pub(crate) unsafe fn fd_http_stop() {
    unsafe {
        v::web_stop(SERVER);
        SERVER = ptr::null_mut();
    }
}
pub(crate) unsafe fn fd_receive(request: *mut c_void, b: *mut u8, n: usize) -> i32 {
    unsafe { v::receive(request, b, n) }
}
pub(crate) unsafe fn fd_respond(
    request: *mut c_void,
    status: *const c_char,
    kind: *const c_char,
    cache: *const c_char,
    b: *const u8,
    n: usize,
) -> i32 {
    unsafe {
        v::response_status(request, status);
        v::response_type(request, kind);
        v::response_header(request, c"Cache-Control".as_ptr(), cache);
        v::send(request, b, n)
    }
}
