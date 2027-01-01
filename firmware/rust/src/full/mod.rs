use alloc::{ffi::CString, string::String};
use core::ffi::CStr;

mod app;
mod auth;
#[cfg(feature = "bench")]
mod bench;
mod button;
mod canvas;
mod card;
mod discovery;
mod driver;
mod feed;
mod film;
mod net;
mod ota;
mod panel;
mod player;
mod portal;
mod shelf;
mod store;

#[cfg(not(any(test, feature = "bench")))]
mod heap {
    use core::alloc::{GlobalAlloc, Layout};
    unsafe extern "C" {
        fn malloc(n: usize) -> *mut u8;
        fn memalign(align: usize, n: usize) -> *mut u8;
        fn free(p: *mut u8);
    }
    struct Heap;
    unsafe impl GlobalAlloc for Heap {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            unsafe {
                if layout.align() <= 4 {
                    malloc(layout.size())
                } else {
                    memalign(layout.align(), layout.size())
                }
            }
        }
        unsafe fn dealloc(&self, ptr: *mut u8, _: Layout) {
            unsafe { free(ptr) }
        }
    }
    #[global_allocator]
    static HEAP: Heap = Heap;
}

use driver::{fd_delay, fd_feed_watchdog, fd_log, fd_now, fd_random, fd_version};
fn version() -> &'static str {
    unsafe { CStr::from_ptr(fd_version()) }.to_str().unwrap()[8..].as_ref()
}
fn c(s: &str) -> CString {
    CString::new(s).unwrap_or_default()
}
fn scripted() -> bool {
    #[cfg(feature = "bench")]
    {
        unsafe { bench::fd_scripted() }
    }
    #[cfg(not(feature = "bench"))]
    {
        false
    }
}
fn now() -> u32 {
    #[cfg(feature = "bench")]
    if scripted() {
        return unsafe { bench::fd_ticks() };
    }
    unsafe { fd_now() }
}
fn delay(ms: u32) {
    if scripted() {
        return;
    }
    unsafe { fd_delay(ms) }
}
fn watchdog() {
    unsafe { fd_feed_watchdog() }
}
fn random() -> u32 {
    if scripted() {
        return 0x11223344;
    }
    unsafe { fd_random() }
}
fn log(text: &str) {
    if scripted() {
        return;
    }
    unsafe { fd_log(c(text).as_ptr()) }
}
fn le16(bytes: &[u8]) -> u16 {
    u16::from_le_bytes(bytes[..2].try_into().unwrap())
}
fn le32(bytes: &[u8]) -> u32 {
    u32::from_le_bytes(bytes[..4].try_into().unwrap())
}
fn text(buf: &[u8]) -> String {
    String::from_utf8_lossy(buf.split(|&b| b == 0).next().unwrap_or_default()).into_owned()
}
