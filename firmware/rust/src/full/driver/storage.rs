use super::{c_char, c_void, ptr, vendor as v};
static NVS: v::Nvs = v::Nvs::new();
static HASH: v::Sha = v::Sha::new();
static mut HASHING: bool = false;
static mut SHELF: *const c_void = ptr::null();

pub(super) unsafe fn init() {
    unsafe {
        v::prefs_init(NVS.ptr());
        v::hash_init(HASH.ptr())
    }
}
pub(crate) unsafe fn fd_nvs(name: *const c_char) -> bool {
    unsafe { v::prefs_begin(NVS.ptr(), name, false) }
}
pub(crate) unsafe fn fd_has(key: *const c_char) -> bool {
    unsafe { v::has(NVS.ptr(), key) }
}
pub(crate) unsafe fn fd_remove(key: *const c_char) -> bool {
    unsafe { v::remove(NVS.ptr(), key) }
}
pub(crate) unsafe fn fd_string(key: *const c_char, out: *mut u8, n: usize) {
    unsafe { v::string(NVS.ptr(), key, out, n) }
}
pub(crate) unsafe fn fd_put(key: *const c_char, value: *const c_char) -> usize {
    unsafe { v::put(NVS.ptr(), key, value) }
}
pub(crate) unsafe fn fd_byte(key: *const c_char) -> u8 {
    unsafe { v::byte(NVS.ptr(), key) }
}
pub(crate) unsafe fn fd_set_byte(key: *const c_char, value: u8) {
    unsafe {
        v::set_byte(NVS.ptr(), key, value);
    }
}
pub(crate) unsafe fn fd_size(key: *const c_char) -> usize {
    unsafe { v::size(NVS.ptr(), key) }
}
pub(crate) unsafe fn fd_bytes(key: *const c_char, out: *mut u8, n: usize) -> usize {
    unsafe { v::bytes(NVS.ptr(), key, out, n) }
}
pub(crate) unsafe fn fd_set_bytes(key: *const c_char, b: *const u8, n: usize) -> usize {
    unsafe { v::set_bytes(NVS.ptr(), key, b, n) }
}

#[unsafe(no_mangle)]
#[inline(never)]
pub(crate) unsafe extern "C" fn fd_partition(
    address: *mut u32,
    size: *mut u32,
    encrypted: *mut bool,
) -> bool {
    unsafe {
        SHELF = v::data_partition(v::spiffs());
        if SHELF.is_null() {
            return false;
        }
        *address = v::partition_address(SHELF);
        *size = v::partition_size(SHELF);
        *encrypted = v::encrypted(SHELF);
        true
    }
}
pub(crate) unsafe fn fd_map(n: usize) -> *const u8 {
    let mut data = ptr::null();
    let mut handle = 0;
    if unsafe { v::map(SHELF, 0, n, &mut data, &mut handle) } == 0 {
        data
    } else {
        ptr::null()
    }
}
pub(crate) unsafe fn fd_erase(at: usize, n: usize) -> bool {
    unsafe { v::esp_partition_erase_range(SHELF, at, n) == 0 }
}
pub(crate) unsafe fn fd_write(at: usize, b: *const u8, n: usize) -> bool {
    unsafe { v::esp_partition_write(SHELF, at, b, n) == 0 }
}

#[unsafe(no_mangle)]
#[inline(never)]
pub(crate) unsafe extern "C" fn fd_ota_state(
    slot: *mut u32,
    slots: *mut u32,
    image: *mut u32,
) -> i32 {
    unsafe {
        let current = v::esp_ota_get_running_partition();
        if current.is_null() {
            return -1;
        }
        *slot = v::subtype(current).wrapping_sub(v::first_ota());
        *slots = v::esp_ota_get_app_partition_count().into();
        *image = u32::MAX;
        v::ota_state(current, image)
    }
}
pub(crate) unsafe fn fd_ota_read(offset: u32, b: *mut u8, n: usize) -> bool {
    unsafe {
        let records = v::data_partition(v::otadata());
        !records.is_null() && v::esp_partition_read(records, offset as usize, b, n) == 0
    }
}
pub(crate) unsafe fn fd_valid() -> bool {
    unsafe { v::esp_ota_mark_app_valid_cancel_rollback() == 0 }
}
pub(crate) unsafe fn fd_rollback() {
    unsafe {
        v::esp_ota_mark_app_invalid_rollback_and_reboot();
    }
}
pub(crate) unsafe fn fd_update_begin(n: usize) -> bool {
    unsafe { v::update_begin(n) }
}
pub(crate) unsafe fn fd_update_write(b: *mut u8, n: usize) -> usize {
    unsafe { v::update_write(b, n) }
}
pub(crate) unsafe fn fd_update_abort() {
    unsafe { v::update_abort() }
}
pub(crate) unsafe fn fd_update_end() -> bool {
    unsafe { v::update_end() }
}
pub(crate) unsafe fn fd_update_error() -> *const c_char {
    unsafe { v::update_error() }
}

pub(crate) unsafe fn fd_hash(b: *const u8, n: usize, out: *mut u8) -> bool {
    unsafe { v::mbedtls_sha256_ret(b, n, out, 0) == 0 }
}
pub(crate) unsafe fn fd_hash_stop() {
    unsafe {
        if HASHING {
            v::mbedtls_sha256_free(HASH.ptr())
        }
        HASHING = false;
    }
}
#[unsafe(no_mangle)]
#[inline(never)]
pub(crate) unsafe extern "C" fn fd_hash_start() -> bool {
    unsafe {
        fd_hash_stop();
        v::mbedtls_sha256_init(HASH.ptr());
        HASHING = true;
        if v::mbedtls_sha256_starts_ret(HASH.ptr(), 0) == 0 {
            return true;
        }
        fd_hash_stop();
        false
    }
}
pub(crate) unsafe fn fd_hash_add(b: *const u8, n: usize) -> bool {
    unsafe { HASHING && v::mbedtls_sha256_update_ret(HASH.ptr(), b, n) == 0 }
}
pub(crate) unsafe fn fd_hash_end(out: *mut u8) -> bool {
    unsafe { HASHING && v::mbedtls_sha256_finish_ret(HASH.ptr(), out) == 0 }
}
