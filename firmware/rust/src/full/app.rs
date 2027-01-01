use super::{
    auth, button, c,
    canvas::*,
    delay, discovery,
    feed::Feed,
    film::{self, Pace},
    log,
    net::{self, CARRIER, SERVER},
    now,
    ota::{Boot, Update},
    panel::{Panel, Veil},
    player::{Player, View},
    portal::{self, Portal, Wish},
    random,
    shelf::{self, Shelves, Status},
    store::{self, Saved},
    text, version, watchdog,
};
use alloc::{format, string::String};
use core::{
    fmt::Write,
    sync::atomic::{AtomicU32, Ordering::Relaxed},
};

use super::driver::{
    fd_block, fd_channel, fd_disconnect, fd_heap, fd_ip, fd_join, fd_low, fd_mac, fd_online,
    fd_reset, fd_serial, fd_signal, fd_ssid, fd_station, fd_watch, fd_wifi,
};
static REASON: AtomicU32 = AtomicU32::new(0);
static JOINS: AtomicU32 = AtomicU32::new(0);
#[unsafe(no_mangle)]
pub(super) extern "C" fn fd_event(event: i32, reason: i32) {
    match event {
        0 => {
            if reason != 8 {
                REASON.store(reason as u32, Relaxed)
            }
            log(&format!("wifi: not joined, reason {reason}"))
        }
        1 => {
            JOINS.fetch_add(1, Relaxed);
        }
        2..=6 => {
            let what = [
                "network is up",
                "network is down",
                "phone joined",
                "phone left",
                "phone got an address",
            ][(event - 2) as usize];
            log(&format!("setup {}: {what}", now()))
        }
        _ => {}
    }
}
fn reason() -> u32 {
    REASON.load(Relaxed)
}
fn online() -> bool {
    #[cfg(feature = "bench")]
    if super::scripted() {
        return unsafe { super::bench::fd_near() };
    }
    unsafe { fd_online() }
}
fn joined() -> bool {
    online() && unsafe { fd_ip() } != 0
}
fn ssid() -> String {
    let mut buf = [0; 33];
    unsafe { fd_ssid(buf.as_mut_ptr(), buf.len()) }
    text(&buf)
}
fn begin(name: &str, pass: &str) {
    REASON.store(0, Relaxed);
    let password = c(pass);
    unsafe {
        fd_disconnect();
        fd_join(
            c(name).as_ptr(),
            if pass.is_empty() {
                core::ptr::null()
            } else {
                password.as_ptr()
            },
        )
    }
}
fn answers(address: &str) -> bool {
    let (code, body) = net::get(address, "/healthz", 8, 4000);
    code == 200 && body == "ok"
}
fn wait(ms: u32, leave: bool) -> bool {
    let start = now();
    while now().wrapping_sub(start) < ms {
        watchdog();
        portal::run();
        if !leave && joined() {
            return true;
        }
        delay(5)
    }
    false
}

#[derive(Default, PartialEq)]
pub(super) enum Mode {
    #[default]
    Joining,
    Live,
    Setup,
}
#[derive(Default, PartialEq, Clone, Copy)]
pub(super) enum Why {
    #[default]
    New,
    Asked,
    NoWifi,
    NoServer,
}
#[derive(PartialEq, Default, Copy, Clone)]
enum Trouble {
    #[default]
    Fine,
    Unreachable,
    Busy,
    Refused,
    Unpaired,
}
use Trouble::*;
#[derive(Default)]
pub(super) struct App {
    pub saved: Saved,
    pub mode: Mode,
    why: Why,
    portal: Portal,
    pub panel: Panel,
    pub feed: Feed,
    pub player: Player,
    update: Update,
    pub shelves: Shelves,
    pub id: String,
    pub serving: String,
    trouble: Trouble,
    pub from_server: bool,
    disowned: bool,
    stranger: bool,
    no_key_there: bool,
    shown: u8,
    phone_left: bool,
    sampling: bool,
    pub pressed: u32,
    calm: bool,
    since: u32,
    last_data: u32,
    last_good: u32,
    last_word: u32,
    last_room: u32,
    pub last_try: u32,
    last_wifi: u32,
    last_told: u32,
    note_at: u32,
    note_for: u32,
    misses: u32,
    last_seek: u32,
    counter: u32,
    opened: u32,
    signed: bool,
    asked_key: bool,
    starts_told: bool,
    veil: Veil,
    drawn: u32,
    pub dressed: Option<u32>,
    pub frame: u16,
    pace: Pace,
    allowance: u8,
    refill: u32,
    carrying: bool,
    asked_next: bool,
    offered: bool,
    unsure: bool,
    carried: usize,
    carrier_heard: u32,
    last_load: u32,
    slowest: u32,
    last_worn: u32,
    told_films: String,
    #[cfg(feature = "bench")]
    pub credits: u32,
}
impl App {
    #[cfg(feature = "bench")]
    pub fn script_boot(&mut self) {
        self.update.boot = Boot::Settled;
        self.allowance = 3;
    }

    fn lift(&mut self) {
        self.veil.end(now());
        self.panel.veil(256)
    }
    fn say(&mut self, c: &mut Canvas, title: &str, a: &str, b: &str, color: u16, ms: u32) {
        c.note(title, a, b, color);
        self.lift();
        self.panel.plain(c);
        self.from_server = false;
        self.note_at = now();
        self.note_for = ms;
    }
    fn stop_carrying(&mut self) {
        if self.carrying {
            CARRIER.stop()
        }
        self.carrying = false;
        self.feed.unask()
    }
    fn setup_screen(&mut self, c: &mut Canvas) {
        self.shown = portal::phone();
        if self.shown == 0 {
            let title = if self.phone_left {
                "Scan again"
            } else {
                ["New here", "Set me up", "No Wi-Fi", "No server"][self.why as usize]
            };
            c.setup(&self.portal.code, title)
        } else {
            c.phone(self.shown == 2)
        }
        self.phone_left = self.shown != 0;
        self.panel.light(30);
        self.panel.plain(c);
        self.from_server = false;
        self.note_for = 0;
    }
    pub fn enter_setup(&mut self, c: &mut Canvas, why: Why) {
        let again = self.trouble == Unpaired && self.disowned
            || self.stranger && self.trouble == Unreachable;
        self.stop_carrying();
        SERVER.stop();
        self.feed.cut();
        self.mode = Mode::Setup;
        self.why = why;
        self.since = now();
        self.last_try = self.since;
        self.feed.drop_page();
        self.player.covered();
        self.phone_left = false;
        unsafe { fd_disconnect() }
        self.panel.light(30);
        self.say(c, "One moment", "Looking for Wi-Fi", "", AMBER, 0);
        self.portal
            .start(again, self.saved.key.is_some(), &self.saved.server);
        self.setup_screen(c)
    }
    pub fn enter_live(&mut self) {
        self.portal.stop();
        self.mode = Mode::Live;
        self.since = now();
        self.last_wifi = self.since;
        self.last_data = self.since;
        self.last_good = self.since;
        self.last_try = 0;
        self.serving = self.saved.server.clone();
        self.trouble = Fine;
        self.misses = 0;
        self.last_seek = 0;
        self.signed = false;
        self.disowned = false;
        self.stranger = false;
        self.pressed = 0;
        let [a, b, c, d] = unsafe { fd_ip() }.to_le_bytes();
        log(&format!("on {} as {a}.{b}.{c}.{d}", ssid()))
    }
    fn try_wish(&mut self, c: &mut Canvas, buf: &mut [u8; 2048], w: Wish) {
        if !(joined() && ssid() == w.ssid && self.saved.ssid == w.ssid && self.saved.pass == w.pass)
        {
            self.say(c, "Joining", &w.ssid, "", AMBER, 0);
            begin(&w.ssid, &w.pass);
            if !wait(25000, false) {
                let r = reason();
                let key = matches!(r, 14 | 15 | 202 | 204);
                let message = if key {
                    format!("That password didn't work for {}.", w.ssid)
                } else if r == 201 {
                    format!(
                        "{} wasn't found. The wall only sees 2.4 GHz networks.",
                        w.ssid
                    )
                } else {
                    format!(
                        "Couldn't join {}. Check the password and try again.",
                        w.ssid
                    )
                };
                unsafe { fd_disconnect() }
                portal::say("error", &message);
                self.say(
                    c,
                    if key {
                        "Wrong password"
                    } else {
                        "Couldn't join"
                    },
                    &w.ssid,
                    "Try again on your phone",
                    RED,
                    8000,
                );
                return;
            }
        }
        if net::safe(&w.server) {
            let name = net::bare(&w.server);
            portal::say(
                "done",
                &format!(
                    "The wall is on {}. It now closes this page and tries {name}. If that doesn't work, it shows the code for this page again.",
                    w.ssid
                ),
            );
            self.say(c, "Trying", name, "", AMBER, 0);
            wait(5000, true);
            self.portal.stop();
            let ok = wait(12000, false) && answers(&w.server);
            if ok && w.fresh {
                self.saved.clear_key()
            }
            self.saved.ssid = w.ssid;
            self.saved.pass = w.pass;
            self.saved.server = w.server;
            self.saved.proven = ok;
            self.saved.save();
            if ok {
                self.enter_live()
            } else {
                self.enter_setup(c, Why::NoServer)
            }
            return;
        }
        let ok = !w.server.is_empty() && answers(&w.server);
        let mut found = None;
        if !ok && (w.server.is_empty() || w.server == self.saved.server) {
            self.say(
                c,
                "Looking",
                "for Flightdeck",
                &format!("on {}", w.ssid),
                AMBER,
                0,
            );
            found = discovery::find(buf).into_iter().find(|address| {
                watchdog();
                answers(address)
            });
        }
        let prove = found.is_some() && self.saved.key.is_some() && !w.fresh;
        if ok && w.fresh {
            self.saved.clear_key()
        }
        self.saved.ssid = w.ssid.clone();
        self.saved.pass = w.pass;
        self.saved.proven = ok || prove;
        if !w.server.is_empty() || net::safe(&self.saved.server) {
            self.saved.server = w.server.clone()
        }
        self.saved.save();
        if !ok && !prove {
            if let Some(address) = found {
                portal::say("found", &address);
                self.say(
                    c,
                    "Found server",
                    &address,
                    "Confirm on your phone",
                    AMBER,
                    60000,
                );
            } else {
                let msg = if w.server.is_empty() {
                    format!(
                        "The wall joined {}, but found no Flightdeck server there. Start Flightdeck, or type its address under More.",
                        w.ssid
                    )
                } else {
                    format!(
                        "The wall joined {}, but the server didn't answer at {}. Check that address under More, or clear it to let the wall look for the server, and check that this network is allowed to reach it.",
                        w.ssid, w.server
                    )
                };
                portal::say("error", &msg);
                self.say(
                    c,
                    "No server",
                    if w.server.is_empty() {
                        &w.ssid
                    } else {
                        &w.server
                    },
                    "Check it on your phone",
                    RED,
                    8000,
                );
                self.why = Why::NoServer;
            }
            return;
        }
        let msg = if prove {
            format!(
                "The wall is on {} and is looking for the Flightdeck server it was paired with. You can close this page.",
                w.ssid
            )
        } else {
            format!(
                "The wall is on {} and uses Flightdeck at {}. You can close this page.",
                w.ssid, w.server
            )
        };
        portal::say("done", &msg);
        self.say(
            c,
            "Connected",
            &w.ssid,
            if prove {
                "Looking for Flightdeck"
            } else {
                &w.server
            },
            GREEN,
            0,
        );
        wait(5000, true);
        self.enter_live()
    }
    fn run_setup(&mut self, c: &mut Canvas, buf: &mut [u8; 2048]) {
        if let Some(w) = portal::wish() {
            self.try_wish(c, buf, w);
            if self.mode == Mode::Setup {
                self.last_try = now()
            }
            return;
        }
        if if self.note_for != 0 {
            now().wrapping_sub(self.note_at) > self.note_for
        } else {
            portal::phone() != self.shown
        } {
            self.setup_screen(c)
        }
        let unchecked = !self.saved.proven && net::safe(&self.saved.server);
        let pause = if self.why == Why::Asked || unchecked {
            300000
        } else {
            60000
        };
        if self.saved.ssid.is_empty()
            || self.shown != 0
            || now().wrapping_sub(self.last_try) < pause
        {
            return;
        }
        self.last_try = now();
        if !online() {
            if !portal::finds(&self.saved.ssid) {
                return;
            }
            begin(&self.saved.ssid, &self.saved.pass)
        }
        if wait(12000, false) && (self.saved.proven || unchecked || answers(&self.saved.server)) {
            self.enter_live();
            return;
        }
        unsafe { fd_disconnect() }
        self.last_try = now()
    }
    fn sign(&mut self, path: &mut String) -> bool {
        if !self.signed {
            return true;
        }
        let Some(count) = self.counter.checked_add(1) else {
            return false;
        };
        self.counter = count;
        let _ = write!(path, "&c={count}");
        auth::sign(&self.feed.session, path)
    }
    fn tell(&mut self, mut path: String, ms: u32) -> bool {
        if !self.sign(&mut path) {
            return false;
        }
        if !net::safe(&self.serving) {
            return net::get(&self.serving, &path, 0, ms).0 == 200;
        }
        path.push('\n');
        SERVER.say(&path, ms)
    }
    fn report(&mut self, ms: u32) {
        let mut path = format!(
            "/alive?id={}&rssi={}&heap={}&low={}&blk={}&ch={}&rc={}&dr={}&up={}",
            self.id,
            unsafe { fd_signal() },
            unsafe { fd_heap() },
            unsafe { fd_low() },
            unsafe { fd_block() },
            unsafe { fd_channel() },
            JOINS.load(Relaxed).saturating_sub(1),
            reason(),
            now() / 1000
        );
        if self.offered {
            let _ = write!(path, "&slow={}&film={}", self.slowest, self.shelves.list);
        }
        if self.tell(path, ms) {
            self.told_films.clone_from(&self.shelves.list);
            self.unsure = false;
            self.slowest = 0;
        }
    }
    fn may_store(&self) -> bool {
        self.saved.key.is_some() && self.update.boot == Boot::Settled && self.shelves.ready()
    }
    fn open(&mut self, address: &str) -> Trouble {
        let safe = net::safe(address);
        let began = now();
        SERVER.stop();
        self.no_key_there = false;
        let offered = self.may_store();
        let can_key = self.saved.key.is_some() || self.update.boot == Boot::Settled;
        let caps = if offered {
            "rle,state,btn,hmac,card,film,fade"
        } else if can_key {
            "rle,state,btn,hmac,card,fade"
        } else {
            "rle,state,card,fade"
        };
        let mut path = format!(
            "/wall?id={}&v={}&rssi={}&heap={}&starts={}&caps={caps}",
            self.id,
            version(),
            unsafe { fd_signal() },
            unsafe { fd_heap() },
            store::get(c"why")
        );
        self.told_films.clone_from(&self.shelves.list);
        if offered {
            let _ = write!(path, "&film={}", self.told_films);
        }
        if path.len() >= 320 {
            return Unreachable;
        }
        let mut keys = None;
        if let Some(key) = self.saved.key {
            let (code, nonce) = net::get(
                address,
                &format!("/challenge?id={}", self.id),
                32,
                if safe { 4000 } else { 1500 },
            );
            if code == 404 {
                self.no_key_there = true;
                return Unpaired;
            }
            if code != 200 || !auth::is_hex(&nonce, 32) {
                return if code > 0 { Refused } else { Unreachable };
            }
            if safe && now().wrapping_sub(began) > 14000 {
                return Unreachable;
            }
            watchdog();
            let mine = format!("{:08x}{:08x}", random(), random());
            let _ = write!(path, "&n={nonce}&wn={mine}");
            if address != self.saved.server {
                let _ = write!(path, "&at={address}");
            }
            if !auth::sign(&key, &mut path) {
                return Unreachable;
            }
            keys = auth::keys(&key, &self.id, &nonce, &mine);
            if keys.is_none() {
                return Unreachable;
            }
        }
        let code = SERVER
            .open(address, &path, 4000, safe)
            .map_or(-1, |r| r.code);
        if code != if safe { 101 } else { 200 } {
            SERVER.stop();
            return match code {
                ..=0 => Unreachable,
                503 => Busy,
                401 => Unpaired,
                _ => Refused,
            };
        }
        self.feed.restart();
        self.player.lag = 0;
        self.signed = keys.is_some();
        self.counter = 0;
        self.offered = offered;
        self.unsure = false;
        self.asked_key = can_key;
        if let Some((proof, session)) = keys {
            self.feed.expect(proof, session)
        }
        self.opened = now();
        self.last_data = self.opened;
        self.last_word = self.opened;
        self.last_room = self.opened;
        self.last_told = 0;
        self.starts_told = false;
        Fine
    }
    fn keep_server(&mut self) {
        if self.serving == self.saved.server && self.saved.proven {
            return;
        }
        self.saved.server.clone_from(&self.serving);
        self.saved.proven = true;
        self.saved.save()
    }
    fn seek(&mut self, buf: &mut [u8; 2048]) -> bool {
        let mut strange = false;
        for found in discovery::find(buf) {
            if found == self.serving {
                continue;
            }
            watchdog();
            let result = self.open(&found);
            if result == Fine {
                self.serving = found;
                self.trouble = Fine;
                self.misses = 0;
                self.stranger = false;
                return true;
            }
            strange |= result == Unpaired && self.no_key_there;
        }
        self.stranger = strange;
        false
    }
    fn drop_feed(&mut self) {
        SERVER.stop();
        self.stop_carrying();
        self.feed.cut();
        if self.signed && !self.feed.proven {
            self.misses = (self.misses + 1).min(1000)
        }
        self.signed = false;
        if self.serving != self.saved.server {
            self.serving.clone_from(&self.saved.server)
        }
    }
    fn hint(&self) -> bool {
        self.trouble == Unpaired || self.stranger && self.trouble == Unreachable
    }
    fn away(&mut self, c: &mut Canvas, t: u32) {
        let wifi = online();
        let waiting = matches!(self.trouble, Busy | Refused) && self.feed.style & 4 != 0;
        let known = self.player.knows;
        let status = if !wifi {
            "Wi-Fi down"
        } else if self.trouble == Unpaired {
            if known {
                "Not paired: hold button"
            } else {
                "Not paired"
            }
        } else if self.hint() {
            if known {
                "New server: hold button"
            } else {
                "New server found"
            }
        } else if waiting {
            if known {
                "Waiting for approval"
            } else {
                "Not approved"
            }
        } else if self.trouble == Busy {
            "Server busy"
        } else if self.trouble == Refused {
            "Server refused"
        } else if known {
            "Server unreachable"
        } else {
            "No server"
        };
        let a = if !wifi {
            &self.saved.ssid
        } else if self.hint() {
            "Hold the button 3 s"
        } else if waiting {
            "Approve this wall"
        } else {
            net::bare(&self.serving)
        };
        let b = if !wifi {
            match reason() {
                2 | 14 | 15 | 202 | 204 => "Check the password",
                201 => "Network not found",
                200 => "Signal lost",
                _ => "Joining again",
            }
        } else if self.hint() {
            "to pair it again"
        } else if waiting {
            "in Flightdeck"
        } else {
            "Looking for Flightdeck"
        };
        c.away(
            self.player.local(t, &self.feed),
            known,
            self.feed.style,
            status,
            a,
            b,
        );
        self.panel.plain(c);
        self.from_server = false
    }
    fn dress(&mut self, c: &mut Canvas) {
        let id = self.feed.worn.id;
        let mut found = self.shelves.find(id).is_some();
        if found && id != self.last_worn {
            if store::note(c"worn", &format!("{id:x}")) {
                self.last_worn = id
            } else {
                self.stop_carrying();
                self.shelves.stop();
                found = false
            }
        }
        let next = found.then_some(id);
        if self.dressed != next {
            self.dressed = next;
            self.frame = 0;
            self.pace = Pace::default();
            c.changed = u64::MAX
        }
        if !found && id != 0 {
            self.unsure = true
        }
    }
    fn show(&mut self, c: &mut Canvas) {
        self.dress(c);
        if c.changed == 0 {
            return;
        }
        let film = self.dressed.and_then(|id| self.shelves.find(id));
        if film.is_some() {
            c.changed = u64::MAX
        }
        let began = now();
        self.panel.show(c, film, self.feed.worn, self.frame);
        if film.is_some() {
            self.slowest = self.slowest.max(now().wrapping_sub(began));
        }
    }
    fn served(&mut self, c: &mut Canvas) {
        if !self.from_server {
            self.from_server = true;
            self.panel.light(self.feed.light)
        }
        self.show(c)
    }
    fn picture(&mut self, c: &mut Canvas) {
        let fade = core::mem::take(&mut self.feed.fading);
        if self.veil.clear() && (!self.from_server || !self.veil.start(now(), fade)) {
            self.served(c)
        }
    }
    fn run_veil(&mut self, c: &mut Canvas) {
        if self.veil.clear() {
            return;
        }
        let whole = self.from_server && !self.feed.torn;
        if self.veil.step(now(), whole) {
            self.panel.veil(0);
            self.served(c);
            self.veil.shown(now())
        }
        self.panel.veil(self.veil.level(now()));
        if self.veil.clear() && whole {
            self.served(c)
        }
    }
    fn page(&mut self, c: &mut Canvas, t: u32, linked: bool, quiet: bool) {
        let view = self.player.look(t, linked, quiet, &mut self.feed, c);
        if view != View::Same {
            self.lift()
        }
        if view == View::Served {
            self.served(c)
        }
        if view == View::Away && (self.from_server || t.wrapping_sub(self.drawn) > 1000) {
            self.drawn = t;
            self.away(c, t)
        }
        if !self.from_server || self.feed.torn || !self.veil.clear() {
            return;
        }
        self.dress(c);
        if let Some(f) = self.dressed.and_then(|id| self.shelves.find(id))
            && self.pace.due(t, f.rate)
        {
            self.frame = (self.frame + 1) % f.frames;
            c.changed = u64::MAX;
            self.show(c)
        }
    }
    fn failed(&mut self, t: u32) {
        self.stop_carrying();
        self.last_load = t.max(1)
    }
    fn begin_film(&mut self) -> bool {
        if self.allowance == 0 {
            return false;
        }
        self.allowance -= 1;
        self.shelves
            .begin(self.feed.film_hash, self.feed.film_size, self.last_worn)
    }
    fn ask_film(&mut self, ms: u32) -> i32 {
        let id = film::id(&self.feed.film_hash);
        let mut path = format!("/film?id={}&f={id:08x}", self.id);
        if net::safe(&self.serving) {
            let _ = write!(path, "&from={}", self.carried);
            self.feed.ask(id, self.carried);
            return if self.tell(path, ms) { 200 } else { -1 };
        }
        if !self.sign(&mut path) {
            return -1;
        }
        let Some(reply) = CARRIER.open(&self.serving, &path, ms, false) else {
            return -1;
        };
        if reply.code == 200 && (reply.length != Some(self.feed.film_size) || !self.begin_film()) {
            return -1;
        }
        reply.code
    }
    fn next_piece(&mut self, buf: &mut [u8; 2048]) -> Option<usize> {
        if net::safe(&self.serving) {
            let n = core::mem::take(&mut self.feed.piece_size);
            if n == 0 {
                return Some(0);
            }
            if n > buf.len() || self.carried == 0 && !self.begin_film() {
                return None;
            }
            buf[..n].copy_from_slice(&self.feed.piece[8..8 + n]);
            return Some(n);
        }
        let waiting = CARRIER.available();
        if waiting == 0 {
            return CARRIER.connected().then_some(0);
        }
        let n = waiting
            .min(1024)
            .min(self.feed.film_size.saturating_sub(self.carried));
        Some(CARRIER.read(&mut buf[..n]))
    }
    fn ask_next(&mut self, t: u32, ms: u32) {
        self.asked_next = ms > 0;
        if !self.asked_next {
            return;
        }
        self.carrier_heard = t;
        if self.ask_film(ms) != 200 {
            self.failed(t)
        }
    }
    fn carry(&mut self, t: u32, buf: &mut [u8; 2048], ms: u32) {
        if core::mem::take(&mut self.feed.got_film) {
            self.stop_carrying();
            self.last_load = 0
        }
        if self.feed.film_size == 0
            || !self.feed.proven
            || !self.offered
            || !self.signed
            || !self.may_store()
        {
            return;
        }
        if !self.carrying {
            if self.shelves.find(film::id(&self.feed.film_hash)).is_some() {
                self.feed.film_size = 0;
                return;
            }
            if self.last_load != 0 && t.wrapping_sub(self.last_load) < 60000
                || ms == 0
                || self.feed.next.id != self.feed.worn.id
                || self.feed.film_size > shelf::MAX
                || self.allowance == 0
            {
                return;
            }
            self.carrying = true;
            self.carried = 0;
            self.asked_next = true;
            self.carrier_heard = t;
            let code = self.ask_film(ms);
            self.unsure = true;
            if code != 200 {
                self.failed(t)
            }
            if code == 404 {
                self.feed.film_size = 0
            }
            return;
        }
        if !self.asked_next {
            self.ask_next(t, ms);
            return;
        }
        let Some(n) = self.next_piece(buf) else {
            self.failed(t);
            return;
        };
        if n == 0 {
            if t.wrapping_sub(self.carrier_heard) > 10000 {
                self.failed(t)
            }
            return;
        }
        self.carrier_heard = t;
        self.carried += n;
        if !self.shelves.add(&buf[..n]) {
            self.failed(t);
            return;
        }
        if self.carried < self.feed.film_size {
            if net::safe(&self.serving) {
                self.ask_next(t, ms)
            }
            return;
        }
        self.stop_carrying();
        if self.shelves.finish() == Status::Damaged {
            self.last_load = t.max(1)
        } else {
            self.feed.film_size = 0
        }
    }
    fn commands(&mut self, c: &mut Canvas, buf: &mut [u8; 2048]) -> bool {
        if core::mem::take(&mut self.feed.got_light) {
            self.panel.light(self.feed.light)
        }
        if self.feed.got_key && self.feed.forget {
            self.feed.got_key = false;
            self.saved.clear_key();
            return true;
        }
        if !self.signed && !self.asked_key && self.update.boot == Boot::Settled
            || self.signed && self.feed.proven && !self.offered && self.may_store()
        {
            return true;
        }
        if core::mem::take(&mut self.feed.got_offer)
            && let Some(offer) = self
                .update
                .wanted(&self.feed.offer, self.serving == self.saved.server)
        {
            let mut path = if self.signed {
                format!("/firmware.bin?id={}", self.id)
            } else {
                String::from("/firmware.bin")
            };
            let ok = self.sign(&mut path);
            self.lift();
            SERVER.stop();
            self.stop_carrying();
            self.feed.cut();
            if ok {
                self.update
                    .install(offer, &self.serving, &path, c, &mut self.panel, buf)
            }
            self.feed.drop_page();
            self.player.covered();
            self.from_server = false;
            return true;
        }
        if core::mem::take(&mut self.feed.got_key)
            && self.saved.key.is_none()
            && self.update.boot == Boot::Settled
            && self.serving == self.saved.server
            && self.saved.set_key(self.feed.key)
        {
            self.keep_server();
            return true;
        }
        false
    }
    fn active(&mut self, c: &mut Canvas, buf: &mut [u8; 2048], t: u32) {
        if self.player.overdue(t, &self.feed) {
            self.drop_feed();
            self.last_try = 0;
            return;
        }
        self.run_veil(c);
        if self.from_server || SERVER.available() == 0 {
            self.page(c, t, true, false)
        }
        let n = if SERVER.available() > 0 {
            SERVER.read(buf)
        } else {
            0
        };
        if n > 0 {
            self.last_data = t
        }
        let (mut pictured, mut timed) = (false, false);
        let words = self.feed.words;
        let cards = self.feed.cards;
        let mut at = 0;
        while at < n {
            let before = self.feed.pictures;
            let Some(used) = self.feed.take(c, &buf[at..n]) else {
                log("the stream makes no sense, starting over");
                if self.signed && !self.feed.proven && self.serving == self.saved.server {
                    self.trouble = Unpaired
                }
                self.drop_feed();
                return;
            };
            at += used;
            if self.feed.got_key && self.feed.forget {
                break;
            }
            if core::mem::take(&mut self.feed.got_time) {
                timed = true;
                self.player.hear(self.feed.epoch, t)
            }
            if before != self.feed.pictures {
                self.picture(c);
                pictured = true
            }
            self.page(c, t, true, false)
        }
        pictured |= cards != self.feed.cards;
        if words != self.feed.words {
            self.last_word = t;
            if !self.signed || self.feed.proven {
                self.last_good = t
            }
        }
        let known = if self.signed {
            self.feed.proven
        } else {
            self.serving == self.saved.server
                && if self.feed.styled {
                    self.feed.style & 4 == 0
                } else {
                    pictured
                }
        };
        if known {
            self.keep_server();
            if !self.starts_told {
                self.starts_told = true;
                store::note(c"why", "");
            }
        }
        if self.signed && self.feed.proven {
            self.misses = 0;
            self.stranger = false
        }
        if timed && self.from_server && self.serving == self.saved.server {
            #[cfg(feature = "bench")]
            {
                self.credits += 1;
            }
            self.update.works();
        }
        if self.commands(c, buf) {
            self.drop_feed();
            self.last_try = 0;
            return;
        }
        let left = self.player.left(t);
        if left > 1 {
            self.last_room = t
        }
        let ms = if !self.veil.clear() {
            0
        } else if left > 1 {
            1000
        } else if left != 0 && t.wrapping_sub(self.last_room) > 5000 {
            500
        } else {
            0
        };
        if self.pressed != 0 && ms != 0 {
            if self.signed && self.feed.proven {
                let event = if self.pressed == button::DOUBLE { 2 } else { 1 };
                self.tell(format!("/button?id={}&e={event}", self.id), ms);
            }
            self.pressed = 0;
            return;
        }
        let silent =
            t.wrapping_sub(self.last_data) > 15000 || t.wrapping_sub(self.last_word) > 60000;
        let unproven = self.signed && !self.feed.proven && t.wrapping_sub(self.opened) > 6000;
        if silent || unproven {
            if !silent && self.serving == self.saved.server {
                self.trouble = Unpaired
            }
            self.drop_feed();
            return;
        }
        let news = self.offered && (self.unsure || self.told_films != self.shelves.list);
        let due = if self.last_told != 0 {
            t.wrapping_sub(self.last_told) > if news { 5000 } else { 300000 }
        } else {
            t.wrapping_sub(self.opened) > 3000
        };
        if n == 0 {
            if ms != 0
                && due
                && if self.signed {
                    self.feed.proven
                } else {
                    !net::safe(&self.serving)
                }
            {
                self.last_told = t.max(1);
                self.report(ms);
                return;
            }
            self.carry(t, buf, ms);
            delay(2);
        }
    }
    fn live(&mut self, c: &mut Canvas, buf: &mut [u8; 2048]) {
        let t = now();
        if online() {
            self.last_wifi = t
        } else if t.wrapping_sub(self.last_wifi) > 120000 {
            self.enter_setup(c, Why::NoWifi);
            return;
        } else if t.wrapping_sub(self.last_wifi) > 15000 && t.wrapping_sub(self.last_try) > 20000 {
            self.last_try = t;
            begin(&self.saved.ssid, &self.saved.pass)
        }
        if SERVER.connected() || SERVER.available() > 0 {
            self.active(c, buf, t);
            return;
        }
        self.pressed = 0;
        if self.signed || self.serving != self.saved.server {
            self.drop_feed()
        }
        let whole = !self.veil.clear() && self.from_server && !self.feed.torn;
        self.lift();
        if whole {
            self.served(c)
        }
        self.feed.cut();
        let quiet = t.wrapping_sub(self.last_good) > 12000;
        if quiet && (matches!(self.trouble, Busy | Refused) || self.hint()) {
            self.feed.drop_page()
        }
        self.page(c, t, false, quiet);
        if quiet && !self.saved.proven && t.wrapping_sub(self.since) > 120000 {
            self.enter_setup(c, Why::NoServer);
            return;
        }
        let left = self.player.left(t);
        let safe = net::safe(&self.serving);
        let gap = if !safe {
            3000
        } else if self.misses < 3 {
            10000
        } else {
            30000
        };
        if online()
            && (self.last_try == 0 || t.wrapping_sub(self.last_try) > gap)
            && left > if safe { 42 } else { 13 }
        {
            let keyed = self.saved.key.is_some();
            let mut found = false;
            if keyed
                && !safe
                && (self.last_seek == 0 || now().wrapping_sub(self.last_seek) > 30000)
                && left > 52
                && (self.misses >= 6 || self.serving.is_empty())
            {
                found = self.seek(buf);
                self.last_seek = now().max(1)
            }
            if !found {
                self.trouble = if self.serving.is_empty() {
                    Unreachable
                } else {
                    self.open(&self.serving.clone())
                };
                self.disowned = self.trouble == Unpaired && self.no_key_there;
                if self.disowned && self.serving == self.saved.server {
                    self.update.works()
                }
                if self.trouble != Fine {
                    self.misses = (self.misses + 1).min(1000)
                } else if !keyed {
                    self.misses = 0
                }
            }
            self.last_try = now();
        }
        delay(5)
    }
    fn start(&mut self, c: &mut Canvas) {
        unsafe { fd_serial(115200) }
        self.sampling = button::start();
        self.saved = Saved::load();
        let reset = unsafe { fd_reset() };
        self.update.start(reset == 1);
        self.shelves.start();
        self.allowance = 3;
        self.last_worn = u32::from_str_radix(&store::get(c"worn"), 16).unwrap_or(0);
        let asked = store::third_start();
        self.id = format!("{:06x}", (unsafe { fd_mac() } >> 24) & 0xffffff);
        c.clear();
        if !self.panel.start() {
            log("the panel didn't start: not enough memory?")
        }
        self.panel.light(30);
        self.say(
            c,
            "Starting",
            "",
            &format!("Version {}", version()),
            WHITE,
            0,
        );
        let starts = format!("{}{:x}", store::get(c"why"), reset & 15);
        let starts = starts.as_bytes();
        if starts.iter().all(|b| b.is_ascii_hexdigit()) {
            store::note(c"why", &text(&starts[starts.len().saturating_sub(24)..]));
        } else {
            store::note(c"why", "");
        }
        unsafe {
            fd_watch(40);
            fd_wifi(c"flightdeck-wall".as_ptr(), false, false, true, true)
        }
        log(&format!("wall {}, {} bytes free", version(), unsafe {
            fd_heap()
        }));
        if self.saved.ssid.is_empty() {
            self.enter_setup(c, Why::New)
        } else if asked {
            self.enter_setup(c, Why::Asked)
        } else {
            self.mode = Mode::Joining;
            self.since = now();
            self.last_try = self.since;
            self.portal.stop();
            unsafe { fd_station(false) }
            self.say(c, "Joining Wi-Fi", &self.saved.ssid.clone(), "", AMBER, 0);
            begin(&self.saved.ssid, &self.saved.pass);
        }
    }
    pub fn tick(&mut self, c: &mut Canvas, buf: &mut [u8; 2048]) {
        watchdog();
        self.player.keep(now());
        while now().wrapping_sub(self.refill) >= 3600000 {
            self.refill = self.refill.wrapping_add(3600000);
            self.allowance = (self.allowance + 1).min(4);
        }
        let bits = button::read(self.sampling);
        if bits & button::LONG != 0 {
            if self.mode != Mode::Setup {
                self.enter_setup(c, Why::Asked)
            }
        } else if self.mode == Mode::Live {
            if bits & button::DOUBLE != 0 {
                self.pressed = button::DOUBLE
            } else if bits & button::SHORT != 0 {
                self.pressed = button::SHORT
            }
        }
        if !self.calm && now() > 10000 {
            self.calm = true;
            store::calm()
        }
        self.update.mind();
        portal::run();
        match self.mode {
            Mode::Live => self.live(c, buf),
            Mode::Setup => {
                self.run_setup(c, buf);
                delay(2)
            }
            Mode::Joining => {
                if joined() {
                    self.enter_live();
                    return;
                }
                if now().wrapping_sub(self.since) > 120000 {
                    self.enter_setup(c, Why::NoWifi);
                    return;
                }
                if now().wrapping_sub(self.last_try) > 20000 {
                    self.last_try = now();
                    begin(&self.saved.ssid, &self.saved.pass)
                }
                delay(20)
            }
        }
    }
}

static mut APP: core::mem::MaybeUninit<App> = core::mem::MaybeUninit::uninit();
static mut SCREEN: Canvas = Canvas {
    px: [[0; 256]; 64],
    changed: 0,
};
#[unsafe(no_mangle)]
static mut fd_transfer: [u8; 2048] = [0; 2048];

#[unsafe(no_mangle)]
extern "C" fn verifyRollbackLater() -> bool {
    true
}
#[unsafe(export_name = "_Z5setupv")]
extern "C" fn setup() {
    unsafe { super::driver::init() }
    unsafe {
        (*(&raw mut APP))
            .write(App::default())
            .start(&mut *(&raw mut SCREEN))
    }
}
#[unsafe(export_name = "_Z4loopv")]
extern "C" fn run_loop() {
    unsafe {
        (*(&raw mut APP))
            .assume_init_mut()
            .tick(&mut *(&raw mut SCREEN), &mut *(&raw mut fd_transfer))
    }
}
