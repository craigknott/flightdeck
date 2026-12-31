#include <algorithm>
#include <cassert>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <sys/wait.h>
#include <unistd.h>
#include <Preferences.h>
#include "bench.h"
#include "flashfile.h"
#include "flight_update.h"
#include "rules.h"

extern long shaFailAt, shaOps;
void compareUpdate();

static uint32_t clockNow = 0;
static std::string version = "0.6.1";
static std::string image(100001, 'x');
static size_t at = 0, chunk = 2048, received = image.size();
static uint32_t length = image.size();
static bool stalled = false;
static std::vector<unsigned> progress;
static std::vector<std::string> logs;

extern "C" {
void fd_hw_version(uint8_t* out, size_t room) {
  assert(room > version.size());
  memcpy(out, version.c_str(), version.size() + 1);
}
uint32_t fd_hw_now() { return clockNow; }
uint32_t fd_hw_reset_reason() { return esp_reset_reason(); }
void fd_hw_delay(uint32_t ms) { clockNow += ms; }
void fd_hw_watchdog() {}
void fd_hw_log(const uint8_t* data, size_t n) {
  logs.emplace_back((const char*)data, strnlen((const char*)data, n));
}
void fd_hw_screen(uint32_t part) { progress.push_back(part); }
void fd_hw_close(uint32_t socket) { assert(socket == 2); }
int fd_hw_open(const uint8_t*, size_t, const uint8_t*, size_t, uint32_t* n) {
  *n = length;
  at = 0;
  return 200;
}
uint32_t fd_hw_available(uint32_t socket) {
  assert(socket == 2);
  return received - at;
}
bool fd_hw_connected(uint32_t socket) {
  assert(socket == 2);
  return stalled || at < received;
}
int fd_hw_read(uint32_t socket, uint8_t* out, size_t size) {
  assert(socket == 2 && size == std::min(chunk, received - at));
  memcpy(out, image.data() + at, size);
  at += size;
  return size;
}
}

static void checkStorage() {
  wall_Saved saved = {};
  uint8_t key[32];
  for (unsigned i = 0; i < 32; ++i) key[i] = i;
  assert(!fd_test_load(&saved, 4, key, 32) && !saved.keyed);
  assert(!fd_test_load(&saved, 0, nullptr, 0));
  assert(!strcmp((char*)saved.server, "fallback"));
  assert(!fd_test_load(&saved, 4, key, 31) && !flash::has("nvs.wall.key"));
  strcpy((char*)saved.ssid, "ssid");
  strcpy((char*)saved.pass, "pass1234");
  saved.server[0] = 0;
  saved.proven = true;
  fd_test_load(&saved, 1, nullptr, 0);
  Preferences stock;
  assert(stock.begin("wall", false) && stock.getBool("proven", false));
  assert(stock.putBool("proven", false));
  assert(fd_test_load(&saved, 4, key, 32));
  saved = {};
  assert(fd_test_load(&saved, 0, nullptr, 0));
  assert(!memcmp(key, saved.key, 32) && saved.keyed && !saved.proven && !saved.server[0]);
  assert(!strcmp((char*)saved.pass, "pass1234") && !strcmp((char*)saved.ssid, "ssid"));
  assert(!fd_test_load(&saved, 5, nullptr, 0));
  assert(!flash::has("nvs.wall.key"));
  assert(stock.putBytes("key", key, 31) == 31);
  assert(!fd_test_load(&saved, 0, nullptr, 0));
  assert(!fd_test_load(&saved, 2, nullptr, 0));
  assert(!fd_test_load(&saved, 2, nullptr, 0));
  assert(fd_test_load(&saved, 2, nullptr, 0));
  fd_test_load(&saved, 2, nullptr, 0);
  fd_test_load(&saved, 3, nullptr, 0);
  assert(flash::get("nvs.wall.starts") == "u0");
}

static void checkTrial(const std::string& state) {
  image[0] = (char)0xe9;
  std::string hash = bench::sum((const uint8_t*)image.data(), image.size());
  std::string text = "1.2.3 " + hash + " " + std::to_string(image.size());
  const uint8_t* bytes = (const uint8_t*)text.c_str();
  wall_UpdateState u = {};
  auto wanted = [&]() { return fd_test_wanted(&u, bytes, text.size(), 1); };
  assert(fd_test_boot(&u, 0) == SETTLED && wanted());
  u.boot = UNSURE;
  clockNow = 10000;
  assert(fd_test_boot(&u, 2) == UNSURE && !wanted());
  ++clockNow;
  assert(fd_test_boot(&u, 2) == SETTLED && wanted());
  u.boot = TRYING;
  assert(!wanted());
  u.boot = SETTLED;
  assert(!fd_test_wanted(&u, bytes, text.size(), 0));
  u.tries = 3;
  assert(!wanted());
  u.tries = 0;
  uint8_t buf[4096];
  for (int fault = 0; fault < 8; ++fault) {
    received = length = image.size();
    shaFailAt = -1;
    stalled = false;
    if (fault == 0) --length;
    if (fault == 1) --received;
    if (fault == 2) { stalled = true; received = 0; }
    if (fault == 3) image[0] = 0;
    if (fault == 4) image[1] ^= 1;
    if (fault == 5) shaFailAt = shaOps;
    if (fault == 6) shaFailAt = shaOps + 4;
    if (fault == 7) shaFailAt = shaOps + 1 + (length + chunk - 1) / chunk;
    clockNow = 100;
    u.tries = 0;
    logs.clear();
    progress.clear();
    assert(fd_test_install(&u, bytes, text.size(), buf, chunk) == 1);
    assert(logs.size() == 2 && logs.back().find("update failed: ") == 0);
    assert(!progress.empty() && progress.front() == 0);
    assert(!flash::has("nvs.wall.trying") && flash::get("image1").empty());
    if (fault == 2) assert(clockNow == 15100);
    if (fault == 7) assert(progress.back() == 100 && shaOps == shaFailAt + 1);
    image[0] = (char)0xe9;
    image[1] = 'x';
  }
  received = length = image.size();
  shaFailAt = -1;
  stalled = false;
  auto run = [&](int op, int expected) {
    pid_t pid = fork();
    assert(pid >= 0);
    if (!pid) {
      if (!op) fd_test_install(&u, bytes, text.size(), buf, chunk);
      else fd_test_boot(&u, op);
      _exit(99);
    }
    int status;
    assert(waitpid(pid, &status, 0) == pid);
    assert(WIFEXITED(status) && WEXITSTATUS(status) == expected);
    flash::open(state);
  };
  run(0, bench::LEFT_RESTART);
  assert(flash::get("image1") == hash && flash::has("nvs.wall.trying"));
  assert(flash::startUp(false) == 1);
  version = "1.2.3";
  u = {};
  assert(fd_test_boot(&u, 0) == TRYING && !wanted());
  clockNow = 1;
  assert(fd_test_boot(&u, 1) == TRYING);
  clockNow = 300000;
  assert(fd_test_boot(&u, 1) == TRYING);
  clockNow = 660000;
  assert(fd_test_boot(&u, 2) == TRYING);
  ++clockNow;
  run(2, bench::LEFT_ROLLBACK);
  assert(flash::startUp(false) == 0);
  version = "0.6.1";
  u = {};
  assert(fd_test_boot(&u, 0) == SETTLED && !wanted());
  assert(flash::has("nvs.wall.bad") && !flash::has("nvs.wall.trying"));
  assert(flash::startUp(false) == 0 && fd_test_boot(&u, 0) == SETTLED && !wanted());
  assert(flash::startUp(true) == 0 && fd_test_boot(&u, 0) == SETTLED && wanted());
  chunk = 4096;
  run(0, bench::LEFT_RESTART);
  assert(flash::startUp(false) == 1);
  version = "1.2.3";
  u = {};
  assert(fd_test_boot(&u, 0) == TRYING);
  clockNow = 0xffff0000u;
  assert(fd_test_boot(&u, 1) == TRYING);
  clockNow += 300000;
  assert(fd_test_boot(&u, 1) == SETTLED);
  assert(flash::record(flash::active()).state == 2 && !flash::has("nvs.wall.trying"));
}

int main(int argc, char** argv) {
  assert(argc == 2);
  if (!strcmp(argv[1], "policies")) {
    compareUpdate();
  } else {
    assert(!strcmp(argv[1], "device"));
    char folder[] = "trial.XXXXXX";
    assert(mkdtemp(folder));
    std::string state = std::string(folder) + "/state";
    flash::open(state);
    checkStorage();
    checkTrial(state);
    assert(!unlink(state.c_str()) && !rmdir(folder));
    puts("Blood OTA OK NVS, 8 install faults, 2K/4K transfers, rollback, power cycle, timer wrap");
  }
  assert(!blood_last_trap_code());
}
