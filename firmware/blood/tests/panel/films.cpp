#include <flight_app.h>
#include <cstring>
#include "bench.h"
#include "cellar.h"
#include "panel.h"
#include "shelf.h"
#include "sign.h"

static wall_Shelves shelves;
static wall_Panel panel;
static wall_Canvas canvas;
static uint16_t output[H][W];
extern bool fd_test_cut;

template <class T>
static T checked(T result) {
  if (blood_last_trap_code()) bench::broken(blood_last_trap_msg());
  if (fd_test_cut) {
    fd_test_cut = false;
    throw cellar::PowerCut();
  }
  return result;
}

uint32_t filmId(const uint8_t* hash) { return checked(fd_test_film_id(hash, 32)); }
bool shelfStart() { return checked(fd_test_shelf_start(&shelves)); }
const char* shelfList() { return reinterpret_cast<const char*>(shelves.list); }

const Film* shelfFind(uint32_t id) {
  static Film films[2];
  uint32_t slot = checked(fd_test_shelf_find(&shelves, id));
  if (!slot) return nullptr;
  if (slot > 2) bench::broken("bad shelf number");
  Film& film = films[slot - 1];
  film.body = cellar::bytes() + (slot - 1) * SHELF_BYTES + SECTOR;
  film.frames = shelves.frames[slot - 1];
  film.rate = shelves.rates[slot - 1];
  return &film;
}

bool shelfBegin(const uint8_t* hash, size_t size, uint32_t keep) {
  return checked(fd_test_shelf_begin(&shelves, hash, 32, size, keep));
}

bool shelfAdd(const uint8_t* data, size_t size) {
  return checked(fd_test_shelf_add(&shelves, data, size));
}

Shelving shelfEnd() { return static_cast<Shelving>(checked(fd_test_shelf_end(&shelves))); }

bool Film::read(const uint8_t* data, size_t size) {
  if (size > FILM_MOST) return false;
  uint8_t* label = cellar::bytes();
  std::memcpy(label, "FDF1", 4);
  for (int i = 0; i < 4; i++) label[4 + i] = size >> (8 * i);
  if (size) std::memcpy(label + SECTOR, data, size);
  if (!sha256(label + SECTOR, size, label + 8) || !shelfStart() || !shelves.sizes[0]) return false;
  body = label + SECTOR;
  frames = shelves.frames[0];
  rate = shelves.rates[0];
  return true;
}

extern "C" uint32_t fd_hw_now() { return 0; }
extern "C" void fd_hw_delay(uint32_t) { bench::broken("unexpected film delay"); }
bool panelStart() { return true; }
void panelLight(int) {}
void panelVeil(int) {}
void panelShow(Canvas& c, Dress*) { std::memcpy(output, c.px, sizeof output); }

void Dress::open(const Canvas& page) {
  std::memcpy(canvas.px, page.px, sizeof canvas.px);
  canvas.changed = ~0ull;
  if (!checked(fd_test_draw(&panel, &canvas, &shelves, frame, bare, drawn))) bench::broken("could not draw a film");
}

const uint16_t* Dress::row(int y) { return output[y]; }
