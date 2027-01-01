use super::{canvas::Canvas, feed::Feed};
#[derive(Default, PartialEq)]
enum Panel {
    #[default]
    Note,
    Page,
    Clock,
}
#[derive(PartialEq)]
pub enum View {
    Same,
    Served,
    Away,
}
#[derive(Default)]
pub struct Player {
    pub knows: bool,
    panel: Panel,
    base: u32,
    at: u32,
    drawn: u32,
    pub lag: u32,
    lags_since: u32,
    pictures: u32,
    ends: Option<u32>,
    late: Option<u32>,
}
impl Player {
    pub fn keep(&mut self, now: u32) {
        let passed = now.wrapping_sub(self.at) / 1000;
        self.base = self.base.wrapping_add(passed);
        self.at = self.at.wrapping_add(passed * 1000);
    }
    pub fn hear(&mut self, said: u32, now: u32) {
        self.keep(now);
        let behind = if self.knows {
            self.base.saturating_sub(said)
        } else {
            0
        };
        if (2..=60).contains(&behind) {
            if self.lag == 0 {
                self.lags_since = now;
                self.lag = behind;
            }
            self.lag = self.lag.min(behind);
            if now.wrapping_sub(self.lags_since) >= 30000 {
                self.base -= self.lag;
                self.lag = 0;
            }
            return;
        }
        self.lag = 0;
        if self.knows && self.base >= said && behind <= 1 {
            return;
        }
        self.base = said;
        self.at = now;
        self.knows = true;
    }
    pub fn epoch(&self, now: u32) -> u32 {
        self.base.wrapping_add(now.wrapping_sub(self.at) / 1000)
    }
    pub fn local(&self, now: u32, feed: &Feed) -> u32 {
        self.epoch(now).wrapping_add_signed(feed.zone)
    }
    fn spent(&self, now: u32, linked: bool) -> bool {
        let t = self.epoch(now);
        let wait = if linked { 2 } else { 0 };
        self.ends
            .is_some_and(|end| self.knows && t >= end && t - end >= wait)
            || self
                .late
                .is_some_and(|late| now.wrapping_sub(late) >= wait * 1000)
    }
    pub fn left(&self, now: u32) -> u32 {
        if self.late.is_some() {
            return 0;
        }
        self.ends
            .map_or(u32::MAX, |end| end.saturating_sub(self.epoch(now)))
    }
    pub fn overdue(&self, now: u32, f: &Feed) -> bool {
        self.panel == Panel::Page && f.painting() && self.spent(now, true)
    }
    fn put(&mut self, p: Panel) {
        self.panel = p;
        self.ends = None;
        self.late = None;
    }
    pub fn covered(&mut self) {
        self.put(Panel::Note)
    }
    pub fn look(
        &mut self,
        now: u32,
        linked: bool,
        quiet: bool,
        f: &mut Feed,
        c: &mut Canvas,
    ) -> View {
        if self.pictures != f.pictures {
            self.put(Panel::Page)
        }
        self.pictures = f.pictures;
        if f.local && !self.knows {
            f.got_card = true;
            self.put(Panel::Clock);
            return View::Away;
        }
        if f.local && f.got_card && self.epoch(now) >= f.card.until {
            f.refuse();
            if self.late.is_none_or(|at| now.wrapping_sub(at) >= 2000) {
                self.late = Some(now)
            }
        }
        if f.local && (f.got_card || !self.spent(now, linked)) {
            self.put(Panel::Page);
            self.ends = Some(f.card.until);
            let time = self.local(now, f);
            let page = if f.card.kind != 1 {
                0
            } else if f.card.seconds {
                time
            } else {
                time / 60
            };
            if f.got_card || self.drawn != page {
                f.got_card = false;
                self.drawn = page;
                f.card.draw(c, time);
                f.torn = false;
            }
            return View::Served;
        }
        let gone = !f.painting() && self.spent(now, linked);
        if !gone && !quiet && (self.panel != Panel::Clock || f.painting()) {
            return View::Same;
        }
        if gone {
            f.drop_page()
        }
        if gone || self.panel != Panel::Clock {
            self.put(Panel::Clock)
        }
        View::Away
    }
}
