use super::{canvas::Canvas, feed::Worn, le16, le32};
const TABLE: usize = 4 + 128 * 64 * 2;
pub fn id(hash: &[u8]) -> u32 {
    u32::from_be_bytes(hash[..4].try_into().unwrap())
}
#[derive(Clone, Copy)]
pub struct Film<'a> {
    pub body: &'a [u8],
    pub frames: u16,
    pub rate: u8,
}

fn valid(mut data: &[u8]) -> bool {
    let mut prev = None;
    while !data.is_empty() {
        if data.len() < 4 || data[0] >= 64 || prev >= Some(data[0]) || data[1..4] == [0; 3] {
            return false;
        }
        prev = Some(data[0]);
        let counts = &data[1..4];
        data = &data[4..];
        for &count in counts {
            let n = 3 * count as usize;
            if n > data.len() || count > 128 {
                return false;
            }
            let mut x = None;
            for dot in data[..n].chunks_exact(3) {
                if dot[0] >= 128 || x >= Some(dot[0]) {
                    return false;
                }
                x = Some(dot[0]);
            }
            data = &data[n..];
        }
    }
    true
}
impl<'a> Film<'a> {
    pub fn read(body: &'a [u8]) -> Option<Self> {
        if body.len() < TABLE || body[0] != 1 {
            return None;
        }
        let film = Self {
            body,
            rate: body[1],
            frames: le16(&body[2..]),
        };
        if !(1..=30).contains(&film.rate) || !(1..=1000).contains(&film.frames) {
            return None;
        }
        let data = body.get(film.start()..)?;
        if film.offset(0) != 0 || film.offset(film.frames) != data.len() {
            return None;
        }
        for i in 0..film.frames {
            if !valid(data.get(film.offset(i)..film.offset(i + 1))?) {
                return None;
            }
        }
        Some(film)
    }
    fn start(&self) -> usize {
        TABLE + 4 * (self.frames as usize + 1)
    }
    fn offset(&self, i: u16) -> usize {
        le32(&self.body[TABLE + 4 * i as usize..]) as usize
    }
    pub fn rows(self, page: &'a Canvas, worn: Worn, frame: u16) -> Rows<'a> {
        let i = if frame < self.frames { frame } else { 0 };
        let data = &self.body[self.start()..];
        let mut rows = Rows {
            page,
            worn,
            still: &self.body[4..TABLE],
            next: &data[self.offset(i)..self.offset(i + 1)],
            solid: [0; 3],
        };
        rows.solid[2] = rows.mask(0);
        rows
    }
}
pub struct Rows<'a> {
    page: &'a Canvas,
    worn: Worn,
    still: &'a [u8],
    next: &'a [u8],
    solid: [u128; 3],
}
pub fn expand(p: u16) -> [u8; 3] {
    let r = (p >> 11) as u8;
    let g = ((p >> 5) & 63) as u8;
    let b = (p & 31) as u8;
    [r << 3 | r >> 2, g << 2 | g >> 4, b << 3 | b >> 2]
}
fn shade(p: u16) -> u16 {
    let [r, g, b] = expand(p).map(|x| x as u16 * 31);
    (r >> 11) << 11 | (g >> 10) << 5 | b >> 11
}
impl Rows<'_> {
    fn mask(&self, y: usize) -> u128 {
        if y >= 64 {
            return 0;
        }
        let mut bits = 0;
        for x in 0..128 {
            let p = self.page.pixel(x, y);
            if p != 0 && (self.worn.drawn || p & 32 == 0) {
                bits |= 1u128 << x
            }
        }
        bits
    }
    pub fn row(&mut self, y: usize, out: &mut [u16; 128]) {
        self.solid = [self.solid[1], self.solid[2], self.mask(y + 1)];
        let full = self.solid[0] | self.solid[1] | self.solid[2];
        let near = full | full << 1 | full >> 1;
        for (x, d) in out.iter_mut().enumerate() {
            *d = if self.worn.bare {
                0
            } else {
                le16(&self.still[256 * y + 2 * x..])
            }
        }
        let mut over = &[][..];
        if self.next.first() == Some(&(y as u8)) {
            let [back, front, dim] =
                [self.next[1], self.next[2], self.next[3]].map(|n| 3 * n as usize);
            let dots = &self.next[4..];
            if !self.worn.bare {
                for dot in dots[..back].chunks_exact(3) {
                    out[dot[0] as usize] = le16(&dot[1..])
                }
            }
            over = &dots[back..back + front + if self.worn.bare { dim } else { 0 }];
            self.next = &dots[back + front + dim..];
        }
        for (x, d) in out.iter_mut().enumerate() {
            let p = self.page.pixel(x, y);
            if p != 0 {
                *d = if p == 1 { 0 } else { p }
            } else if near >> x & 1 != 0 {
                *d = shade(*d)
            }
        }
        for dot in over.chunks_exact(3) {
            let x = dot[0] as usize;
            if self.page.pixel(x, y) == 0 && near >> x & 1 == 0 {
                out[x] = le16(&dot[1..])
            }
        }
    }
}
#[derive(Default)]
pub struct Pace {
    last: Option<u32>,
}
impl Pace {
    pub fn due(&mut self, now: u32, rate: u8) -> bool {
        let gap = 1000 / rate as u32;
        let mut next = now;
        if let Some(last) = self.last {
            let elapsed = now.wrapping_sub(last);
            if elapsed < gap {
                return false;
            }
            if elapsed < gap * 4 {
                next = last.wrapping_add(gap)
            }
        }
        self.last = Some(next);
        true
    }
}
