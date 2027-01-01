use super::{
    auth::{Key, hash},
    film::{Film, id},
    le32,
};
use alloc::{format, string::String};
const SECTOR: usize = 4096;
const SHELF: usize = 768 * 1024;
pub const MAX: usize = SHELF - SECTOR;

use super::driver::{fd_erase, fd_map, fd_partition, fd_write};
#[derive(Default)]
pub struct Shelves {
    base: *const u8,
    slots: [Option<(u32, usize)>; 2],
    loading: Option<Load>,
    newest: usize,
    pub list: String,
}
struct Load {
    slot: usize,
    wanted: usize,
    got: usize,
    hash: Key,
}
#[derive(PartialEq, Debug)]
pub enum Status {
    Stored,
    Damaged,
    Unreadable,
}
impl Shelves {
    pub fn start(&mut self) -> bool {
        self.stop();
        let (mut address, mut bytes, mut encrypted) = (0, 0, false);
        if !unsafe { fd_partition(&mut address, &mut bytes, &mut encrypted) }
            || encrypted
            || (bytes as usize) < 2 * SHELF
            || !(address as usize).is_multiple_of(SECTOR)
        {
            return false;
        }
        self.base = unsafe { fd_map(2 * SHELF) };
        if !self.ready() {
            return false;
        }
        self.look(0);
        self.look(1);
        self.relist();
        true
    }
    pub fn stop(&mut self) {
        self.base = core::ptr::null();
        self.slots = [None; 2];
        self.loading = None;
        self.list.clear();
    }
    pub fn ready(&self) -> bool {
        !self.base.is_null()
    }
    fn bytes(&self, slot: usize) -> &[u8] {
        assert!(self.ready() && slot < 2);
        unsafe { core::slice::from_raw_parts(self.base.add(slot * SHELF), SHELF) }
    }
    fn check(&self, slot: usize, size: usize, key: &Key) -> Status {
        if size > MAX {
            return Status::Damaged;
        }
        let body = &self.bytes(slot)[SECTOR..SECTOR + size];
        if hash(body) != Some(*key) {
            return Status::Damaged;
        }
        if Film::read(body).is_some() {
            Status::Stored
        } else {
            Status::Unreadable
        }
    }
    fn look(&mut self, slot: usize) {
        let label = &self.bytes(slot)[..40];
        let size = le32(&label[4..]) as usize;
        let key: Key = label[8..].try_into().unwrap();
        self.slots[slot] = (&label[..4] == b"FDF1"
            && self.check(slot, size, &key) == Status::Stored)
            .then_some((id(&key), size))
    }
    fn relist(&mut self) {
        self.list.clear();
        for (id, _) in self.slots.iter().flatten() {
            if !self.list.is_empty() {
                self.list.push(',')
            }
            self.list += &format!("{id:08x}");
        }
    }
    pub fn find(&self, wanted: u32) -> Option<Film<'_>> {
        if wanted == 0 {
            return None;
        }
        let (slot, size) =
            self.slots.iter().enumerate().find_map(|(i, entry)| {
                entry.filter(|(id, _)| *id == wanted).map(|(_, n)| (i, n))
            })?;
        let body = &self.bytes(slot)[SECTOR..SECTOR + size];
        Some(Film {
            body,
            frames: super::le16(&body[2..]),
            rate: body[1],
        })
    }
    pub fn begin(&mut self, key: Key, size: usize, keep: u32) -> bool {
        self.loading = None;
        if !self.ready() || size == 0 || size > MAX {
            return false;
        }
        let mut slot = self.newest ^ 1;
        if self.slots[slot].is_some() && self.slots[self.newest].is_none() {
            slot = self.newest
        }
        if keep != 0 && self.slots[slot].is_some_and(|s| s.0 == keep) {
            slot ^= 1
        }
        self.slots[slot] = None;
        self.relist();
        if !unsafe { fd_erase(slot * SHELF, SECTOR) } {
            return false;
        }
        self.loading = Some(Load {
            slot,
            wanted: size,
            got: 0,
            hash: key,
        });
        true
    }
    pub fn add(&mut self, mut data: &[u8]) -> bool {
        let Some(mut load) = self.loading.take() else {
            return false;
        };
        if data.len() > load.wanted - load.got {
            return false;
        }
        while !data.is_empty() {
            let at = load.slot * SHELF + SECTOR + load.got;
            let n = (SECTOR - load.got % SECTOR).min(data.len());
            if load.got % SECTOR == 0 && !unsafe { fd_erase(at, SECTOR) }
                || !unsafe { fd_write(at, data.as_ptr(), n) }
            {
                return false;
            }
            data = &data[n..];
            load.got += n;
        }
        self.loading = Some(load);
        true
    }
    pub fn finish(&mut self) -> Status {
        let Some(load) = self.loading.take() else {
            return Status::Damaged;
        };
        if load.got != load.wanted {
            return Status::Damaged;
        }
        let state = self.check(load.slot, load.wanted, &load.hash);
        if state != Status::Stored {
            return state;
        }
        let mut label = [0; 40];
        label[..4].copy_from_slice(b"FDF1");
        label[4..8].copy_from_slice(&(load.wanted as u32).to_le_bytes());
        label[8..].copy_from_slice(&load.hash);
        if !unsafe { fd_write(load.slot * SHELF, label.as_ptr(), label.len()) } {
            return Status::Damaged;
        }
        self.look(load.slot);
        self.newest = load.slot;
        self.relist();
        if self.slots[load.slot].is_some() {
            Status::Stored
        } else {
            Status::Damaged
        }
    }
}
