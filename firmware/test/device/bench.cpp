#include "bench.h"
#include <Arduino.h>
#include <Preferences.h>
#include <arpa/inet.h>
#include <signal.h>
#include <unistd.h>
#include <map>
#include "hash.h"
#include "cellar.h"
#include "flashfile.h"
#include "screens.h"

void setup();
void loop();

namespace bench {

static uint64_t ticks = 0, target = 0, fed = 0, worst = 0, chip = 0;
static uint32_t limit = 0, seed = 1;
static bool watched = false, down = false;
static std::string unfinished;
static std::vector<Answer> found;
static std::map<std::string, Cut> cuts;
struct Timer { uint64_t every, due; void (*call)(void*); void* with; };
static std::vector<Timer> timers;

static void put(const std::string& line) {
  fputs(line.c_str(), stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

void say(const std::string& line) {
  if (!unfinished.empty()) { put("# " + unfinished); unfinished.clear(); }
  put(line);
}

void serial(const uint8_t* data, size_t size) {
  for (size_t i = 0; i < size; i++) {
    if (data[i] == '\r') continue;
    if (data[i] != '\n') { unfinished += (char)data[i]; continue; }
    put("# " + unfinished);
    unfinished.clear();
  }
}

void leave(const char* why, int code) {
  say(std::string("gone ") + why + " " + std::to_string(ticks) + " " + std::to_string(worst));
  fflush(nullptr);
  _exit(code);
}

void broken(const std::string& why) {
  say("broken " + why);
  fflush(nullptr);
  _exit(LEFT_BROKEN);
}

static bool heard(std::string& line) {
  line.clear();
  for (int c; (c = getchar()) != EOF;) {
    if (c == '\n') return true;
    line += (char)c;
  }
  return false;
}

static void order(const std::string& word, const std::string& rest) {
  size_t space = rest.find(' ');
  std::string first = rest.substr(0, space), second = space == std::string::npos ? "" : rest.substr(space + 1);
  if (word == "button") { down = rest == "down"; return; }
  if (word == "found" && rest == "nothing") { found.clear(); return; }
  if (word == "found") {
    Answer answer;
    in_addr from;
    if (inet_pton(AF_INET, first.c_str(), &from) != 1 || !unhex(second, answer.bytes)) broken("an answer that cannot be read: " + rest);
    answer.from = from.s_addr;
    found.push_back(answer);
    return;
  }
  if (word == "cut") {
    static const std::string SAFE = "https://";
    if (!first.compare(0, SAFE.size(), SAFE)) first.erase(0, SAFE.size());
    cuts[first] = second == "refused" ? REFUSED : second == "silent" ? SILENT : second == "stuck" ? STUCK : REACHED;
    return;
  }
  if (word == "refuse") { flash::refuse(rest); return; }
  if (word == "wish") { portalWants(rest); return; }
  broken("an order that the bench does not know: " + word);
}

static std::string await(const char* wanted) {
  std::string line;
  for (;;) {
    if (!heard(line)) leave("off", LEFT_OFF);
    size_t space = line.find(' ');
    std::string word = line.substr(0, space), rest = space == std::string::npos ? "" : line.substr(space + 1);
    if (word == wanted) return rest;
    order(word, rest);
  }
}

std::string ask(const std::string& line) {
  say(line);
  return await("ok");
}

static void pause() {
  say("ran {\"t\":" + std::to_string(ticks) + ",\"gap\":" + std::to_string(worst) + "," + panelState() + "}");
  std::string rest = await("go");
  size_t space = rest.find(' ');
  unsigned long ms = strtoul(rest.c_str(), nullptr, 10);
  if (!ms) broken("a run needs a time");
  target = ticks + ms;
  radioTold(space == std::string::npos ? "" : rest.substr(space + 1));
}

uint64_t now() { return ticks; }

void pass(uint32_t ms) {
  while (ms) {
    uint64_t room = target - ticks;
    uint32_t step = ms < room ? ms : (uint32_t)room;
    for (const Timer& timer : timers) if (timer.due - ticks < step) step = (uint32_t)(timer.due - ticks);
    ticks += step;
    ms -= step;
    for (Timer& timer : timers) {
      if (timer.due != ticks) continue;
      timer.due += timer.every;
      timer.call(timer.with);
    }
    if (watched) {
      if (ticks - fed > worst) worst = ticks - fed;
      if (ticks - fed > limit) {
        flash::set("reset", std::to_string(ESP_RST_TASK_WDT));
        leave("watchdog", LEFT_WATCHDOG);
      }
    }
    if (ticks == target) pause();
  }
}

void every(uint64_t ms, void (*call)(void*), void* with) {
  if (!ms || !call) broken("a timer needs a time and something to call");
  timers.push_back({ms, ticks + ms, call, with});
}

void feed() { fed = ticks; }

void arm(uint32_t seconds) { limit = seconds * 1000; }

void watch() {
  watched = true;
  fed = ticks;
}

bool buttonDown() { return down; }

uint32_t random() {
  seed ^= seed << 13;
  seed ^= seed >> 17;
  seed ^= seed << 5;
  return seed;
}

uint64_t chipId() { return chip; }

const std::vector<Answer>& answers() { return found; }

Cut cut(const std::string& address) {
  auto at = cuts.find(address);
  return at == cuts.end() ? REACHED : at->second;
}

std::string hex(const uint8_t* data, size_t size) {
  static const char DIGITS[] = "0123456789abcdef";
  std::string out;
  for (size_t i = 0; i < size; i++) { out += DIGITS[data[i] >> 4]; out += DIGITS[data[i] & 15]; }
  return out;
}

bool unhex(const std::string& text, std::string& out) {
  auto digit = [](char c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1; };
  out.clear();
  if (text.size() % 2) return false;
  for (size_t i = 0; i < text.size(); i += 2) {
    int high = digit(text[i]), low = digit(text[i + 1]);
    if (high < 0 || low < 0) return false;
    out += (char)(high << 4 | low);
  }
  return true;
}

std::string sum(const uint8_t* data, size_t size) {
  Hash hash;
  uint8_t out[32];
  hash.start();
  hash.add(data, size);
  hash.end(out);
  return hex(out, sizeof out);
}

}

static std::string quoted(const std::string& text) {
  std::string out = "\"";
  for (unsigned char c : text) {
    char code[8];
    if (c == '"' || c == '\\') { out += '\\'; out += (char)c; }
    else if (c < 32) { snprintf(code, sizeof code, "\\u%04x", c); out += code; }
    else out += (char)c;
  }
  return out + "\"";
}

static std::string stateName(const flash::Record& record) {
  static const char* const NAMES[] = {"new", "pending", "valid", "invalid", "aborted"};
  if (record.sequence == flash::BLANK) return "blank";
  if (record.state == flash::BLANK) return "unset";
  return record.state <= flash::IMG_ABORTED ? NAMES[record.state] : "odd";
}

static void dump() {
  std::string out = "{\"slot\":" + flash::get("slot", "0") + ",\"boots\":" + flash::get("boots", "0") + ",\"reset\":" + flash::get("reset", "1");
  out += ",\"images\":[" + quoted(flash::get("image0")) + "," + quoted(flash::get("image1")) + "],\"records\":[";
  for (int sector = 0; sector < 2; sector++) {
    flash::Record each = flash::record(sector);
    uint8_t raw[32];
    flash::bytes(sector, raw);
    out += std::string(sector ? "," : "") + "{\"state\":" + quoted(stateName(each)) + ",\"slot\":" + (flash::good(each) ? std::to_string(flash::slotOf(each)) : "null");
    out += ",\"bytes\":" + quoted(bench::hex(raw, sizeof raw)) + "}";
  }
  out += "],\"kept\":{";
  const std::string start = "nvs.wall.";
  bool first = true;
  for (const std::string& name : flash::names(start)) {
    std::string kept = flash::get(name), raw;
    out += std::string(first ? "" : ",") + quoted(name.substr(start.size())) + ":";
    first = false;
    if (kept[0] == 'u') { out += kept.substr(1); continue; }
    if (!bench::unhex(kept.substr(1), raw)) bench::broken("a kept value that cannot be read: " + name);
    if (kept[0] == 's') out += quoted(raw);
    else out += "{\"bytes\":" + std::to_string(raw.size()) + ",\"sum\":" + quoted(bench::sum((const uint8_t*)raw.data(), raw.size())) + "}";
  }
  puts((out + "}}").c_str());
}

static int keep(int count, char** words) {
  Preferences kept;
  kept.begin("wall", false);
  for (int i = 3; i < count; i++) {
    std::string each = words[i], raw;
    size_t equals = each.find('=');
    if (equals == std::string::npos) return 2;
    std::string name = each.substr(0, equals), value = each.substr(equals + 1);
    if (name == "key") {
      if (!bench::unhex(value, raw) || raw.size() != 32) return 2;
      kept.putBytes("key", raw.data(), raw.size());
    } else if (name == "proven") kept.putBool("proven", value == "1");
    else kept.putString(name.c_str(), value.c_str());
  }
  return 0;
}

static int draw(int count, char** words) {
  static Canvas canvas;
  if (count != 9 || std::string(words[2]) != "away") return 2;
  screenAway(canvas, atoll(words[5]), atoi(words[3]) != 0, (uint8_t)atoi(words[4]), words[6], words[7], words[8]);
  puts(bench::sum((const uint8_t*)canvas.px, sizeof canvas.px).c_str());
  return 0;
}

#ifdef FD_BENCH
extern "C" int fd_bench(int, char**);
int runScript(int, char**);
#endif

int main(int count, char** words) {
#ifdef FD_BENCH
  std::string path = words[0];
  std::string name = path.substr(path.find_last_of('/') + 1);
  if (name == "pictures" || name == "films" || name == "rust-tools") return fd_bench(count, words);
  if (name == "scripted") return runScript(count, words);
#endif
  std::string mode = count > 1 ? words[1] : "";
  if (mode == "screen") return draw(count, words);
  if (count < 3) return 2;
  flash::open(words[2]);
  cellar::open(std::string(words[2]) + ".films");
  if (mode == "keep") return keep(count, words);
  if (mode == "dump") { dump(); return 0; }
  if (mode == "boot") {
    int slot = flash::startUp(count > 3 && std::string(words[3]) == "power");
    if (slot < 0) return 3;
    printf("%d %s\n", slot, flash::get("image" + std::to_string(slot)).c_str());
    return 0;
  }
  if (mode != "run" || count != 4) return 2;
  signal(SIGPIPE, SIG_IGN);
  bench::chip = strtoull(words[3], nullptr, 16) << 24 | 0xC0FFEE;
  bench::seed = ((uint32_t)bench::chip * 2654435761u ^ (uint32_t)strtoul(flash::get("boots", "0").c_str(), nullptr, 10) * 40503u) | 1;
  bench::pause();
  setup();
  if (!bench::watched) bench::broken("watchdog is not armed");
  uint64_t before = bench::ticks;
  for (unsigned still = 0;;) {
    loop();
    if (bench::ticks != before) { before = bench::ticks; still = 0; }
    else if (++still > 100000) bench::broken("the firmware spins without waiting");
  }
}
