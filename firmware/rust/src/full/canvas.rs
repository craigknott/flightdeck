use super::driver::{qrcodegen_encodeText, qrcodegen_getModule};
use super::{c, le16};
use crate::Pixels;
use alloc::{format, string::String};

struct Glyph(u8, u8, i8, i8, u8, u16);
pub struct Font {
    first: u8,
    glyphs: &'static [Glyph],
    rows: &'static [u32],
}
include!(concat!(env!("OUT_DIR"), "/fonts.rs"));
pub fn small() -> &'static Font {
    &SMALL
}
pub fn light() -> &'static Font {
    &LIGHT
}
pub fn clock() -> &'static Font {
    &CLOCK
}
impl Font {
    fn glyph(&self, b: u8) -> &Glyph {
        self.glyphs
            .get(b.wrapping_sub(self.first) as usize)
            .unwrap_or_else(|| &self.glyphs[if self.first == 32 { 31 } else { 0 }])
    }
    pub fn width(&self, s: &str) -> i32 {
        s.bytes()
            .filter(|b| b & 192 != 128)
            .map(|b| self.glyph(b).4 as i32)
            .sum()
    }
}
pub const fn rgb(r: u16, g: u16, b: u16) -> u16 {
    (r & 248) << 8 | (g & 252) << 3 | b >> 3
}
pub const WHITE: u16 = 65535;
const SOFT: u16 = rgb(176, 184, 196);
const DIM: u16 = rgb(92, 100, 116);
pub const AMBER: u16 = rgb(255, 170, 20);
pub const RED: u16 = rgb(255, 62, 50);
pub const GREEN: u16 = rgb(60, 225, 110);
pub struct Canvas {
    pub px: Pixels,
    pub changed: u64,
}
#[cfg(feature = "bench")]
pub const BLANK: Canvas = Canvas {
    px: [[0; 256]; 64],
    changed: u64::MAX,
};
impl Canvas {
    pub fn clear(&mut self) {
        self.px.fill([0; 256]);
        self.changed = u64::MAX;
    }
    pub fn pixel(&self, x: usize, y: usize) -> u16 {
        le16(&self.px[y][x * 2..])
    }
    pub fn dot(&mut self, x: i32, y: i32, color: u16) {
        if (0..128).contains(&x) && (0..64).contains(&y) {
            let start = x as usize * 2;
            self.px[y as usize][start..start + 2].copy_from_slice(&color.to_le_bytes());
            self.changed |= 1u64 << y;
        }
    }
    pub fn rect(&mut self, x: i32, y: i32, w: i32, h: i32, color: u16) {
        for j in y..y + h {
            for i in x..x + w {
                self.dot(i, j, color)
            }
        }
    }
    pub fn text(&mut self, mut x: i32, y: i32, s: &str, f: &Font, color: u16, room: i32) {
        let cut = f.width(s) > room;
        let end = x + room - 3 * f.glyph(b'.').4 as i32;
        let mut draw = |x: i32, b: u8| {
            let &Glyph(w, h, dx, dy, step, at) = f.glyph(b);
            for r in 0..h {
                let bits = f.rows[at as usize + r as usize];
                for i in 0..w {
                    if (bits >> (w - 1 - i)) & 1 != 0 {
                        self.dot(
                            x + dx as i32 + i as i32,
                            y - dy as i32 - h as i32 + r as i32,
                            color,
                        )
                    }
                }
            }
            x + step as i32
        };
        for b in s.bytes().filter(|b| b & 192 != 128) {
            if cut && x + f.glyph(b).4 as i32 > end {
                for _ in 0..3 {
                    x = draw(x, b'.')
                }
                return;
            }
            x = draw(x, b)
        }
    }
    fn middle(&mut self, y: i32, s: &str, f: &Font, color: u16) {
        self.text((128 - f.width(s).min(124)) / 2, y, s, f, color, 124)
    }
    fn qr(&mut self, s: &str) {
        let mut work = [0; 107];
        let mut code = [0; 107];
        if !unsafe {
            qrcodegen_encodeText(
                c(s).as_ptr(),
                work.as_mut_ptr(),
                code.as_mut_ptr(),
                0,
                3,
                3,
                -1,
                true,
            )
        } {
            return;
        }
        self.rect(0, 0, 64, 64, WHITE);
        for y in 0..29 {
            for x in 0..29 {
                if unsafe { qrcodegen_getModule(code.as_ptr(), x, y) } {
                    self.rect(3 + 2 * x, 3 + 2 * y, 2, 2, 0)
                }
            }
        }
    }
    pub fn setup(&mut self, code: &str, title: &str) {
        self.clear();
        self.qr(&format!("WIFI:T:WPA;S:Flightdeck-Setup;P:{code};;"));
        self.text(68, 10, title, &SMALL, AMBER, 60);
        self.text(68, 21, "Scan, or join", &LIGHT, SOFT, 60);
        self.text(68, 34, "Flightdeck-", &SMALL, WHITE, 60);
        self.text(68, 45, "Setup", &SMALL, WHITE, 60);
        self.text(68, 59, code, &SMALL, WHITE, 60);
    }
    pub fn phone(&mut self, reading: bool) {
        self.clear();
        self.qr("http://192.168.4.1");
        self.text(
            68,
            12,
            if reading { "Page open" } else { "Phone is in" },
            &SMALL,
            GREEN,
            60,
        );
        for (y, a, b) in [
            (23, "Pick your", "Page opens"),
            (33, "Wi-Fi there", "by itself."),
            (47, "Lost it?", "If not, scan"),
        ] {
            self.text(68, y, if reading { a } else { b }, &LIGHT, SOFT, 60);
        }
        self.text(68, 59, "192.168.4.1", &SMALL, WHITE, 60);
    }
    pub fn note(&mut self, title: &str, line1: &str, line2: &str, color: u16) {
        self.clear();
        self.middle(22, title, &SEMI, color);
        self.middle(39, line1, &SMALL, WHITE);
        self.middle(53, line2, &LIGHT, SOFT);
    }
    pub fn away(&mut self, t: u32, known: bool, style: u8, status: &str, line1: &str, line2: &str) {
        if !known {
            self.note(status, line1, line2, AMBER);
            return;
        }
        self.clear();
        let h = t / 3600 % 24;
        let m = t / 60 % 60;
        let time = if style & 1 != 0 {
            format!("{h:02}:{m:02}")
        } else {
            format!("{}:{m:02}", (h + 11) % 12 + 1)
        };
        self.middle(29, &time, &CLOCK, WHITE);
        self.middle(44, &date(t, style & 2 != 0), &SMALL, SOFT);
        self.middle(58, status, &LIGHT, DIM);
    }
    pub fn update(&mut self, percent: i32) {
        self.clear();
        self.middle(26, "Updating", &SEMI, WHITE);
        self.middle(56, "Leave it plugged in", &LIGHT, SOFT);
        self.rect(14, 34, 100, 4, rgb(30, 34, 42));
        self.rect(14, 34, percent, 4, AMBER);
    }
}
fn date(t: u32, day_first: bool) -> String {
    let days = t / 86400;
    let d = (days + 719468) % 146097;
    let year = (d - d / 1460 + d / 36524 - d / 146096) / 365;
    let year_day = d - (365 * year + year / 4 - year / 100);
    let month = (5 * year_day + 2) / 153;
    let day = year_day - (153 * month + 2) / 5 + 1;
    let weekday = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"][days as usize % 7];
    let name = [
        "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan", "Feb",
    ][month as usize];
    if day_first {
        format!("{weekday} {day} {name}")
    } else {
        format!("{weekday} {name} {day}")
    }
}
