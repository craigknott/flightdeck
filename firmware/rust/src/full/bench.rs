use super::{
    app::{App, Mode, Why},
    canvas::{BLANK, Canvas},
    feed::{Feed, Worn},
    film::Film,
    shelf::{self, Shelves, Status},
    *,
};
use core::ffi::c_char;
use std::{
    env,
    fmt::Write as _,
    fs,
    io::{Read, Write},
    prelude::v1::*,
    println,
};
unsafe extern "C" {
    fn fd_test_flash(path: *const c_char, failure: *const c_char);
    fn fd_test_phone(slow: bool);
    fn fd_tls_fault(mode: i32);
    fn fd_test_drain();
    pub fn fd_scripted() -> bool;
    pub fn fd_dial(path: *const c_char, ms: u32) -> i32;
    pub fn fd_seek_delay();
    pub fn fd_near() -> bool;
    pub fn fd_open_line() -> bool;
    pub fn fd_pending() -> i32;
    pub fn fd_cut_line(i: u8);
    pub fn fd_pull(out: *mut u8, n: usize) -> i32;
    pub fn fd_ticks() -> u32;
    fn fd_snapshot_out(state: *const c_char);
    fn fd_fault(step: core::ffi::c_long, power: bool);
    fn fd_cellar() -> *mut u8;
    fn fd_place(kind: i32);
    static mut operations: core::ffi::c_long;
    static mut failAt: core::ffi::c_long;
}
#[unsafe(no_mangle)]
unsafe extern "C" fn fd_away(
    out: *mut u8,
    t: u32,
    known: bool,
    style: u8,
    status: *const c_char,
    a: *const c_char,
    b: *const c_char,
) {
    let mut screen = BLANK;
    unsafe {
        let get = |s| CStr::from_ptr(s).to_string_lossy();
        screen.away(t, known, style, &get(status), &get(a), &get(b));
        out.copy_from_nonoverlapping(screen.px.as_flattened().as_ptr(), 16384);
    }
}
struct Machine {
    app: App,
    c: Canvas,
    buf: [u8; 2048],
}
static mut SCRIPT: core::mem::MaybeUninit<Machine> = core::mem::MaybeUninit::uninit();
#[unsafe(no_mangle)]
extern "C" fn fd_script_start(paired: bool) {
    unsafe { driver::init() }
    let mut wall = Machine {
        app: App::default(),
        c: BLANK,
        buf: [0; 2048],
    };
    let a = &mut wall.app;
    a.saved = store::Saved::load();
    a.script_boot();
    a.saved.ssid = "Home".into();
    a.saved.server = "192.168.7.2:8770".into();
    a.saved.proven = true;
    a.saved.key = paired.then_some([0x5a; 32]);
    a.id = "a1b2c3".into();
    a.shelves.start();
    a.panel.start();
    a.panel.light(30);
    wall.c.note(
        "Starting",
        "",
        &format!("Version {}", version()),
        canvas::WHITE,
    );
    a.panel.plain(&mut wall.c);
    wall.c.note("Joining Wi-Fi", "Home", "", canvas::AMBER);
    a.panel.plain(&mut wall.c);
    a.enter_live();
    unsafe {
        (*(&raw mut SCRIPT)).write(wall);
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn fd_script_step(event: u8, body: *const u8, n: usize, run: bool) {
    let w = unsafe { (*(&raw mut SCRIPT)).assume_init_mut() };
    let a = &mut w.app;
    match event {
        b'O' if a.mode == Mode::Live => a.last_try = 0,
        b'H' => {
            let data = unsafe { core::slice::from_raw_parts(body, n) };
            assert!(store_film(&mut a.shelves, data, 0));
        }
        b'G' => a.pressed = button::SHORT,
        b'L' if a.mode != Mode::Setup => a.enter_setup(&mut w.c, Why::Asked),
        _ => {}
    }
    if run {
        a.tick(&mut w.c, &mut w.buf)
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn fd_snapshot(pixels: *const u8, _: *const c_char) {
    let a = &unsafe { (*(&raw mut SCRIPT)).assume_init_ref() }.app;
    let t = unsafe { fd_ticks() };
    let f = &a.feed;
    let card = &f.card;
    let mut alone = BLANK;
    card.draw(&mut alone, a.player.local(t, f));
    let drawn = a.from_server
        && f.cards != 0
        && alone.px.as_flattened() == unsafe { core::slice::from_raw_parts(pixels, 16384) };
    let mut out = format!(
        r#""source":"{}","drawn":{},"epoch":{},"proven":{},"credits":{},"films":"{}","frame":{},"#,
        if a.from_server { "server" } else { "wall" },
        drawn,
        a.player.epoch(t),
        f.proven,
        a.credits,
        a.shelves.list,
        a.dressed.map_or(-1, |_| a.frame as i32)
    );
    write!(out,r#""card":{{"kind":{},"until":{},"colors":{:?},"hour12":{},"seconds":{},"look":{},"degrees":{:?},"feels":{},"range":{},"left":{:?},"right":{:?}}}"#,card.kind,card.until,card.colors,card.hour12,card.seconds,card.look,card.degrees,card.feels,card.range,card.left,card.right).unwrap();
    unsafe { fd_snapshot_out(c(&out).as_ptr()) }
}
fn key(s: &str) -> auth::Key {
    core::array::from_fn(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
}
fn pieces(feed: &mut Feed, out: &mut Vec<String>) {
    if feed.piece_size > 0 {
        out.push(auth::hex(&feed.piece[..8 + feed.piece_size]));
        feed.piece_size = 0
    }
}
fn pictures(args: &[String], data: &[u8]) {
    let mut file = fs::File::create(&args[1]).unwrap();
    let seed = args[2].parse::<u32>().unwrap();
    let asks = env::var("ASKS").unwrap_or_default();
    let fail = env::var("SHA_FAIL_AT")
        .ok()
        .map_or(-1, |s| s.parse().unwrap());
    let range = env::var("SHA_FAIL_RANGE")
        .ok()
        .map(|s| {
            let (a, b) = s.split_once(':').unwrap();
            a.parse().unwrap()..=b.parse().unwrap()
        })
        .unwrap_or(fail..=fail);
    for fail in range {
        unsafe {
            failAt = fail;
            operations = 0;
        }
        let mut f = Feed::default();
        let mut screen = BLANK;
        let (mut keys, mut forgets, mut offers, mut proven, mut broken) = (0, 0, 0, 0, 0);
        let (mut each, mut parts, mut fades) = (Vec::new(), Vec::new(), Vec::new());
        let mut random = seed;
        let mut requests = asks
            .split_terminator(';')
            .map(|s| s.split_once(':').unwrap())
            .map(|(p, s)| (p.parse::<usize>().unwrap(), s))
            .peekable();
        let mut input = data;
        while !input.is_empty() {
            let n = le32(input) as usize;
            let bytes = &input[4..4 + n];
            input = &input[4 + n..];
            f.restart();
            if args.len() == 5 {
                f.expect(key(&args[3]), key(&args[4]));
            }
            let start = f.pictures;
            let mut pos = 0;
            'stream: while pos < n {
                while let Some(&(at, ask)) = requests.peek() {
                    if at > pos {
                        break;
                    }
                    pieces(&mut f, &mut parts);
                    if ask == "-" {
                        f.unask()
                    } else {
                        let (id, from) = ask.split_once(':').unwrap();
                        f.ask(u32::from_str_radix(id, 16).unwrap(), from.parse().unwrap())
                    }
                    requests.next();
                }
                random = random.wrapping_mul(1664525).wrapping_add(1013904223);
                let count = 1 + ((random >> 8) as usize % if random & 1 == 1 { 2048 } else { 7 });
                let end = (pos + count).min(n).min(requests.peek().map_or(n, |r| r.0));
                while pos < end {
                    let before = f.pictures;
                    let Some(used) = f.take(&mut screen, &bytes[pos..end]) else {
                        broken += 1;
                        break 'stream;
                    };
                    pos += used;
                    if before != f.pictures {
                        file.write_all(screen.px.as_flattened()).unwrap();
                        fades.push(core::mem::take(&mut f.fading))
                    }
                    if core::mem::take(&mut f.got_key) {
                        if f.forget { forgets += 1 } else { keys += 1 }
                    }
                    if core::mem::take(&mut f.got_offer) {
                        offers += 1
                    }
                }
            }
            pieces(&mut f, &mut parts);
            proven += f.proven as i32;
            each.push(f.pictures - start);
        }
        let offer = ota::Offer::parse(&f.offer);
        let (v, h, n) = offer
            .as_ref()
            .map(|o| (o.version.as_str(), o.hash.as_str(), o.size))
            .unwrap_or(("", "", 0));
        println!(
            r#"{{"sessions":{},"broken":{broken},"pictures":{},"epoch":{},"zone":{},"light":{},"offer":{},"version":{v:?},"sha":{h:?},"size":{n},"style":{},"keys":{keys},"forgets":{forgets},"offers":{offers},"proven":{proven},"key":{:?},"shaOps":{},"wants":{},"pieces":{parts:?},"fades":{fades:?},"each":{each:?}}}"#,
            each.len(),
            f.pictures,
            f.epoch,
            f.zone,
            f.light,
            offer.is_some(),
            f.style,
            if keys > 0 {
                auth::hex(&f.key)
            } else {
                String::new()
            },
            unsafe { operations },
            f.film_size
        )
    }
}
fn store_film(s: &mut Shelves, bytes: &[u8], keep: u32) -> bool {
    s.begin(auth::hash(bytes).unwrap(), bytes.len(), keep)
        && bytes.chunks(1000).all(|b| s.add(b))
        && s.finish() == Status::Stored
}
fn film_id(bytes: &[u8]) -> u32 {
    film::id(&auth::hash(bytes).unwrap())
}
fn check_storage(args: &[String]) {
    let mut shelves = Shelves::default();
    if args[1] == "places" {
        for i in 0..5 {
            unsafe { fd_place(i) }
            assert_eq!(shelves.start(), i == 0)
        }
        assert!(!shelves.begin([1; 32], 100, 0));
        return;
    }
    let first = fs::read(&args[2]).unwrap();
    let second = fs::read(&args[3]).unwrap();
    assert!(
        shelves.start()
            && store_film(&mut shelves, &first, 0)
            && store_film(&mut shelves, &second, film_id(&first))
    );
    let bytes = unsafe { fd_cellar() };
    let before = unsafe { core::slice::from_raw_parts(bytes, 0x180000) }.to_vec();
    let reset = || unsafe { bytes.copy_from_nonoverlapping(before.as_ptr(), before.len()) };
    let has = |s: &Shelves, film: &[u8]| s.find(film_id(film)).is_some_and(|f| f.body == film);
    if args[1] == "sizes" {
        for i in 0..2 {
            for n in [
                0,
                1,
                second.len() - 1,
                second.len() + 1,
                shelf::MAX,
                shelf::MAX + 1,
                0xc0000,
                0xc0001,
                0x180000,
                0x7fffffff,
                0x80000000,
                0xffffffff,
            ] {
                reset();
                unsafe {
                    bytes
                        .add(i * 0xc0000 + 4)
                        .copy_from_nonoverlapping((n as u32).to_le_bytes().as_ptr(), 4)
                }
                assert!(shelves.start() && has(&shelves, &first) != has(&shelves, &second));
            }
        }
        reset();
        assert!(shelves.start());
        for kept in [&first, &second] {
            assert!(!shelves.begin([1; 32], shelf::MAX + 1, film_id(kept)));
            assert!(has(&shelves, &first) && has(&shelves, &second));
        }
        assert!(
            shelves.begin([1; 32], shelf::MAX, film_id(&first))
                && shelves.add(&vec![0x5a; shelf::MAX])
        );
        assert!(!shelves.add(&[0]) && shelves.finish() == Status::Damaged);
        let slot = (shelves.find(film_id(&first)).unwrap().body.as_ptr() as usize - bytes as usize)
            / 0xc0000
            * 0xc0000;
        assert_eq!(
            unsafe { core::slice::from_raw_parts(bytes.add(slot), 0xc0000) },
            &before[slot..slot + 0xc0000]
        );
        return;
    }
    let third = fs::read(&args[4]).unwrap();
    for (kept, other) in [(&first, &second), (&second, &first)] {
        for at in 1.. {
            reset();
            assert!(shelves.start() && has(&shelves, &first) && has(&shelves, &second));
            unsafe { fd_fault(at, args[1] == "cuts") }
            let done = store_film(&mut shelves, &third, film_id(kept));
            unsafe { fd_fault(0, false) }
            assert_eq!(done, has(&shelves, &third));
            assert!(has(&shelves, kept));
            assert!(shelves.start() && has(&shelves, kept));
            assert!(!has(&shelves, &third) || !has(&shelves, other));
            if done {
                println!("{}", at - 1);
                break;
            }
            assert!(
                store_film(&mut shelves, &third, film_id(kept))
                    && has(&shelves, &third)
                    && has(&shelves, kept)
            )
        }
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn fd_bench(count: i32, words: *const *const c_char) -> i32 {
    unsafe { driver::init() }
    let args: Vec<_> = (0..count)
        .map(|i| {
            unsafe { CStr::from_ptr(*words.add(i as usize)) }
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    if args[1] == "tls" {
        unsafe {
            fd_tls_fault(if args[2] == "allocation" { 1 } else { 2 });
            for _ in 0..2 {
                assert!(!driver::fd_tls(0, 0, c"wall.test".as_ptr(), 443, 4, 6));
            }
            fd_tls_fault(0);
        }
        println!("ok");
        return 0;
    }
    if args[1] == "screens" {
        screens(&args[2]);
        return 0;
    }
    if args[1] == "nvs" {
        let path = c(&args[2]);
        let reopen = |fault: &CStr| {
            unsafe { fd_test_flash(path.as_ptr(), fault.as_ptr()) }
            store::Saved::load()
        };
        let key = [0x37; 32];
        for failure in [c"key", c"commit-key"] {
            let mut state = reopen(failure);
            assert!(!state.set_key(key));
            assert!(state.key.is_none() && reopen(c"").key.is_none());
        }
        assert!(reopen(c"").set_key(key));
        let mut saved = reopen(c"remove-key");
        assert!(saved.key == Some(key));
        saved.clear_key();
        assert!(saved.key.is_none());
        let mut retry = reopen(c"");
        assert!(retry.key == Some(key));
        retry.clear_key();
        assert!(reopen(c"starts").key.is_none());
        assert!(!store::third_start());
        reopen(c"");
        assert!(!store::third_start());
        assert!(!store::third_start());
        assert!(store::third_start());
        println!("ok");
        return 0;
    }
    if args[1] == "portal" {
        let slow = args.get(2).is_some_and(|mode| mode == "slow");
        unsafe { fd_test_phone(slow) }
        let mut portal = portal::Portal::default();
        portal.start(true, true, "https://wall.test");
        portal::run();
        assert_eq!(portal::phone(), 1);
        assert!(
            !portal::finds("Cafe"),
            "a queued phone scan must defer the saved Wi-Fi join"
        );
        assert_eq!(portal::phone(), 2);
        unsafe { fd_test_drain() }
        if !slow {
            let wish = portal::wish().unwrap();
            assert_eq!(wish.ssid, "A & B");
            assert_eq!(wish.server, "https://wall.test");
            assert!(wish.fresh && portal::wish().is_none());
        } else {
            assert!(portal::wish().is_none());
        }
        portal.stop();
        assert!(portal::wish().is_none());
        println!("ok");
        return 0;
    }
    let mut data = Vec::new();
    std::io::stdin().read_to_end(&mut data).unwrap();
    if args[0].ends_with("pictures") {
        pictures(&args, &data);
        return 0;
    }
    if args[1] == "draw" {
        let bytes = fs::read(&args[2]).unwrap();
        let Some(film) = Film::read(&bytes) else {
            return 4;
        };
        let mut page = BLANK;
        let mut line = [0; 128];
        let mut stdout = std::io::stdout().lock();
        for input in data.chunks_exact(16387) {
            page.px.as_flattened_mut().copy_from_slice(&input[3..]);
            let mut rows = film.rows(
                &page,
                Worn {
                    id: 0,
                    bare: input[2] & 1 != 0,
                    drawn: input[2] & 2 != 0,
                },
                le16(input),
            );
            for y in 0..64 {
                rows.row(y, &mut line);
                stdout
                    .write_all(&line.map(u16::to_le_bytes).as_flattened())
                    .unwrap();
            }
        }
        stdout.flush().unwrap();
    } else if args[1] == "read" {
        let mut p = data.as_slice();
        let mut page = BLANK;
        for y in 0..64 {
            for x in 0..128 {
                if (x * 7 + y * 3) % 11 == 0 {
                    page.dot(x, y, 65535)
                }
            }
        }
        while !p.is_empty() {
            let n = (le32(p) & 0xffffff) as usize;
            let f = Film::read(&p[4..4 + n]);
            p = &p[4 + n..];
            if let Some(f) = f {
                for i in 0..=f.frames {
                    let mut rows = f.rows(
                        &page,
                        Worn {
                            id: 0,
                            bare: i & 1 != 0,
                            drawn: i & 2 != 0,
                        },
                        i,
                    );
                    for y in 0..64 {
                        let mut line = [0; 128];
                        rows.row(y, &mut line);
                        core::hint::black_box(line);
                    }
                }
            }
            println!("{}", f.is_some() as u8);
        }
    } else {
        check_storage(&args)
    }
    0
}

fn screens(folder: &str) {
    let mut page = BLANK;
    let save = |name: &str, page: &Canvas| {
        fs::write(format!("{folder}/{name}.raw"), page.px.as_flattened()).unwrap()
    };
    for (code, title, name) in [
        ("48213907", "New here", "setup"),
        ("00000000", "Scan again", "setup-again"),
    ] {
        page.setup(code, title);
        save(name, &page)
    }
    page.phone(false);
    save("phone", &page);
    page.phone(true);
    save("reading", &page);
    page.note("Looking", "for Flightdeck", "on Home Wi-Fi", canvas::AMBER);
    save("looking", &page);
    for (name, style, status) in [
        ("away-24", 3, "Server unreachable"),
        ("away-12", 0, "Wi-Fi down"),
        ("away-approval", 1, "Waiting for approval"),
        ("away-unpaired", 0, "Not paired: hold button"),
    ] {
        page.away(1798308300, true, style, status, "", "");
        save(name, &page);
    }
    for (name, status, a, b) in [
        ("wifi", "Wi-Fi down", "Home Wi-Fi", "Network not found"),
        (
            "server",
            "No server",
            "192.168.1.20:8772",
            "Looking for Flightdeck",
        ),
        (
            "approval",
            "Not approved",
            "Approve this wall",
            "in Flightdeck",
        ),
        (
            "unpaired",
            "Not paired",
            "Hold the button 3 s",
            "to pair it again",
        ),
    ] {
        page.away(0, false, 0, status, a, b);
        save(name, &page);
    }
    page.update(62);
    save("update", &page)
}
