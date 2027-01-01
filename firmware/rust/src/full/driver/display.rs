use super::{c_void, ptr, vendor as v};
static mut PANEL: *mut c_void = ptr::null_mut();

#[unsafe(no_mangle)]
#[inline(never)]
pub(crate) unsafe extern "C" fn fd_panel(
    bus: *const i8,
    w: u16,
    h: u16,
    refresh: u8,
    blank: u8,
    phase: bool,
    buffers: bool,
) -> bool {
    let cfg = v::PanelConfig::new();
    let p = cfg.ptr();
    unsafe {
        v::config(p, w, h, 1);
        v::pins(p, bus);
        v::double_buffer(p, buffers);
        v::frequency(p, v::hz_16m());
        v::refresh(p, refresh);
        v::latch(p, blank);
        v::phase(p, phase);
        PANEL = v::panel_new(p);
        !PANEL.is_null() && v::begin(PANEL)
    }
}
pub(crate) unsafe fn fd_line(y: usize, line: &[[u8; 3]; 128]) {
    for (x, &[r, g, b]) in line.iter().enumerate() {
        unsafe { v::pixel(PANEL, x as u16, y as u16, r, g, b) }
    }
}
pub(crate) unsafe fn fd_flip() {
    unsafe { v::flip(PANEL) }
}
pub(crate) unsafe fn fd_brightness(value: u8) {
    unsafe { v::brightness(PANEL, value) }
}
