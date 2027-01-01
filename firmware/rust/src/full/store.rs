use super::driver::{
    fd_byte, fd_bytes, fd_fallback, fd_has, fd_nvs, fd_put, fd_remove, fd_set_byte, fd_set_bytes,
    fd_size, fd_string,
};
use super::{
    auth::{self, Key},
    c, text,
};
use alloc::string::String;
use core::ffi::CStr;
#[derive(Default)]
pub struct Saved {
    pub ssid: String,
    pub pass: String,
    pub server: String,
    pub proven: bool,
    pub key: Option<Key>,
}
pub fn get(key: &CStr) -> String {
    let mut out = [0; 128];
    unsafe { fd_string(key.as_ptr(), out.as_mut_ptr(), out.len()) }
    text(&out)
}
fn put(key: &CStr, value: &str) -> bool {
    unsafe { fd_put(key.as_ptr(), c(value).as_ptr()) > 0 }
}
fn remove(key: &CStr) -> bool {
    unsafe { !fd_has(key.as_ptr()) || fd_remove(key.as_ptr()) }
}
pub fn note(key: &CStr, value: &str) -> bool {
    if value.is_empty() {
        remove(key)
    } else {
        put(key, value)
    }
}
fn read_key() -> Option<Key> {
    let name = c"key".as_ptr();
    let mut key = [0; 32];
    (unsafe { fd_has(name) && fd_size(name) == 32 && fd_bytes(name, key.as_mut_ptr(), 32) == 32 })
        .then_some(key)
}
pub fn third_start() -> bool {
    let key = c"starts".as_ptr();
    let n = unsafe { fd_byte(key) };
    unsafe { fd_set_byte(key, if n >= 2 { 0 } else { n + 1 }) }
    n >= 2
}
pub fn calm() {
    unsafe {
        if fd_byte(c"starts".as_ptr()) != 0 {
            fd_set_byte(c"starts".as_ptr(), 0)
        }
    }
}
impl Saved {
    pub fn load() -> Self {
        unsafe {
            fd_nvs(c"wall".as_ptr());
        }
        let server = if unsafe { fd_has(c"tower".as_ptr()) } {
            get(c"tower")
        } else {
            unsafe { CStr::from_ptr(fd_fallback()) }
                .to_string_lossy()
                .into_owned()
        };
        Self {
            ssid: get(c"ssid"),
            pass: get(c"pass"),
            server,
            proven: unsafe { fd_byte(c"proven".as_ptr()) } == 1,
            key: read_key(),
        }
    }
    pub fn save(&self) {
        put(c"ssid", &self.ssid);
        put(c"pass", &self.pass);
        put(c"tower", &self.server);
        unsafe { fd_set_byte(c"proven".as_ptr(), self.proven as u8) }
    }
    pub fn set_key(&mut self, key: Key) -> bool {
        if unsafe { fd_set_bytes(c"key".as_ptr(), key.as_ptr(), 32) } == 32
            && read_key().is_some_and(|back| auth::same(&key, &back))
        {
            self.key = Some(key);
            true
        } else {
            self.clear_key();
            false
        }
    }
    pub fn clear_key(&mut self) {
        self.key = None;
        remove(c"key");
    }
}
