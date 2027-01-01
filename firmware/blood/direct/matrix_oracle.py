import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
STOCK_DIR = ROOT / "firmware/wall/.pio/libdeps/wall/ESP32 HUB75 LED MATRIX PANEL DMA Display/src"
PANEL_CPP = ROOT / "firmware/wall/src/panel.cpp"
DIRECT_DIR = Path(__file__).resolve().parent
MATRIX_BLOOD = DIRECT_DIR / "matrix.blood"
MATRIX_LAYOUT = DIRECT_DIR / "matrix.layout"
MATRIX_CHECK = DIRECT_DIR / "checks/matrix_check.blood"

WIDTH = 128
HEIGHT = 64
ROWS = 32
DEPTH = 8
LATCH_BLANK = 4
MIN_REFRESH = 90
BUS_FREQ = 16000000
INIT_BRIGHTNESS = 128

FNV64_OFFSET = 0xcbf29ce484222325
FNV64_PRIME = 0x100000001b3
FNV64_MASK = 0xffffffffffffffff


def parse_stock_cie_8bit():
    text = (STOCK_DIR / "cie_luts.h").read_text()
    match = re.search(r"lumConvTab_8bit\[256\]\s*=\s*\{(.*?)\};", text, re.S)
    assert match is not None
    values = [int(x) for x in re.findall(r"\d+", match.group(1))]
    assert len(values) == 256
    return values


def parse_stock_panel_config():
    text = PANEL_CPP.read_text()
    pins_match = re.search(r"PINS\s*=\s*\{([^}]+)\}", text)
    assert pins_match is not None
    pins = [int(x.strip()) for x in pins_match.group(1).split(",")]
    assert len(pins) == 14
    brightest = int(re.search(r"BRIGHTEST\s*=\s*(\d+)", text).group(1))
    min_refresh = int(re.search(r"min_refresh_rate\s*=\s*(\d+)", text).group(1))
    latch_blank = int(re.search(r"latch_blanking\s*=\s*(\d+)", text).group(1))
    clkphase = re.search(r"clkphase\s*=\s*(true|false)", text).group(1) == "true"
    double_buff = re.search(r"double_buff\s*=\s*(true|false)", text).group(1) == "true"
    speed = re.search(r"i2sspeed\s*=\s*HUB75_I2S_CFG::(\w+)", text).group(1)
    return {
        "pins": pins,
        "brightest": brightest,
        "min_refresh": min_refresh,
        "latch_blank": latch_blank,
        "clkphase": clkphase,
        "double_buff": double_buff,
        "speed": speed,
    }


def parse_stock_dma_max():
    text = (STOCK_DIR / "platforms/esp32s3/gdma_lcd_parallel16.hpp").read_text()
    match = re.search(r"#define\s+DMA_MAX\s+\((\d+)-(\d+)\)", text)
    assert match is not None
    return int(match.group(1)) - int(match.group(2))


def fnv1a_64(data):
    h = FNV64_OFFSET
    for b in data:
        h = ((h ^ b) * FNV64_PRIME) & FNV64_MASK
    return h


def buffer_digests(rows_data):
    raw = bytearray()
    for row in rows_data:
        raw.extend(struct.pack(f"<{len(row)}H", *row))
    return zlib.crc32(raw) & 0xffffffff, fnv1a_64(raw)


def pattern_a_row(y):
    out = bytearray(WIDTH * 3)
    for x in range(WIDTH):
        idx = (x * 2 + (y & 1)) & 0xff
        out[x * 3] = idx
        out[x * 3 + 1] = (idx * 3 + y * 5 + 17) & 0xff
        out[x * 3 + 2] = ((255 - idx) + y * 11) & 0xff
    return out


def pattern_b_row(y):
    out = bytearray(WIDTH * 3)
    edge = y in (0, 31, 32, 63)
    for x in range(WIDTH):
        if edge:
            if x == 0:
                r, g, b = 255, 0, 0
            elif x == 1:
                r, g, b = 0, 255, 0
            elif x == 2:
                r, g, b = 0, 0, 255
            elif x == 125:
                r, g, b = 255, 255, 0
            elif x == 126:
                r, g, b = 0, 255, 255
            elif x == 127:
                r, g, b = 255, 0, 255
            elif ((x ^ y) & 1) != 0:
                r, g, b = 255, 255, 255
            else:
                r, g, b = 0, 0, 0
        else:
            band = x >> 5
            if band == 0:
                r, g, b = (x * 7 + y * 3) & 0xff, 0, 0
            elif band == 1:
                r, g, b = 0, (x * 5 + y * 7) & 0xff, 0
            elif band == 2:
                r, g, b = 0, 0, (x * 11 + y * 13) & 0xff
            else:
                r = (x + y * 4) & 0xff
                g = (255 - x - y * 2) & 0xff
                b = ((x ^ y) * 9) & 0xff
        out[x * 3] = r
        out[x * 3 + 1] = g
        out[x * 3 + 2] = b
    return out


def pattern_c_row(y):
    out = bytearray(WIDTH * 3)
    for x in range(WIDTH):
        sel = (x + y) & 3
        if sel == 0:
            r, g, b = 0, 0, 0
        elif sel == 1:
            r, g, b = 255, 255, 255
        elif sel == 2:
            r, g, b = (y * 4) & 0xff, (x * 2) & 0xff, 0
        else:
            r, g, b = 0, ((63 - y) * 4) & 0xff, ((127 - x) * 2) & 0xff
        out[x * 3] = r
        out[x * 3 + 1] = g
        out[x * 3 + 2] = b
    return out


class StockPanel:
    def __init__(self):
        self.cie = parse_stock_cie_8bit()
        self.dma_max = parse_stock_dma_max()
        self.rows = [[[0] * (WIDTH * DEPTH) for _ in range(ROWS)] for _ in range(2)]
        self.back = 0
        self.brightness = INIT_BRIGHTNESS
        self.trans = self._calc_transition_bit()
        self.desc_a = []
        self.desc_b = []
        self._build_descs()
        self.clear_frame_buffer(0)
        self.set_brightness_oe(self.brightness, 0)
        self.clear_frame_buffer(1)
        self.set_brightness_oe(self.brightness, 1)
        self.flip_dma_buffer()

    def _calc_transition_bit(self):
        bit = 0
        ps_per_clk = 1000000000000 // BUS_FREQ
        ns_per_latch = (WIDTH * ps_per_clk) // 1000
        while True:
            ns_per_row = DEPTH * ns_per_latch
            for i in range(bit + 1, DEPTH):
                ns_per_row += (1 << (i - bit - 1)) * ns_per_latch
            ns_per_frame = ns_per_row * ROWS
            rate = 1000000000 // ns_per_frame
            if rate >= MIN_REFRESH or bit >= DEPTH - 1:
                return bit
            bit += 1

    def _build_descs(self):
        row_all_bytes = WIDTH * DEPTH * 2
        row_one_bytes = WIDTH * 2
        descs_all = (row_all_bytes + self.dma_max - 1) // self.dma_max
        last_all = row_all_bytes % self.dma_max
        descs_one = (row_one_bytes + self.dma_max - 1) // self.dma_max
        last_one = row_one_bytes % self.dma_max
        per_row = descs_all + sum((1 << (i - self.trans - 1)) * descs_one for i in range(self.trans + 1, DEPTH))
        total = per_row * ROWS
        for fb in range(2):
            target = self.desc_b if fb == 1 else self.desc_a
            idx = 0
            for row in range(ROWS):
                for d in range(descs_all):
                    sz = last_all if d == descs_all - 1 else self.dma_max
                    is_last = idx == total - 1
                    dw0 = (sz & 0xfff) | ((sz & 0xfff) << 12) | ((1 << 30) if is_last else 0) | (1 << 31)
                    nxt = (fb, 0) if is_last else (fb, idx + 1)
                    target.append([dw0, row, d * self.dma_max, nxt])
                    idx += 1
                for plane in range(self.trans + 1, DEPTH):
                    for _ in range(1 << (plane - self.trans - 1)):
                        for d in range(descs_one):
                            sz = last_one if d == descs_one - 1 else self.dma_max
                            is_last = idx == total - 1
                            dw0 = (sz & 0xfff) | ((sz & 0xfff) << 12) | ((1 << 30) if is_last else 0) | (1 << 31)
                            nxt = (fb, 0) if is_last else (fb, idx + 1)
                            target.append([dw0, row, plane * row_one_bytes + d * self.dma_max, nxt])
                            idx += 1
            assert idx == total

    def clear_frame_buffer(self, buff):
        for row_idx in range(ROWS):
            row = self.rows[buff][row_idx]
            cur_abcde = row_idx << 8
            for px in range(WIDTH, WIDTH * DEPTH):
                row[px] = cur_abcde
            prev_abcde = ((ROWS - 1) if row_idx == 0 else (row_idx - 1)) << 8
            for px in range(WIDTH):
                row[px] = prev_abcde
            for plane in range(DEPTH):
                base = plane * WIDTH
                row[base + WIDTH - 1] |= 1 << 6
                for b in range(LATCH_BLANK):
                    row[base + b] |= 1 << 7
                    row[base + WIDTH - 1] |= 1 << 7
                    row[base + WIDTH - 1 - b] |= 1 << 7

    def oe_window(self, brt, plane):
        bitplane = (2 * DEPTH - plane) % DEPTH
        bitshift = (DEPTH - self.trans - 1) >> 1
        rightshift = max(bitplane - bitshift - 2, 0)
        max_px = (WIDTH - LATCH_BLANK) >> rightshift
        on_px = (max_px * brt) >> 8
        if brt > 0 and on_px == 0:
            on_px = 1
        if on_px > max_px - 1:
            on_px = max_px - 1
        x_max = (WIDTH + on_px + 1) >> 1
        x_min = (WIDTH - on_px) >> 1
        return x_min, x_max

    def set_brightness_oe(self, brt, buff):
        brt &= 0xff
        for plane in range(DEPTH):
            x_min, x_max = self.oe_window(brt, plane)
            base = plane * WIDTH
            for row_idx in range(ROWS):
                row = self.rows[buff][row_idx]
                for x in range(WIDTH):
                    if x_min <= x < x_max:
                        row[base + x] &= 0xff7f
                    else:
                        row[base + x] |= 0x0080

    def set_brightness(self, brt):
        self.brightness = brt & 0xff
        self.set_brightness_oe(self.brightness, 0)
        self.set_brightness_oe(self.brightness, 1)

    def flip_dma_buffer(self):
        if self.back == 1:
            self.desc_b[-1][3] = (1, 0)
            self.desc_a[-1][3] = (1, 0)
        else:
            self.desc_a[-1][3] = (0, 0)
            self.desc_b[-1][3] = (0, 0)
        self.back ^= 1

    def draw_row(self, y, rgb):
        if y >= HEIGHT or len(rgb) != WIDTH * 3:
            return
        bottom = y >= ROWS
        row_idx = y - ROWS if bottom else y
        shift = 3 if bottom else 0
        clear = 0xffc7 if bottom else 0xfff8
        row = self.rows[self.back][row_idx]
        for x in range(WIDTH):
            r = self.cie[rgb[x * 3]]
            g = self.cie[rgb[x * 3 + 1]]
            b = self.cie[rgb[x * 3 + 2]]
            for plane in range(DEPTH):
                bits = (((r >> plane) & 1) | (((g >> plane) & 1) << 1) | (((b >> plane) & 1) << 2)) << shift
                pos = plane * WIDTH + x
                row[pos] = (row[pos] & clear) | bits

    def digests(self, buff):
        return buffer_digests(self.rows[buff])


def run_scenario():
    panel = StockPanel()
    results = {
        "trans": panel.trans,
        "descs": len(panel.desc_a),
        "init_back": panel.back,
        "init_blank": panel.digests(0),
        "init_blank_b1": panel.digests(1),
    }
    assert results["init_blank"] == results["init_blank_b1"]

    for y in range(HEIGHT):
        panel.draw_row(y, pattern_a_row(y))
    results["pat_a_b0"] = panel.digests(0)
    results["pat_a_b1"] = panel.digests(1)

    panel.flip_dma_buffer()
    for y in range(ROWS):
        panel.draw_row(y, pattern_b_row(y))
    results["pat_b_top_b0"] = panel.digests(0)
    results["pat_b_top_b1"] = panel.digests(1)

    for y in range(ROWS, HEIGHT):
        panel.draw_row(y, pattern_b_row(y))
    results["pat_b_full_b0"] = panel.digests(0)
    results["pat_b_full_b1"] = panel.digests(1)

    panel.flip_dma_buffer()
    for y in range(HEIGHT):
        panel.draw_row(y, pattern_c_row(y))
    results["pat_c_b0"] = panel.digests(0)
    results["pat_c_b1"] = panel.digests(1)

    sweep = {}
    for brt in (0, 1, 2, 16, 64, 192, 255, 384):
        panel.set_brightness(brt)
        sweep[brt] = (panel.digests(0), panel.digests(1))
    results["sweep"] = sweep
    results["oe_windows"] = {
        brt: [panel.oe_window(brt & 0xff, plane) for plane in range(DEPTH)]
        for brt in (0, 1, 2, 16, 64, 128, 192, 255)
    }
    return results


def verify_against_stock_cpp(py_results):
    cxx = shutil.which("clang++") or shutil.which("g++")
    if cxx is None:
        return False
    with tempfile.TemporaryDirectory() as tmp:
        inc = Path(tmp) / "inc"
        (inc / "platforms/esp32s3").mkdir(parents=True)
        (inc / "sdkconfig.h").write_text("#pragma once\n")
        (inc / "esp_err.h").write_text("#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n")
        (inc / "esp_log.h").write_text(
            "#pragma once\n"
            "#define ESP_LOGI(...)\n"
            "#define ESP_LOGW(...)\n"
            "#define ESP_LOGE(...)\n"
            "#define ESP_LOGD(...)\n"
            "#define ESP_LOGV(...)\n"
        )
        (inc / "esp_attr.h").write_text("#pragma once\n#define IRAM_ATTR\n")
        (inc / "esp_heap_caps.h").write_text(
            "#pragma once\n"
            "#include <stdlib.h>\n"
            "#include <stddef.h>\n"
            "#define MALLOC_CAP_INTERNAL 2048\n"
            "#define MALLOC_CAP_DMA 8\n"
            "#define MALLOC_CAP_SPIRAM 1024\n"
            "static inline void* heap_caps_malloc(size_t n, int) { return malloc(n); }\n"
            "static inline void heap_caps_free(void* p) { free(p); }\n"
            "static inline size_t heap_caps_get_free_size(int) { return 0; }\n"
        )
        (inc / "platforms/esp32s3/esp32s3-default-pins.hpp").write_text(
            "#pragma once\n"
            "#define R1_PIN_DEFAULT 2\n#define G1_PIN_DEFAULT 6\n#define B1_PIN_DEFAULT 10\n"
            "#define R2_PIN_DEFAULT 3\n#define G2_PIN_DEFAULT 7\n#define B2_PIN_DEFAULT 11\n"
            "#define A_PIN_DEFAULT 39\n#define B_PIN_DEFAULT 38\n#define C_PIN_DEFAULT 37\n"
            "#define D_PIN_DEFAULT 36\n#define E_PIN_DEFAULT 21\n"
            "#define LAT_PIN_DEFAULT 33\n#define OE_PIN_DEFAULT 35\n#define CLK_PIN_DEFAULT 34\n"
        )
        (inc / "platforms/esp32s3/gdma_lcd_parallel16.hpp").write_text(
            "#pragma once\n"
            "#include <stddef.h>\n"
            "#include <stdint.h>\n"
            "#include <stdlib.h>\n"
            "#define DMA_MAX (4096-4)\n"
            "struct dma_descriptor_t {\n"
            "  struct {\n"
            "    uint32_t size : 12;\n"
            "    uint32_t length : 12;\n"
            "    uint32_t reversed24_27 : 4;\n"
            "    uint32_t err_eof : 1;\n"
            "    uint32_t reserved29 : 1;\n"
            "    uint32_t suc_eof : 1;\n"
            "    uint32_t owner : 1;\n"
            "  } dw0;\n"
            "  void *buffer;\n"
            "  dma_descriptor_t *next;\n"
            "};\n"
            "class Bus_Parallel16 {\n"
            "public:\n"
            "  struct config_t {\n"
            "    uint32_t bus_freq = 10000000;\n"
            "    int8_t pin_wr = -1, pin_rd = -1, pin_rs = -1;\n"
            "    bool invert_pclk = false;\n"
            "    union {\n"
            "      int8_t pin_data[16];\n"
            "      struct { int8_t pin_d0,pin_d1,pin_d2,pin_d3,pin_d4,pin_d5,pin_d6,pin_d7,pin_d8,pin_d9,pin_d10,pin_d11,pin_d12,pin_d13,pin_d14,pin_d15; };\n"
            "    };\n"
            "  };\n"
            "  config_t _cfg;\n"
            "  uint32_t _dmadesc_count = 0, _dmadesc_a_idx = 0, _dmadesc_b_idx = 0;\n"
            "  dma_descriptor_t* _dmadesc_a = nullptr;\n"
            "  dma_descriptor_t* _dmadesc_b = nullptr;\n"
            "  bool _double_dma_buffer = false;\n"
            "  const config_t& config() const { return _cfg; }\n"
            "  void config(const config_t& c) { _cfg = c; }\n"
            "  bool init() { return true; }\n"
            "  void release() { free(_dmadesc_a); free(_dmadesc_b); _dmadesc_a = _dmadesc_b = nullptr; }\n"
            "  void enable_double_dma_desc() { _double_dma_buffer = true; }\n"
            "  bool allocate_dma_desc_memory(size_t len) {\n"
            "    _dmadesc_count = (uint32_t)len;\n"
            "    _dmadesc_a = (dma_descriptor_t*)calloc(len, sizeof(dma_descriptor_t));\n"
            "    if (_double_dma_buffer) _dmadesc_b = (dma_descriptor_t*)calloc(len, sizeof(dma_descriptor_t));\n"
            "    _dmadesc_a_idx = _dmadesc_b_idx = 0;\n"
            "    return _dmadesc_a != nullptr && (!_double_dma_buffer || _dmadesc_b != nullptr);\n"
            "  }\n"
            "  void create_dma_desc_link(void* data, size_t size, bool dmadesc_b = false) {\n"
            "    if (size > DMA_MAX) size = DMA_MAX;\n"
            "    dma_descriptor_t* arr = dmadesc_b ? _dmadesc_b : _dmadesc_a;\n"
            "    uint32_t& idx = dmadesc_b ? _dmadesc_b_idx : _dmadesc_a_idx;\n"
            "    arr[idx].dw0.owner = 1;\n"
            "    arr[idx].dw0.suc_eof = (idx == _dmadesc_count - 1);\n"
            "    arr[idx].dw0.size = arr[idx].dw0.length = (uint32_t)size;\n"
            "    arr[idx].buffer = data;\n"
            "    arr[idx].next = (idx == _dmadesc_count - 1) ? &arr[0] : &arr[idx + 1];\n"
            "    idx++;\n"
            "  }\n"
            "  void dma_transfer_start() {}\n"
            "  void dma_transfer_stop() {}\n"
            "  void flip_dma_output_buffer(int back_buffer_id) {\n"
            "    if (back_buffer_id == 1) {\n"
            "      _dmadesc_b[_dmadesc_count - 1].next = &_dmadesc_b[0];\n"
            "      _dmadesc_a[_dmadesc_count - 1].next = &_dmadesc_b[0];\n"
            "    } else {\n"
            "      _dmadesc_a[_dmadesc_count - 1].next = &_dmadesc_a[0];\n"
            "      _dmadesc_b[_dmadesc_count - 1].next = &_dmadesc_a[0];\n"
            "    }\n"
            "  }\n"
            "};\n"
        )
        harness = Path(tmp) / "oracle.cpp"
        harness.write_text(
            "#define ESP_PLATFORM 1\n"
            "#define CONFIG_IDF_TARGET_ESP32S3 1\n"
            "#define NO_GFX 1\n"
            '#include "platforms/esp32s3/gdma_lcd_parallel16.hpp"\n'
            "#define private public\n"
            "#define protected public\n"
            '#include "ESP32-HUB75-MatrixPanel-I2S-DMA.cpp"\n'
            "#undef private\n"
            "#undef protected\n"
            "#include <stdio.h>\n"
            "#include <string.h>\n"
            "void MatrixPanel_I2S_DMA::shiftDriver(const HUB75_I2S_CFG&) {}\n"
            "static uint32_t crc32_buf(const frameStruct& fb) {\n"
            "  uint32_t crc = 0xffffffffu;\n"
            "  for (size_t r = 0; r < fb.rowBits.size(); ++r) {\n"
            "    const uint8_t* p = (const uint8_t*)fb.rowBits[r]->data;\n"
            "    size_t n = fb.rowBits[r]->getColorDepthSize(false);\n"
            "    for (size_t i = 0; i < n; ++i) {\n"
            "      crc ^= p[i];\n"
            "      for (int k = 0; k < 8; ++k) crc = (crc >> 1) ^ (0xedb88320u & (0u - (crc & 1u)));\n"
            "    }\n"
            "  }\n"
            "  return ~crc;\n"
            "}\n"
            "static uint64_t fnv64_buf(const frameStruct& fb) {\n"
            "  uint64_t h = 0xcbf29ce484222325ull;\n"
            "  for (size_t r = 0; r < fb.rowBits.size(); ++r) {\n"
            "    const uint8_t* p = (const uint8_t*)fb.rowBits[r]->data;\n"
            "    size_t n = fb.rowBits[r]->getColorDepthSize(false);\n"
            "    for (size_t i = 0; i < n; ++i) { h ^= p[i]; h *= 0x100000001b3ull; }\n"
            "  }\n"
            "  return h;\n"
            "}\n"
            "static void emit(const char* name, const MatrixPanel_I2S_DMA& p) {\n"
            '  printf("%s %08x %016llx %08x %016llx\\n", name, crc32_buf(p.frame_buffer[0]), (unsigned long long)fnv64_buf(p.frame_buffer[0]), crc32_buf(p.frame_buffer[1]), (unsigned long long)fnv64_buf(p.frame_buffer[1]));\n'
            "}\n"
            "int main() {\n"
            "  HUB75_I2S_CFG::i2s_pins pins = {2,6,10,3,7,11,39,38,37,36,21,33,35,34};\n"
            "  HUB75_I2S_CFG cfg(128, 64, 1, pins);\n"
            "  cfg.double_buff = true;\n"
            "  cfg.i2sspeed = HUB75_I2S_CFG::HZ_16M;\n"
            "  cfg.min_refresh_rate = 90;\n"
            "  cfg.latch_blanking = 4;\n"
            "  cfg.clkphase = false;\n"
            "  MatrixPanel_I2S_DMA p(cfg);\n"
            "  if (!p.begin()) return 1;\n"
            '  printf("meta %d %u %d\\n", p.lsbMsbTransitionBit, p.dma_bus._dmadesc_count, p.back_buffer_id);\n'
            '  if (p.dma_bus._cfg.bus_freq != 16000000 || p.dma_bus._cfg.pin_wr != 34 || p.dma_bus._cfg.invert_pclk != false) return 2;\n'
            '  int8_t want_pins[16] = {2,6,10,3,7,11,33,35,39,38,37,36,21,-1,-1,-1};\n'
            '  for (int i = 0; i < 16; ++i) if (p.dma_bus._cfg.pin_data[i] != want_pins[i]) return 3;\n'
            '  auto check_descs = [&](int tail_a_target, int tail_b_target) -> int {\n'
            '    for (int fb = 0; fb < 2; ++fb) {\n'
            '      dma_descriptor_t* base = fb ? p.dma_bus._dmadesc_b : p.dma_bus._dmadesc_a;\n'
            '      dma_descriptor_t* tgt = (fb ? tail_b_target : tail_a_target) ? p.dma_bus._dmadesc_b : p.dma_bus._dmadesc_a;\n'
            '      uint32_t idx = 0;\n'
            '      for (int row = 0; row < 32; ++row) {\n'
            '        uint8_t* row_ptr = (uint8_t*)p.frame_buffer[fb].rowBits[row]->data;\n'
            '        auto chk = [&](uint8_t* buf, uint32_t sz) -> int {\n'
            '          bool is_last = (idx == 1023);\n'
            '          uint32_t dw0 = 0;\n'
            '          memcpy(&dw0, &base[idx].dw0, 4);\n'
            '          uint32_t want_dw0 = (sz & 0xfffu) | ((sz & 0xfffu) << 12) | (is_last ? (1u << 30) : 0u) | (1u << 31);\n'
            '          if (dw0 != want_dw0) return 10;\n'
            '          if ((uint8_t*)base[idx].buffer != buf) return 11;\n'
            '          dma_descriptor_t* want_next = is_last ? &tgt[0] : &base[idx + 1];\n'
            '          if (base[idx].next != want_next) return 12;\n'
            '          idx++;\n'
            '          return 0;\n'
            '        };\n'
            '        if (int e = chk(row_ptr, 2048)) return e;\n'
            '        for (int pl = 3; pl < 8; ++pl) {\n'
            '          for (int k = 0; k < (1 << (pl - 3)); ++k) {\n'
            '            if (int e = chk(row_ptr + pl * 256, 256)) return e;\n'
            '          }\n'
            '        }\n'
            '      }\n'
            '      if (idx != 1024) return 13;\n'
            '    }\n'
            '    return 0;\n'
            '  };\n'
            '  if (int e = check_descs(0, 0)) return e;\n'
            '  emit("init", p);\n'
            "  for (int y = 0; y < 64; ++y) for (int x = 0; x < 128; ++x) {\n"
            "    int idx = (x * 2 + (y & 1)) & 255;\n"
            "    p.drawPixelRGB888(x, y, idx, (idx * 3 + y * 5 + 17) & 255, ((255 - idx) + y * 11) & 255);\n"
            "  }\n"
            '  emit("pat_a", p);\n'
            "  p.flipDMABuffer();\n"
            '  if (int e = check_descs(1, 1)) return e;\n'
            "  auto draw_b = [&](int y0, int y1) {\n"
            "    for (int y = y0; y < y1; ++y) for (int x = 0; x < 128; ++x) {\n"
            "      uint8_t r=0, g=0, b=0;\n"
            "      if (y==0 || y==31 || y==32 || y==63) {\n"
            "        if (x==0) { r=255; } else if (x==1) { g=255; } else if (x==2) { b=255; }\n"
            "        else if (x==125) { r=255; g=255; } else if (x==126) { g=255; b=255; } else if (x==127) { r=255; b=255; }\n"
            "        else if ((x ^ y) & 1) { r=255; g=255; b=255; }\n"
            "      } else {\n"
            "        int band = x >> 5;\n"
            "        if (band==0) r = (x*7 + y*3) & 255;\n"
            "        else if (band==1) g = (x*5 + y*7) & 255;\n"
            "        else if (band==2) b = (x*11 + y*13) & 255;\n"
            "        else { r = (x + y*4) & 255; g = (255 - x - y*2) & 255; b = ((x ^ y)*9) & 255; }\n"
            "      }\n"
            "      p.drawPixelRGB888(x, y, r, g, b);\n"
            "    }\n"
            "  };\n"
            "  draw_b(0, 32);\n"
            '  emit("pat_b_top", p);\n'
            "  draw_b(32, 64);\n"
            '  emit("pat_b_full", p);\n'
            "  p.flipDMABuffer();\n"
            "  if (int e = check_descs(0, 0)) return e;\n"
            "  for (int y = 0; y < 64; ++y) for (int x = 0; x < 128; ++x) {\n"
            "    uint8_t r=0, g=0, b=0;\n"
            "    int sel = (x + y) & 3;\n"
            "    if (sel == 1) { r=255; g=255; b=255; }\n"
            "    else if (sel == 2) { r=(y*4)&255; g=(x*2)&255; }\n"
            "    else if (sel == 3) { g=((63-y)*4)&255; b=((127-x)*2)&255; }\n"
            "    p.drawPixelRGB888(x, y, r, g, b);\n"
            "  }\n"
            '  emit("pat_c", p);\n'
            "  int brts[] = {0, 1, 2, 16, 64, 192, 255, 384};\n"
            "  for (int b : brts) {\n"
            "    p.setBrightness8((uint8_t)(b & 0xff));\n"
            '    char label[32]; snprintf(label, sizeof(label), "brt_%d", b);\n'
            "    emit(label, p);\n"
            "  }\n"
            "  return 0;\n"
            "}\n"
        )
        exe = Path(tmp) / "oracle"
        subprocess.run(
            [cxx, "-std=c++17", "-O2", f"-I{inc}", f"-I{STOCK_DIR}", str(harness), "-o", str(exe)],
            check=True,
        )
        out = subprocess.check_output([str(exe)], text=True).strip().splitlines()
        parsed = {}
        for line in out:
            parts = line.split()
            if parts[0] == "meta":
                assert int(parts[1]) == py_results["trans"]
                assert int(parts[2]) == py_results["descs"]
                assert int(parts[3]) == py_results["init_back"]
            else:
                parsed[parts[0]] = (
                    (int(parts[1], 16), int(parts[2], 16)),
                    (int(parts[3], 16), int(parts[4], 16)),
                )
        assert parsed["init"] == (py_results["init_blank"], py_results["init_blank_b1"])
        assert parsed["pat_a"] == (py_results["pat_a_b0"], py_results["pat_a_b1"])
        assert parsed["pat_b_top"] == (py_results["pat_b_top_b0"], py_results["pat_b_top_b1"])
        assert parsed["pat_b_full"] == (py_results["pat_b_full_b0"], py_results["pat_b_full_b1"])
        assert parsed["pat_c"] == (py_results["pat_c_b0"], py_results["pat_c_b1"])
        for brt, expected in py_results["sweep"].items():
            assert parsed[f"brt_{brt}"] == expected, f"mismatch at brightness {brt}"
        return True


def audit_native_driver():
    cie = parse_stock_cie_8bit()
    cfg = parse_stock_panel_config()
    dma_max = parse_stock_dma_max()
    src = MATRIX_BLOOD.read_text()

    m_cie = re.search(r"DMA_CIE:\s*\[u8;\s*256\]\s*=\s*\[(.*?)\]", src, re.S)
    assert m_cie is not None
    native_cie = [int(x) for x in re.findall(r"\d+", m_cie.group(1))]
    assert native_cie == cie, "DMA_CIE mismatch vs stock cie_luts.h"

    m_pins = re.search(r"DMA_DATA_PINS:\s*\[u32;\s*13\]\s*=\s*\[(.*?)\]", src, re.S)
    assert m_pins is not None
    native_pins = [int(x) for x in re.findall(r"\d+", m_pins.group(1))]
    p = cfg["pins"]
    expected_data_pins = [p[0], p[1], p[2], p[3], p[4], p[5], p[11], p[12], p[6], p[7], p[8], p[9], p[10]]
    assert native_pins == expected_data_pins, "DMA_DATA_PINS mismatch vs panel.cpp"
    clk_pin = int(re.search(r"DMA_CLK_PIN:\s*u32\s*=\s*(\d+)", src).group(1))
    assert clk_pin == p[13], "DMA_CLK_PIN mismatch vs panel.cpp"

    expected_consts = {
        "DMA_WIDTH": 128,
        "DMA_HEIGHT": 64,
        "DMA_ROWS": 32,
        "DMA_DEPTH": 8,
        "DMA_ROW_PLANE_BYTES": 256,
        "DMA_ROW_BYTES": 2048,
        "DMA_MAX_BYTES": dma_max,
        "DMA_BUS_FREQ": 16000000,
        "DMA_MIN_REFRESH": cfg["min_refresh"],
        "DMA_LATCH_BLANK": cfg["latch_blank"],
        "DMA_INIT_BRIGHTNESS": cfg["brightest"],
        "DMA_CLK_DIV_16M": 10,
        "DMA_BIT_LAT": 64,
        "DMA_BIT_OE": 128,
        "DMA_MASK_RGB1_CLEAR": 0xfff8,
        "DMA_MASK_RGB2_CLEAR": 0xffc7,
        "DMA_MASK_OE_CLEAR32": 0xff7fff7f,
    }
    for name, val in expected_consts.items():
        m = re.search(rf"priv const {name}:\s*u32\s*=\s*(0x[0-9a-fA-F]+|\d+)", src)
        assert m is not None, f"missing {name}"
        assert int(m.group(1), 0) == val, f"{name} mismatch"

    layout_json = ROOT / "firmware/.work/blood/direct/device/layout.json"
    if layout_json.exists():
        lv = json.loads(layout_json.read_text())
        expected_layout = {
            "DMA_CAP_INTERNAL": 2048,
            "DMA_CAP_DMA": 8,
            "DMA_PERIPH_LCD_CAM": 9,
            "DMA_LCD_DATA_OUT0": 133,
            "DMA_LCD_PCLK": 154,
            "DMA_PIN_FUNC_GPIO": 1,
            "DMA_GPIO_DRIVE_3": 3,
            "DMA_REG_LCD_CLOCK": 0x60041000,
            "DMA_REG_LCD_RGB_YUV": 0x60041010,
            "DMA_REG_LCD_USER": 0x60041014,
            "DMA_REG_LCD_MISC": 0x60041018,
            "DMA_REG_LCD_CTRL": 0x6004101c,
            "DMA_REG_LCD_DATA_DOUT_MODE": 0x60041038,
            "DMA_CLK_SEL_M": 0x60000000,
            "DMA_CLK_SEL_S": 29,
            "DMA_CK_OUT_EDGE_M": 1 << 8,
            "DMA_CK_IDLE_EDGE_M": 1 << 7,
            "DMA_CLKCNT_N_M": 0x3f,
            "DMA_CLKCNT_N_S": 0,
            "DMA_CLK_EQU_SYSCLK_M": 1 << 6,
            "DMA_CLKM_DIV_NUM_M": 0xff << 9,
            "DMA_CLKM_DIV_NUM_S": 9,
            "DMA_CLKM_DIV_A_M": 0x3f << 23,
            "DMA_CLKM_DIV_A_S": 23,
            "DMA_CLKM_DIV_B_M": 0x3f << 17,
            "DMA_CLKM_DIV_B_S": 17,
            "DMA_RGB_MODE_EN_M": 1 << 31,
            "DMA_CONV_BYPASS_M": 1 << 31,
            "DMA_NEXT_FRAME_EN_M": 1 << 25,
            "DMA_BK_EN_M": 1 << 26,
            "DMA_AFIFO_RESET_M": 1 << 27,
            "DMA_ALWAYS_OUT_EN_M": 1 << 13,
            "DMA_8BITS_ORDER_M": 1 << 19,
            "DMA_BIT_ORDER_M": 1 << 21,
            "DMA_BYTE_ORDER_M": 1 << 22,
            "DMA_2BYTE_EN_M": 1 << 23,
            "DMA_DOUT_M": 1 << 24,
            "DMA_DUMMY_M": 1 << 25,
            "DMA_CMD_M": 1 << 26,
            "DMA_START_M": 1 << 27,
            "DMA_RESET_M": 1 << 28,
            "DMA_UPDATE_M": 1 << 20,
            "DMA_DUMMY_CYCLELEN_M": 3 << 29,
            "DMA_DUMMY_CYCLELEN_S": 29,
            "DMA_GDMA_DIR_TX": 0,
            "DMA_GDMA_TRIG_LCD": 8,
            "DMA_GDMA_TRIG_LCD0": 5,
            "DMA_GDMA_TRIG_LCD0_BUS": 0,
            "DMA_GDMA_ALLOC_SIZE": 12,
            "DMA_GDMA_ALLOC_DIR_OFF": 4,
            "DMA_GDMA_STRAT_SIZE": 3,
            "DMA_GDMA_XFER_SIZE": 8,
            "DMA_GDMA_XFER_BURST_OFF": 0,
            "DMA_DESC_SIZE": 12,
            "DMA_DESC_DW0_OFF": 0,
            "DMA_DESC_BUF_OFF": 4,
            "DMA_DESC_NEXT_OFF": 8,
            "DMA_DESC_OWNER_DMA": 1,
        }
        for k, v in expected_layout.items():
            assert lv[k] == v, f"layout.json {k}: got {lv[k]}, want {v}"


def verify_check_file(results):
    if not MATRIX_CHECK.exists():
        return False
    text = MATRIX_CHECK.read_text()
    expected = {
        "MC_CRC_INIT": results["init_blank"][0],
        "MC_FNV_INIT": results["init_blank"][1],
        "MC_CRC_PAT_A": results["pat_a_b1"][0],
        "MC_FNV_PAT_A": results["pat_a_b1"][1],
        "MC_CRC_PAT_B_TOP": results["pat_b_top_b0"][0],
        "MC_FNV_PAT_B_TOP": results["pat_b_top_b0"][1],
        "MC_CRC_PAT_B_FULL": results["pat_b_full_b0"][0],
        "MC_FNV_PAT_B_FULL": results["pat_b_full_b0"][1],
        "MC_CRC_PAT_C": results["pat_c_b1"][0],
        "MC_FNV_PAT_C": results["pat_c_b1"][1],
    }
    for brt in (0, 1, 2, 16, 64, 192, 255):
        (c0, f0), (c1, f1) = results["sweep"][brt]
        expected[f"MC_CRC_B0_BRT_{brt}"] = c0
        expected[f"MC_FNV_B0_BRT_{brt}"] = f0
        expected[f"MC_CRC_B1_BRT_{brt}"] = c1
        expected[f"MC_FNV_B1_BRT_{brt}"] = f1
    for name, val in expected.items():
        m = re.search(rf"priv const {name}:\s*u(?:32|64)\s*=\s*(0x[0-9a-fA-F]+|\d+)", text)
        assert m is not None, f"missing {name} in matrix_check.blood"
        assert int(m.group(1), 0) == val, f"{name} mismatch in matrix_check.blood"
    want_min, want_max = [], []
    for brt in (0, 1, 2, 16, 64, 128, 192, 255):
        for lo, hi in results["oe_windows"][brt]:
            want_min.append(lo)
            want_max.append(hi)
    m_min = re.search(r"priv const MC_OE_MIN:\s*\[u32;\s*64\]\s*=\s*\[(.*?)\]", text, re.S)
    m_max = re.search(r"priv const MC_OE_MAX:\s*\[u32;\s*64\]\s*=\s*\[(.*?)\]", text, re.S)
    assert m_min is not None and m_max is not None
    assert [int(x) for x in re.findall(r"\d+", m_min.group(1))] == want_min
    assert [int(x) for x in re.findall(r"\d+", m_max.group(1))] == want_max
    return True


def main():
    results = run_scenario()
    cpp_ok = verify_against_stock_cpp(results)
    audit_native_driver()
    check_ok = verify_check_file(results)
    if not cpp_ok or not check_ok:
        raise SystemExit("The native panel test requires the stock C++ driver and the Blood fixtures")
    if "--dump" in sys.argv:
        print(f"trans={results['trans']} descs={results['descs']} init_back={results['init_back']}")
        for label, key in [
            ("INIT", "init_blank"),
            ("PAT_A", "pat_a_b1"),
            ("PAT_B_TOP", "pat_b_top_b0"),
            ("PAT_B_FULL", "pat_b_full_b0"),
            ("PAT_C", "pat_c_b1"),
        ]:
            c, f = results[key]
            print(f"priv const MC_CRC_{label}: u32 = 0x{c:08x}")
            print(f"priv const MC_FNV_{label}: u64 = 0x{f:016x}")
        for brt in (0, 1, 2, 16, 64, 192, 255):
            (c0, f0), (c1, f1) = results["sweep"][brt]
            print(f"priv const MC_CRC_B0_BRT_{brt}: u32 = 0x{c0:08x}")
            print(f"priv const MC_FNV_B0_BRT_{brt}: u64 = 0x{f0:016x}")
            print(f"priv const MC_CRC_B1_BRT_{brt}: u32 = 0x{c1:08x}")
            print(f"priv const MC_FNV_B1_BRT_{brt}: u64 = 0x{f1:016x}")
        print("oe_windows:", results["oe_windows"])
    else:
        print(f"oracle ok (stock_cpp={cpp_ok}, native_audit=True, check_file={check_ok})")


if __name__ == "__main__":
    main()
