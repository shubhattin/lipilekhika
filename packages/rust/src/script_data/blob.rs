//! The embedded `src/generated/lipi_data.bin` (written by `bun run make-script-data`, see
//! `lipi_script_data/src/lipi_data_bin.ts` for the format), read in place.
//!
//! The records are cast from the bytes: nothing is decoded or copied, and every lookup table
//! (hash tables, char tables, trie transitions) is built ahead of time by the generator. On first
//! use the header and every section are checked once (the texts are UTF-8, every reference is in
//! bounds, every enum byte is valid), and a small table of per-script views (`ScriptData`) is
//! built: that is the only allocation for the data.

use alloc::boxed::Box;
use alloc::vec::Vec;
use bytemuck::{Pod, Zeroable};
use once_cell::race::OnceBox;

use super::char_table::{BLOCK_SIZE, CharIndexTable, CharIndexTableU8, EMPTY, EMPTY_U8};
use super::schema::{
    CheckInEnum, CompactMapEntry, CustomOptionScriptTypeEnum, KramaMeta, ListKind, MapTable,
    ShortText,
};
use super::script_data::{CommonScriptAttr, ScriptData};
use crate::custom_options::CustomOptions;
use crate::scripts::SCRIPTS;

#[cfg(target_endian = "big")]
compile_error!("lipi_data.bin is little-endian: big-endian targets are not supported");

/// The file, aligned to 8 bytes (the sections are cast in place)
#[repr(C, align(8))]
struct Aligned<B: ?Sized>(B);
const BYTES: &[u8] = include_bytes!("../generated/lipi_data.bin");
static LIPI_DATA: &Aligned<[u8]> = &Aligned(*include_bytes!("../generated/lipi_data.bin"));

const MAGIC: &[u8; 8] = b"LIPIDATA";
/// The version of `lipi_data_bin.ts` this reads
const VERSION: u32 = 4;
const SECTION_COUNT: usize = 21;
const HEADER_SIZE: usize = 16 + SECTION_COUNT * 8;

// A stale or foreign `lipi_data.bin` fails the build (the rest is checked on first use).
const _: () = {
    let b = BYTES;
    assert!(b.len() >= HEADER_SIZE, "lipi_data.bin: too short");
    let mut i = 0;
    while i < MAGIC.len() {
        assert!(b[i] == MAGIC[i], "lipi_data.bin: not a lipi data file");
        i += 1;
    }
    assert!(
        u32::from_le_bytes([b[8], b[9], b[10], b[11]]) == VERSION,
        "lipi_data.bin: another format version: run `bun run make-script-data`"
    );
    assert!(
        u32::from_le_bytes([b[12], b[13], b[14], b[15]]) as usize == b.len(),
        "lipi_data.bin: wrong length"
    );
};

/// The sections, in the order of `SECTIONS` of `lipi_data_bin.ts`
mod sec {
    pub const STRS: usize = 0;
    pub const I16S: usize = 1;
    pub const U8S: usize = 2;
    pub const U16S: usize = 3;
    pub const EXTRA_U16_CHARS: usize = 4;
    pub const EXTRA_U16_VALS: usize = 5;
    pub const EXTRA_U8_CHARS: usize = 6;
    pub const EXTRA_U8_VALS: usize = 7;
    pub const REFS: usize = 8;
    pub const KRAMA_META: usize = 9;
    pub const COMPACT_MAPS: usize = 10;
    pub const MAP_TEXT_OFF: usize = 11;
    pub const MAP_TEXT_LEN: usize = 12;
    pub const MAP_KRAMA: usize = 13;
    pub const OV_RECS: usize = 14;
    pub const OV_CHARS: usize = 15;
    pub const OV_TARGETS: usize = 16;
    pub const CUSTOMS: usize = 17;
    pub const SCRIPTS: usize = 18;
    pub const OPTIONS: usize = 19;
    pub const RULES: usize = 20;
}

/// A text or a list: `offset << 8 | length` (length 255: none)
#[repr(transparent)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
pub(crate) struct Ref(u32);

impl Ref {
    #[inline]
    fn get(self) -> Option<(usize, usize)> {
        let len = self.0 & 0xff;
        if len == 0xff {
            None
        } else {
            Some(((self.0 >> 8) as usize, len as usize))
        }
    }
}

/// `offset, count` of the records of a script (or of a hash table in `u8s`)
#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
struct Table {
    off: u32,
    len: u32,
}

impl Table {
    fn range(self) -> core::ops::Range<usize> {
        let off = self.off as usize;
        let end = off
            .checked_add(self.len as usize)
            .expect("lipi_data.bin: a table is out of bounds");
        off..end
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
pub(crate) struct CustomRec {
    text: Ref,
    kind: u8,
    _pad: u8,
    back_ref: i16,
}

/// A [`CharIndexTable`] or [`CharIndexTableU8`]: offsets of its 128-slot tables and flat extra slice
#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
struct CharTableRec {
    ascii: u32,
    primary_block_id: u32,
    primary_block: u32,
    extra: Ref,
}

/// The transitions of a map entry after its first two (`CompactMapEntry::overflow_idx`):
/// `d & OVERFLOW_TABLE` clear, `b` chars at `a` in `ov_chars` (their targets at the same
/// place in `ov_targets`); set, a `CharIndexTableU8` `{ ascii: a, primary_block_id: b,
/// primary_block: c, extra: d & !OVERFLOW_TABLE }`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
pub(crate) struct OverflowRec {
    a: u32,
    b: u32,
    c: u32,
    d: u32,
}

const OVERFLOW_TABLE: u32 = 1 << 31;

impl OverflowRec {
    fn char_table(self) -> CharTableRec {
        CharTableRec {
            ascii: self.a,
            primary_block_id: self.b,
            primary_block: self.c,
            extra: Ref(self.d & !OVERFLOW_TABLE),
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
struct ScriptRec {
    name: Ref,
    id: u8,
    kind: u8,
    schwa_property: u8,
    dead_consonant_sign: i8,
    halant: Ref,
    nuqta: Ref,
    schwa_character: Ref,
    kramas: Table,
    maps: Table,
    typing_maps: Table,
    maps_ov: Table,
    typing_ov: Table,
    customs: Table,
    krama_hash: Table,
    map_hash: Table,
    typing_hash: Table,
    custom_hash: Table,
    krama_chars: CharTableRec,
    combined_chars: CharTableRec,
    typing_combined_chars: CharTableRec,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
struct OptionRec {
    key: Ref,
    from_script_name: Ref,
    from_script_type: u32,
    to_script_name: Ref,
    to_script_type: u32,
    check_in: u32,
    rules: Ref,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
pub(crate) struct RuleRec {
    kind: u32,
    use_replace: u32,
    check_in: u32,
    prev: Ref,
    following: Ref,
    replace_with: Ref,
    to_replace: Ref,
    replace_text: Ref,
}

// The records read in place: their layout is the one of `lipi_data_bin.ts`.
const _: () = {
    use core::mem::{align_of, offset_of, size_of};
    assert!(size_of::<KramaMeta>() == 4 && align_of::<KramaMeta>() <= 8);
    assert!(size_of::<CompactMapEntry>() == 12 && align_of::<CompactMapEntry>() <= 8);
    assert!(offset_of!(CompactMapEntry, t0_char) == 0);
    assert!(offset_of!(CompactMapEntry, t1_char) == 2);
    assert!(offset_of!(CompactMapEntry, t0_target) == 4);
    assert!(offset_of!(CompactMapEntry, t1_target) == 5);
    assert!(offset_of!(CompactMapEntry, overflow_idx) == 6);
    assert!(offset_of!(CompactMapEntry, single_krama) == 7);
    assert!(offset_of!(CompactMapEntry, fallback_krama_idx) == 8);
    assert!(offset_of!(CompactMapEntry, custom_back_ref) == 9);
    assert!(offset_of!(CompactMapEntry, fallback_list_kind) == 10);
    assert!(offset_of!(CompactMapEntry, flags) == 11);
};

// The records read with `bytemuck`: their layout is the one of `lipi_data_bin.ts`.
const _: () = {
    use core::mem::{offset_of, size_of};
    assert!(size_of::<Ref>() == 4);
    assert!(size_of::<Table>() == 8 && offset_of!(Table, len) == 4);
    assert!(size_of::<CustomRec>() == 8);
    assert!(offset_of!(CustomRec, kind) == 4 && offset_of!(CustomRec, back_ref) == 6);
    assert!(size_of::<CharTableRec>() == 16);
    assert!(offset_of!(CharTableRec, primary_block_id) == 4);
    assert!(offset_of!(CharTableRec, primary_block) == 8);
    assert!(offset_of!(CharTableRec, extra) == 12);
    assert!(size_of::<OverflowRec>() == 16);
    assert!(offset_of!(OverflowRec, b) == 4);
    assert!(offset_of!(OverflowRec, c) == 8);
    assert!(offset_of!(OverflowRec, d) == 12);
    assert!(size_of::<ScriptRec>() == 148);
    assert!(offset_of!(ScriptRec, name) == 0);
    assert!(offset_of!(ScriptRec, id) == 4);
    assert!(offset_of!(ScriptRec, kind) == 5);
    assert!(offset_of!(ScriptRec, schwa_property) == 6);
    assert!(offset_of!(ScriptRec, dead_consonant_sign) == 7);
    assert!(offset_of!(ScriptRec, halant) == 8);
    assert!(offset_of!(ScriptRec, nuqta) == 12);
    assert!(offset_of!(ScriptRec, schwa_character) == 16);
    assert!(offset_of!(ScriptRec, kramas) == 20);
    assert!(offset_of!(ScriptRec, maps) == 28);
    assert!(offset_of!(ScriptRec, typing_maps) == 36);
    assert!(offset_of!(ScriptRec, maps_ov) == 44);
    assert!(offset_of!(ScriptRec, typing_ov) == 52);
    assert!(offset_of!(ScriptRec, customs) == 60);
    assert!(offset_of!(ScriptRec, krama_hash) == 68);
    assert!(offset_of!(ScriptRec, map_hash) == 76);
    assert!(offset_of!(ScriptRec, typing_hash) == 84);
    assert!(offset_of!(ScriptRec, custom_hash) == 92);
    assert!(offset_of!(ScriptRec, krama_chars) == 100);
    assert!(offset_of!(ScriptRec, combined_chars) == 116);
    assert!(offset_of!(ScriptRec, typing_combined_chars) == 132);
    assert!(size_of::<OptionRec>() == 28);
    assert!(offset_of!(OptionRec, key) == 0);
    assert!(offset_of!(OptionRec, from_script_name) == 4);
    assert!(offset_of!(OptionRec, from_script_type) == 8);
    assert!(offset_of!(OptionRec, to_script_name) == 12);
    assert!(offset_of!(OptionRec, to_script_type) == 16);
    assert!(offset_of!(OptionRec, check_in) == 20);
    assert!(offset_of!(OptionRec, rules) == 24);
    assert!(size_of::<RuleRec>() == 32);
    assert!(offset_of!(RuleRec, kind) == 0);
    assert!(offset_of!(RuleRec, use_replace) == 4);
    assert!(offset_of!(RuleRec, check_in) == 8);
    assert!(offset_of!(RuleRec, prev) == 12);
    assert!(offset_of!(RuleRec, following) == 16);
    assert!(offset_of!(RuleRec, replace_with) == 20);
    assert!(offset_of!(RuleRec, to_replace) == 24);
    assert!(offset_of!(RuleRec, replace_text) == 28);
};

/// The single `krama` of a map entry that has one (stored inline in `map_krama` as
/// `krama + 1`): `SINGLE_KRAMA[k]` is `k - 1`, so `SINGLE_KRAMA[k..k + 1]` is that list.
static SINGLE_KRAMA: [i16; 256] = {
    let mut t = [0i16; 256];
    let mut i = 0;
    while i < 256 {
        t[i] = i as i16 - 1;
        i += 1;
    }
    t
};
const MAP_KRAMA_NONE: u16 = u16::MAX;
const MAP_KRAMA_REF: u16 = 1 << 15;

/// The pools of the file (shared by every script)
#[derive(Debug)]
pub(crate) struct Pools {
    pub(crate) strs: &'static str,
    i16s: &'static [i16],
    u8s: &'static [u8],
    u16s: &'static [u16],
    extra_u16_chars: &'static [u32],
    extra_u16_vals: &'static [u16],
    extra_u8_chars: &'static [u32],
    extra_u8_vals: &'static [u8],
    refs: &'static [Ref],
    ov_chars: &'static [u32],
    ov_targets: &'static [u8],
    rules: &'static [RuleRec],
}

static POOLS: OnceBox<Pools> = OnceBox::new();

/// The pools of the embedded file (its header and its texts are checked on the first call)
#[inline]
fn get_pools() -> &'static Pools {
    POOLS.get_or_init(|| Box::new(Pools::of(&LIPI_DATA.0)))
}

impl Pools {
    fn of(b: &'static [u8]) -> Pools {
        assert!(
            b.len() >= HEADER_SIZE && &b[..8] == MAGIC,
            "lipi_data.bin: not a lipi data file"
        );
        assert!(
            u32_at(b, 8) == VERSION,
            "lipi_data.bin: wrong format version: run `bun run make-script-data`"
        );
        assert!(
            u32_at(b, 12) as usize == b.len(),
            "lipi_data.bin: wrong length"
        );
        let strs = core::str::from_utf8(section::<u8>(b, sec::STRS))
            .expect("lipi_data.bin: texts are not UTF-8");
        let pools = Pools {
            strs,
            i16s: section(b, sec::I16S),
            u8s: section(b, sec::U8S),
            u16s: section(b, sec::U16S),
            extra_u16_chars: section(b, sec::EXTRA_U16_CHARS),
            extra_u16_vals: section(b, sec::EXTRA_U16_VALS),
            extra_u8_chars: section(b, sec::EXTRA_U8_CHARS),
            extra_u8_vals: section(b, sec::EXTRA_U8_VALS),
            refs: section(b, sec::REFS),
            ov_chars: section(b, sec::OV_CHARS),
            ov_targets: section(b, sec::OV_TARGETS),
            rules: section(b, sec::RULES),
        };
        assert!(
            pools.extra_u16_chars.len() == pools.extra_u16_vals.len()
                && pools.extra_u8_chars.len() == pools.extra_u8_vals.len(),
            "lipi_data.bin: extra char tables are malformed"
        );
        assert!(
            pools.ov_chars.len() == pools.ov_targets.len()
                && pools.ov_chars.iter().all(|&c| char::from_u32(c).is_some()),
            "lipi_data.bin: overflow transitions are malformed"
        );
        pools
    }

    #[inline]
    pub(crate) fn str(&self, r: Ref) -> &'static str {
        self.opt_str(r).unwrap_or_default()
    }

    #[inline]
    pub(crate) fn opt_str(&self, r: Ref) -> Option<&'static str> {
        let (off, len) = r.get()?;
        Some(
            self.strs
                .get(off..off + len)
                .expect("lipi_data.bin: a text is out of bounds"),
        )
    }

    #[inline]
    fn i16s(&self, r: Ref) -> Option<&'static [i16]> {
        let (off, len) = r.get()?;
        Some(&self.i16s[off..off + len])
    }

    #[inline]
    fn refs(&self, r: Ref) -> Option<&'static [Ref]> {
        let (off, len) = r.get()?;
        Some(&self.refs[off..off + len])
    }

    /// 128 `u16` slots at `off` in `u16s`
    fn slots_u16(&self, off: u32) -> &'static [u16; BLOCK_SIZE] {
        let off = off as usize;
        self.u16s
            .get(off..off + BLOCK_SIZE)
            .and_then(|s| s.try_into().ok())
            .expect("lipi_data.bin: a char table is out of bounds")
    }

    /// 128 `u8` slots at `off` in `u8s`
    fn slots_u8(&self, off: u32) -> &'static [u8; BLOCK_SIZE] {
        let off = off as usize;
        self.u8s
            .get(off..off + BLOCK_SIZE)
            .and_then(|s| s.try_into().ok())
            .expect("lipi_data.bin: a char table is out of bounds")
    }

    /// The key of a map entry, read without checking again (this runs for every lookup).
    ///
    /// # Safety
    /// `off, len` must be a `map_text_off`, `map_text_len` pair of the file of `self`: `load`
    /// checked those (`check_texts`) to be in bounds of `strs` and on char boundaries.
    #[inline(always)]
    pub(crate) unsafe fn map_text(&self, off: usize, len: usize) -> &'static str {
        debug_assert!(self.strs.get(off..off + len).is_some());
        // SAFETY: the caller's contract.
        unsafe { self.strs.get_unchecked(off..off + len) }
    }

    /// The `krama` list of a map entry, from its `map_krama` value: `0xFFFF` none, below
    /// `0x8000` a single krama (`krama + 1`), else the index in `refs` of an `i16s` list.
    ///
    /// # Safety
    /// `v` must be a `map_krama` value of the file of `self`: `load` checked those
    /// (`check_texts`): an inline krama is below 256, a list is in bounds of `i16s`.
    #[inline(always)]
    pub(crate) unsafe fn map_krama(&self, v: u16) -> Option<&'static [i16]> {
        if v == MAP_KRAMA_NONE {
            None
        } else if v & MAP_KRAMA_REF == 0 {
            let k = v as usize;
            debug_assert!(k < SINGLE_KRAMA.len());
            // SAFETY: the caller's contract (`k < 256`).
            Some(unsafe { SINGLE_KRAMA.get_unchecked(k..k + 1) })
        } else {
            let r = self.refs[(v & !MAP_KRAMA_REF) as usize];
            let (off, len) = r.get().unwrap_or((0, 0));
            debug_assert!(off + len <= self.i16s.len());
            // SAFETY: the caller's contract (the list is in bounds of `i16s`).
            Some(unsafe { self.i16s.get_unchecked(off..off + len) })
        }
    }

    fn char_table_u16(&'static self, t: CharTableRec) -> CharIndexTable {
        let (extra_chars, extra_vals) = match t.extra.get() {
            Some((off, len)) => (
                self.extra_u16_chars
                    .get(off..off + len)
                    .expect("lipi_data.bin: a char table is out of bounds"),
                self.extra_u16_vals
                    .get(off..off + len)
                    .expect("lipi_data.bin: a char table is out of bounds"),
            ),
            None => (&[][..], &[][..]),
        };
        CharIndexTable {
            ascii: self.slots_u16(t.ascii),
            primary_block: self.slots_u16(t.primary_block),
            primary_block_id: t.primary_block_id,
            extra_chars,
            extra_vals,
        }
    }

    fn char_table_u8(&'static self, t: CharTableRec) -> CharIndexTableU8 {
        let (extra_chars, extra_vals) = match t.extra.get() {
            Some((off, len)) => (
                self.extra_u8_chars
                    .get(off..off + len)
                    .expect("lipi_data.bin: a char table is out of bounds"),
                self.extra_u8_vals
                    .get(off..off + len)
                    .expect("lipi_data.bin: a char table is out of bounds"),
            ),
            None => (&[][..], &[][..]),
        };
        CharIndexTableU8 {
            ascii: self.slots_u8(t.ascii),
            primary_block: self.slots_u8(t.primary_block),
            primary_block_id: t.primary_block_id,
            extra_chars,
            extra_vals,
        }
    }

    /// Validates a combined `CharIndexTable` (`u16`).
    fn check_char_table_u16(
        &'static self,
        t: CharTableRec,
        maps_limit: usize,
        kramas_limit: usize,
    ) {
        // `CharIndexTable::get_raw_brahmic` relies on ASCII (block 0) never being the primary block
        assert!(
            t.primary_block_id != 0,
            "lipi_data.bin: a char table has ASCII as its primary block"
        );
        let ok = |v: u16| {
            v == EMPTY
                || v == super::SKIP_CHAR_TAG
                || if v & super::DIRECT_KRAMA_FLAG != 0 {
                    usize::from(v & !super::DIRECT_KRAMA_FLAG) < kramas_limit
                } else {
                    usize::from(v) < maps_limit
                }
        };
        let table = self.char_table_u16(t);
        assert!(
            table.ascii.iter().all(|&v| ok(v))
                && table.primary_block.iter().all(|&v| ok(v))
                && table.extra_vals.iter().all(|&v| ok(v))
                && table.extra_chars.windows(2).all(|w| w[0] < w[1]),
            "lipi_data.bin: a char table is malformed"
        );
    }

    /// Validates a `CharIndexTableU8` (`u8`).
    fn check_char_table_u8(&'static self, t: CharTableRec, limit: usize) {
        assert!(
            t.primary_block_id != 0,
            "lipi_data.bin: a char table has ASCII as its primary block"
        );
        let ok = |v: u8| v == EMPTY_U8 || usize::from(v) < limit;
        let table = self.char_table_u8(t);
        assert!(
            table.ascii.iter().all(|&v| ok(v))
                && table.primary_block.iter().all(|&v| ok(v))
                && table.extra_vals.iter().all(|&v| ok(v))
                && table.extra_chars.windows(2).all(|w| w[0] < w[1]),
            "lipi_data.bin: a char table is malformed"
        );
    }
}

/// The overflow transitions of a map table (see [`OverflowRec`])
#[derive(Debug, Clone, Copy)]
pub struct Overflow {
    recs: &'static [OverflowRec],
    pools: &'static Pools,
}

impl Overflow {
    /// The target of `ch` in the overflow transitions `idx`
    #[inline(always)]
    pub fn get(&self, idx: usize, ch: char) -> Option<usize> {
        let r = self.recs[idx];
        if r.d & OVERFLOW_TABLE == 0 {
            // at most 4 transitions
            let off = r.a as usize;
            let chars = &self.pools.ov_chars[off..off + r.b as usize];
            let c = ch as u32;
            for (i, &x) in chars.iter().enumerate() {
                if x == c {
                    return Some(self.pools.ov_targets[off + i] as usize);
                }
            }
            None
        } else {
            Self::get_from_table(self.pools, r, ch)
        }
    }

    /// More than 4 transitions (eg `.`, `#`, Gurumukhi `ੱ`): a char table
    #[inline(never)]
    fn get_from_table(pools: &'static Pools, r: OverflowRec, ch: char) -> Option<usize> {
        pools.char_table_u8(r.char_table()).get(ch)
    }
}

/// The key and the `krama` list of the entries of a map
#[derive(Debug, Clone, Copy)]
pub struct Columns {
    text_off: &'static [u16],
    text_len: &'static [u8],
    krama: &'static [u16],
    pools: &'static Pools,
}

impl Columns {
    #[inline(always)]
    pub fn text(&self, i: usize) -> &'static str {
        // SAFETY: the columns are only built by `load`, which checked every `(text_off, text_len)`
        // pair (`check_texts`).
        unsafe {
            self.pools
                .map_text(self.text_off[i] as usize, self.text_len[i] as usize)
        }
    }

    #[inline(always)]
    pub fn krama(&self, i: usize) -> Option<&'static [i16]> {
        // SAFETY: the columns are only built by `load`, which checked every `map_krama` value
        // (`check_texts`).
        unsafe { self.pools.map_krama(self.krama[i]) }
    }
}

/// text -> first index: a hash table of the texts of more than one character or none, one
/// character is looked up in the char tables (of all the texts for the custom chars)
#[derive(Debug, Clone, Copy)]
pub struct TextIndex(&'static [u8]);

impl TextIndex {
    /// The first index whose text (`key(index)`, of `_len` texts) is `text`
    #[inline(always)]
    pub fn find(
        &self,
        text: &str,
        _len: usize,
        key: impl Fn(usize) -> &'static str,
    ) -> Option<usize> {
        hash_lookup(self.0, text, key)
    }
}

/// The lookup of the single character kramas
pub type KramaChars = CharIndexTableU8;

/// The typing map of a script and its characters
#[derive(Debug, Clone, Copy)]
pub struct Typing {
    pub map: MapTable,
    pub chars: CharIndexTable,
}

/// (part of the views built at load)
pub type TypingRef = Typing;

impl Typing {
    #[inline(always)]
    pub fn get(&self) -> &Typing {
        self
    }
}

/// `custom_script_chars_arr` of a script: `(text, kind, back_ref)`
#[derive(Debug, Clone, Copy)]
pub struct CustomChars {
    recs: &'static [CustomRec],
    pools: &'static Pools,
}

impl CustomChars {
    #[inline]
    pub fn len(&self) -> usize {
        self.recs.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.recs.is_empty()
    }

    #[inline]
    pub fn text(&self, i: usize) -> &'static str {
        self.pools.str(self.recs[i].text)
    }

    /// Item `i` (panics if out of bounds)
    #[inline]
    pub fn at(&self, i: usize) -> (&'static str, Option<ListKind>, Option<i16>) {
        let r = self.recs[i];
        (
            self.pools.str(r.text),
            list_kind_of(r.kind),
            opt_i16(r.back_ref),
        )
    }

    pub fn iter(&self) -> impl Iterator<Item = (&'static str, Option<ListKind>, Option<i16>)> + '_ {
        (0..self.len()).map(|i| self.at(i))
    }
}

#[inline]
fn list_kind_of(v: u8) -> Option<ListKind> {
    match v {
        1 => Some(ListKind::Anya),
        2 => Some(ListKind::Vyanjana),
        3 => Some(ListKind::Matra),
        4 => Some(ListKind::Svara),
        _ => None,
    }
}

/// `i16::MIN` is none
#[inline]
fn opt_i16(v: i16) -> Option<i16> {
    if v == i16::MIN { None } else { Some(v) }
}

/// A list of texts in the file (eg. the script names of a custom option)
#[derive(Clone, Copy, Debug)]
pub struct TextList {
    refs: &'static [Ref],
    pools: &'static Pools,
}

impl TextList {
    pub fn iter(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.refs.iter().map(|&r| self.pools.str(r))
    }
}

/// The `to_replace` groups of a `direct_replace` rule (lists of krama indexes)
#[derive(Clone, Copy, Debug)]
pub struct ToReplace {
    refs: &'static [Ref],
    pools: &'static Pools,
}

impl ToReplace {
    pub fn iter(&self) -> impl Iterator<Item = &'static [i16]> + '_ {
        self.refs
            .iter()
            .map(|&r| self.pools.i16s(r).unwrap_or_default())
    }
}

/// A custom transliteration rule
#[derive(Debug, Clone, Copy)]
pub enum Rule {
    ReplacePrevKramaKeys {
        use_replace: Option<bool>,
        prev: &'static [i16],
        following: &'static [i16],
        replace_with: &'static [i16],
        check_in: Option<CheckInEnum>,
    },
    DirectReplace {
        use_replace: Option<bool>,
        to_replace: ToReplace,
        replace_with: &'static [i16],
        replace_text: Option<&'static str>,
        check_in: Option<CheckInEnum>,
    },
}

/// A custom option: the scripts it applies to and its rules
#[derive(Debug, Clone, Copy)]
pub struct CustomOptionInfo {
    #[allow(dead_code)]
    pub key: &'static str,
    pub from_script_name: Option<TextList>,
    pub from_script_type: Option<CustomOptionScriptTypeEnum>,
    pub to_script_name: Option<TextList>,
    pub to_script_type: Option<CustomOptionScriptTypeEnum>,
    rules: &'static [RuleRec],
    pools: &'static Pools,
}

impl CustomOptionInfo {
    /// The rules of the option
    pub fn rules(&self) -> impl Iterator<Item = Rule> + '_ {
        self.rules.iter().map(|r| self.pools.rule(r))
    }
}

impl Pools {
    fn rule(&'static self, r: &RuleRec) -> Rule {
        let use_replace = match r.use_replace {
            1 => Some(false),
            2 => Some(true),
            _ => None,
        };
        let check_in = check_in_of(r.check_in);
        let list = |x: Ref| self.i16s(x).unwrap_or_default();
        if r.kind == 0 {
            Rule::ReplacePrevKramaKeys {
                use_replace,
                prev: list(r.prev),
                following: list(r.following),
                replace_with: list(r.replace_with),
                check_in,
            }
        } else {
            Rule::DirectReplace {
                use_replace,
                to_replace: ToReplace {
                    refs: self.refs(r.to_replace).unwrap_or_default(),
                    pools: self,
                },
                replace_with: list(r.replace_with),
                replace_text: self.opt_str(r.replace_text),
                check_in,
            }
        }
    }
}

fn check_in_of(v: u32) -> Option<CheckInEnum> {
    match v {
        1 => Some(CheckInEnum::Input),
        2 => Some(CheckInEnum::Output),
        _ => None,
    }
}

fn script_type_of(v: u32) -> Option<CustomOptionScriptTypeEnum> {
    match v {
        1 => Some(CustomOptionScriptTypeEnum::Brahmic),
        2 => Some(CustomOptionScriptTypeEnum::Other),
        3 => Some(CustomOptionScriptTypeEnum::All),
        _ => None,
    }
}

/// The data of all scripts and the custom option rules
struct LipiData {
    /// One entry per script, in `script_list.json` order (= `ScriptListEnum` discriminant).
    script_data: Vec<ScriptData>,
    /// In `CustomOptions::KEYS` order (`custom_options.json` order).
    custom_options: Vec<CustomOptionInfo>,
}

static LIPI_DATA_CACHE: OnceBox<LipiData> = OnceBox::new();

/// The data of the script `index` (in script list order)
#[inline]
pub(crate) fn get_script_data(index: usize) -> &'static ScriptData {
    &get_lipi_data().script_data[index]
}

/// In `CustomOptions::KEYS` order
#[inline]
pub(crate) fn get_custom_options() -> &'static [CustomOptionInfo] {
    &get_lipi_data().custom_options
}

/// The data of all scripts (checked and viewed on the first call).
#[inline]
fn get_lipi_data() -> &'static LipiData {
    LIPI_DATA_CACHE.get_or_init(|| Box::new(load(&LIPI_DATA.0, get_pools())))
}

fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}

/// The bytes of section `index` of `b`, as `count` elements of `size` bytes
fn section_bytes(b: &'static [u8], index: usize, size: usize) -> &'static [u8] {
    let off = u32_at(b, 16 + index * 8) as usize;
    let count = u32_at(b, 20 + index * 8) as usize;
    count
        .checked_mul(size)
        .and_then(|n| off.checked_add(n))
        .and_then(|end| b.get(off..end))
        .expect("lipi_data.bin: a section is out of bounds")
}

/// The section `index` of `b` as elements of `T`
fn section<T: Pod>(b: &'static [u8], index: usize) -> &'static [T] {
    bytemuck::try_cast_slice(section_bytes(b, index, core::mem::size_of::<T>()))
        .expect("lipi_data.bin: a section can not be read")
}

/// The section `index` of `b` as elements of `T`, a `#[repr(C)]` record that holds enums:
/// `valid` is checked on the bytes of every element first.
///
/// # Safety
/// `T` must be valid for every element whose bytes pass `valid` (every byte of a field of `T`
/// that is not an enum can be any value, and `valid` checks the enum bytes).
unsafe fn checked_section<T>(
    b: &'static [u8],
    index: usize,
    valid: fn(&[u8]) -> bool,
) -> &'static [T] {
    let size = core::mem::size_of::<T>();
    let bytes = section_bytes(b, index, size);
    assert!(
        (bytes.as_ptr() as usize).is_multiple_of(core::mem::align_of::<T>()),
        "lipi_data.bin: a section is not aligned"
    );
    assert!(
        bytes.chunks_exact(size).all(valid),
        "lipi_data.bin: a section holds an invalid record"
    );
    // SAFETY: `bytes` is `'static`, aligned for `T` and holds `bytes.len() / size` elements of
    // `T`, each valid (the caller's contract, checked by `valid` above).
    unsafe { core::slice::from_raw_parts(bytes.as_ptr().cast::<T>(), bytes.len() / size) }
}

/// Whether `v` is a byte of `Option<ListKind>` (`0` none, `1..=4` the kinds)
fn is_list_kind(v: u8) -> bool {
    v <= 4
}

/// Checks the file `b` and builds the views of its scripts; `pools` must be `Pools::of(b)`.
fn load(b: &'static [u8], pools: &'static Pools) -> LipiData {
    // SAFETY: `CompactMapEntry` is a `#[repr(C)]` record of integers (any bytes)
    // and of `Option<ListKind>` (`0..=4`, see `schema.rs`), whose bytes are checked here.
    let krama_meta: &'static [KramaMeta] = section(b, sec::KRAMA_META);
    assert!(
        krama_meta
            .iter()
            .all(|m| is_list_kind(((m.0 >> 19) & 0x7) as u8)),
        "lipi_data.bin: a section holds an invalid record"
    );
    let compact_maps: &'static [CompactMapEntry] = unsafe {
        checked_section(b, sec::COMPACT_MAPS, |r| {
            is_list_kind(r[10]) && (r[11] & 3) <= 2
        })
    };
    let map_text_off: &'static [u16] = section(b, sec::MAP_TEXT_OFF);
    let map_text_len: &'static [u8] = section(b, sec::MAP_TEXT_LEN);
    let map_krama: &'static [u16] = section(b, sec::MAP_KRAMA);
    let ov_recs: &'static [OverflowRec] = section(b, sec::OV_RECS);
    let customs: &'static [CustomRec] = section(b, sec::CUSTOMS);
    assert!(
        customs.iter().all(|r| is_list_kind(r.kind)),
        "lipi_data.bin: a section holds an invalid record"
    );
    let scripts: &'static [ScriptRec] = section(b, sec::SCRIPTS);
    let options: &'static [OptionRec] = section(b, sec::OPTIONS);

    assert!(
        scripts.len() == SCRIPTS.len(),
        "lipi_data.bin is out of sync with src/scripts.rs"
    );
    check_texts(pools, krama_meta, map_text_off, map_text_len, map_krama);
    for r in customs {
        pools.str(r.text);
    }
    // the krama indexes of a script are used in the other scripts too
    let kramas_count = scripts.first().map_or(0, |s| s.kramas.len as usize);
    assert!(
        scripts
            .iter()
            .all(|s| s.kramas.len as usize == kramas_count)
            && krama_meta
                .iter()
                .all(|m| (m.matra_krama_idx() as isize) < kramas_count as isize),
        "lipi_data.bin: the krama lists differ in length"
    );

    let script_data = scripts
        .iter()
        .zip(SCRIPTS)
        .map(|(s, (name, id))| {
            let script_name = pools.str(s.name);
            assert!(
                script_name == *name && s.id == *id,
                "lipi_data.bin is out of sync with src/scripts.rs"
            );
            let maps = s.maps.range();
            let typing_maps = s.typing_maps.range();
            let maps_overflow = Overflow {
                recs: &ov_recs[s.maps_ov.range()],
                pools,
            };
            let typing_overflow = Overflow {
                recs: &ov_recs[s.typing_ov.range()],
                pools,
            };
            check_map(&compact_maps[maps.clone()], maps_overflow, kramas_count);
            check_map(
                &compact_maps[typing_maps.clone()],
                typing_overflow,
                kramas_count,
            );
            let map_table = |r: core::ops::Range<usize>, overflow: Overflow| MapTable {
                compact: &compact_maps[r.clone()],
                columns: Columns {
                    text_off: &map_text_off[r.clone()],
                    text_len: &map_text_len[r.clone()],
                    krama: &map_krama[r],
                    pools,
                },
                overflow,
            };
            let kramas = &krama_meta[s.kramas.range()];
            let hash = |t: Table, records: usize| {
                let slots = &pools.u8s[t.range()];
                // a power of two in size (`hash_lookup` masks), with an empty slot (a lookup of
                // a text that is not there stops at one)
                assert!(
                    (slots.is_empty() || (slots.len().is_power_of_two() && slots.contains(&0)))
                        && slots.iter().all(|&v| usize::from(v) <= records),
                    "lipi_data.bin: a hash table is malformed"
                );
                TextIndex(slots)
            };
            pools.check_char_table_u8(s.krama_chars, kramas.len());
            pools.check_char_table_u16(s.combined_chars, maps.len(), kramas.len());
            pools.check_char_table_u16(s.typing_combined_chars, typing_maps.len(), kramas.len());
            let halant = pools.str(s.halant);
            let nuqta = pools.opt_str(s.nuqta);
            let schwa_character = pools.str(s.schwa_character);
            let single_char = |text: &str| {
                let mut chars = text.chars();
                match (chars.next(), chars.next()) {
                    (Some(c), None) => c as u32,
                    (None, _) => u32::MAX,
                    _ => panic!("lipi_data.bin: a halant or nuqta is not one character"),
                }
            };
            let common_script_attr = CommonScriptAttr {
                script_name,
                script_id: *id,
                text_to_krama_map: map_table(maps.clone(), maps_overflow),
                typing: Typing {
                    map: map_table(typing_maps.clone(), typing_overflow),
                    chars: pools.char_table_u16(s.typing_combined_chars),
                },
                custom_script_chars_arr: CustomChars {
                    recs: &customs[s.customs.range()],
                    pools,
                },
                krama_text_char_lookup: pools.char_table_u8(s.krama_chars),
                combined_char_lookup: pools.char_table_u16(s.combined_chars),
                krama_index: hash(s.krama_hash, kramas.len()),
                map_index: hash(s.map_hash, maps.len()),
                typing_index: hash(s.typing_hash, typing_maps.len()),
                custom_index: hash(s.custom_hash, s.customs.len as usize),
                dead_consonant_sign_index: usize::try_from(s.dead_consonant_sign).ok(),
                krama_text_blob: pools.strs,
                krama_meta: kramas,
                joiner: ShortText::of(if s.kind == 1 { halant } else { schwa_character })
                    .expect("lipi_data.bin: a halant or inherent vowel is too long"),
                halant_char: single_char(halant),
                nuqta_char: single_char(nuqta.unwrap_or_default()),
                usual_chars: OnceBox::new(),
                utf8_kramas: OnceBox::new(),
                utf16_kramas: OnceBox::new(),
            };
            if s.kind == 1 {
                ScriptData::Brahmic {
                    common_script_attr,
                    schwa_property: s.schwa_property != 0,
                    halant,
                    nuqta,
                }
            } else {
                ScriptData::Other {
                    common_script_attr,
                    schwa_character,
                }
            }
        })
        .collect();

    assert!(
        options.len() == CustomOptions::KEYS.len(),
        "lipi_data.bin is out of sync with src/custom_options.rs"
    );
    let custom_options = options
        .iter()
        .zip(CustomOptions::KEYS)
        .map(|(o, key)| {
            let k = pools.str(o.key);
            assert!(
                k == *key,
                "lipi_data.bin is out of sync with src/custom_options.rs"
            );
            let names = |r: Ref| pools.refs(r).map(|refs| TextList { refs, pools });
            let info = CustomOptionInfo {
                key: k,
                from_script_name: names(o.from_script_name),
                from_script_type: script_type_of(o.from_script_type),
                to_script_name: names(o.to_script_name),
                to_script_type: script_type_of(o.to_script_type),
                rules: match o.rules.get() {
                    Some((off, len)) => pools
                        .rules
                        .get(off..off + len)
                        .expect("lipi_data.bin: the rules of an option are out of bounds"),
                    None => &[],
                },
                pools,
            };
            // every text and list of the option is in bounds (read here once: out of bounds
            // they panic)
            for list in [info.from_script_name, info.to_script_name]
                .into_iter()
                .flatten()
            {
                list.iter().for_each(drop);
            }
            for rule in info.rules() {
                if let Rule::DirectReplace { to_replace, .. } = rule {
                    to_replace.iter().for_each(drop);
                }
            }
            info
        })
        .collect();

    LipiData {
        script_data,
        custom_options,
    }
}

/// What the unchecked reads rely on: the text of every krama (read 8 bytes at a time, the
/// `strs` end with 8 NUL bytes) and of every map key is in bounds of `strs` and on char
/// boundaries, and every `krama` list of a map entry is in bounds.
fn check_texts(
    pools: &Pools,
    krama_meta: &[KramaMeta],
    map_text_off: &[u16],
    map_text_len: &[u8],
    map_krama: &[u16],
) {
    assert!(
        pools.strs.ends_with("\0\0\0\0\0\0\0\0"),
        "lipi_data.bin: the texts do not end with 8 NUL bytes"
    );
    for m in krama_meta {
        let off = m.text_offset();
        // `push_krama_meta_fast` reads 8 bytes at `off` (the text is the first `text_len`)
        assert!(
            pools.strs.get(off..off + m.text_len()).is_some() && off + 8 <= pools.strs.len(),
            "lipi_data.bin: a krama text is out of bounds or not on a char boundary"
        );
    }
    assert!(
        map_text_off.len() == map_text_len.len() && map_text_off.len() == map_krama.len(),
        "lipi_data.bin: the map columns differ in length"
    );
    for (&off, &len) in map_text_off.iter().zip(map_text_len) {
        let off = off as usize;
        assert!(
            pools.strs.get(off..off + len as usize).is_some(),
            "lipi_data.bin: a map key is out of bounds or not on a char boundary"
        );
    }
    for &v in map_krama {
        let ok = if v == MAP_KRAMA_NONE {
            true
        } else if v & MAP_KRAMA_REF == 0 {
            (v as usize) < SINGLE_KRAMA.len()
        } else {
            pools
                .refs
                .get((v & !MAP_KRAMA_REF) as usize)
                .and_then(|r| r.get())
                .is_some_and(|(off, len)| off + len <= pools.i16s.len())
        };
        assert!(ok, "lipi_data.bin: a map krama list is out of bounds");
    }
}

/// The entries `maps` (of one map of a script) are in bounds: their krama indexes are below
/// `kramas_count`, the target of every trie transition is an entry of `maps`, the overflow
/// transitions are in `overflow`.
fn check_map(maps: &[CompactMapEntry], overflow: Overflow, kramas_count: usize) {
    let pools = overflow.pools;
    let target = |t: u8| usize::from(t) < maps.len();
    let krama = |k: i8| (k as isize) < kramas_count as isize;
    for e in maps {
        assert!(
            krama(e.single_krama) && krama(e.fallback_krama_idx),
            "lipi_data.bin: a krama of a map entry is out of bounds"
        );
        let ok = (e.t0_char == CompactMapEntry::NO_CHAR || target(e.t0_target))
            && (e.t1_char == CompactMapEntry::NO_CHAR || target(e.t1_target));
        assert!(ok, "lipi_data.bin: a trie transition is out of bounds");
        if e.overflow_idx == u8::MAX {
            continue;
        }
        let r = *overflow
            .recs
            .get(usize::from(e.overflow_idx))
            .expect("lipi_data.bin: an overflow transition is out of bounds");
        if r.d & OVERFLOW_TABLE == 0 {
            let off = r.a as usize;
            let targets = off
                .checked_add(r.b as usize)
                .and_then(|end| pools.ov_targets.get(off..end))
                .expect("lipi_data.bin: overflow transitions are out of bounds");
            assert!(
                targets.iter().all(|&t| target(t)),
                "lipi_data.bin: an overflow transition is out of bounds"
            );
        } else {
            pools.check_char_table_u8(r.char_table(), maps.len());
        }
    }
}

/// The hash of the lookup tables (the same as `hashText` of `lipi_data_bin.ts`)
#[inline]
fn hash_text(bytes: &[u8]) -> u32 {
    let mut h: u32 = 0x811c_9dc5 ^ bytes.len() as u32;
    let (chunks, rest) = bytes.as_chunks::<4>();
    for c in chunks {
        h = (h ^ u32::from_le_bytes(*c))
            .rotate_left(13)
            .wrapping_mul(0x9e37_79b1);
    }
    // the last 1 to 3 bytes, zero padded (built here: a `copy_from_slice` of a variable length
    // is a call to `memcpy`, a byte loop on WASM)
    let last = match *rest {
        [] => None,
        [a] => Some(u32::from(a)),
        [a, b] => Some(u32::from_le_bytes([a, b, 0, 0])),
        [a, b, c, ..] => Some(u32::from_le_bytes([a, b, c, 0])),
    };
    if let Some(last) = last {
        h = (h ^ last).rotate_left(13).wrapping_mul(0x9e37_79b1);
    }
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^ (h >> 13)
}

/// `a == b` for the short texts of the lookups, without a call to `memcmp` (on WASM it is a
/// byte loop): the lengths, then two overlapping words of the texts.
#[inline(always)]
fn text_eq(a: &[u8], b: &[u8]) -> bool {
    let len = a.len();
    if len != b.len() {
        return false;
    }
    let word = |s: &[u8], at: usize| u32::from_le_bytes([s[at], s[at + 1], s[at + 2], s[at + 3]]);
    let dword = |s: &[u8], at: usize| u64::from(word(s, at)) | u64::from(word(s, at + 4)) << 32;
    match len {
        0 => true,
        1..4 => a[0] == b[0] && a[len / 2] == b[len / 2] && a[len - 1] == b[len - 1],
        4..=8 => word(a, 0) == word(b, 0) && word(a, len - 4) == word(b, len - 4),
        9..=16 => dword(a, 0) == dword(b, 0) && dword(a, len - 8) == dword(b, len - 8),
        _ => a == b,
    }
}

/// The first index whose text (`key(index)`) is `text`, in the hash table `slots`
#[inline]
fn hash_lookup(slots: &[u8], text: &str, key: impl Fn(usize) -> &'static str) -> Option<usize> {
    let mask = slots.len().checked_sub(1)?;
    let mut i = hash_text(text.as_bytes()) as usize & mask;
    loop {
        // SAFETY: `slots` is not empty (`mask` exists), so every `i & mask` (all `i` here) is
        // below `slots.len()`.
        let v = unsafe { *slots.get_unchecked(i) };
        if v == 0 {
            return None;
        }
        let idx = usize::from(v - 1);
        if text_eq(key(idx).as_bytes(), text.as_bytes()) {
            return Some(idx);
        }
        i = (i + 1) & mask;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_text_matches_the_generator() {
        // the values of `hashText` of lipi_data_bin.ts (the lookup tables are built with it)
        for (text, hash) in [
            ("", 0x5db4_a501),
            ("a", 0xa6ee_99dd),
            ("kSh", 0x562b_8cf1),
            ("क", 0x2d20_12ca),
            ("क्ष", 0xfce5_db01),
            ("abcdefgh", 0xac45_4285),
            ("𑀓", 0x9ed3_c981),
            ("all_to_normal:replace_avagraha_with_a", 0x0c02_90a1),
        ] {
            assert_eq!(hash_text(text.as_bytes()), hash, "{text:?}");
        }
    }

    #[test]
    fn the_data_loads() {
        let data = get_lipi_data();
        assert_eq!(data.script_data.len(), SCRIPTS.len());
        assert_eq!(data.custom_options.len(), CustomOptions::KEYS.len());
    }

    // The checks of `load`, on damaged copies of the file: each must stop at load.

    /// A copy of the file (8-byte aligned, leaked), changed by `f`
    fn damaged(f: impl FnOnce(&mut [u8])) -> &'static [u8] {
        let n = BYTES.len();
        let words: &'static mut [u64] = Vec::leak(alloc::vec![0u64; n.div_ceil(8)]);
        let bytes = &mut bytemuck::cast_slice_mut::<u64, u8>(words)[..n];
        bytes.copy_from_slice(BYTES);
        f(bytes);
        bytes
    }

    fn load_damaged(f: impl FnOnce(&mut [u8])) -> LipiData {
        let b = damaged(f);
        load(b, Box::leak(Box::new(Pools::of(b))))
    }

    /// `offset, count` of section `index`
    fn section_at(b: &[u8], index: usize) -> (usize, usize) {
        (
            u32_at(b, 16 + index * 8) as usize,
            u32_at(b, 20 + index * 8) as usize,
        )
    }

    fn set_u16(b: &mut [u8], at: usize, v: u16) {
        b[at..at + 2].copy_from_slice(&v.to_le_bytes());
    }

    #[test]
    fn an_unchanged_copy_loads() {
        let data = load_damaged(|_| {});
        assert_eq!(data.script_data.len(), SCRIPTS.len());
    }

    #[test]
    #[should_panic(expected = "not a lipi data file")]
    fn another_magic_is_refused() {
        load_damaged(|b| b[0] = b'X');
    }

    #[test]
    #[should_panic(expected = "format version")]
    fn another_version_is_refused() {
        load_damaged(|b| b[8] = 99);
    }

    #[test]
    #[should_panic(expected = "wrong length")]
    fn a_truncated_file_is_refused() {
        let b = damaged(|_| {});
        let b = &b[..b.len() - 8];
        load(b, Box::leak(Box::new(Pools::of(b))));
    }

    #[test]
    #[should_panic(expected = "out of bounds")]
    fn a_section_out_of_bounds_is_refused() {
        // `count * size` past the end (and past `u32` on 32-bit targets)
        load_damaged(|b| b[20 + sec::I16S * 8..24 + sec::I16S * 8].fill(0xff));
    }

    #[test]
    #[should_panic(expected = "invalid record")]
    fn an_invalid_enum_byte_is_refused() {
        load_damaged(|b| {
            let (off, _) = section_at(b, sec::KRAMA_META);
            // kind lives in bits 19..22 of KramaMeta (u32): set kind = 7 (invalid)
            let v = u32_at(b, off) | (7 << 19);
            b[off..off + 4].copy_from_slice(&v.to_le_bytes());
        });
    }

    #[test]
    #[should_panic(expected = "a krama text is out of bounds")]
    fn a_krama_text_in_the_trailing_nul_bytes_is_refused() {
        // its 8-byte read would end past `strs`
        load_damaged(|b| {
            let (_, strs_len) = section_at(b, sec::STRS);
            let (off, _) = section_at(b, sec::KRAMA_META);
            let packed = (strs_len - 3) as u32;
            b[off..off + 4].copy_from_slice(&packed.to_le_bytes());
        });
    }

    #[test]
    #[should_panic(expected = "a map krama list is out of bounds")]
    fn an_inline_krama_past_the_table_is_refused() {
        load_damaged(|b| {
            let (off, _) = section_at(b, sec::MAP_KRAMA);
            set_u16(b, off, 300);
        });
    }

    #[test]
    #[should_panic(expected = "a hash table is malformed")]
    fn a_full_hash_table_is_refused() {
        // a lookup of a missing text would never stop
        load_damaged(|b| {
            let (scripts, count) = section_at(b, sec::SCRIPTS);
            let (u8s, _) = section_at(b, sec::U8S);
            let map_hash = (0..count)
                .map(|i| scripts + i * 148 + 76)
                .map(|at| (u32_at(b, at) as usize, u32_at(b, at + 4) as usize))
                .find(|&(_, len)| len > 0)
                .unwrap();
            for i in 0..map_hash.1 {
                let at = u8s + map_hash.0 + i;
                if b[at] == 0 {
                    b[at] = 1;
                }
            }
        });
    }

    #[test]
    #[should_panic(expected = "a trie transition is out of bounds")]
    fn a_trie_target_out_of_bounds_is_refused() {
        load_damaged(|b| {
            let (off, count) = section_at(b, sec::COMPACT_MAPS);
            let at = (0..count)
                .map(|i| off + i * 12)
                .find(|&at| u16::from_le_bytes([b[at], b[at + 1]]) != CompactMapEntry::NO_CHAR)
                .unwrap();
            b[at + 4] = 0xf0;
        });
    }
}
