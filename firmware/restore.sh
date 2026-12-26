#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
backup_dir="${script_dir}/backups"
backup_file=""
use_latest=false
port="${FLIGHTDECK_USB_PORT:-}"
baud="460800"
assume_yes=false
flash_size_bytes=8388608

usage() {
  cat <<'EOF'
Usage: ./firmware/restore.sh [--backup <file> | --latest] [options]

Writes a verified 8 MB ESP32-S3 backup image back to flash starting at offset 0x0.

Options:
  --backup <file>     Path to the backup .bin file to restore
  --latest            Restore the newest verified .bin backup in --backup-dir
  --backup-dir <dir>  Backup folder used with --latest (default: firmware/backups)
  --port <device>     USB serial device (env: FLIGHTDECK_USB_PORT)
  --baud <rate>       Serial baud rate (default: 460800)
  --yes               Skip interactive confirmation prompt
  -h, --help          Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --backup)
      [[ $# -ge 2 ]] || { echo "Error: --backup requires a value." >&2; exit 2; }
      backup_file="$2"
      shift 2
      ;;
    --latest)
      use_latest=true
      shift
      ;;
    --backup-dir)
      [[ $# -ge 2 ]] || { echo "Error: --backup-dir requires a value." >&2; exit 2; }
      backup_dir="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || { echo "Error: --port requires a value." >&2; exit 2; }
      port="$2"
      shift 2
      ;;
    --baud)
      [[ $# -ge 2 ]] || { echo "Error: --baud requires a value." >&2; exit 2; }
      baud="$2"
      shift 2
      ;;
    --yes)
      assume_yes=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -z "$backup_file" ]]; then
        backup_file="$1"
        shift
      else
        echo "Error: unexpected argument: $1" >&2
        usage >&2
        exit 2
      fi
      ;;
  esac
done

if ! [[ "$baud" =~ ^[1-9][0-9]*$ ]]; then
  echo "Error: --baud must be a positive integer." >&2
  exit 2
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

if [[ "$use_latest" == "true" && -n "$backup_file" ]]; then
  echo "Error: use either --backup <file> or --latest, not both." >&2
  exit 2
fi

if [[ "$use_latest" == "true" ]]; then
  if [[ ! -d "$backup_dir" ]]; then
    echo "Error: backup folder does not exist: $backup_dir" >&2
    exit 1
  fi
  candidates=()
  shopt -s nullglob
  for entry in "$backup_dir"/*.bin; do
    if verify_backup "$entry" true; then
      candidates+=("$entry")
    fi
  done
  shopt -u nullglob
  if [[ ${#candidates[@]} -eq 0 ]]; then
    echo "Error: no verified 8 MB backup with a matching .sha256 file found in ${backup_dir}." >&2
    exit 1
  fi
  backup_file="${candidates[0]}"
  for entry in "${candidates[@]:1}"; do
    if [[ "$entry" -nt "$backup_file" ]]; then
      backup_file="$entry"
    fi
  done
fi

if [[ -z "$backup_file" ]]; then
  echo "Error: specify a backup file with --backup <file> or pass --latest." >&2
  usage >&2
  exit 2
fi

if [[ ! -f "$backup_file" ]]; then
  echo "Error: backup file does not exist: $backup_file" >&2
  exit 1
fi

if [[ "$(file_size_bytes "$backup_file")" -ne "$flash_size_bytes" ]]; then
  echo "Error: backup file must be exactly ${flash_size_bytes} bytes (8 MB): $backup_file" >&2
  exit 1
fi

if [[ "$(first_byte_hex "$backup_file")" != "e9" ]]; then
  echo "Error: backup file does not start with ESP32 image magic byte 0xe9: $backup_file" >&2
  exit 1
fi

if [[ ! -f "${backup_file}.sha256" ]]; then
  echo "Error: checksum sidecar file is required: ${backup_file}.sha256" >&2
  exit 1
fi

if ! verify_backup "$backup_file" true; then
  echo "Error: SHA-256 verification failed for ${backup_file}." >&2
  exit 1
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

if [[ "$assume_yes" == "false" ]]; then
  echo ""
  echo "Ready to restore full 8 MB flash:"
  echo "  Backup: ${backup_file}"
  echo "  Port:   ${port}"
  echo "  Baud:   ${baud}"
  read -r -p "Type RESTORE to overwrite flash at 0x0: " confirm
  if [[ "$confirm" != "RESTORE" ]]; then
    echo "Aborted."
    exit 1
  fi
fi

echo "Restoring ${backup_file} to ${port}..."
"${esptool_cmd[@]}" --chip esp32s3 --port "$port" --baud "$baud" write_flash --flash_mode dio --flash_size 8MB 0x0 "$backup_file"
echo "Restore complete. Unplug and power-cycle the FlightWall Mini if it does not reboot automatically."
