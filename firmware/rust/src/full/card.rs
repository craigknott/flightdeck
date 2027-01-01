use super::{canvas::*, le16, le32};
use alloc::{
    format,
    string::{String, ToString},
};
#[derive(Default)]
pub struct Card {
    pub kind: u8,
    pub look: u8,
    pub until: u32,
    pub colors: [u16; 4],
    pub hour12: bool,
    pub seconds: bool,
    pub feels: bool,
    pub range: bool,
    pub degrees: [i16; 4],
    pub left: String,
    pub right: String,
}
impl Card {
    pub fn read(bytes: &[u8]) -> Option<Self> {
        if bytes.len() < 15 || bytes[0] != 1 {
            return None;
        }
        let flags = bytes[14];
        let mut card = Self {
            kind: bytes[1],
            until: le32(&bytes[2..]),
            colors: core::array::from_fn(|i| le16(&bytes[6 + i * 2..])),
            ..Self::default()
        };
        let mut tail = match card.kind {
            1 => {
                card.hour12 = flags & 1 != 0;
                card.seconds = flags & 2 != 0;
                &bytes[15..]
            }
            2 if bytes.len() >= 24 && flags < 11 => {
                card.look = flags;
                card.feels = bytes[15] & 1 != 0;
                card.range = bytes[15] & 2 != 0;
                card.degrees = core::array::from_fn(|i| le16(&bytes[16 + 2 * i..]) as i16);
                &bytes[24..]
            }
            _ => return None,
        };
        for label in [&mut card.left, &mut card.right] {
            let n = tail.iter().position(|&b| b == 0)?;
            if n > 24 || !tail[..n].iter().all(|b| (32..=126).contains(b)) {
                return None;
            }
            *label = core::str::from_utf8(&tail[..n]).ok()?.into();
            tail = &tail[n + 1..];
        }
        tail.is_empty().then_some(card)
    }
    pub fn draw(&self, c: &mut Canvas, t: u32) {
        c.clear();
        let [text, accent, second, soft] = self.colors;
        if self.kind == 1 {
            let date = small().width(&self.right);
            c.text(125 - date, 11, &self.right, small(), soft, 128);
            if date < 118 {
                c.text(3, 11, &self.left, small(), accent, 118 - date)
            }
            let h = t / 3600 % 24;
            let s = format!(
                "{}:{:02}",
                if self.hour12 { (h + 11) % 12 + 1 } else { h },
                t / 60 % 60
            );
            let half = if h < 12 { "AM" } else { "PM" };
            let width = clock().width(&s);
            let mark = if self.hour12 {
                small().width(half) + 4
            } else {
                0
            };
            let left = (128 - width - mark) / 2;
            c.text(left, 44, &s, clock(), text, 128);
            if self.hour12 {
                c.text(left + width + 4, 28, half, small(), second, 128)
            }
            if self.seconds {
                let faded = ((accent >> 11) * 22 / 100) << 11
                    | (((accent >> 5) & 63) * 22 / 100) << 5
                    | (accent & 31) * 22 / 100;
                c.rect(4, 57, 120, 2, faded);
                c.rect(4, 57, ((t % 60) * 2).max(1) as i32, 2, accent);
            }
        } else if self.kind == 2 {
            look(c, self.look);
            let [value, feels, high, low] = self.degrees;
            degrees(c, 127 - width(value, clock()), 27, value, clock(), text);
            if self.feels {
                let x = 127 - width(feels, small());
                c.text(x - small().width("FEELS "), 39, "FEELS", small(), soft, 128);
                degrees(c, x, 39, feels, small(), soft);
            }
            c.text(3, 50, &self.left, small(), accent, 122);
            let mut x = 3;
            if self.range {
                for (up, d, color, tint, gap) in [
                    (true, high, text, rgb(255, 140, 40), 2),
                    (false, low, soft, rgb(90, 180, 255), 1),
                ] {
                    for i in 0..3 {
                        c.rect(
                            x + 2 - i,
                            if up { 57 + i } else { 59 - i },
                            1 + 2 * i,
                            1,
                            tint,
                        )
                    }
                    x += 7 + degrees(c, x + 7, 62, d, light(), color) + gap;
                }
            }
            let w = light().width(&self.right);
            let room = 126 - x;
            if room > 12 {
                c.text(x.max(126 - w), 62, &self.right, light(), soft, room)
            }
        }
    }
}
fn width(v: i16, f: &Font) -> i32 {
    let big = core::ptr::eq(f, clock());
    f.width(&v.unsigned_abs().to_string())
        + if big { 7 } else { 4 }
        + if v >= 0 {
            0
        } else if big {
            10
        } else {
            5
        }
}
fn degrees(c: &mut Canvas, mut x: i32, y: i32, v: i16, f: &Font, color: u16) -> i32 {
    let start = x;
    let big = core::ptr::eq(f, clock());
    if v < 0 {
        if big {
            c.rect(x, y - 13, 8, 3, color);
            x += 10
        } else {
            c.rect(x, y - 4, 4, 1, color);
            x += 5
        }
    }
    let s = v.unsigned_abs().to_string();
    c.text(x, y, &s, f, color, 128);
    x += f.width(&s);
    let (size, top, e) = if big { (6, y - 24, 2) } else { (3, y - 8, 1) };
    c.rect(x, top, size, size, color);
    c.rect(x + e, top + e, size - e * 2, size - e * 2, 0);
    for i in 0..4 {
        c.dot(x + i % 2 * (size - 1), top + i / 2 * (size - 1), 0)
    }
    x + size - start
}
const PUFF: u16 = rgb(212, 218, 228);
const SHADE: u16 = rgb(140, 150, 168);
fn disc(c: &mut Canvas, x: i32, y: i32, r: i32, color: u16) {
    for j in -r..=r {
        for i in -r..=r {
            if i * i + j * j <= r * r + r / 2 {
                c.dot(x + i, y + j, color)
            }
        }
    }
}
fn sun(c: &mut Canvas, x: i32, y: i32, r: i32) {
    let edge = rgb(255, 157, 30);
    for (dx, dy) in [
        (0, -10),
        (7, -7),
        (10, 0),
        (7, 7),
        (0, 10),
        (-7, 7),
        (-10, 0),
        (-7, -7),
    ] {
        c.rect(
            x + dx * (r + 5) / 10 - 1,
            y + dy * (r + 5) / 10 - 1,
            3,
            3,
            edge,
        )
    }
    disc(c, x, y, r + 1, 0);
    disc(c, x, y, r, edge);
    disc(c, x, y, r - 2, rgb(255, 210, 60))
}
fn moon(c: &mut Canvas, x: i32, y: i32, r: i32) {
    disc(c, x, y, r, rgb(255, 236, 176));
    disc(c, x + r / 2, y - r / 3, r * 4 / 5, 0)
}
fn cloud(c: &mut Canvas, x: i32, y: i32, heavy: bool) {
    let (color, shade) = if heavy {
        (SHADE, rgb(82, 91, 107))
    } else {
        (PUFF, SHADE)
    };
    for (d, p) in [(2, shade), (0, color)] {
        disc(c, x + 8, y + 14 + d, 6, p);
        disc(c, x + 18, y + 9 + d, 9, p);
        disc(c, x + 30, y + 13 + d, 7, p);
        c.rect(x + 8, y + 12 + d, 23, 9, p)
    }
}
fn look(c: &mut Canvas, k: u8) {
    match k {
        0 => sun(c, 25, 20, 11),
        1 => moon(c, 24, 20, 14),
        2 | 3 => {
            if k == 2 {
                sun(c, 32, 13, 7)
            } else {
                moon(c, 34, 12, 9)
            }
            cloud(c, 5, 14, false)
        }
        4 => cloud(c, 6, 8, false),
        10 => {
            for (x, y, w, h) in [
                (4, 13, 34, 2),
                (36, 8, 2, 6),
                (31, 7, 6, 2),
                (10, 27, 28, 2),
                (36, 28, 2, 6),
                (31, 33, 6, 2),
            ] {
                c.rect(x, y, w, h, PUFF)
            }
            c.rect(4, 20, 42, 2, SHADE)
        }
        _ => {
            cloud(c, 6, 3, k == 9);
            match k {
                5 => {
                    for i in 0..3 {
                        c.rect(
                            6 + i % 2 * 4,
                            28 + i * 4,
                            34,
                            2,
                            if i % 2 == 1 { SHADE } else { PUFF },
                        )
                    }
                }
                6 | 7 => {
                    let (n, x, dx, y, dy, len) = if k == 6 {
                        (4, 13, 8, 29, 4, 3)
                    } else {
                        (5, 12, 7, 28, 3, 7)
                    };
                    for i in 0..n {
                        for j in 0..len {
                            c.rect(
                                x + i * dx - j / 2,
                                y + i % 2 * dy + j,
                                2,
                                1,
                                rgb(108, 192, 255),
                            )
                        }
                    }
                }
                8 => {
                    for i in 0..4 {
                        let (x, y) = (9 + i * 9, 28 + i % 2 * 5);
                        let flake = rgb(244, 248, 255);
                        c.rect(x, y + 2, 5, 1, flake);
                        c.rect(x + 2, y, 1, 5, flake)
                    }
                }
                9 => {
                    for (i, (x, w)) in [
                        (25, 5),
                        (24, 5),
                        (23, 5),
                        (22, 5),
                        (21, 5),
                        (20, 9),
                        (20, 8),
                        (24, 3),
                        (23, 3),
                        (22, 3),
                        (21, 3),
                        (21, 2),
                        (20, 2),
                    ]
                    .into_iter()
                    .enumerate()
                    {
                        c.rect(x, 24 + i as i32, w, 1, rgb(255, 224, 80))
                    }
                }
                _ => {}
            }
        }
    }
}
