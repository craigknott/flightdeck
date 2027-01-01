use core::{
    cell::UnsafeCell,
    ffi::{c_char, c_void},
    mem::MaybeUninit,
    ptr,
};

mod vendor {
    include!(concat!(env!("OUT_DIR"), "/vendor.rs"));
}
pub(crate) use vendor::{qrcodegen_encodeText, qrcodegen_getModule};
mod display;
mod network;
mod storage;
mod web;
pub(crate) use {display::*, network::*, storage::*, web::*};

#[repr(C, align(8))]
struct Storage<const N: usize>(UnsafeCell<MaybeUninit<[u8; N]>>);
unsafe impl<const N: usize> Sync for Storage<N> {}
impl<const N: usize> Storage<N> {
    const fn new() -> Self {
        Self(UnsafeCell::new(MaybeUninit::uninit()))
    }
    fn ptr(&self) -> *mut c_void {
        self.0.get().cast()
    }
}

static MUTEX: vendor::Mutex = Storage::new();

#[unsafe(export_name = "_Z27getArduinoLoopTaskStackSizev")]
extern "C" fn stack_size() -> usize {
    12 * 1024
}

pub(super) unsafe fn init() {
    unsafe {
        vendor::mutex_init(MUTEX.ptr());
        network::init();
        storage::init();
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn fd_copy(source: *const c_char, n: usize, out: *mut u8, room: usize) {
    if out.is_null() || room == 0 {
        return;
    }
    if source.is_null() || n >= room {
        unsafe { *out = 0 };
        return;
    }
    unsafe { ptr::copy_nonoverlapping(source.cast(), out, n + 1) }
}

#[cfg(test)]
#[test]
fn copies_only_whole_settings() {
    let mut buf = [9; 4];
    unsafe {
        fd_copy(c"abc".as_ptr(), 3, buf.as_mut_ptr(), 4);
        assert_eq!(&buf, b"abc\0");
        fd_copy(c"abc".as_ptr(), 3, buf.as_mut_ptr(), 0);
        assert_eq!(&buf, b"abc\0");
        fd_copy(c"abc".as_ptr(), 3, ptr::null_mut(), 4);
        for n in [4, 5] {
            buf[0] = 9;
            fd_copy(c"abcde".as_ptr(), n, buf.as_mut_ptr(), 4);
            assert_eq!(buf[0], 0);
        }
        buf[0] = 9;
        fd_copy(ptr::null(), 0, buf.as_mut_ptr(), 4);
        assert_eq!(buf[0], 0);
    }
}

#[cfg(feature = "bench")]
unsafe extern "C" {
    pub(crate) fn fd_version() -> *const c_char;
    pub(crate) fn fd_fallback() -> *const c_char;
}
#[cfg(not(feature = "bench"))]
pub(crate) unsafe fn fd_version() -> *const c_char {
    concat!("Version ", env!("FD_VERSION"), "\0")
        .as_ptr()
        .cast()
}
#[cfg(not(feature = "bench"))]
pub(crate) unsafe fn fd_fallback() -> *const c_char {
    concat!(env!("FD_SERVER"), "\0").as_ptr().cast()
}
pub(crate) unsafe fn fd_now() -> u32 {
    unsafe { vendor::millis() }
}
pub(crate) unsafe fn fd_delay(ms: u32) {
    unsafe { vendor::delay(ms) }
}
pub(crate) unsafe fn fd_serial(baud: u32) {
    unsafe {
        vendor::serial_timeout(0);
        vendor::serial_begin(baud)
    }
}
pub(crate) unsafe fn fd_log(text: *const c_char) {
    unsafe { vendor::println(text) }
}
pub(crate) unsafe fn fd_watch(seconds: u32) {
    unsafe {
        vendor::esp_task_wdt_init(seconds, true);
        vendor::esp_task_wdt_add(ptr::null_mut());
    }
}
pub(crate) unsafe fn fd_feed_watchdog() {
    unsafe {
        vendor::esp_task_wdt_reset();
    }
}
pub(crate) unsafe fn fd_random() -> u32 {
    unsafe { vendor::esp_random() }
}
pub(crate) unsafe fn fd_mac() -> u64 {
    unsafe { vendor::mac() }
}
pub(crate) unsafe fn fd_heap() -> u32 {
    unsafe { vendor::heap() }
}
pub(crate) unsafe fn fd_low() -> u32 {
    unsafe { vendor::low() }
}
pub(crate) unsafe fn fd_block() -> u32 {
    unsafe { vendor::block() }
}
pub(crate) unsafe fn fd_reset() -> i32 {
    unsafe { vendor::esp_reset_reason() }
}
pub(crate) unsafe fn fd_restart() {
    unsafe { vendor::restart() }
}
pub(crate) unsafe fn fd_button(pin: u8) {
    unsafe { vendor::pullup(pin) }
}
pub(crate) unsafe fn fd_down(pin: u8) -> bool {
    unsafe { vendor::pin(pin) == 0 }
}
pub(crate) unsafe fn fd_timer(period: u32, callback: extern "C" fn(*mut c_void)) -> bool {
    let args = vendor::TimerArgs::new();
    let mut timer = ptr::null_mut();
    unsafe {
        vendor::alarm_init(args.ptr());
        vendor::alarm_name(args.ptr(), c"button".as_ptr());
        vendor::alarm_callback(args.ptr(), callback);
        vendor::alarm_create(args.ptr(), &mut timer) == 0
            && vendor::alarm_start(timer, period.into()) == 0
    }
}
pub(crate) unsafe fn fd_lock() {
    unsafe { vendor::lock(MUTEX.ptr()) }
}
pub(crate) unsafe fn fd_unlock() {
    unsafe { vendor::unlock(MUTEX.ptr()) }
}
