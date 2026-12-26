#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
default_out="${script_dir}/backups"
flash_size_bytes=8388608
flash_size_hex="0x800000"
baud="460800"
port="${FLIGHTDECK_USB_PORT:-}"
out_dir="$default_out"

usage() {
  cat <<'EOF'
Usage: ./firmware/backup.sh [options]

Reads the full 8 MB ESP32-S3 flash into a timestamped backup file with SHA-256 verification.

Options:
  --port <device>   USB serial device (env: FLIGHTDECK_USB_PORT)
  --out <dir>       Backup output folder (default: firmware/backups)
  --baud <rate>     Serial baud rate (default: 460800)
  -h, --help        Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      [[ $# -ge 2 ]] || { echo "Error: --port requires a value." >&2; exit 2; }
      port="$2"
      shift 2
      ;;
    --out)
      [[ $# -ge 2 ]] || { echo "Error: --out requires a value." >&2; exit 2; }
      out_dir="$2"
      shift 2
      ;;
    --baud)
      [[ $# -ge 2 ]] || { echo "Error: --baud requires a value." >&2; exit 2; }
      baud="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! [[ "$baud" =~ ^[1-9][0-9]*$ ]]; then
  echo "Error: --baud must be a positive integer." >&2
  exit 2
fi

esptool_cmd=()
if command -v esptool.py >/dev/null 2>&1; then
  esptool_cmd=(esptool.py)
elif command -v esptool >/dev/null 2>&1; then
  esptool_cmd=(esptool)
elif command -v python3 >/dev/null 2>&1 && python3 -c "import esptool" >/dev/null 2>&1; then
  esptool_cmd=(python3 -m esptool)
else
  echo "Error: esptool was not found. Install it with: python3 -m pip install --user esptool" >&2
  exit 1
fi

sha256_file() {
  local target="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print $1}'
  else
    echo "Error: neither shasum nor sha256sum is installed." >&2
    exit 1
  fi
}

file_size_bytes() {
  wc -c < "$1" | tr -d '[:space:]'
}

first_byte_hex() {
  od -An -tx1 -N1 "$1" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]'
}

detect_port() {
  local candidates=()
  local pattern
  local match
  shopt -s nullglob
  for pattern in /dev/cu.usbmodem* /dev/cu.usbserial* /dev/ttyACM* /dev/ttyUSB*; do
    for match in $pattern; do
      [[ -e "$match" ]] && candidates+=("$match")
    done
  done
  shopt -u nullglob
  if [[ ${#candidates[@]} -eq 0 ]]; then
    echo "Error: no ESP32-S3 USB serial port found. Plug in the board or pass --port <device>." >&2
    exit 1
  fi
  if [[ ${#candidates[@]} -gt 1 ]]; then
    echo "Error: multiple serial ports found; pass --port <device>:" >&2
    printf '  %s\n' "${candidates[@]}" >&2
    exit 1
  fi
  printf '%s' "${candidates[0]}"
}

if [[ -z "$port" ]]; then
  port="$(detect_port)"
fi

if [[ ! -e "$port" ]]; then
  echo "Error: serial port does not exist: $port" >&2
  exit 1
fi

mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"
timestamp="$(date -u '+%Y%m%dT%H%M%SZ')"
reserved="$(mktemp "${out_dir}/stock-esp32s3-${timestamp}-XXXXXX")"
final_file="${reserved}.bin"
tmp_file="${reserved}.bin.tmp"
sha_file="${final_file}.sha256"
tmp_sha="${sha_file}.tmp"
published_bin=false
published_sha=false

cleanup() {
  rm -f "$reserved" "$tmp_file" "$tmp_sha"
  if [[ "$published_bin" == "true" && "$published_sha" == "false" ]]; then
    rm -f "$final_file"
  fi
}
trap cleanup EXIT

echo "Backing up ESP32-S3 flash (8 MB) from ${port} at ${baud} baud..."
"${esptool_cmd[@]}" --chip esp32s3 --port "$port" --baud "$baud" read_flash 0x0 "$flash_size_hex" "$tmp_file"

actual_size="$(file_size_bytes "$tmp_file")"
if [[ "$actual_size" -ne "$flash_size_bytes" ]]; then
  echo "Error: backup size mismatch (expected ${flash_size_bytes} bytes, got ${actual_size})." >&2
  exit 1
fi

magic="$(first_byte_hex "$tmp_file")"
if [[ "$magic" != "e9" ]]; then
  echo "Error: backup does not start with ESP32 image magic byte 0xe9 (got 0x${magic})." >&2
  exit 1
fi

non_uniform="$(python3 - "$tmp_file" <<'PY'
import sys
path = sys.argv[1]
first = None
with open(path, 'rb') as handle:
    while True:
        chunk = handle.read(65536)
        if not chunk:
            break
        if first is None:
            first = chunk[0]
        if any(byte != first for byte in chunk):
            print("ok")
            raise SystemExit(0)
print("blank")
PY
)"
if [[ "$non_uniform" != "ok" ]]; then
  echo "Error: backup contents are uniform (blank/corrupted flash read)." >&2
  exit 1
fi

digest="$(sha256_file "$tmp_file")"
printf '%s  %s\n' "$digest" "$(basename "$final_file")" > "$tmp_sha"
mv "$tmp_file" "$final_file"
published_bin=true
mv "$tmp_sha" "$sha_file"
published_sha=true
rm -f "$reserved"
trap - EXIT

verified_digest="$(sha256_file "$final_file")"
if [[ "$verified_digest" != "$digest" ]]; then
  echo "Error: backup checksum verification failed after move." >&2
  exit 1
fi

echo "Backup complete and verified:"
echo "  File:   ${final_file}"
echo "  Size:   ${actual_size} bytes"
echo "  SHA256: ${digest}"
echo "  Check:  ${sha_file}"
echo "Store a copy of this backup off-machine before flashing."
