// The wall: joins the Wi-Fi, shows what the server sends, and can be set up from a phone by scanning a code.
#include <Arduino.h>
#include <WiFi.h>
#include <atomic>
#include <esp_log.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>
#include "button.h"
#include "canvas.h"
#include "feed.h"
#include "net.h"
#include "panel.h"
#include "player.h"
#include "portal.h"
#include "rules.h"
#include "screens.h"
#include "shelf.h"
#include "sign.h"
#include "store.h"
#include "ota.h"
#include "words.h"

constexpr int BUTTON = 17;                  // S1 on the board
constexpr int SETUP_LIGHT = 30;
constexpr uint64_t BUTTON_EVERY = 5000;
constexpr uint32_t MINUTE = 60000;
SET_LOOP_TASK_STACK_SIZE(12 * 1024);

enum Mode { JOINING, LIVE, SETUP };
enum Why { NEW, ASKED, NO_WIFI, NO_SERVER };

static Canvas canvas;
#ifdef FD_SHARED_TRANSFER
uint8_t wallTransfer[2048];
#endif
static Feed feed(canvas);
static Player player(canvas, feed);
static Cable server;
static Mode mode;
static Why why;
static uint32_t since, lastData, lastGood, lastWord, lastRoom, lastTry, lastWifi, lastTold, noteAt, noteFor;
static Phone shown = NOBODY;                 // what the setup screen says about a phone
static bool phoneLeft = false;
static bool fromServer = false;              // the picture on the wall came from the server
static volatile int reason = 0;             // why the last try to join failed
static volatile uint32_t rejoins = 0;
static volatile bool joinedOnce = false;
static Button button;
static Press pressed = NO_PRESS;
static std::atomic<unsigned> sampled(0);
static bool sampling = false;
static String serving;
static Trouble trouble = FINE;
static int misses = 0;
static uint32_t lastSeek = 0, counter = 0, opened = 0;
static bool signedIn = false, askedKey = false, noKeyThere = false, disowned = false, stranger = false, startsTold = false;
static uint8_t sessionKey[KEY_BYTES];
static Dress dress;
static Pace pace;
static Allowance allowance;
static Cable carrier;
static bool shelvesReady = false, carrying = false, askedNext = false, offeredShelves = false, unsureFilms = false;
static uint32_t carried = 0, carrierHeard = 0, lastLoad = 0, slowest = 0, lastWorn = 0;
static char toldFilms[24] = "";
static Veil veil;

static void liftVeil() {
  veil.end(millis());
  panelVeil(VEIL_OPEN);
}

static void say(const char* title, const String& line1, const String& line2, uint16_t color, uint32_t ms = 0) {
  screenNote(canvas, title, line1.c_str(), line2.c_str(), color);
  liftVeil();
  panelShow(canvas);
  fromServer = false;
  noteAt = millis(); noteFor = ms;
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
  for (int i = 0; i < n; i++) {
    esp_task_wdt_reset();
    if (serverAnswers(found[i])) { address = found[i]; return true; }
  }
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
  noteFor = 0;
}

static void stopCarrying() {
  if (carrying) carrier.stop();
  carrying = false;
  feed.unask();
}

static void enterSetup(Why w) {
  bool again = pairAgain(trouble, disowned, stranger);
  stopCarrying();
  server.stop();
  mode = SETUP; why = w; since = lastTry = millis();
  feed.drop(); player.covered();
  phoneLeft = false;
  WiFi.disconnect();
  panelLight(SETUP_LIGHT);
  say("One moment", "Looking for Wi-Fi", "", AMBER);
  portalStart(again);
  drawSetup();
}

static void enterLive() {
  portalStop();
  mode = LIVE; since = lastWifi = lastData = lastGood = millis(); lastTry = 0;
  serving = saved.server; trouble = FINE; misses = 0; lastSeek = 0; signedIn = false; disowned = false; stranger = false; pressed = NO_PRESS;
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

static void leavePage() {
  uint32_t t = millis();
  while (millis() - t < 5000) { portalRun(); esp_task_wdt_reset(); delay(5); }
}

static void trySafe(const Wish& w) {
  String name = bareAddress(w.server.c_str());
  portalSay("done", "The wall is on " + w.ssid + ". It now closes this page and tries " + name + ". If that doesn't work, it shows the code for this page again.");
  say("Trying", name, "", AMBER);
  leavePage();
  portalStop();
  bool ok = waitForWifi(12000) && serverAnswers(w.server);
  if (mayForget(w.fresh, ok ? USE_ADDRESS : NO_SERVER_FOUND)) storeKeyClear();
  saved.ssid = w.ssid; saved.pass = w.pass; saved.server = w.server; saved.proven = ok;
  storeSave();
  if (ok) enterLive(); else enterSetup(NO_SERVER);
}

static void tryWish(const Wish& w) {
  bool joined = WiFi.status() == WL_CONNECTED && WiFi.localIP() && WiFi.SSID() == w.ssid && saved.ssid == w.ssid && saved.pass == w.pass;
  if (!joined) {
    say("Joining", w.ssid, "", AMBER);
    begin(w.ssid, w.pass);
  }
  if (!joined && !waitForWifi(25000)) {
    int r = reason;
    bool key = r == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT || r == WIFI_REASON_HANDSHAKE_TIMEOUT || r == WIFI_REASON_AUTH_FAIL || r == WIFI_REASON_MIC_FAILURE;
    String text = key ? "That password didn't work for " + w.ssid + "." : r == WIFI_REASON_NO_AP_FOUND ? w.ssid + " wasn't found. The wall only sees 2.4 GHz networks." : "Couldn't join " + w.ssid + ". Check the password and try again.";
    WiFi.disconnect();
    portalSay("error", text);
    say(key ? "Wrong password" : "Couldn't join", w.ssid, "Try again on your phone", RED, 8000);
    return;
  }
  if (isSafe(w.server.c_str())) { trySafe(w); return; }
  String address = w.server, found;
  uint8_t unused[KEY_BYTES];
  bool keyed = storeKey(unused) && !w.fresh;
  bool ok = address.length() && serverAnswers(address);
  if (shouldSearch(address.length(), address == saved.server, ok)) {
    say("Looking", "for Flightdeck", "on " + w.ssid, AMBER);
    if (!findServer(found)) found = "";
  }
  Step step = setupStep(ok, found.length(), keyed);
  if (mayForget(w.fresh, step)) storeKeyClear();
  bool prove = step == PROVE_LATER;
  saved.ssid = w.ssid; saved.pass = w.pass; saved.proven = ok || prove;
  if (address.length() || isSafe(saved.server.c_str())) saved.server = address;
  storeSave();
  if (step == ASK_OWNER) {
    portalSay("found", found);
    say("Found server", found, "Confirm on your phone", AMBER, 60000);
    return;
  }
  if (step == NO_SERVER_FOUND) {
    String text = "The wall joined " + w.ssid;
    if (w.server.length()) text += ", but the server didn't answer at " + w.server + ". Check that address under More, or clear it to let the wall look for the server, and check that this network is allowed to reach it.";
    else text += ", but found no Flightdeck server there. Start Flightdeck, or type its address under More.";
    portalSay("error", text);
    say("No server", w.server.length() ? w.server : w.ssid, "Check it on your phone", RED, 8000);
    why = NO_SERVER;
    return;
  }
  if (prove) portalSay("done", "The wall is on " + w.ssid + " and is looking for the Flightdeck server it was paired with. You can close this page.");
  else portalSay("done", "The wall is on " + w.ssid + " and uses Flightdeck at " + address + ". You can close this page.");
  say("Connected", w.ssid, prove ? String("Looking for Flightdeck") : address, GREEN);
  leavePage();
  enterLive();
}

static void runSetup() {
  Wish w;
  if (portalWish(w)) {
    tryWish(w);
    if (mode == SETUP) lastTry = millis();
    return;
  }
  if (noteFor ? millis() - noteAt > noteFor : portalPhone() != shown) drawSetup();
  // Go back by itself when the Wi-Fi returns, unless a phone is busy here.
  bool unchecked = triesUnchecked(saved.proven, isSafe(saved.server.c_str()));
  uint32_t pause = setupPause(why == ASKED, unchecked);
  if (!saved.ssid.length() || shown != NOBODY || millis() - lastTry < pause) return;
  lastTry = millis();
  if (WiFi.status() != WL_CONNECTED) {
    if (!portalFinds(saved.ssid)) return;     // trying to join takes the radio away from a phone for much longer
    begin(saved.ssid, saved.pass);
  }
  if (waitForWifi(12000) && (saved.proven || unchecked || serverAnswers(saved.server))) { enterLive(); return; }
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

static bool inStream() { return isSafe(serving.c_str()); }

static bool tell(char* path, size_t room, int ms) {
  if (!sign(path, room)) return false;
  if (!inStream()) return netGet(serving, path, nullptr, 0, ms) == 200;
  return server.say(String(path) + "\n", ms);
}

// How the wall is doing: signal, free memory and the least there ever was. On its own connection, unless the wall has memory for one only.
static void tellServer(int ms) {
  char path[SIGNED_MOST];
  int n = snprintf(path, sizeof path, "/alive?id=%06x&rssi=%d&heap=%u&low=%u&blk=%u&ch=%d&rc=%u&dr=%d&up=%u", wallId(), (int)WiFi.RSSI(), (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMinFreeHeap(), (unsigned)ESP.getMaxAllocHeap(), (int)WiFi.channel(), (unsigned)rejoins, (int)reason, (unsigned)(millis() / 1000));
  char films[sizeof toldFilms];
  snprintf(films, sizeof films, "%s", shelfList());
  if (offeredShelves) snprintf(path + n, sizeof path - n, "&slow=%u&film=%s", (unsigned)slowest, films);
  if (!tell(path, sizeof path, ms)) return;
  memcpy(toldFilms, films, sizeof films);
  unsureFilms = false;
  slowest = 0;
}

static void tellButton(Press p, int ms) {
  if (!signedIn || !feed.proven) return;
  char path[SIGNED_MOST];
  snprintf(path, sizeof path, "/button?id=%06x&e=%d", wallId(), p == DOUBLE_PRESS ? 2 : 1);
  tell(path, sizeof path, ms);
}

static Trouble openFeed(const String& address) {
  char path[SIGNED_MOST], id[8], mine[20];
  uint8_t key[KEY_BYTES], proof[32], session[KEY_BYTES];
  bool keyed = storeKey(key), safe = isSafe(address.c_str());
  uint32_t began = millis();
  server.stop();
  noKeyThere = false;
  snprintf(id, sizeof id, "%06x", wallId());
  int n = snprintf(path, sizeof path, "/wall?id=%s&v=%s&rssi=%d&heap=%u&starts=%s&caps=%s", id, FW_VERSION, (int)WiFi.RSSI(), (unsigned)ESP.getFreeHeap(), storeNote("why").c_str(), capsFor(keyed, updateState(), shelvesReady));
  if (n < 0 || (size_t)n >= sizeof path) return UNREACHABLE;
  bool offers = mayStore(keyed, updateState(), shelvesReady);
  snprintf(toldFilms, sizeof toldFilms, "%s", shelfList());
  if (offers) n += snprintf(path + n, sizeof path - n, "&film=%s", toldFilms);
  if ((size_t)n >= sizeof path) return UNREACHABLE;
  if (keyed) {
    String nonce;
    char ask[32];
    snprintf(ask, sizeof ask, "/challenge?id=%s", id);
    int code = netGet(address, ask, &nonce, 32, safe ? 4000 : 1500);
    if (code == 404) { noKeyThere = true; return UNPAIRED; }
    if (code != 200 || nonce.length() != 32 || !isHex(nonce.c_str(), 32)) return code > 0 ? REFUSED : UNREACHABLE;
    if (!mayDialOn(millis() - began, safe)) return UNREACHABLE;
    esp_task_wdt_reset();
    snprintf(mine, sizeof mine, "%08x%08x", (unsigned)esp_random(), (unsigned)esp_random());
    bool named = namesAddress(keyed, address == saved.server);
    int more = snprintf(path + n, sizeof path - n, "&n=%s&wn=%s%s%s", nonce.c_str(), mine, named ? "&at=" : "", named ? address.c_str() : "");
    if (more < 0 || (size_t)(n + more) >= sizeof path) return UNREACHABLE;
    if (!signTarget(key, path, sizeof path) || !sessionKeys(key, id, nonce.c_str(), mine, proof, session)) return UNREACHABLE;
  }
  Trouble result = troubleFor(netOpen(server, address, path, 4000, nullptr, safe), safe);
  if (result != FINE) { server.stop(); return result; }
  feed.restart();
  player.connected();
  signedIn = keyed; counter = 0;
  offeredShelves = offers; unsureFilms = false;
  askedKey = keyed || updateState() == SETTLED;
  if (keyed) { feed.expect(proof, session); memcpy(sessionKey, session, KEY_BYTES); }
  lastData = lastWord = lastRoom = opened = millis(); lastTold = 0;
  startsTold = false;
  return FINE;
}

static void keepServer() {
  if (serving == saved.server && saved.proven) return;
  saved.server = serving; saved.proven = true;
  storeSave();
}

static bool seekServer() {
  String found[FOUND_MOST];
  int n = netFind(found, busy);
  bool strange = false;
  for (int i = 0; i < n; i++) {
    if (found[i] == serving) continue;
    esp_task_wdt_reset();
    Trouble result = openFeed(found[i]);
    if (result == FINE) { serving = found[i]; trouble = FINE; misses = 0; stranger = false; return true; }
    if (holdsNoKey(result, noKeyThere)) strange = true;
  }
  stranger = strange;
  return false;
}

static void dropFeed() {
  server.stop();
  stopCarrying();
  feed.cut();
  misses = missesUnproven(misses, signedIn, feed.proven);
  signedIn = false;
  if (serving != saved.server) serving = saved.server;
}

static void drawAway(uint32_t now) {
  bool wifi = WiFi.status() == WL_CONNECTED;
  bool waiting = (trouble == TOO_BUSY || trouble == REFUSED) && (feed.style & STYLE_PENDING);
  bool known = player.knows;
  bool unpaired = trouble == UNPAIRED, hint = pairHint(trouble, stranger);
  const char* status = !wifi ? "Wi-Fi down" : unpaired ? (known ? "Not paired: hold button" : "Not paired") : hint ? (known ? "New server: hold button" : "New server found") : waiting ? (known ? "Waiting for approval" : "Not approved") : trouble == TOO_BUSY ? "Server busy" : trouble == REFUSED ? "Server refused" : known ? "Server unreachable" : "No server";
  String line1 = !wifi ? saved.ssid : hint ? String("Hold the button 3 s") : waiting ? String("Approve this wall") : String(bareAddress(serving.c_str()));
  const char* line2 = !wifi ? wifiTrouble(reason) : hint ? "to pair it again" : waiting ? "in Flightdeck" : "Looking for Flightdeck";
  screenAway(canvas, player.local(now), known, feed.style, status, line1.c_str(), line2);
  panelShow(canvas);
  fromServer = false;
}

static const Film* wearable(uint32_t id) {
  const Film* film = shelfFind(id);
  if (!film || lastWorn == id) return film;
  if (storeNote("worn", String(id, HEX))) { lastWorn = id; return film; }
  stopCarrying();
  shelfStop();
  shelvesReady = false;
  return nullptr;
}

static Dress* dressed() {
  const Film* film = wearable(feed.worn.id);
  if (film != dress.film) { dress.film = film; dress.frame = 0; pace = Pace(); canvas.changed = ~0ull; }
  dress.bare = feed.worn.bare;
  dress.drawn = feed.worn.drawn;
  if (!film && feed.worn.id) unsureFilms = true;
  return film ? &dress : nullptr;
}

static void showDressed() {
  Dress* over = dressed();
  if (!canvas.changed) return;
  if (over) canvas.changed = ~0ull;
  uint32_t began = millis();
  panelShow(canvas, over);
  if (over) slowest = max(slowest, (uint32_t)(millis() - began));
}

static void showServed() {
  if (!fromServer) { fromServer = true; panelLight(feed.light); }
  showDressed();
}

static void endVeil() {
  bool whole = veil.stage != Veil::CLEAR && fromServer && !feed.torn;
  liftVeil();
  if (whole) showServed();
}

static void takePicture() {
  uint8_t fade = feed.fading;
  feed.fading = 0;
  if (veil.stage != Veil::CLEAR) return;
  if (!fade || !fromServer || !veil.start(millis(), fade)) showServed();
}

static void runVeil() {
  if (veil.stage == Veil::CLEAR) return;
  bool whole = fromServer && !feed.torn;
  if (veil.step(millis(), whole)) {
    panelVeil(0);
    showServed();
    veil.shown(millis());
  }
  panelVeil(veil.level(millis()));
  if (veil.stage == Veil::CLEAR && whole) showServed();
}

static void playFilm(uint32_t now) {
  if (!fromServer || feed.torn || veil.stage != Veil::CLEAR) return;
  Dress* over = dressed();
  if (!over || !pace.due(now, over->film->rate)) return;
  over->frame = (over->frame + 1) % over->film->frames;
  canvas.changed = ~0ull;
  showDressed();
}

static void showPage(uint32_t now, bool linked, bool quiet) {
  static uint32_t drawn = 0;
  Player::View view = player.look(now, linked, quiet);
  if (view != Player::SAME) liftVeil();
  if (view == Player::SERVED) showServed();
  if (view == Player::AWAY && (fromServer || now - drawn > 1000)) { drawn = now; drawAway(now); }
  playFilm(now);
}

static void failedLoad(uint32_t now) {
  stopCarrying();
  lastLoad = now ? now : 1;
}

static bool beginFilm() { return allowance.take() && shelfBegin(feed.filmHash, feed.filmSize, lastWorn); }

static int askFilm(int ms) {
  char path[SIGNED_MOST];
  int n = snprintf(path, sizeof path, "/film?id=%06x&f=%08x", wallId(), (unsigned)filmId(feed.filmHash));
  if (inStream()) {
    snprintf(path + n, sizeof path - n, "&from=%u", (unsigned)carried);
    feed.ask(filmId(feed.filmHash), carried);
    return tell(path, sizeof path, ms) ? 200 : -1;
  }
  long length = -1;
  int code = sign(path, sizeof path) ? netOpen(carrier, serving, path, ms, &length) : -1;
  return code == 200 && (length != (long)feed.filmSize || !beginFilm()) ? -1 : code;
}

static int nextPart(uint8_t* buf, size_t room) {
  if (inStream()) {
    if (!feed.gotPiece) return 0;
    feed.gotPiece = false;
    if (feed.pieceSize > room || (!carried && !beginFilm())) return -1;
    memcpy(buf, feed.piece + PIECE_HEAD, feed.pieceSize);
    return feed.pieceSize;
  }
  int waiting = carrier.available();
  if (waiting <= 0) return carrier.connected() ? 0 : -1;
  return max(0, carrier.read(buf, min({(size_t)waiting, room, (size_t)(feed.filmSize - carried), (size_t)1024})));
}

static void askNext(uint32_t now, int ms) {
  askedNext = ms > 0;
  if (!askedNext) return;
  carrierHeard = now;
  if (askFilm(ms) != 200) failedLoad(now);
}

static void carryFilm(uint32_t now, uint8_t* buf, size_t room, int ms) {
  if (feed.gotFilm) {
    feed.gotFilm = false;
    stopCarrying();
    lastLoad = 0;
  }
  if (!feed.filmSize || !feed.proven || !offeredShelves || !mayStore(signedIn, updateState(), shelvesReady)) return;
  if (!carrying) {
    if (shelfFind(filmId(feed.filmHash))) { feed.filmSize = 0; return; }
    bool resting = lastLoad && now - lastLoad < MINUTE;
    if (resting || !ms || feed.next.id != feed.worn.id || feed.filmSize > FILM_MOST || !allowance.left) return;
    carrying = true;
    carried = 0;
    askedNext = true;
    carrierHeard = now;
    int code = askFilm(ms);
    unsureFilms = true;
    if (code != 200) failedLoad(now);
    if (code == 404) feed.filmSize = 0;
    return;
  }
  if (!askedNext) { askNext(now, ms); return; }
  int n = nextPart(buf, room);
  if (n < 0 || (!n && now - carrierHeard > 10000)) { failedLoad(now); return; }
  if (!n) return;
  carrierHeard = now;
  carried += n;
  if (!shelfAdd(buf, n)) { failedLoad(now); return; }
  if (carried < feed.filmSize) {
    if (inStream()) askNext(now, ms);
    return;
  }
  stopCarrying();
  if (shelfEnd() == DAMAGED) lastLoad = now ? now : 1;
  else feed.filmSize = 0;
}

static void runLive() {
  uint32_t now = millis();
  if (WiFi.status() == WL_CONNECTED) lastWifi = now;
  else if (now - lastWifi > 2 * MINUTE) { enterSetup(NO_WIFI); return; }
  else if (now - lastWifi > 15000 && now - lastTry > 20000) { lastTry = now; begin(saved.ssid, saved.pass); }

#ifdef FD_SHARED_TRANSFER
  auto& buf = wallTransfer;
#else
  static uint8_t buf[2048];
#endif
  if (server.connected() || server.available()) {
    if (player.overdue(now)) { dropFeed(); lastTry = 0; return; }
    runVeil();
    if (fromServer || !server.available()) showPage(now, true, false);
    int n = server.available() ? server.read(buf, sizeof buf) : 0;
    if (n > 0) lastData = now;
    bool pictured = false, timed = false;
    uint32_t words = feed.words, cards = feed.cards;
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
      if (feed.gotTime) { feed.gotTime = false; timed = true; player.hear(feed.epoch, now); }  // comes every 5 seconds
      if (feed.pictures != before) { takePicture(); pictured = true; }
      showPage(now, true, false);
    }
    if (feed.cards != cards) pictured = true;
    feed.gotStyle = false;
    bool gotWord = feed.words != words;
    if (gotWord) lastWord = now;
    if (heardWell(signedIn, feed.proven, gotWord)) lastGood = now;
    if (serverKnowsUs(signedIn, feed.proven, feed.styled, feed.style & STYLE_PENDING, pictured, serving == saved.server)) {
      keepServer();
      if (!startsTold) { startsTold = true; storeNote("why", ""); }
    }
    if (signedIn && feed.proven) { misses = 0; stranger = false; }
    if (timed && fromServer && serving == saved.server) updateWorks();
    if (shouldAskAgain(signedIn, askedKey, updateState()) || shouldOfferShelves(signedIn, feed.proven, offeredShelves, updateState(), shelvesReady)) { dropFeed(); lastTry = 0; return; }
    if (feed.gotLight) { feed.gotLight = false; panelLight(feed.light); }
    Command command = nextCommand(feed.gotKey, feed.forget, feed.gotOffer);
    if (command == FORGET_KEY) { feed.gotKey = false; storeKeyClear(); dropFeed(); lastTry = 0; return; }
    if (command == TAKE_UPDATE) {
      feed.gotOffer = false;
      if (updateWanted(feed.offer, serving == saved.server)) {
        char path[SIGNED_MOST];
        if (signedIn) snprintf(path, sizeof path, "/firmware.bin?id=%06x", wallId()); else snprintf(path, sizeof path, "/firmware.bin");
        bool ok = sign(path, sizeof path);
        liftVeil();
        server.stop();
        stopCarrying();
        if (ok) updateInstall(feed.offer, canvas, serving, path);
        dropFeed(); feed.drop(); player.covered(); lastTry = 0; fromServer = false;
        return;
      }
    }
    if (feed.gotKey) {
      feed.gotKey = false;
      uint8_t unused[KEY_BYTES];
      if (mayEnrol(storeKey(unused), updateState(), serving == saved.server) && storeKeySet(feed.key)) { keepServer(); dropFeed(); lastTry = 0; return; }
    }
    uint32_t left = player.cardLeft(now);
    if (left > 1) lastRoom = now;
    int ms = veil.stage == Veil::CLEAR ? callTime(left, now - lastRoom) : 0;
    if (pressed != NO_PRESS && ms) { tellButton(pressed, ms); pressed = NO_PRESS; return; }
    Link link = linkStep(signedIn, feed.proven, now - lastData, now - opened, now - lastWord);
    if (link != LINK_STAYS) { if (link == LINK_UNPROVEN && serving == saved.server) trouble = UNPAIRED; dropFeed(); return; }
    bool news = offeredShelves && (unsureFilms || strcmp(toldFilms, shelfList()));
    bool due = lastTold ? now - lastTold > (news ? 5000 : 5 * MINUTE) : now - opened > 3000;
    if (ms && mayReport(link, signedIn, feed.proven, !n, due, inStream())) { lastTold = now ? now : 1; tellServer(ms); return; }
    if (!n) carryFilm(now, buf, sizeof buf, ms);
    if (!n) delay(2);
    return;
  }

  // No link: keep the last picture for a moment, then show our own clock.
  pressed = NO_PRESS;
  if (signedIn || serving != saved.server) dropFeed();
  endVeil();
  feed.cut();
  bool quiet = now - lastGood > 12000;
  if (quiet && !mayKeepPage(trouble, stranger)) feed.drop();
  showPage(now, false, quiet);
  if (quiet && !saved.proven && now - since > 2 * MINUTE) { enterSetup(NO_SERVER); return; }
  uint32_t left = player.cardLeft(now);
  if (WiFi.status() == WL_CONNECTED && (!lastTry || now - lastTry > dialGap(misses, inStream())) && mayDial(left, inStream())) {
    uint8_t unused[KEY_BYTES];
    bool keyed = storeKey(unused);
    bool found = false;
    if (shouldSeek(keyed, inStream(), misses, serving.length(), !lastSeek || millis() - lastSeek > 30000, left)) { found = seekServer(); lastSeek = millis() ? millis() : 1; }
    if (!found) {
      trouble = serving.length() ? openFeed(serving) : UNREACHABLE;
      disowned = holdsNoKey(trouble, noKeyThere);
      if (trialHears(trouble, noKeyThere, serving == saved.server)) updateWorks();
      misses = missesAfter(misses, trouble, keyed);
    }
    lastTry = millis();
  }
  delay(5);
}

// ---- start ----

static void sampleButton(void*) {
  Press p = button.step(!digitalRead(BUTTON), millis());
  if (p != NO_PRESS) sampled.fetch_or(1u << p);
}

static void watchButton() {
  unsigned bits = sampling ? sampled.exchange(0) : (1u << button.step(!digitalRead(BUTTON), millis()));
  if (bits & (1u << LONG_PRESS)) { if (mode != SETUP) enterSetup(ASKED); }
  else if (mode == LIVE) {
    if (bits & (1u << DOUBLE_PRESS)) pressed = DOUBLE_PRESS;
    else if (bits & (1u << SHORT_PRESS)) pressed = SHORT_PRESS;
  }
}

void setup() {
  Serial.setTxTimeoutMs(0);                 // never wait for a computer that isn't there
  Serial.begin(115200);
  pinMode(BUTTON, INPUT_PULLUP);
  esp_timer_create_args_t every = {};
  every.callback = sampleButton;
  every.name = "button";
  esp_timer_handle_t timer = nullptr;
  sampling = esp_timer_create(&every, &timer) == ESP_OK && esp_timer_start_periodic(timer, BUTTON_EVERY) == ESP_OK;
  storeLoad();
  updateBoot();
  shelvesReady = shelfStart();
  lastWorn = strtoul(storeNote("worn").c_str(), nullptr, 16);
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
  WiFi.setScanMethod(WIFI_ALL_CHANNEL_SCAN);
  WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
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
  player.keep(millis());
  allowance.pass(millis());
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
