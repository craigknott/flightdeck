import hmac
from pathlib import Path
import struct
import sys


def message(kind, body):
    return struct.pack("<cH", kind, len(body)) + body


def digest(secret, data):
    return hmac.digest(secret, data, "sha256")


def signed(number, packet):
    tag = digest(session, struct.pack("<I", number) + packet)[:16]
    return packet + message(b"M", tag)


def picture(left, right):
    row = struct.pack("<BHBH", 191, left, 191, right)
    return message(b"R", b"\xff" * 8 + row * 64)


def request(starts):
    target = (
        f"/wall?id={chip}&v=0.0.0-test&rssi=-60&heap=180000&starts={starts}"
        f"&caps=rle,state,btn,hmac,card,fade&n={nonce}&wn={mine}"
    ).encode()
    return b"GET " + target + b"&sig=" + digest(key, target).hex().encode() + headers


def vector(name, data):
    return f"static const uint8_t {name}[] = {{{','.join(map(str, data))}}};\n"


chip = "a1b2c3"
nonce = "0123456789abcdef" * 2
mine = "11223344" * 2
key = b"Z" * 32
identity = f"{chip}\n{nonce}\n{mine}".encode()
proof = digest(key, b"server\n" + identity)
session = digest(key, b"session\n" + identity)
headers = b" HTTP/1.0\r\nHost: 192.168.7.2:8770\r\n\r\n"
bad = bytearray(signed(2, picture(0x001F, 0xF800)))
bad[-1] ^= 1
Path(sys.argv[1]).write_text(
    vector("challenge", f"GET /challenge?id={chip}".encode() + headers)
    + vector("first", request("1"))
    + vector("retry", request(""))
    + vector("welcome", message(b"A", proof) + signed(0, message(b"T", struct.pack("<Ii", 1700000000, -21600))))
    + vector("good", signed(1, picture(0xF800, 0x001F)))
    + vector("bad", bad)
)
