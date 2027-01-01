use super::{
    auth::{self, Digest, Key},
    canvas::Canvas,
    card::Card,
    film::id,
    le16, le32,
};
use crate::Cursor;
use alloc::string::String;

#[derive(Clone, Copy, Default)]
pub struct Worn {
    pub id: u32,
    pub bare: bool,
    pub drawn: bool,
}

pub struct Feed {
    pub pictures: u32,
    pub cards: u32,
    pub words: u32,
    pub epoch: u32,
    pub zone: i32,
    pub light: u8,
    pub style: u8,
    pub offer: String,
    pub key: Key,
    pub forget: bool,
    pub got_time: bool,
    pub got_light: bool,
    pub got_offer: bool,
    pub got_key: bool,
    pub proven: bool,
    pub styled: bool,
    pub card: Card,
    pub local: bool,
    pub got_card: bool,
    pub worn: Worn,
    pub next: Worn,
    was: Worn,
    pub torn: bool,
    pub fading: u8,
    pub film_hash: Key,
    pub film_size: usize,
    pub got_film: bool,
    pub piece: [u8; 2056],
    pub piece_size: usize,
    head: [u8; 3],
    small: [u8; 136],
    kind: u8,
    len: usize,
    done: usize,
    have: usize,
    mask: u64,
    cursor: Cursor,
    fade: u8,
    locked: bool,
    covered: bool,
    interrupted: bool,
    wanted: Key,
    pub session: Key,
    due: [u8; 16],
    tag: [u8; 16],
    held: Option<(u8, usize)>,
    number: u32,
    ask: Option<(u32, usize)>,
    taking: bool,
    digest: Option<Digest>,
}

impl Feed {
    pub fn restart(&mut self) {
        self.cut();
        self.locked = false;
        self.proven = false;
        self.covered = false;
        self.styled = false;
        self.got_time = false;
        self.got_light = false;
        self.got_offer = false;
        self.got_key = false;
        self.forget = false;
        self.got_film = false;
        self.unask();
        self.next = Worn::default();
        self.film_size = 0;
        self.number = 0;
        self.words = 0;
    }
    pub fn expect(&mut self, proof: Key, session: Key) {
        self.wanted = proof;
        self.session = session;
        self.locked = true;
    }
    pub fn cut(&mut self) {
        self.have = 0;
        self.kind = 0;
        self.len = 0;
        self.done = 0;
        self.fade = 0;
        if self.interrupted {
            self.local = true;
            self.got_card = true;
        }
        self.interrupted = false;
        self.held = None;
        self.digest = None;
    }
    pub fn drop_page(&mut self) {
        self.local = false;
        self.interrupted = false;
        self.got_card = false;
    }
    pub fn refuse(&mut self) {
        self.drop_page();
        self.worn = self.was;
    }
    pub fn painting(&self) -> bool {
        let k = self.held.map(|p| p.0).unwrap_or(if self.have > 0 {
            self.head[0]
        } else {
            self.kind
        });
        matches!(k, b'F' | b'R')
    }
    pub fn ask(&mut self, film: u32, from: usize) {
        self.unask();
        self.ask = Some((film, from));
    }
    pub fn unask(&mut self) {
        self.ask = None;
        self.taking = false;
        self.piece_size = 0;
    }
    fn header(&mut self) -> Option<()> {
        let k = self.head[0];
        self.kind = k;
        self.len = le16(&self.head[1..]) as usize;
        self.done = 0;
        self.have = 0;
        if k == 0 || self.locked && !self.proven && k != b'A' {
            return None;
        }
        if self.proven {
            if self.held.is_some() != (k == b'M') {
                return None;
            }
            if k == b'M' {
                if self.len != 16 {
                    return None;
                }
            } else {
                self.digest = Some(Digest::tag(&self.session, self.number, &self.head)?);
            }
        }
        if matches!(k, b'F' | b'R') {
            if self.len < 8 || k == b'F' && !(self.len - 8).is_multiple_of(256) {
                return None;
            }
            self.torn = true;
            if self.local {
                self.interrupted = true;
                self.local = false
            }
        }
        if k == b'G' {
            self.taking = self.ask.is_some();
        }
        Some(())
    }
    fn mask(&mut self) -> Option<()> {
        self.mask = u64::from_le_bytes(self.small[..8].try_into().ok()?);
        let rows = self.mask.count_ones() as usize;
        if !self.covered && rows != 64 {
            return None;
        }
        if self.kind == b'F' && self.len != 8 + 256 * rows {
            return None;
        }
        if self.len < 8 + rows * 2 || rows == 0 && self.len != 8 {
            return None;
        }
        self.cursor = Cursor {
            row: self.mask.trailing_zeros() as u8,
            packed: self.kind == b'R',
            covered: self.covered,
            ..Cursor::default()
        };
        Some(())
    }
    pub fn take(&mut self, canvas: &mut Canvas, bytes: &[u8]) -> Option<usize> {
        let mut at = 0;
        while at < bytes.len() {
            if self.kind == 0 {
                let n = (3 - self.have).min(bytes.len() - at);
                self.head[self.have..self.have + n].copy_from_slice(&bytes[at..at + n]);
                self.have += n;
                at += n;
                if self.have < 3 {
                    break;
                }
                self.header()?;
            }
            let picture = matches!(self.kind, b'F' | b'R');
            let mut n = (self.len - self.done).min(bytes.len() - at);
            if picture && self.done < 8 {
                n = n.min(8 - self.done)
            }
            let part = &bytes[at..at + n];
            if n != 0 {
                if let Some(d) = &mut self.digest {
                    d.add(part)?;
                }
                if picture && self.done >= 8 {
                    if !self.cursor.paint(
                        &mut canvas.px,
                        &mut canvas.changed,
                        self.mask,
                        part,
                        self.done + n == self.len,
                    ) {
                        return None;
                    }
                } else {
                    let dst: &mut [u8] = match self.kind {
                        b'M' if self.proven => &mut self.tag,
                        b'G' if self.taking => &mut self.piece,
                        b'G' => &mut [],
                        _ => &mut self.small,
                    };
                    if let Some(room) = dst.get_mut(self.done..) {
                        let size = n.min(room.len());
                        room[..size].copy_from_slice(&part[..size]);
                    }
                }
                at += n;
                self.done += n;
                if picture && self.done == 8 {
                    self.mask()?;
                }
            }
            if self.done == self.len && self.finish()? {
                break;
            }
        }
        Some(at)
    }
    fn finish(&mut self) -> Option<bool> {
        let k = core::mem::take(&mut self.kind);
        if !self.proven {
            return self.apply(k, self.len);
        }
        if k != b'M' {
            self.due = self.digest.take()?.seal(&self.session)?;
            self.held = Some((k, self.len));
            self.number = self.number.checked_add(1)?;
            return Some(false);
        }
        if !auth::same(&self.tag, &self.due) {
            return None;
        }
        let (kind, len) = self.held.take()?;
        self.apply(kind, len)
    }
    fn apply(&mut self, k: u8, n: usize) -> Option<bool> {
        self.words = self.words.wrapping_add(1);
        let b = &self.small;
        match k {
            b'F' | b'R' => {
                self.covered = true;
                self.pictures = self.pictures.wrapping_add(1);
                self.interrupted = false;
                self.torn = false;
                self.worn = self.next;
                self.fading = core::mem::take(&mut self.fade);
                return Some(true);
            }
            b'A' if self.locked => {
                if self.proven || n != 32 || !auth::same(&b[..32], &self.wanted) {
                    return None;
                }
                self.proven = true;
            }
            b'T' if n == 8 => {
                self.epoch = le32(b);
                self.zone = le32(&b[4..]) as i32;
                self.got_time = true;
                return Some(true);
            }
            b'L' if n == 1 => {
                self.light = b[0].min(100);
                self.got_light = true;
            }
            b'C' if n == 1 => {
                self.style = b[0];
                self.styled = true;
            }
            b'V' => self.fade = if n == 1 && !self.local { b[0] } else { 0 },
            b'P' if n <= b.len() => {
                if let Some(card) = Card::read(&b[..n]) {
                    self.card = card;
                    self.cards = self.cards.wrapping_add(1);
                    self.local = true;
                    self.got_card = true;
                    self.covered = false;
                    self.fade = 0;
                    self.was = self.worn;
                    self.worn = self.next;
                    self.worn.drawn = true;
                    return Some(true);
                }
            }
            b'D' if self.proven && n == 5 => {
                self.next = Worn {
                    id: id(b),
                    bare: b[4] & 1 != 0,
                    drawn: false,
                }
            }
            b'N' if self.proven && n == 36 => {
                let size = le32(&b[32..]) as usize;
                self.got_film |= self.film_size != size || self.film_hash != b[..32];
                self.film_hash.copy_from_slice(&b[..32]);
                self.film_size = size;
            }
            b'G' if self.proven && self.taking && (8..=self.piece.len()).contains(&n) => {
                let film = id(&self.piece);
                if self.ask == Some((film, le32(&self.piece[4..]) as usize)) {
                    self.unask();
                    self.piece_size = n - 8;
                    if n == 8 && film == id(&self.film_hash) {
                        self.film_size = 0
                    }
                }
            }
            b'U' if !self.locked && n < 112 => {
                self.offer = super::text(&b[..n]);
                self.got_offer = true;
            }
            b'K' if !self.locked && n == 32 => {
                self.key.copy_from_slice(&b[..32]);
                self.forget = false;
                self.got_key = true;
            }
            b'S' if self.proven && n > 32 && n <= b.len() => {
                if !auth::same(&auth::hmac(&self.session, &b[32..n])?, &b[..32]) {
                    return None;
                }
                if b[32] == b'U' && n - 33 < 112 {
                    self.offer = super::text(&b[33..n]);
                    self.got_offer = true;
                }
                if b[32] == b'K' && n == 33 {
                    self.forget = true;
                    self.got_key = true;
                    return Some(true);
                }
            }
            _ => {}
        }
        Some(false)
    }
}

impl Default for Feed {
    fn default() -> Self {
        Self {
            pictures: Default::default(),
            cards: Default::default(),
            words: Default::default(),
            epoch: Default::default(),
            zone: Default::default(),
            light: 70,
            style: Default::default(),
            offer: Default::default(),
            key: Default::default(),
            forget: Default::default(),
            got_time: Default::default(),
            got_light: Default::default(),
            got_offer: Default::default(),
            got_key: Default::default(),
            proven: Default::default(),
            styled: Default::default(),
            card: Default::default(),
            local: Default::default(),
            got_card: Default::default(),
            worn: Default::default(),
            next: Default::default(),
            was: Default::default(),
            torn: Default::default(),
            fading: Default::default(),
            film_hash: Default::default(),
            film_size: Default::default(),
            got_film: Default::default(),
            piece: [0; 2056],
            piece_size: Default::default(),
            head: Default::default(),
            small: [0; 136],
            kind: Default::default(),
            len: Default::default(),
            done: Default::default(),
            have: Default::default(),
            mask: Default::default(),
            cursor: Default::default(),
            fade: Default::default(),
            locked: Default::default(),
            covered: Default::default(),
            interrupted: Default::default(),
            wanted: Default::default(),
            session: Default::default(),
            due: Default::default(),
            tag: Default::default(),
            held: Default::default(),
            number: Default::default(),
            ask: Default::default(),
            taking: Default::default(),
            digest: Default::default(),
        }
    }
}
