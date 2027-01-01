use super::{
    auth::{self, Digest},
    canvas::Canvas,
    delay, le32, log,
    net::REQUEST,
    now,
    panel::Panel,
    store, version, watchdog,
};
use alloc::{format, string::String};
use core::ffi::CStr;

#[derive(PartialEq, Debug, Clone, Copy, Default)]
pub enum Boot {
    Settled,
    Trying,
    #[default]
    Unsure,
}
use Boot::*;
fn live(bytes: &[u8; 32]) -> bool {
    let mut sum = 0u32;
    for b in &bytes[..4] {
        sum ^= *b as u32;
        for _ in 0..8 {
            sum = if sum & 1 != 0 {
                sum >> 1 ^ 0xedb88320
            } else {
                sum >> 1
            };
        }
    }
    le32(bytes) != u32::MAX && !matches!(le32(&bytes[24..]), 3 | 4) && le32(&bytes[28..]) == !sum
}
fn state(s: u32) -> Boot {
    match s {
        0 | 1 => Trying,
        2..=4 | u32::MAX => Settled,
        _ => Unsure,
    }
}
fn records(first: &[u8; 32], second: &[u8; 32], slot: u32, slots: u32) -> Boot {
    if slot >= slots {
        return Unsure;
    }
    let chosen = match (live(first), live(second)) {
        (false, false) => return Settled,
        (false, true) => second,
        (true, true) if le32(second) > le32(first) => second,
        _ => first,
    };
    if le32(chosen).wrapping_sub(1) % slots != slot {
        return Settled;
    }
    state(le32(&chosen[24..]))
}
fn decide(result: i32, s: u32, record: Boot) -> Boot {
    match result {
        0 if state(s) == Trying || record == Trying => Trying,
        0 if state(s) == Settled && record == Settled => Settled,
        0x106 => Settled,
        0x105 => record,
        _ => Unsure,
    }
}
use super::driver::{
    fd_ota_read, fd_ota_state, fd_restart, fd_rollback, fd_update_abort, fd_update_begin,
    fd_update_end, fd_update_error, fd_update_write, fd_valid,
};
fn lookup() -> Boot {
    let (mut slot, mut slots, mut image) = (u32::MAX, 0, u32::MAX);
    let result = unsafe { fd_ota_state(&mut slot, &mut slots, &mut image) };
    let mut a = [0; 32];
    let mut b = [0; 32];
    let record = if matches!(result, 0 | 0x105)
        && unsafe { fd_ota_read(0, a.as_mut_ptr(), 32) && fd_ota_read(4096, b.as_mut_ptr(), 32) }
    {
        records(&a, &b, slot, slots)
    } else {
        Unsure
    };
    decide(result, image, record)
}
pub struct Offer {
    pub version: String,
    pub hash: String,
    pub size: usize,
}
impl Offer {
    pub fn parse(s: &str) -> Option<Self> {
        let mut fields = s.split_ascii_whitespace();
        let v = fields.next()?;
        let hash = fields.next()?;
        let n = fields.next()?;
        if v.len() > 23
            || !v
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || !auth::is_hex(hash, 64)
            || !n.bytes().all(|b| b.is_ascii_digit())
            || fields.next().is_some()
        {
            return None;
        }
        let size = n.parse().ok()?;
        if !(100001..0x330000).contains(&size) {
            return None;
        }
        Some(Self {
            version: v.into(),
            hash: hash.into(),
            size,
        })
    }
}
#[derive(Default)]
pub struct Update {
    pub boot: Boot,
    tries: u8,
    first: Option<u32>,
    last: u32,
    looked: u32,
}
impl Update {
    pub fn start(&mut self, power: bool) {
        self.boot = lookup();
        let trying = store::get(c"trying");
        if power {
            store::note(c"bad", "");
        } else if !trying.is_empty() && trying != version() {
            store::note(c"bad", &trying);
        }
        if !trying.is_empty() && self.boot == Settled {
            store::note(c"trying", "");
        }
    }
    fn qualifies(&mut self, t: u32) -> bool {
        self.last = t;
        let first = *self.first.get_or_insert(t);
        self.boot == Trying && t.wrapping_sub(first) >= 300000
    }
    fn lost(&self, t: u32) -> bool {
        self.boot == Trying && t.wrapping_sub(self.last) > 360000
    }
    pub fn works(&mut self) {
        if self.qualifies(now()) && unsafe { fd_valid() } {
            self.boot = Settled;
            store::note(c"trying", "");
            store::note(c"bad", "");
        }
    }
    pub fn mind(&mut self) {
        let t = now();
        if self.boot == Unsure && t.wrapping_sub(self.looked) > 10000 {
            self.looked = t;
            self.boot = lookup();
            if self.boot == Settled {
                store::note(c"trying", "");
            }
        }
        if self.lost(t) {
            unsafe { fd_rollback() }
        }
    }
    pub fn wanted(&self, text: &str, saved: bool) -> Option<Offer> {
        if !saved || self.boot != Settled || self.tries >= 3 {
            return None;
        }
        Offer::parse(text)
            .filter(|offer| offer.version != version() && store::get(c"bad") != offer.version)
    }
    pub fn install(
        &mut self,
        offer: Offer,
        address: &str,
        path: &str,
        canvas: &mut Canvas,
        panel: &mut Panel,
        buf: &mut [u8; 2048],
    ) {
        self.tries += 1;
        canvas.update(0);
        panel.plain(canvas);
        log(&format!("update: {} to {}", version(), offer.version));
        let opened = REQUEST.open(address, path, 10000, false);
        let begun = opened.is_some_and(|r| r.code == 200 && r.length == Some(offer.size))
            && unsafe { fd_update_begin(offer.size) };
        let good = begun && download(&offer, canvas, panel, buf).is_some();
        REQUEST.stop();
        if !good || !unsafe { fd_update_end() } {
            if begun && !good {
                unsafe { fd_update_abort() }
            }
            let why = unsafe { CStr::from_ptr(fd_update_error()) }.to_string_lossy();
            log(&format!("update failed: {why}"));
            return;
        }
        store::note(c"trying", &offer.version);
        delay(300);
        unsafe { fd_restart() }
    }
}
fn download(
    offer: &Offer,
    canvas: &mut Canvas,
    panel: &mut Panel,
    buf: &mut [u8; 2048],
) -> Option<()> {
    let mut d = Digest::start()?;
    let mut last = now();
    let mut got = 0;
    let mut shown = None;
    while got < offer.size && now().wrapping_sub(last) < 15000 {
        watchdog();
        let available = REQUEST.available();
        if available == 0 {
            if !REQUEST.connected() && REQUEST.available() == 0 {
                break;
            }
            delay(2);
            continue;
        }
        let room = buf.len().min(available).min(offer.size - got);
        let n = REQUEST.read(&mut buf[..room]);
        if n == 0 {
            delay(1);
            continue;
        }
        if got == 0 && buf[0] != 0xe9 {
            return None;
        }
        d.add(&buf[..n])?;
        if unsafe { fd_update_write(buf.as_mut_ptr(), n) } != n {
            return None;
        }
        got += n;
        last = now();
        let percent = (got * 100 / offer.size) as i32;
        if shown != Some(percent) {
            shown = Some(percent);
            canvas.update(percent);
            panel.plain(canvas)
        }
    }
    (got == offer.size && auth::hex(&d.finish()?) == offer.hash).then_some(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn limits() {
        let h = "a".repeat(64);
        for size in [100000, 100001, 3342335, 3342336] {
            assert_eq!(
                Offer::parse(&format!("0.6.1 {h} {size}")).is_some(),
                (100001..=3342335).contains(&size)
            );
        }
        for bad in ["", "abcdefghijklmnopqrstuvwx", "v/1"] {
            assert!(Offer::parse(&format!("{bad} {h} 100001")).is_none())
        }
    }
    #[test]
    fn trial_deadlines_wrap() {
        for first in [1, u32::MAX - 123] {
            let mut u = Update {
                boot: Trying,
                ..Default::default()
            };
            assert!(!u.qualifies(first));
            assert!(!u.qualifies(first.wrapping_add(299999)));
            let keep = first.wrapping_add(300000);
            assert!(u.qualifies(keep));
            assert!(!u.lost(keep.wrapping_add(360000)));
            assert!(u.lost(keep.wrapping_add(360001)));
            u.boot = Unsure;
            assert!(!u.lost(keep.wrapping_add(360001)));
            assert!(!u.qualifies(keep));
        }
    }
    #[test]
    fn trial_wins() {
        let mut a = [255; 32];
        let b = a;
        assert_eq!(records(&a, &b, 0, 2), Settled);
        assert_eq!(records(&a, &b, 0, 0), Unsure);
        a[..4].copy_from_slice(&1u32.to_le_bytes());
        a[24..28].copy_from_slice(&1u32.to_le_bytes());
        a[28..].copy_from_slice(&0x4743989au32.to_le_bytes());
        assert_eq!(records(&a, &b, 0, 2), Trying);
        assert_eq!(records(&a, &b, 1, 2), Settled);
        assert_eq!(decide(0, 2, Trying), Trying);
        assert_eq!(decide(0, 2, Unsure), Unsure);
        assert_eq!(decide(0, 1, Settled), Trying);
        assert_eq!(decide(-1, 2, Settled), Unsure);
    }
}
