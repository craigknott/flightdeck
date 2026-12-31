#include <stddef.h>
#include <string.h>
#include "fonts.h"
#include "qrcodegen.h"

static const Font* const faces[] = {&SMALL, &LIGHT, &SEMI, &CLOCK};

static const Glyph* glyph(uint32_t font, uint32_t index) {
  if (font >= sizeof faces / sizeof *faces || index >= faces[font]->count) return nullptr;
  return &faces[font]->glyphs[index];
}

extern "C" uint32_t fd_hw_font_span(uint32_t font) {
  if (font >= sizeof faces / sizeof *faces) return 0;
  return faces[font]->first | (faces[font]->count << 8);
}

extern "C" uint32_t fd_hw_font_glyph(uint32_t font, uint32_t index) {
  const Glyph* g = glyph(font, index);
  if (!g) return 0;
  return g->step | (g->w << 6) | (g->h << 12) | (uint32_t(g->x + 64) << 18) | (uint32_t(g->y + 64) << 25);
}

extern "C" uint32_t fd_hw_font_row(uint32_t font, uint32_t index, uint32_t row) {
  const Glyph* g = glyph(font, index);
  return g && row < g->h ? faces[font]->rows[g->at + row] : 0;
}

static constexpr size_t qrBytes = qrcodegen_BUFFER_LEN_FOR_VERSION(3);

extern "C" uint32_t fd_hw_qr_encode(const uint8_t* text, size_t size, uint8_t* code, size_t capacity) {
  uint8_t work[qrBytes];
  if (capacity < qrBytes || !memchr(text, 0, size)) return 0;
  if (!qrcodegen_encodeText(reinterpret_cast<const char*>(text), work, code, qrcodegen_Ecc_LOW, 3, 3, qrcodegen_Mask_AUTO, true)) return 0;
  return qrcodegen_getSize(code);
}

extern "C" uint32_t fd_hw_qr_module(const uint8_t* code, size_t size, uint32_t x, uint32_t y) {
  return size >= qrBytes && code[0] == 29 && qrcodegen_getModule(code, x, y);
}
