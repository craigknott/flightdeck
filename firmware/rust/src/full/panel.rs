use super::driver::{fd_brightness, fd_flip, fd_line, fd_panel};
use super::{
    canvas::Canvas,
    delay,
    feed::Worn,
    film::{Film, expand},
    now,
};
pub struct Panel {
    waiting: [u64; 2],
    back: usize,
    flipped: u32,
    light: Option<u8>,
    percent: u8,
    veil: u16,
    ready: bool,
}
impl Default for Panel {
    fn default() -> Self {
        Self {
            waiting: [u64::MAX; 2],
            back: 0,
            flipped: 0,
            light: None,
            percent: 0,
            veil: 256,
            ready: false,
        }
    }
}
impl Panel {
    pub fn start(&mut self) -> bool {
        let pins = [2, 6, 10, 3, 7, 11, 39, 38, 37, 36, 21, 33, 35, 34];
        self.ready = unsafe { fd_panel(pins.as_ptr(), 128, 64, 90, 4, false, true) };
        self.ready
    }
    pub fn show(&mut self, c: &mut Canvas, film: Option<Film<'_>>, worn: Worn, frame: u16) {
        if c.changed == 0 || !self.ready {
            return;
        }
        for w in &mut self.waiting {
            *w |= c.changed
        }
        c.changed = 0;
        while !super::scripted() && now().wrapping_sub(self.flipped) < 12 {
            delay(1)
        }
        let mut rows = film.map(|f| f.rows(c, worn, frame));
        let mut line = [0u16; 128];
        let mut rgb = [[0u8; 3]; 128];
        for y in 0..64 {
            if let Some(r) = &mut rows {
                r.row(y, &mut line)
            }
            if self.waiting[self.back] >> y & 1 == 0 {
                continue;
            }
            for (x, color) in rgb.iter_mut().enumerate() {
                *color = expand(if rows.is_some() {
                    line[x]
                } else {
                    c.pixel(x, y)
                })
            }
            unsafe { fd_line(y, &rgb) };
        }
        self.waiting[self.back] = 0;
        unsafe { fd_flip() };
        self.back ^= 1;
        self.flipped = now()
    }
    pub fn plain(&mut self, c: &mut Canvas) {
        self.show(c, None, Worn::default(), 0)
    }
    fn glow(&mut self) {
        let full = if self.percent == 0 {
            0
        } else {
            (self.percent as u16 * 128 / 100).max(2)
        };
        let value = (full * self.veil / 256) as u8;
        if self.ready && (self.light != Some(value) || cfg!(feature = "bench")) {
            #[cfg(feature = "bench")]
            unsafe {
                unsafe extern "C" {
                    fn fd_expected_light(percent: u8, veil: u16);
                }
                fd_expected_light(self.percent, self.veil)
            }
            unsafe { fd_brightness(value) }
            self.light = Some(value);
        }
    }
    pub fn light(&mut self, p: u8) {
        self.percent = p;
        self.glow()
    }
    pub fn veil(&mut self, v: u16) {
        self.veil = v;
        self.glow()
    }
}
#[derive(Default, PartialEq, Copy, Clone)]
enum Stage {
    #[default]
    Clear,
    Out,
    Dark,
    In,
}
#[derive(Default)]
pub struct Veil {
    stage: Stage,
    since: u32,
    half: u32,
    ended: bool,
}
impl Veil {
    pub fn clear(&self) -> bool {
        self.stage == Stage::Clear
    }
    pub fn start(&mut self, t: u32, duration: u8) -> bool {
        if duration == 0 || !self.clear() || self.ended && t.wrapping_sub(self.since) < 1000 {
            return false;
        }
        self.half = (duration as u32 * 5).min(500);
        self.stage = Stage::Out;
        self.since = t;
        true
    }
    pub fn end(&mut self, t: u32) {
        if !self.clear() {
            self.stage = Stage::Clear;
            self.since = t;
            self.ended = true
        }
    }
    pub fn shown(&mut self, t: u32) {
        if self.stage == Stage::In {
            self.since = t
        }
    }
    pub fn step(&mut self, t: u32, whole: bool) -> bool {
        if self.stage == Stage::Out && t.wrapping_sub(self.since) >= self.half {
            self.stage = Stage::Dark;
            self.since = t;
        }
        if self.stage == Stage::Dark && (whole || t.wrapping_sub(self.since) >= 2000) {
            self.stage = Stage::In;
            self.since = t;
            return whole;
        }
        if self.stage == Stage::In && t.wrapping_sub(self.since) >= self.half {
            self.end(t)
        }
        false
    }
    pub fn level(&self, t: u32) -> u16 {
        match self.stage {
            Stage::Clear => 256,
            Stage::Dark => 0,
            _ => {
                let dt = t.wrapping_sub(self.since);
                let part = if dt >= self.half {
                    256
                } else {
                    ((dt - dt % 16) * 256 / self.half) as u16
                };
                if self.stage == Stage::Out {
                    256 - part
                } else {
                    part
                }
            }
        }
    }
}
