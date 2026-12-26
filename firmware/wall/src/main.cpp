// The wall: joins the Wi-Fi, shows what the server sends, and can be set up from a phone by scanning a code.
#include <Arduino.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <esp_log.h>
#include <esp_task_wdt.h>
#include "button.h"
#include "canvas.h"
#include "feed.h"
#include "net.h"
#include "panel.h"
#include "portal.h"
#include "rules.h"
#include "screens.h"
#include "sign.h"
#include "store.h"
#include "update.h"
#include "words.h"

constexpr int BUTTON = 17;                  // S1 on the board
constexpr int SETUP_LIGHT = 30;
constexpr uint32_t MINUTE = 60000;

enum Mode { JOINING, LIVE, SETUP };
enum Why { NEW, ASKED, NO_WIFI, NO_SERVER };
enum Trouble { FINE, UNREACHABLE, BUSY, REFUSED, UNPAIRED };

static Canvas canvas;
static Feed feed(canvas);
static WiFiClient server;
static Mode mode;
static Why why;
static uint32_t since, lastData, lastTry, lastWifi, lastTold, noteUntil, clockAt;
static Phone shown = NOBODY;                 // what the setup screen says about a phone
static bool phoneLeft = false;
static bool fromServer = false;              // the picture on the wall came from the server
static volatile int reason = 0;             // why the last try to join failed
static volatile uint32_t rejoins = 0;
static volatile bool joinedOnce = false;
static Button button;
static Press pressed = NO_PRESS;
static String serving;
static Trouble trouble = FINE;
static int misses = 0;
static uint32_t lastSeek = 0, counter = 0, opened = 0;
static bool signedIn = false;
static uint8_t sessionKey[KEY_BYTES];

static void say(const char* title, const String& line1, const String& line2, uint16_t color, uint32_t ms = 0) {
  screenNote(canvas, title, line1.c_str(), line2.c_str(), color);
  panelShow(canvas);
  fromServer = false;
  noteUntil = ms ? millis() + ms : 0;
}

static void begin(const String& ssid, const String& pass) {
  reason = 0;
  WiFi.disconnect();
  WiFi.begin(ssid.c_str(), pass.length() ? pass.c_str() : nullptr);
}

static bool serverAnswers(const String& address) {
  String body;
  return netGet(address, "/healthz", &body, 8, 4000) == 200 && body == "ok";
}

static void busy() {
  esp_task_wdt_reset();
  portalRun();
}

static bool findServer(String& address) {
  String found[FOUND_MOST];
  int n = netFind(found, busy);
  for (int i = 0; i < n; i++) if (serverAnswers(found[i])) { address = found[i]; return true; }
  return false;
}

static void enterJoining() {
  mode = JOINING; since = lastTry = millis();
  portalStop();
  WiFi.mode(WIFI_STA);
  say("Joining Wi-Fi", saved.ssid, "", AMBER);
  begin(saved.ssid, saved.pass);
}

static void drawSetup() {
  static const char* TITLES[] = {"New here", "Set me up", "No Wi-Fi", "No server"};
  shown = portalPhone();
  if (shown == NOBODY) screenSetup(canvas, PORTAL_NAME, portalCode(), phoneLeft ? "Scan again" : TITLES[why]);
  else screenPhone(canvas, PORTAL_PAGE, shown == READING);
  phoneLeft = shown != NOBODY;
  panelLight(SETUP_LIGHT);
  panelShow(canvas);
  fromServer = false;
  noteUntil = 0;
}

static void enterSetup(Why w) {
  bool again = trouble == UNPAIRED;
  server.stop();
  mode = SETUP; why = w; since = lastTry = millis();
  phoneLeft = false;
  WiFi.disconnect();
  panelLight(SETUP_LIGHT);
  say("One moment", "Looking for Wi-Fi", "", AMBER);
  portalStart(again);
  drawSetup();
}

static void enterLive() {
  portalStop();
  mode = LIVE; since = lastWifi = lastData = millis(); lastTry = 0;
  serving = saved.server; trouble = FINE; misses = 0; lastSeek = 0; signedIn = false; pressed = NO_PRESS;
  Serial.printf("on %s as %s\n", WiFi.SSID().c_str(), WiFi.localIP().toString().c_str());
}

// ---- setup: the phone's wish, and quietly trying the network we knew ----

static bool waitForWifi(uint32_t ms) {
  uint32_t t = millis();
  while (millis() - t < ms) {
    esp_task_wdt_reset();
    portalRun();
    if (WiFi.status() == WL_CONNECTED && WiFi.localIP()) return true;
    delay(5);
  }
  return false;
}

static void tryWish(const Wish& w) {
  say("Joining", w.ssid, "", AMBER);
  begin(w.ssid, w.pass);
  if (!waitForWifi(25000)) {
    int r = reason;
    bool key = r == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT || r == WIFI_REASON_HANDSHAKE_TIMEOUT || r == WIFI_REASON_AUTH_FAIL || r == WIFI_REASON_MIC_FAILURE;
    String text = key ? "That password didn't work for " + w.ssid + "." : r == WIFI_REASON_NO_AP_FOUND ? w.ssid + " wasn't found. The wall only sees 2.4 GHz networks." : "Couldn't join " + w.ssid + ". Check the password and try again.";
    WiFi.disconnect();
    portalSay("error", text);
    say(key ? "Wrong password" : "Couldn't join", w.ssid, "Try again on your phone", RED, 8000);
    return;
  }
  String address = w.server;
  uint8_t unused[KEY_BYTES];
  if (w.fresh) storeKeyClear();
  bool keyed = storeKey(unused);
  bool typed = address.length() && address != saved.server;
  bool ok = address.length() && serverAnswers(address);
  bool found = false;
  if (!ok && !typed) {
    String other;
    say("Looking", "for Flightdeck", "on " + w.ssid, AMBER);
    ok = found = findServer(other);
    if (found && mayAdopt(keyed, typed)) address = other;
    else if (found) address = saved.server;
  }
  saved.ssid = w.ssid; saved.pass = w.pass; saved.proven = ok && (!found || keyed);
  if (address.length()) saved.server = address;
  storeSave();
  if (!ok) {
    String text = "The wall joined " + w.ssid;
    if (w.server.length()) text += ", but the server didn't answer at " + w.server + ". Check that address under More, or clear it to let the wall look for the server, and check that this network is allowed to reach it.";
    else text += ", but found no Flightdeck server there. Start Flightdeck, or type its address under More.";
    portalSay("error", text);
    say("No server", w.server.length() ? w.server : w.ssid, "Check it on your phone", RED, 8000);
    why = NO_SERVER;
    return;
  }
  if (found && keyed) portalSay("done", "The wall is on " + w.ssid + " and is looking for the Flightdeck server it was paired with. You can close this page.");
  else if (found) portalSay("done", "The wall is on " + w.ssid + " and found Flightdeck at " + address + ". Approve the wall there. If that is not your server, type the right address under More.");
  else portalSay("done", "The wall is on " + w.ssid + " and uses Flightdeck at " + address + ". You can close this page.");
  say("Connected", w.ssid, found && keyed ? String("Looking for Flightdeck") : address, GREEN);
  uint32_t t = millis();                    // leave the phone a moment to read it
  while (millis() - t < 5000) { portalRun(); esp_task_wdt_reset(); delay(5); }
  enterLive();
}

static void runSetup() {
  Wish w;
  if (portalWish(w)) { tryWish(w); lastTry = millis(); return; }
  if (noteUntil ? millis() > noteUntil : portalPhone() != shown) drawSetup();
  // Go back by itself when the Wi-Fi returns, unless a phone is busy here.
  uint32_t pause = why == ASKED ? 5 * MINUTE : MINUTE;
  if (!saved.ssid.length() || shown != NOBODY || millis() - lastTry < pause) return;
  lastTry = millis();
  if (WiFi.status() != WL_CONNECTED) {
    if (!portalFinds(saved.ssid)) return;     // trying to join takes the radio away from a phone for much longer
    begin(saved.ssid, saved.pass);
  }
  if (waitForWifi(12000)) {
    String address;
    uint8_t unused[KEY_BYTES];
    if (saved.proven || serverAnswers(saved.server)) { enterLive(); return; }
    if (mayAdopt(storeKey(unused), false) && findServer(address)) { saved.server = address; storeSave(); enterLive(); return; }
  }
  WiFi.disconnect();
  lastTry = millis();
}

// ---- the link to the server ----

static unsigned wallId() { return ESP.getEfuseMac() >> 24 & 0xFFFFFF; }

static bool sign(char* path, size_t room) {
  if (!signedIn) return true;
  size_t n = strlen(path);
  snprintf(path + n, room - n, "&c=%u", (unsigned)++counter);
  return signTarget(sessionKey, path, room);
}

// How the wall is doing: signal, free memory and the least there ever was. On its own connection, because the feed only goes one way.
static void tellServer() {
  char path[SIGNED_MOST];
  snprintf(path, sizeof path, "/alive?id=%06x&rssi=%d&heap=%u&low=%u&blk=%u&ch=%d&rc=%u&dr=%d&up=%u", wallId(), (int)WiFi.RSSI(), (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMinFreeHeap(), (unsigned)ESP.getMaxAllocHeap(), (int)WiFi.channel(), (unsigned)rejoins, (int)reason, (unsigned)(millis() / 1000));
  if (sign(path, sizeof path)) netGet(serving, path, nullptr, 0, 1000);
}

static void tellButton(Press p) {
  if (!signedIn || !feed.proven) return;
  char path[SIGNED_MOST];
  snprintf(path, sizeof path, "/button?id=%06x&e=%d", wallId(), p == DOUBLE_PRESS ? 2 : 1);
  if (sign(path, sizeof path)) netGet(serving, path, nullptr, 0, 1000);
}

static Trouble openFeed(const String& address) {
  std::string host;
  uint16_t port;
  if (!splitHost(address.c_str(), host, port)) return UNREACHABLE;
  char path[SIGNED_MOST], id[8], mine[20];
  uint8_t key[KEY_BYTES], proof[32], session[KEY_BYTES];
  bool keyed = storeKey(key);
  snprintf(id, sizeof id, "%06x", wallId());
  int n = snprintf(path, sizeof path, "/wall?id=%s&v=%s&rssi=%d&heap=%u&starts=%s&caps=%s", id, FW_VERSION, (int)WiFi.RSSI(), (unsigned)ESP.getFreeHeap(), storeNote("why").c_str(), capsFor(keyed, updateState()));
  if (n < 0 || (size_t)n >= sizeof path) return UNREACHABLE;
  if (keyed) {
    String nonce;
    char ask[32];
    snprintf(ask, sizeof ask, "/challenge?id=%s", id);
    int code = netGet(address, ask, &nonce, 32);
    if (code == 404) return UNPAIRED;
    if (code != 200 || nonce.length() != 32 || !isHex(nonce.c_str(), 32)) return code > 0 ? REFUSED : UNREACHABLE;
    snprintf(mine, sizeof mine, "%08x%08x", (unsigned)esp_random(), (unsigned)esp_random());
    snprintf(path + n, sizeof path - n, "&n=%s&wn=%s", nonce.c_str(), mine);
    if (!signTarget(key, path, sizeof path) || !sessionKeys(key, id, nonce.c_str(), mine, proof, session)) return UNREACHABLE;
  }
  if (!server.connect(host.c_str(), port, 3000)) return UNREACHABLE;
  server.setNoDelay(true);
  server.printf("GET %s HTTP/1.0\r\nHost: %s\r\n\r\n", path, address.c_str());
  server.setTimeout(4);
  String line = server.readStringUntil('\n');
  bool ok = line.startsWith("HTTP/1.") && line.indexOf(" 200") > 0;
  Trouble bad = !line.startsWith("HTTP/1.") ? UNREACHABLE : line.indexOf(" 503") > 0 ? BUSY : line.indexOf(" 401") > 0 ? UNPAIRED : REFUSED;
  for (int i = 0; ok && i < 40; i++) {
    line = server.readStringUntil('\n');
    if (line != "\r") continue;
    feed.restart();
    signedIn = keyed; counter = 0;
    if (keyed) { feed.expect(proof, session); memcpy(sessionKey, session, KEY_BYTES); }
    lastData = opened = millis(); lastTold = 0;
    storeNote("why", "");
    return FINE;
  }
  server.stop();
  return ok ? UNREACHABLE : bad;
}

static void keepServer() {
  if (serving == saved.server && saved.proven) return;
  saved.server = serving; saved.proven = true;
  storeSave();
}

static void seekServer() {
  String found[FOUND_MOST];
  int n = netFind(found, busy);
  for (int i = 0; i < n; i++) {
    if (found[i] == serving) continue;
    esp_task_wdt_reset();
    if (openFeed(found[i]) == FINE) { serving = found[i]; trouble = FINE; misses = 0; return; }
  }
}

static void dropFeed() {
  server.stop();
  signedIn = false;
  if (serving != saved.server) serving = saved.server;
}

static void drawAway(uint32_t now) {
  bool wifi = WiFi.status() == WL_CONNECTED;
  bool waiting = (trouble == BUSY || trouble == REFUSED) && (feed.style & STYLE_PENDING);
  bool known = feed.epoch != 0;
  const char* status = !wifi ? "Wi-Fi down" : trouble == UNPAIRED ? (known ? "Not paired: hold button" : "Not paired") : waiting ? (known ? "Waiting for approval" : "Not approved") : trouble == BUSY ? "Server busy" : trouble == REFUSED ? "Server refused" : known ? "Server unreachable" : "No server";
  String line1 = !wifi ? saved.ssid : trouble == UNPAIRED ? String("Hold the button 3 s") : waiting ? String("Approve this wall") : serving;
  const char* line2 = !wifi ? wifiTrouble(reason) : trouble == UNPAIRED ? "to pair it again" : waiting ? "in Flightdeck" : "Looking for Flightdeck";
  screenAway(canvas, (int64_t)feed.epoch + feed.zone + (now - clockAt) / 1000, known, feed.style, status, line1.c_str(), line2);
  panelShow(canvas);
  fromServer = false;
}

static void runLive() {
  uint32_t now = millis();
  if (WiFi.status() == WL_CONNECTED) lastWifi = now;
  else if (now - lastWifi > 2 * MINUTE) { enterSetup(NO_WIFI); return; }
  else if (now - lastWifi > 15000 && now - lastTry > 20000) { lastTry = now; begin(saved.ssid, saved.pass); }

  static uint8_t buf[2048];
  if (server.connected() || server.available()) {
    int n = server.available() ? server.read(buf, sizeof buf) : 0;
    if (n > 0) lastData = now;
    bool pictured = false;
    for (int at = 0; at < n;) {
      uint32_t before = feed.pictures;
      int used = feed.take(buf + at, n - at);
      if (used < 0) {
        Serial.println("the stream makes no sense, starting over");
        if (signedIn && !feed.proven && serving == saved.server) trouble = UNPAIRED;
        dropFeed();
        return;
      }
      at += used;
      if (feed.pictures == before) continue;
      if (!fromServer) { fromServer = true; panelLight(feed.light); }
      panelShow(canvas);
      pictured = true;
    }
    feed.gotStyle = false;
    if (serverKnowsUs(signedIn, feed.proven, feed.styled, feed.style & STYLE_PENDING, pictured, serving == saved.server)) keepServer();
    if (feed.gotTime) {      // comes every 5 seconds
      feed.gotTime = false; clockAt = now;
      if (fromServer && serving == saved.server && updateWorks()) { uint8_t unused[KEY_BYTES]; if (!storeKey(unused)) { dropFeed(); lastTry = 0; return; } }
    }
    if (feed.gotLight) { feed.gotLight = false; panelLight(feed.light); }
    if (feed.gotKey) {
      feed.gotKey = false;
      uint8_t unused[KEY_BYTES];
      if (feed.forget) { storeKeyClear(); dropFeed(); lastTry = 0; return; }
      if (mayEnrol(storeKey(unused), updateState()) && storeKeySet(feed.key)) { keepServer(); dropFeed(); lastTry = 0; return; }
    }
    if (feed.gotOffer) {
      feed.gotOffer = false;
      if (updateWanted(feed.offer, serving == saved.server)) {
        char path[SIGNED_MOST];
        if (signedIn) snprintf(path, sizeof path, "/firmware.bin?id=%06x", wallId()); else snprintf(path, sizeof path, "/firmware.bin");
        bool ok = sign(path, sizeof path);
        server.stop();
        if (ok) updateInstall(feed.offer, canvas, serving, path);
        dropFeed(); lastTry = 0; fromServer = false;
        return;
      }
    }
    if (pressed != NO_PRESS) { tellButton(pressed); pressed = NO_PRESS; }
    if (now - lastData > 15000) dropFeed();
    else if (signedIn && !feed.proven && now - lastData > 6000) { if (serving == saved.server) trouble = UNPAIRED; dropFeed(); }
    if (!n && (signedIn ? feed.proven : true) && (lastTold ? now - lastTold > 5 * MINUTE : now - opened > 3000)) { lastTold = now ? now : 1; tellServer(); }
    if (!n) delay(2);
    return;
  }

  // No link: keep the last picture for a moment, then show our own clock.
  pressed = NO_PRESS;
  if (signedIn || serving != saved.server) dropFeed();
  if (now - lastData > 12000) {
    static uint32_t drawn = 0;
    if (fromServer || now - drawn > 1000) { drawn = now; drawAway(now); }
    if (!saved.proven && now - since > 2 * MINUTE) { enterSetup(NO_SERVER); return; }
  }
  if (WiFi.status() == WL_CONNECTED && (!lastTry || now - lastTry > 3000)) {
    trouble = serving.length() ? openFeed(serving) : UNREACHABLE;
    misses = trouble == FINE ? 0 : misses + 1;
    uint8_t unused[KEY_BYTES];
    if (trouble != FINE && mayLook(storeKey(unused), saved.proven) && (misses >= 6 || !serving.length()) && (!lastSeek || millis() - lastSeek > 30000)) { seekServer(); lastSeek = millis() ? millis() : 1; }
    lastTry = millis();
  }
  delay(5);
}

// ---- start ----

static void watchButton() {
  Press p = button.step(!digitalRead(BUTTON), millis());
  if (p == LONG_PRESS) { if (mode != SETUP) enterSetup(ASKED); }
  else if (p != NO_PRESS && mode == LIVE) pressed = p;
}

void setup() {
  Serial.setTxTimeoutMs(0);                 // never wait for a computer that isn't there
  Serial.begin(115200);
  pinMode(BUTTON, INPUT_PULLUP);
  storeLoad();
  updateBoot();
  bool asked = storeThirdQuickStart();
  canvas.clear();
  if (!panelStart()) Serial.println("the panel didn't start: not enough memory?");
  panelLight(SETUP_LIGHT);
  say("Starting", "", "Version " FW_VERSION, WHITE);           // before the radio, which draws the most power: a black wall then means no power at all
  // why it started, once for every start since the server last heard from us (one hex digit each)
  String starts = storeNote("why") + String((int)esp_reset_reason() & 15, HEX);
  storeNote("why", starts.substring(starts.length() > 24 ? starts.length() - 24 : 0));
  esp_task_wdt_init(40, true);
  esp_task_wdt_add(nullptr);
  WiFi.persistent(false);
  WiFi.setHostname("flightdeck-wall");
  WiFi.setSleep(false);
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t info) {
    int r = info.wifi_sta_disconnected.reason;
    if (r != WIFI_REASON_ASSOC_LEAVE) reason = r;
    Serial.printf("wifi: not joined, reason %d\n", r);
  }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t) {
    if (joinedOnce) rejoins = rejoins + 1;
    joinedOnce = true;
  }, ARDUINO_EVENT_WIFI_STA_GOT_IP);
  // what a phone does on our own network, for the USB log
  WiFi.onEvent([](arduino_event_id_t e, arduino_event_info_t) {
    const char* what = e == ARDUINO_EVENT_WIFI_AP_START ? "network is up" : e == ARDUINO_EVENT_WIFI_AP_STOP ? "network is down" : e == ARDUINO_EVENT_WIFI_AP_STACONNECTED ? "phone joined" : e == ARDUINO_EVENT_WIFI_AP_STADISCONNECTED ? "phone left" : e == ARDUINO_EVENT_WIFI_AP_STAIPASSIGNED ? "phone got an address" : nullptr;
    if (what) Serial.printf("setup %lu: %s\n", millis(), what);
  });
  esp_log_level_set("wifi", ESP_LOG_INFO);
  Serial.printf("wall %s, %u bytes free\n", FW_VERSION, ESP.getFreeHeap());
  if (!saved.ssid.length()) enterSetup(NEW);
  else if (asked) enterSetup(ASKED);
  else enterJoining();
}

void loop() {
  esp_task_wdt_reset();
  watchButton();
  static bool calm = false;
  if (!calm && millis() > 10000) { calm = true; storeCalm(); }
  updateMind();
  portalRun();
  if (mode == LIVE) { runLive(); return; }
  if (mode == SETUP) { runSetup(); delay(2); return; }
  if (WiFi.status() == WL_CONNECTED && WiFi.localIP()) { enterLive(); return; }
  if (millis() - since > 2 * MINUTE) { enterSetup(NO_WIFI); return; }
  if (millis() - lastTry > 20000) { lastTry = millis(); begin(saved.ssid, saved.pass); }
  delay(20);
}
