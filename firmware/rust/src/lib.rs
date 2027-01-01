#![no_std]

#[cfg(feature = "full")]
extern crate alloc;
#[cfg(any(test, feature = "bench"))]
extern crate std;
#[cfg(feature = "full")]
mod full;
#[cfg(not(any(test, feature = "bench")))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unsafe extern "C" {
        fn abort() -> !;
    }
    unsafe { abort() }
}

#[repr(C)]
#[derive(Default, Copy, Clone)]
struct Cursor {
    at: u16,
    row: u8,
    op: u8,
    run: u8,
    low: u8,
    packed: bool,
    covered: bool,
}

type Pixels = [[u8; 256]; 64];

impl Cursor {
    fn unpack(&mut self, row: &mut [u8; 256], byte: u8) -> bool {
        let at = usize::from(self.at);
        if self.run == 0 {
            self.op = byte >> 6;
            self.run = (byte & 63) + 1;
            let bytes = u16::from(self.run) * 2;
            if self.op == 3 || at + usize::from(bytes) > row.len() {
                return false;
            }
            if self.op == 0 {
                if !self.covered {
                    return false;
                }
                self.at += bytes;
                self.run = 0;
            }
        } else if self.op == 1 {
            row[at] = byte;
            self.at += 1;
            if self.at.is_multiple_of(2) {
                self.run -= 1;
            }
        } else if at.is_multiple_of(2) {
            self.low = byte;
            self.at += 1;
        } else {
            let end = at - 1 + usize::from(self.run) * 2;
            row[at - 1..end]
                .as_chunks_mut::<2>()
                .0
                .fill([self.low, byte]);
            self.at = end as u16;
            self.run = 0;
        }
        true
    }

    fn paint(
        &mut self,
        pixels: &mut Pixels,
        changed: &mut u64,
        mask: u64,
        mut data: &[u8],
        last: bool,
    ) -> bool {
        while !data.is_empty() {
            let Some(row) = pixels.get_mut(usize::from(self.row)) else {
                return false;
            };
            if self.packed {
                if !self.unpack(row, data[0]) {
                    return false;
                }
                data = &data[1..];
            } else {
                let at = usize::from(self.at);
                let n = data.len().min(row.len() - at);
                row[at..at + n].copy_from_slice(&data[..n]);
                self.at += n as u16;
                data = &data[n..];
            }
            if usize::from(self.at) == row.len() {
                let bit = 1u64 << self.row;
                *changed |= bit;
                self.row = (mask & !(bit | (bit - 1))).trailing_zeros() as u8;
                self.at = 0;
            }
        }
        (usize::from(self.row) == pixels.len()) == last
    }
}

#[cfg(not(feature = "full"))]
#[unsafe(no_mangle)]
unsafe extern "C" fn fd_picture(
    cursor: &mut Cursor,
    pixels: &mut Pixels,
    changed: &mut u64,
    mask: &u64,
    data: *const u8,
    len: usize,
    last: bool,
) -> bool {
    let bytes = unsafe { core::slice::from_raw_parts(data, len) };
    cursor.paint(pixels, changed, *mask, bytes, last)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_runs_and_sparse_rows() {
        let mut cursor = Cursor {
            packed: true,
            covered: true,
            ..Cursor::default()
        };
        let mut pixels = [[0x55; 256]; 64];
        let mut changed = 0;
        let mask = 1 | (1 << 63);
        let bytes = [0xbf, 1, 2, 0x3f, 0x40, 3, 4, 0x3e, 0xbf, 5, 6];
        for (i, byte) in bytes.iter().enumerate() {
            let last = i + 1 == bytes.len();
            assert!(cursor.paint(
                &mut pixels,
                &mut changed,
                mask,
                core::slice::from_ref(byte),
                last
            ));
            assert_eq!(
                changed,
                if i < 3 {
                    0
                } else if last {
                    mask
                } else {
                    1
                }
            );
        }
        assert_eq!(&pixels[0][126..130], &[1, 2, 0x55, 0x55]);
        assert_eq!(&pixels[63][..4], &[3, 4, 0x55, 0x55]);
        assert_eq!(&pixels[63][254..], &[5, 6]);
    }
}
