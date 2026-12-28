#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include "button.h"
#include "discovery.h"
#include "rules.h"
#include "screens.h"
#include "sign.h"
#include "words.h"

extern long shaFailAt, shaOps;

static Canvas canvas;

static bool fromHex(const char* text, unsigned char* out, size_t n) {
  if (std::strlen(text) != n * 2) return false;
  for (size_t i = 0; i < n; i++) {
    unsigned value = 0;
    if (std::sscanf(text + i * 2, "%2x", &value) != 1) return false;
    out[i] = static_cast<unsigned char>(value);
  }
  return true;
}

static std::vector<unsigned char> input() {
  std::vector<unsigned char> all;
  unsigned char part[4096];
  for (size_t got; (got = std::fread(part, 1, sizeof part, stdin)) > 0;) all.insert(all.end(), part, part + got);
  return all;
}

static void save(const std::string& folder, const char* name) {
  FILE* out = std::fopen((folder + "/" + name + ".raw").c_str(), "wb");
  if (!out) std::exit(2);
  std::fwrite(canvas.px, 1, sizeof canvas.px, out);
  std::fclose(out);
}

static const Font& fontOf(const std::string& name) { return name == "light" ? LIGHT : name == "semi" ? SEMI : name == "clock" ? CLOCK : SMALL; }

int main(int count, char** words) {
  std::string what = count > 1 ? words[1] : "";
  unsigned char key[32], sum[32];
  char hex[65];
  if (what == "hmac" && count == 3 && fromHex(words[2], key, 32)) {
    std::vector<unsigned char> text = input();
    std::vector<unsigned char> exact(text);
    if (!hmac(key, exact.data(), exact.size(), sum)) { std::puts("long"); return 0; }
    toHex(sum, 32, hex);
    std::puts(hex);
    return 0;
  }
  if (what == "tag" && count == 5 && fromHex(words[2], key, 32)) {
    std::vector<unsigned char> text = input();
    std::srand(std::atoi(words[4]));
    macStart(key, static_cast<uint32_t>(std::strtoul(words[3], nullptr, 10)));
    for (size_t at = 0; at < text.size();) {
      size_t piece = 1 + std::rand() % 97;
      if (piece > text.size() - at) piece = text.size() - at;
      std::vector<unsigned char> exact(text.begin() + at, text.begin() + at + piece);
      macAdd(exact.data(), exact.size());
      at += piece;
    }
    macEnd(key, sum);
    toHex(sum, 32, hex);
    std::puts(hex);
    return 0;
  }
  if (what == "record" && count == 7) {
    unsigned char first[32], second[32];
    if (!fromHex(words[2], first, 32) || !fromHex(words[3], second, 32)) return 2;
    static const char* states[] = {"settled", "trying", "unsure"};
    std::puts(states[bootFromRecord(std::atoi(words[6]), first, second, std::strtoul(words[4], nullptr, 10), std::strtoul(words[5], nullptr, 10))]);
    return 0;
  }
  if (what == "rules") {
    static const char* names[] = {"settled", "trying", "unsure"};
    static const char* lookups[] = {"answered", "no-entry", "not-ota", "failed"};
    static const char* steps[] = {"use", "prove", "ask", "none"};
    static const uint32_t images[] = {0, 1, 2, 3, 4, 0xFFFFFFFFu, 5, 0xFFFFFF01u};
    static const char* imageNames[] = {"new", "pending", "valid", "invalid", "aborted", "undefined", "five", "odd"};
    static const char* troubles[] = {"fine", "unreachable", "busy", "refused", "unpaired"};
    for (int lookup = 0; lookup < 4; lookup++) {
      for (int image = 0; image < 8; image++) {
        for (int record = 0; record < 3; record++) {
          std::printf("boot %s %s %s %s\n", lookups[lookup], imageNames[image], names[record], names[bootState(static_cast<Lookup>(lookup), images[image], static_cast<Boot>(record))]);
        }
      }
    }
    for (int bits = 0; bits < 8; bits++) {
      std::printf("search %d%d%d %d\n", bits >> 2 & 1, bits >> 1 & 1, bits & 1, shouldSearch(bits >> 2 & 1, bits >> 1 & 1, bits & 1));
      std::printf("step %d%d%d %s\n", bits >> 2 & 1, bits >> 1 & 1, bits & 1, steps[setupStep(bits >> 2 & 1, bits >> 1 & 1, bits & 1)]);
    }
    for (int fresh = 0; fresh < 2; fresh++) {
      for (int step = 0; step < 4; step++) std::printf("forget %d %s %d\n", fresh, steps[step], mayForget(fresh, static_cast<Step>(step)));
    }
    for (int trouble = 0; trouble < 5; trouble++) {
      for (int bits = 0; bits < 4; bits++) std::printf("hears %s %d%d %d\n", troubles[trouble], bits >> 1 & 1, bits & 1, trialHears(static_cast<Trouble>(trouble), bits >> 1 & 1, bits & 1));
      for (int none = 0; none < 2; none++) std::printf("nokey %s %d %d\n", troubles[trouble], none, holdsNoKey(static_cast<Trouble>(trouble), none));
      for (int found = 0; found < 2; found++) std::printf("hint %s %d %d\n", troubles[trouble], found, pairHint(static_cast<Trouble>(trouble), found));
      for (int found = 0; found < 2; found++) std::printf("keeps %s %d %d\n", troubles[trouble], found, mayKeepPage(static_cast<Trouble>(trouble), found));
    }
    for (int bits = 0; bits < 4; bits++) std::printf("names %d%d %d\n", bits >> 1 & 1, bits & 1, namesAddress(bits >> 1 & 1, bits & 1));
    for (int trouble = 0; trouble < 5; trouble++) {
      for (int bits = 0; bits < 4; bits++) std::printf("ticked %s %d%d %d\n", troubles[trouble], bits >> 1 & 1, bits & 1, pairAgain(static_cast<Trouble>(trouble), bits >> 1 & 1, bits & 1));
    }
    for (int boot = 0; boot < 3; boot++) {
      for (int bits = 0; bits < 4; bits++) std::printf("films %s %d%d %d %s\n", names[boot], bits >> 1 & 1, bits & 1, mayStore(bits >> 1 & 1, static_cast<Boot>(boot), bits & 1), capsFor(bits >> 1 & 1, static_cast<Boot>(boot), bits & 1));
      for (int bits = 0; bits < 16; bits++) std::printf("reopen %s %d%d%d%d %d\n", names[boot], bits >> 3 & 1, bits >> 2 & 1, bits >> 1 & 1, bits & 1, shouldOfferShelves(bits >> 3 & 1, bits >> 2 & 1, bits >> 1 & 1, static_cast<Boot>(boot), bits & 1));
    }
    Allowance allowance;
    allowance.since = 4000000000u;
    int taken = 0;
    for (uint32_t minute = 0; minute < 100 * 60; minute++) {
      allowance.pass(4000000000u + minute * 60000u);
      if (minute < 3 * 60 || minute >= 50 * 60) taken += allowance.take();
      if (minute == 0 || minute == 59 || minute == 60 || minute == 179 || minute == 50 * 60 || minute == 50 * 60 + 9 || minute == 100 * 60 - 1) std::printf("loads %u %d\n", static_cast<unsigned>(minute), taken);
    }
    static const char* commands[] = {"none", "forget", "update", "key"};
    for (int bits = 0; bits < 8; bits++) {
      std::printf("well %d%d%d %d\n", bits >> 2 & 1, bits >> 1 & 1, bits & 1, heardWell(bits >> 2 & 1, bits >> 1 & 1, bits & 1));
      std::printf("command %d%d%d %s\n", bits >> 2 & 1, bits >> 1 & 1, bits & 1, commands[nextCommand(bits >> 2 & 1, bits >> 1 & 1, bits & 1)]);
    }
    static const int codes[] = {-1, 0, 101, 200, 204, 301, 401, 403, 404, 500, 503};
    for (int code : codes) std::printf("code %d %s %s\n", code, troubles[troubleFor(code, false)], troubles[troubleFor(code, true)]);
    static const int counts[] = {0, 5, 6, 999, 1000};
    static const uint32_t lefts[] = {0, 1, 2, 13, 14, 42, 43, 52, 53, UINT32_MAX};
    for (int misses : counts) {
      for (int trouble = 0; trouble < 5; trouble++) {
        for (int keyed = 0; keyed < 2; keyed++) std::printf("misses %d %s %d %d\n", misses, troubles[trouble], keyed, missesAfter(misses, static_cast<Trouble>(trouble), keyed));
      }
      for (int bits = 0; bits < 4; bits++) std::printf("unproven %d %d%d %d\n", misses, bits >> 1 & 1, bits & 1, missesUnproven(misses, bits >> 1 & 1, bits & 1));
      for (int bits = 0; bits < 8; bits++) {
        for (uint32_t left : lefts) std::printf("seek %d %d%d%d %u %d\n", misses, bits >> 2 & 1, bits >> 1 & 1, bits & 1, left, shouldSeek(bits >> 2 & 1, false, misses, bits >> 1 & 1, bits & 1, left));
        for (uint32_t left : lefts) std::printf("safeseek %d\n", shouldSeek(bits >> 2 & 1, true, misses, bits >> 1 & 1, bits & 1, left));
      }
    }
    for (uint32_t left : lefts) {
      std::printf("dial %u %d %d\n", left, mayDial(left, false), mayDial(left, true));
      for (uint32_t held : {0u, 5000u, 5001u}) std::printf("call %u %u %d\n", left, held, callTime(left, held));
    }
    for (int boot = 0; boot < 3; boot++) {
      for (int bits = 0; bits < 4; bits++) std::printf("again %s %d%d %d\n", names[boot], bits >> 1 & 1, bits & 1, shouldAskAgain(bits >> 1 & 1, bits & 1, static_cast<Boot>(boot)));
    }
    for (int boot = 0; boot < 3; boot++) {
      for (int keyed = 0; keyed < 2; keyed++) {
        std::printf("wall %s %d caps=%s enrol=%d%d\n", names[boot], keyed, capsFor(keyed, static_cast<Boot>(boot), false), mayEnrol(keyed, static_cast<Boot>(boot), false),
                    mayEnrol(keyed, static_cast<Boot>(boot), true));
      }
      for (int tries = 0; tries < 4; tries++) {
        for (int saved = 0; saved < 2; saved++) std::printf("update %s %d %d %d\n", names[boot], tries, saved, mayUpdate(static_cast<Boot>(boot), tries, saved));
      }
    }
    static const char* marks[] = {"stays", "set", "cleared"};
    for (int bits = 0; bits < 8; bits++) std::printf("mark %d%d%d %s\n", bits >> 2 & 1, bits >> 1 & 1, bits & 1, marks[badMark(bits >> 2 & 1, bits >> 1 & 1, bits & 1)]);
    for (int keyed = 0; keyed < 2; keyed++) std::printf("found %d look=%d safe=%d\n", keyed, mayLook(keyed, false), mayLook(keyed, true));
    for (int misses : {0, 1, 2, 3, 1000}) std::printf("gap %d %u %u\n", misses, dialGap(misses, false), dialGap(misses, true));
    for (int hundredths : {1, 4, 45, 100, 255}) {
      Veil veil;
      uint32_t began = 4294967000u;
      veil.start(began, static_cast<uint8_t>(hundredths));
      std::printf("veil %d", hundredths);
      static const char* stages[] = {"clear", "out", "dark", "in"};
      bool shown = false;
      for (uint32_t t = 0; t <= 4000; t++) {
        Veil::Stage before = veil.stage;
        int level = veil.level(began + t);
        bool shows = veil.step(began + t, t >= 700);
        if (shows) shown = true;
        if (veil.stage != before) std::printf(" %s@%u", stages[veil.stage], static_cast<unsigned>(t));
        if (shows) std::printf(" shows@%u", static_cast<unsigned>(t));
        if (before == Veil::OUT && t % 100 == 0) std::printf(" %d@%u", level, static_cast<unsigned>(t));
        if (veil.stage == Veil::IN && shown && t % 100 == 50) std::printf(" %d@%u", veil.level(began + t), static_cast<unsigned>(t));
      }
      std::printf("\n");
    }
    {
      auto hides = [](const Veil& veil) { return veil.stage == Veil::OUT || veil.stage == Veil::DARK; };
      Veil veil;
      veil.start(1000, 45);
      int last = VEIL_OPEN, steps = 0, rises = 0, hidden = 0;
      for (uint32_t t = 1000; t <= 1225; t++) {
        int level = veil.level(t);
        if (level > last) rises++;
        if (level != last) steps++;
        last = level;
        if (hides(veil)) hidden++;
      }
      std::printf("dims %d %d %d %d\n", steps, rises, last, hidden);
      veil.step(1225, false);
      std::printf("waits %d %d %d\n", veil.stage == Veil::DARK, veil.level(3000), hides(veil));
      bool early = veil.step(3224, false);
      bool late = veil.step(3225, false);
      std::printf("gives-up %d %d %d %d\n", early, late, veil.stage == Veil::IN, hides(veil));
      Veil clear;
      std::printf("clear %d %d %d\n", clear.level(123), hides(clear), clear.step(456, true));
    }
    for (int hundredths : {1, 4, 45, 100}) {
      Veil veil;
      veil.start(0, static_cast<uint8_t>(hundredths));
      int last = VEIL_OPEN, down = 0, up = 0;
      for (uint32_t t = 0; t <= veil.half; t++) {
        if (veil.level(t) != last) down++;
        last = veil.level(t);
      }
      veil.step(veil.half, true);
      for (uint32_t t = veil.half; t <= 2 * veil.half; t++) {
        if (veil.level(t) != last) up++;
        last = veil.level(t);
      }
      std::printf("steps %d %d %d %d\n", hundredths, down, up, static_cast<int>(veil.half / VEIL_EVERY) + 1);
    }
    {
      Veil veil;
      bool first = veil.start(5000, 45);
      bool during = veil.start(5100, 45);
      veil.step(5225, true);
      bool rising = veil.start(5300, 45);
      veil.step(5450, true);
      bool cleared = veil.stage == Veil::CLEAR;
      bool soon = veil.start(6449, 45);
      bool later = veil.start(6450, 45);
      std::printf("rests %d %d %d %d %d %d\n", first, during, rising, cleared, soon, later);
      Veil cut;
      cut.start(4294967000u, 45);
      cut.end(4294967100u);
      bool early = cut.start(4294967100u + 999, 45);
      bool after = cut.start(4294967100u + 1000, 45);
      Veil idle;
      idle.end(77);
      bool fresh = idle.start(78, 45);
      std::printf("rests-cut %d %d %d\n", early, after, fresh);
      Veil late;
      late.start(1000, 45);
      late.shown(1100);
      bool falls = late.stage == Veil::OUT && late.since == 1000;
      late.step(1225, true);
      late.shown(1245);
      int dark = late.level(1260), lighter = late.level(1261);
      late.step(1469, true);
      bool climbs = late.stage == Veil::IN;
      late.step(1470, true);
      bool done = late.stage == Veil::CLEAR;
      late.shown(1500);
      std::printf("shown %d %d %d %d %d %d\n", falls, dark, lighter, climbs, done, late.since == 1470);
      Veil none;
      bool starts = none.start(1000, 0);
      bool stays = none.stage == Veil::CLEAR;
      bool next = none.start(1000, 1);
      std::printf("no-time %d %d %d\n", starts, stays, next);
    }
    for (int percent : {-5, 0, 1, 2, 30, 70, 100}) {
      std::printf("glow %d", percent);
      for (int level : {-1, 0, 1, 64, 128, 255, 256, 300}) std::printf(" %d", panelGlow(percent, level, 128));
      std::printf("\n");
    }
    {
      int differs = 0;
      for (int percent = -1; percent <= 101; percent++) {
        int old = percent <= 0 ? 0 : (percent * 128 / 100 > 2 ? percent * 128 / 100 : 2);
        if (panelGlow(percent, VEIL_OPEN, 128) != old) differs++;
      }
      std::printf("glow-as-before %d\n", differs);
    }
    for (uint32_t spent : {0u, 14000u, 14001u, UINT32_MAX}) std::printf("on %u %d %d\n", spent, mayDialOn(spent, false), mayDialOn(spent, true));
    for (int bits = 0; bits < 4; bits++) std::printf("setup %d%d unchecked=%d pause=%u\n", bits >> 1 & 1, bits & 1, triesUnchecked(bits >> 1 & 1, bits & 1), setupPause(bits >> 1 & 1, bits & 1));
    static const uint32_t quiets[] = {0, 6001, 15000, 15001};
    static const uint32_t opens[] = {0, 6000, 6001, 60000};
    static const char* links[] = {"stays", "silent", "unproven"};
    for (int bits = 0; bits < 16; bits++) {
      for (uint32_t quiet : quiets) {
        for (uint32_t open : opens) {
          bool signedIn = bits >> 3 & 1, proven = bits >> 2 & 1, idle = bits >> 1 & 1, due = bits & 1;
          Link link = linkStep(signedIn, proven, quiet, open, 0);
          std::printf("report %d%d%d%d %u %u %s %d\n", signedIn, proven, idle, due, static_cast<unsigned>(quiet), static_cast<unsigned>(open), links[link],
                      mayReport(link, signedIn, proven, idle, due, false));
        }
      }
    }
    static const uint32_t gaps[] = {0, 60000, 60001};
    for (int bits = 0; bits < 4; bits++) {
      for (uint32_t gap : gaps) std::printf("wordless %d%d %u %s\n", bits >> 1 & 1, bits & 1, static_cast<unsigned>(gap), links[linkStep(bits >> 1 & 1, bits & 1, 0, 0, gap)]);
    }
    for (int link = 0; link < 3; link++) {
      for (int bits = 0; bits < 16; bits++) {
        std::printf("after %s %d%d%d%d %d\n", links[link], bits >> 3 & 1, bits >> 2 & 1, bits >> 1 & 1, bits & 1,
                    mayReport(static_cast<Link>(link), bits >> 3 & 1, bits >> 2 & 1, bits >> 1 & 1, bits & 1, false));
        if (mayReport(static_cast<Link>(link), bits >> 3 & 1, bits >> 2 & 1, bits >> 1 & 1, bits & 1, true)) std::printf("safereport %s %d%d%d%d\n", links[link], bits >> 3 & 1, bits >> 2 & 1, bits >> 1 & 1, bits & 1);
      }
    }
    for (int bits = 0; bits < 64; bits++) {
      std::printf("knows %d%d%d%d%d%d %d\n", bits >> 5 & 1, bits >> 4 & 1, bits >> 3 & 1, bits >> 2 & 1, bits >> 1 & 1, bits & 1,
                  serverKnowsUs(bits >> 5 & 1, bits >> 4 & 1, bits >> 3 & 1, bits >> 2 & 1, bits >> 1 & 1, bits & 1));
    }
    return 0;
  }
  if (what == "address" && count == 3) {
    std::string host, tidy = tidyHost(words[2]);
    uint16_t port = 0;
    bool good = splitAddress(tidy, host, port);
    std::printf("%s|%s|%s|%d|%d\n", tidy.c_str(), bareAddress(tidy.c_str()), good ? host.c_str() : "", good ? port : 0, isSafe(tidy.c_str()));
    return 0;
  }
  if (what == "reply" && count == 3) {
    std::vector<unsigned char> text = input();
    size_t most = std::strtoul(words[2], nullptr, 10), used = 0;
    Reply reply;
    while (used < text.size() && used < most && reply.take(static_cast<char>(text[used++]))) {}
    std::printf("%d %ld %d %d %zu\n", reply.code, reply.length, reply.done, reply.bad, used);
    return 0;
  }
  if (what == "digest" && count >= 4) {
    shaOps = 0;
    shaFailAt = std::atol(words[2]);
    Digest digest;
    int started = digest.start(), added = 0;
    for (int i = 4; i < count; i++) {
      std::vector<unsigned char> piece(std::strlen(words[i]) / 2);
      if (!fromHex(words[i], piece.data(), piece.size())) return 2;
      std::vector<unsigned char> exact(piece);
      added += digest.add(exact.data(), exact.size());
    }
    int matches = digest.matches(words[3]);
    std::printf("%d %d %d %ld\n", started, added, matches, shaOps);
    return 0;
  }
  if (what == "sign" && count == 5 && fromHex(words[2], key, 32)) {
    size_t room = std::atoi(words[4]);
    std::vector<char> target(room);
    if (std::strlen(words[3]) >= room) return 2;
    std::strcpy(target.data(), words[3]);
    std::puts(signTarget(key, target.data(), room) ? target.data() : "long");
    return 0;
  }
  if (what == "keys" && count == 6 && fromHex(words[2], key, 32)) {
    unsigned char session[32];
    char other[65];
    if (!sessionKeys(key, words[3], words[4], words[5], sum, session)) { std::puts("bad"); return 0; }
    toHex(sum, 32, hex);
    toHex(session, 32, other);
    std::printf("%s %s\n", hex, other);
    return 0;
  }
  if (what == "question") {
    unsigned char packet[MDNS_QUESTION_BYTES];
    unsigned char tight[MDNS_QUESTION_BYTES - 1];
    if (mdnsQuestion(tight, sizeof tight) != 0) return 3;
    std::fwrite(packet, 1, mdnsQuestion(packet, sizeof packet), stdout);
    return 0;
  }
  if (what == "answers") {
    std::vector<unsigned char> all = input();
    for (size_t at = 0; at + 2 <= all.size();) {
      size_t length = all[at] | all[at + 1] << 8;
      at += 2;
      if (at + length > all.size()) return 2;
      std::vector<unsigned char> exact(all.begin() + at, all.begin() + at + length);
      at += length;
      uint16_t port = 0;
      std::printf("%d\n", mdnsAnswer(exact.data(), exact.size(), port) ? port : 0);
    }
    return 0;
  }
  if (what == "button") {
    Button button;
    unsigned at, down;
    while (std::scanf("%u %u", &at, &down) == 2) {
      Press press = button.step(down != 0, at);
      if (press != NO_PRESS) std::printf("%u %s\n", at, press == SHORT_PRESS ? "short" : press == DOUBLE_PRESS ? "double" : "long");
    }
    return 0;
  }
  if (what == "dates") {
    long long seconds;
    char clock12[16], clock24[16], dayFirst[24], monthFirst[24];
    while (std::scanf("%lld", &seconds) == 1) {
      clockText(seconds, false, clock12, sizeof clock12);
      clockText(seconds, true, clock24, sizeof clock24);
      dateText(seconds, true, dayFirst, sizeof dayFirst);
      dateText(seconds, false, monthFirst, sizeof monthFirst);
      std::printf("%s|%s|%s|%s\n", clock12, clock24, dayFirst, monthFirst);
    }
    return 0;
  }
  if (what == "width" && count == 4) {
    std::printf("%d\n", canvas.width(words[3], fontOf(words[2])));
    return 0;
  }
  if (what == "trouble" && count == 2) {
    int reason;
    while (std::scanf("%d", &reason) == 1) std::puts(wifiTrouble(reason));
    return 0;
  }
  if (what == "trouble" && count == 3) {
    std::puts(wifiTrouble(std::atoi(words[2])));
    return 0;
  }
  if (what == "network" && count == 5) {
    unsigned char a[4], b[4], mask[4];
    if (!fromHex(words[2], a, 4) || !fromHex(words[3], b, 4) || !fromHex(words[4], mask, 4)) return 2;
    std::puts(sameNetwork(a, b, mask) ? "same" : "other");
    return 0;
  }
  if (what == "screens" && count == 3) {
    std::string folder = words[2];
    long long evening = 1798308300LL;
    screenSetup(canvas, "Flightdeck-Setup", "48213907", "New here"); save(folder, "setup");
    screenSetup(canvas, "Flightdeck-Setup", "00000000", "Scan again"); save(folder, "setup-again");
    screenPhone(canvas, "192.168.4.1", false); save(folder, "phone");
    screenPhone(canvas, "192.168.4.1", true); save(folder, "reading");
    screenNote(canvas, "Looking", "for Flightdeck", "on Home Wi-Fi", AMBER); save(folder, "looking");
    screenAway(canvas, evening, true, STYLE_24H | STYLE_DAY_FIRST, "Server unreachable", "", ""); save(folder, "away-24");
    screenAway(canvas, evening, true, 0, "Wi-Fi down", "", ""); save(folder, "away-12");
    screenAway(canvas, evening, true, STYLE_24H, "Waiting for approval", "", ""); save(folder, "away-approval");
    screenAway(canvas, evening, true, 0, "Not paired: hold button", "", ""); save(folder, "away-unpaired");
    screenAway(canvas, 0, false, 0, "Wi-Fi down", "Home Wi-Fi", wifiTrouble(201)); save(folder, "wifi");
    screenAway(canvas, 0, false, 0, "No server", "192.168.1.20:8772", "Looking for Flightdeck"); save(folder, "server");
    screenAway(canvas, 0, false, 0, "Not approved", "Approve this wall", "in Flightdeck"); save(folder, "approval");
    screenAway(canvas, 0, false, 0, "Not paired", "Hold the button 3 s", "to pair it again"); save(folder, "unpaired");
    screenUpdate(canvas, 62); save(folder, "update");
    return 0;
  }
  return 2;
}
