#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
wall_dir="${script_dir}/wall"
backup_dir="${script_dir}/backups"
backup_file=""
server="${WALL_SERVER:-}"
port="${FLIGHTDECK_USB_PORT:-}"
stage_ota=""
build_only=false
rust=false
assume_yes=false
flash_size_bytes=8388608

usage() {
  cat <<'EOF'
Usage: ./firmware/flash.sh [--server <[https://]host[:port]>] [options]

Builds and optionally flashes firmware/wall to the FlightWall Mini (ESP32-S3).
Refuses to run unless a verified 8 MB stock backup exists first.

Options:
  --server <addr>     Flightdeck wall server host[:port], e.g. 192.168.1.5:8770, or https://name[:port]
                      for a server behind a TLS front end (env: WALL_SERVER).
                      Without it the wall finds the server on its network by itself.
  --port <device>     USB serial device for flashing (env: FLIGHTDECK_USB_PORT)
  --backup-dir <dir>  Folder containing verified backups (default: firmware/backups)
  --backup <file>     Specific backup file to verify
  --stage-ota <dir>   Copy built firmware.bin and manifest.json to an OTA folder
  --build-only        Build firmware without flashing over USB
  --rust              Build the Rust RAM prototype (requires --build-only)
  --yes               Skip interactive confirmation prompt
  -h, --help          Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server)
      [[ $# -ge 2 ]] || { echo "Error: --server requires a value." >&2; exit 2; }
      server="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || { echo "Error: --port requires a value." >&2; exit 2; }
      port="$2"
      shift 2
      ;;
    --backup-dir)
      [[ $# -ge 2 ]] || { echo "Error: --backup-dir requires a value." >&2; exit 2; }
      backup_dir="$2"
      shift 2
      ;;
    --backup)
      [[ $# -ge 2 ]] || { echo "Error: --backup requires a value." >&2; exit 2; }
      backup_file="$2"
      shift 2
      ;;
    --stage-ota)
      [[ $# -ge 2 ]] || { echo "Error: --stage-ota requires a value." >&2; exit 2; }
      stage_ota="$2"
      shift 2
      ;;
    --build-only)
      build_only=true
      shift
      ;;
    --rust)
      rust=true
      shift
      ;;
    --yes)
      assume_yes=true
      shift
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

validate_server() {
  local s="${1#https://}"
  local host="$s"
  local port_part=""
  if [[ "$s" == *:* ]]; then
    host="${s%%:*}"
    port_part="${s#*:}"
    if [[ "$port_part" == *:* ]]; then
      return 1
    fi
    if [[ ${#port_part} -lt 1 || ${#port_part} -gt 5 ]]; then
      return 1
    fi
    if ! [[ "$port_part" =~ ^[0-9]+$ ]]; then
      return 1
    fi
    local port_num=$((10#$port_part))
    if (( port_num < 1 || port_num > 65535 )); then
      return 1
    fi
  fi
  if [[ ${#host} -lt 1 || ${#host} -gt 64 ]]; then
    return 1
  fi
  if ! [[ "$host" =~ ^[A-Za-z0-9.-]+$ ]]; then
    return 1
  fi
  if [[ "$1" == https://* ]] && ! [[ "$host" =~ \.[0-9]*[A-Za-z-][A-Za-z0-9-]*$ ]]; then
    return 1
  fi
  return 0
}

if [[ -n "$server" ]] && ! validate_server "$server"; then
  echo "Error: --server must match host[:port] (1-64 chars of A-Z, a-z, 0-9, ., - and optional port 1-65535), or https:// and a full name." >&2
  exit 2
fi

server_label="${server:-found by the wall on its network}"
build=wall
version_file="${wall_dir}/VERSION"
if [[ "$rust" == "true" ]]; then
  if [[ "$build_only" != "true" ]]; then
    echo "Error: --rust requires --build-only. Use --stage-ota for a trial." >&2
    exit 2
  fi
  build=rust-shared
  version_file="${script_dir}/rust/VERSION"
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

verify_backup() {
  local candidate="$1"
  local require_sha="$2"
  [[ -f "$candidate" ]] || return 1
  local size
  size="$(file_size_bytes "$candidate")"
  [[ "$size" -eq "$flash_size_bytes" ]] || return 1
  local magic
  magic="$(first_byte_hex "$candidate")"
  [[ "$magic" == "e9" ]] || return 1
  local sha_path="${candidate}.sha256"
  if [[ -f "$sha_path" ]]; then
    local expected
    expected="$(awk '{print $1}' "$sha_path" | tr '[:upper:]' '[:lower:]')"
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || return 1
    local actual
    actual="$(sha256_file "$candidate" | tr '[:upper:]' '[:lower:]')"
    [[ "$actual" == "$expected" ]] || return 1
    return 0
  fi
  if [[ "$require_sha" == "true" ]]; then
    return 1
  fi
  return 0
}

find_verified_backup() {
  if [[ -n "$backup_file" ]]; then
    if [[ ! -f "$backup_file" ]]; then
      echo "Error: backup file not found: $backup_file" >&2
      exit 1
    fi
    if [[ ! -f "${backup_file}.sha256" ]]; then
      echo "Error: checksum file missing: ${backup_file}.sha256" >&2
      exit 1
    fi
    if ! verify_backup "$backup_file" true; then
      echo "Error: backup failed size (8 MB), magic byte (0xe9), or SHA-256 verification: $backup_file" >&2
      exit 1
    fi
    printf '%s' "$backup_file"
    return 0
  fi

  if [[ ! -d "$backup_dir" ]]; then
    echo "Error: backup folder does not exist: $backup_dir" >&2
    echo "Run ./firmware/backup.sh first to back up the stock firmware before flashing." >&2
    exit 1
  fi

  local matched=""
  local entry
  shopt -s nullglob
  for entry in "$backup_dir"/*.bin; do
    if verify_backup "$entry" true; then
      matched="$entry"
      break
    fi
  done
  shopt -u nullglob

  if [[ -z "$matched" ]]; then
    echo "Error: no verified 8 MB backup with a matching .sha256 file was found in ${backup_dir}." >&2
    echo "Run ./firmware/backup.sh first to back up the stock firmware before flashing." >&2
    exit 1
  fi
  printf '%s' "$matched"
}

verified_backup="$(find_verified_backup)"
echo "Verified backup: ${verified_backup}"

if ! command -v pio >/dev/null 2>&1; then
  echo "Error: PlatformIO CLI (pio) was not found. Install it with: python3 -m pip install --user platformio" >&2
  exit 1
fi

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

if [[ "$build_only" == "false" ]]; then
  if [[ -z "$port" ]]; then
    port="$(detect_port)"
  fi
  if [[ ! -e "$port" ]]; then
    echo "Error: serial port does not exist: $port" >&2
    exit 1
  fi
  if [[ "$assume_yes" == "false" ]]; then
    echo ""
    echo "Ready to flash FlightWall Mini:"
    echo "  Server: ${server_label}"
    echo "  Port:   ${port}"
    echo "  Backup: ${verified_backup}"
    read -r -p "Type FLASH to continue: " confirm
    if [[ "$confirm" != "FLASH" ]]; then
      echo "Aborted."
      exit 1
    fi
  fi
fi

if [[ "$build_only" == "true" ]]; then
  echo "Building firmware for server ${server_label}..."
  if [[ "$rust" == "true" ]]; then
    WALL_SERVER="$server" pio run -d "$wall_dir" -c "${script_dir}/rust/platformio.ini" -e "$build"
  else
    WALL_SERVER="$server" pio run -d "$wall_dir" -e wall
  fi
else
  echo "Building and flashing firmware for server ${server_label} on ${port}..."
  WALL_SERVER="$server" pio run -d "$wall_dir" -e wall -t upload --upload-port "$port"
fi

if [[ -n "$stage_ota" ]]; then
  built_bin="${wall_dir}/.pio/build/${build}/firmware.bin"
  if [[ ! -f "$built_bin" ]]; then
    echo "Error: built firmware not found at ${built_bin}." >&2
    exit 1
  fi
  fw_version="$(cat "$version_file"; printf x)"
  fw_version="${fw_version%x}"
  fw_version="${fw_version#"${fw_version%%[![:space:]]*}"}"
  fw_version="${fw_version%"${fw_version##*[![:space:]]}"}"
  if [[ ! "$fw_version" =~ ^[0-9A-Za-z._-]{1,23}$ ]]; then
    echo "Error: ${version_file} must hold a version of 1 to 23 letters, digits, dots, dashes or underscores." >&2
    exit 1
  fi
  built_size="$(file_size_bytes "$built_bin")"
  if (( built_size < 100001 || built_size > 3342335 )); then
    echo "Error: the built firmware is ${built_size} bytes. A wall takes 100001 to 3342335 bytes over Wi-Fi." >&2
    exit 1
  fi
  if [[ "$(first_byte_hex "$built_bin")" != "e9" ]]; then
    echo "Error: the built firmware does not start with the byte 0xE9." >&2
    exit 1
  fi
  mkdir -p "$stage_ota"
  stage_ota="$(cd "$stage_ota" && pwd)"
  tmp_bin="${stage_ota}/.firmware.bin.$$.tmp"
  tmp_manifest="${stage_ota}/.manifest.json.$$.tmp"
  trap 'rm -f "$tmp_bin" "$tmp_manifest"' EXIT
  cp "$built_bin" "$tmp_bin"
  if [[ "$rust" == "true" ]]; then
    node "${script_dir}/test/ram.ts" --check-ota "$tmp_bin" "$fw_version"
  fi
  fw_sha="$(sha256_file "$tmp_bin")"
  staged_name="firmware-${fw_sha:0:12}.bin"
  staged_bin="${stage_ota}/${staged_name}"
  if [[ ! -f "$staged_bin" ]]; then
    mv "$tmp_bin" "$staged_bin"
  else
    existing_sha="$(sha256_file "$staged_bin")"
    if [[ "$existing_sha" != "$fw_sha" ]]; then
      echo "Error: existing staged file ${staged_name} does not match expected SHA-256." >&2
      exit 1
    fi
    rm -f "$tmp_bin"
  fi
  printf '{\n  "version": "%s",\n  "file": "%s",\n  "sha256": "%s"\n}\n' "$fw_version" "$staged_name" "$fw_sha" > "$tmp_manifest"
  mv "$tmp_manifest" "${stage_ota}/manifest.json"
  trap - EXIT
  echo "Staged OTA firmware ${fw_version} (${staged_name}) in ${stage_ota}"
fi
