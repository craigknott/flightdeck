use super::now;
use core::sync::atomic::{AtomicU32, Ordering};
pub const SHORT: u32 = 2;
pub const DOUBLE: u32 = 4;
pub const LONG: u32 = 8;
static SAMPLED: AtomicU32 = AtomicU32::new(0);
use super::driver::{fd_button, fd_down, fd_timer};
const PIN: u8 = 17;
#[derive(Default)]
struct Button {
    works: bool,
    raw: bool,
    held: bool,
    fired: bool,
    click: bool,
    changed: u32,
    down_at: u32,
    up_at: u32,
}
impl Button {
    fn step(&mut self, down: bool, t: u32) -> u32 {
        self.works |= !down;
        if !self.works {
            return 0;
        }
        if down != self.raw {
            self.raw = down;
            self.changed = t;
        }
        if self.raw != self.held && t.wrapping_sub(self.changed) >= 30 {
            self.held = self.raw;
            if self.held {
                self.down_at = t;
                self.fired = false;
            } else if !self.fired {
                if t.wrapping_sub(self.down_at) > 800 {
                    self.click = false;
                } else if self.click {
                    self.click = false;
                    return DOUBLE;
                } else {
                    self.click = true;
                    self.up_at = t;
                }
            }
        }
        if self.held && !self.fired && t.wrapping_sub(self.down_at) >= 3000 {
            self.fired = true;
            self.click = false;
            return LONG;
        }
        if !self.held && self.click && t.wrapping_sub(self.up_at) >= 350 {
            self.click = false;
            return SHORT;
        }
        0
    }
}
extern "C" fn sample(_arg: *mut core::ffi::c_void) {
    static mut BUTTON: Button = Button {
        works: false,
        raw: false,
        held: false,
        fired: false,
        click: false,
        changed: 0,
        down_at: 0,
        up_at: 0,
    };
    let bits = unsafe { (*(&raw mut BUTTON)).step(fd_down(PIN), now()) };
    if bits != 0 {
        SAMPLED.fetch_or(bits, Ordering::Relaxed);
    }
}
pub fn start() -> bool {
    unsafe {
        fd_button(PIN);
        fd_timer(5000, sample)
    }
}
pub fn read(timer: bool) -> u32 {
    if !timer {
        sample(core::ptr::null_mut())
    }
    SAMPLED.swap(0, Ordering::Relaxed)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn holds_and_bounce() {
        let mut b = Button::default();
        for (t, down, expected) in [
            (0, true, 0),
            (4000, true, 0),
            (4010, false, 0),
            (4050, true, 0),
            (4080, true, 0),
            (7080, true, LONG),
            (8100, true, 0),
            (8150, false, 0),
            (8180, false, 0),
            (8200, true, 0),
            (8210, false, 0),
            (9000, false, 0),
        ] {
            assert_eq!(b.step(down, t), expected);
        }
    }
}
