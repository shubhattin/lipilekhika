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

use super::char_table::{BLOCK_SIZE, CharIndexTable, EMPTY};
use super::schema::{
    CheckInEnum, CompactMapEntry, CustomOptionScriptTypeEnum, KramaMeta, ListMeta, MapTable,
};
use super::script_data::{CommonScriptAttr, ScriptData};
use crate::custom_options::CustomOptions;
use crate::scripts::SCRIPTS;

#[cfg(target_endian = "big")]
compile_error!("lipi_data.bin is little-endian: big-endian targets are not supported");

/// The file, aligned to 8 bytes (the sections are cast in place)
#[repr(C, align(8))]
struct Aligned<B: ?Sized>(B);
static LIPI_DATA: &Aligned<[u8]> = &Aligned(*include_bytes!("../generated/lipi_data.bin"));

const MAGIC: &[u8; 8] = b"LIPIDATA";
/// The version of `lipi_data_bin.ts` this reads
const VERSION: u32 = 2;
const SECTION_COUNT: usize = 18;
const HEADER_SIZE: usize = 16 + SECTION_COUNT * 8;

/// The sections, in the order of `SECTIONS` of `lipi_data_bin.ts`
mod sec {
    pub const STRS: usize = 0;
    pub const I16S: usize = 1;
    pub const U16S: usize = 2;
    pub const REFS: usize = 3;
    pub const KRAMA_META: usize = 4;
    pub const LIST_META: usize = 5;
    pub const COMPACT_MAPS: usize = 6;
    pub const MAP_TEXT_OFF: usize = 7;
    pub const MAP_TEXT_LEN: usize = 8;
    pub const MAP_KRAMA: usize = 9;
    pub const OV_RECS: usize = 10;
    pub const OV_CHARS: usize = 11;
    pub const OV_TARGETS: usize = 12;
    pub const CUSTOMS: usize = 13;
    pub const BLOCKS: usize = 14;
    pub const SCRIPTS: usize = 15;
    pub const OPTIONS: usize = 16;
    pub const RULES: usize = 17;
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

/// `offset, count` of the records of a script (or of a hash table in `u16s`)
#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
struct Table {
    off: u32,
    len: u32,
}

impl Table {
    fn range(self) -> core::ops::Range<usize> {
        self.off as usize..self.off as usize + self.len as usize
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
pub(crate) struct CustomRec {
    text: Ref,
    list_ref: i16,
    back_ref: i16,
}

/// A 128-codepoint block of a char table
#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
pub(crate) struct BlockRec {
    pub(crate) id: u32,
    /// offset of the 128 slots in `u16s`
    pub(crate) values: u32,
}

/// A [`CharIndexTable`]: offsets of its 128-slot tables in `u16s`, its other blocks in `blocks`
#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
struct CharTableRec {
    ascii: u32,
    primary_block_id: u32,
    primary_block: u32,
    extra_blocks: Ref,
}

/// The transitions of a map entry after its first two (`CompactMapEntry::overflow_idx`):
/// `d & OVERFLOW_TABLE` clear, `b` chars at `a` in `ov_chars` (their targets at the same
/// place in `ov_targets`); set, a char table `{ ascii: a, primary_block_id: b,
/// primary_block: c, extra_blocks: d & !OVERFLOW_TABLE }`.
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
            extra_blocks: Ref(self.d & !OVERFLOW_TABLE),
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Zeroable, Pod)]
struct ScriptRec {
    name: Ref,
    id: u32,
    kind: u32,
    schwa_property: u32,
    halant: Ref,
    nuqta: Ref,
    schwa_character: Ref,
    dead_consonant_sign: i32,
    kramas: Table,
    maps: Table,
    typing_maps: Table,
    ov_recs: Table,
    customs: Table,
    lists: Table,
    krama_hash: Table,
    map_hash: Table,
    typing_hash: Table,
    custom_hash: Table,
    krama_chars: CharTableRec,
    map_chars: CharTableRec,
    typing_chars: CharTableRec,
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

// The records read in place without `bytemuck` (they hold enums): their layout is the one of
// `lipi_data_bin.ts`.
const _: () = {
    use core::mem::{align_of, offset_of, size_of};
    assert!(size_of::<KramaMeta>() == 8 && align_of::<KramaMeta>() <= 8);
    assert!(offset_of!(KramaMeta, text_offset) == 0);
    assert!(offset_of!(KramaMeta, text_len) == 2);
    assert!(offset_of!(KramaMeta, kind) == 3);
    assert!(offset_of!(KramaMeta, matra_krama_idx) == 4);
    assert!(offset_of!(KramaMeta, flags) == 6);
    assert!(size_of::<ListMeta>() == 4 && align_of::<ListMeta>() <= 8);
    assert!(offset_of!(ListMeta, kind) == 0);
    assert!(offset_of!(ListMeta, matra_krama_idx) == 2);
    assert!(size_of::<CompactMapEntry>() == 24 && align_of::<CompactMapEntry>() <= 8);
    assert!(offset_of!(CompactMapEntry, t0_char) == 0);
    assert!(offset_of!(CompactMapEntry, t1_char) == 4);
    assert!(offset_of!(CompactMapEntry, t0_target) == 8);
    assert!(offset_of!(CompactMapEntry, t1_target) == 10);
    assert!(offset_of!(CompactMapEntry, overflow_idx) == 12);
    assert!(offset_of!(CompactMapEntry, single_krama) == 14);
    assert!(offset_of!(CompactMapEntry, fallback_list_ref) == 16);
    assert!(offset_of!(CompactMapEntry, fallback_krama_idx) == 18);
    assert!(offset_of!(CompactMapEntry, custom_back_ref) == 20);
    assert!(offset_of!(CompactMapEntry, krama_kind) == 22);
    assert!(offset_of!(CompactMapEntry, flags) == 23);
    assert!(size_of::<ScriptRec>() == 192);
    assert!(size_of::<OptionRec>() == 28);
    assert!(size_of::<RuleRec>() == 32);
    assert!(size_of::<OverflowRec>() == 16);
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
    pub(crate) u16s: &'static [u16],
    refs: &'static [Ref],
    blocks: &'static [BlockRec],
    ov_chars: &'static [u32],
    ov_targets: &'static [u16],
    rules: &'static [RuleRec],
}

static POOLS: OnceBox<Pools> = OnceBox::new();

/// The pools of the embedded file (its header and its texts are checked on the first call)
#[inline]
pub(crate) fn get_pools() -> &'static Pools {
    POOLS.get_or_init(|| Box::new(Pools::of(&LIPI_DATA.0)))
}

impl Pools {
    fn of(b: &'static [u8]) -> Pools {
        assert!(
            b.len() >= HEADER_SIZE && &b[..8] == MAGIC,
            "lipi_data.bin: not a lipi data file"
        );
        assert_eq!(
            u32_at(b, 8),
            VERSION,
            "lipi_data.bin: format version {} (this reads {VERSION}): run `bun run make-script-data`",
            u32_at(b, 8)
        );
        assert_eq!(
            u32_at(b, 12) as usize,
            b.len(),
            "lipi_data.bin: wrong length"
        );
        let strs = core::str::from_utf8(section::<u8>(b, sec::STRS))
            .expect("lipi_data.bin: texts are not UTF-8");
        let pools = Pools {
            strs,
            i16s: section(b, sec::I16S),
            u16s: section(b, sec::U16S),
            refs: section(b, sec::REFS),
            blocks: section(b, sec::BLOCKS),
            ov_chars: section(b, sec::OV_CHARS),
            ov_targets: section(b, sec::OV_TARGETS),
            rules: section(b, sec::RULES),
        };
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
        Some(&self.strs[off..off + len])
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

    #[inline]
    fn blocks(&self, r: Ref) -> &'static [BlockRec] {
        match r.get() {
            Some((off, len)) => &self.blocks[off..off + len],
            None => &[],
        }
    }

    /// 128 slots at `off` in `u16s`
    fn slots(&self, off: u32) -> &'static [u16; BLOCK_SIZE] {
        let off = off as usize;
        self.u16s
            .get(off..off + BLOCK_SIZE)
            .and_then(|s| s.try_into().ok())
            .expect("lipi_data.bin: a char table is out of bounds")
    }

    /// The key of a map entry: checked at load (`check_maps`) to be in bounds of `strs` and on
    /// char boundaries, so it is read without checking again (this runs for every lookup).
    #[inline(always)]
    pub(crate) fn map_text(&self, off: usize, len: usize) -> &'static str {
        debug_assert!(self.strs.get(off..off + len).is_some());
        // SAFETY: `check_maps` checked at load that `off..off + len` of every map key is in
        // bounds of `strs` (a `&'static str`) and that both ends are char boundaries.
        unsafe { self.strs.get_unchecked(off..off + len) }
    }

    /// The `krama` list of a map entry, from its `map_krama` value: `0xFFFF` none, below
    /// `0x8000` a single krama (`krama + 1`), else the index in `refs` of an `i16s` list.
    /// Checked at load (`check_maps`).
    #[inline(always)]
    pub(crate) fn map_krama(&self, v: u16) -> Option<&'static [i16]> {
        if v == MAP_KRAMA_NONE {
            None
        } else if v & MAP_KRAMA_REF == 0 {
            let k = v as usize;
            debug_assert!(k < SINGLE_KRAMA.len());
            // SAFETY: `check_maps` checked at load that every inline krama is below 256.
            Some(unsafe { SINGLE_KRAMA.get_unchecked(k..k + 1) })
        } else {
            let r = self.refs[(v & !MAP_KRAMA_REF) as usize];
            let (off, len) = r.get().unwrap_or((0, 0));
            debug_assert!(off + len <= self.i16s.len());
            // SAFETY: `check_maps` checked at load that the list of every `refs` entry a map
            // entry points to is in bounds of `i16s`.
            Some(unsafe { self.i16s.get_unchecked(off..off + len) })
        }
    }

    fn char_table(&'static self, t: CharTableRec) -> CharIndexTable {
        CharIndexTable {
            ascii: self.slots(t.ascii),
            primary_block: self.slots(t.primary_block),
            primary_block_id: t.primary_block_id,
            extra_blocks: self.blocks(t.extra_blocks),
        }
    }

    /// Every slot of a char table is in bounds, and its values are below `records` (or tags)
    fn check_char_table(&'static self, t: CharTableRec, ok: impl Fn(u16) -> bool) {
        let table = self.char_table(t);
        let mut slots = table.ascii.iter().chain(table.primary_block.iter());
        assert!(
            slots.all(|&v| v == EMPTY || ok(v)),
            "lipi_data.bin: a char table is malformed"
        );
        for b in table.extra_blocks {
            assert!(
                self.slots(b.values).iter().all(|&v| v == EMPTY || ok(v)),
                "lipi_data.bin: a char table block is malformed"
            );
        }
    }
}

/// The overflow transitions of the map entries of a script (see [`OverflowRec`])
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
            self.get_from_table(r, ch)
        }
    }

    /// More than 4 transitions (eg `.`, `#`, Gurumukhi `ੱ`): a char table
    #[inline(never)]
    fn get_from_table(&self, r: OverflowRec, ch: char) -> Option<usize> {
        self.pools.char_table(r.char_table()).get(ch)
    }
}

/// `custom_script_chars_arr` of a script: `(text, list_ref, back_ref)`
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
    pub fn at(&self, i: usize) -> (&'static str, Option<i16>, Option<i16>) {
        let r = self.recs[i];
        (
            self.pools.str(r.text),
            opt_i16(r.list_ref),
            opt_i16(r.back_ref),
        )
    }

    pub fn iter(&self) -> impl Iterator<Item = (&'static str, Option<i16>, Option<i16>)> + '_ {
        (0..self.len()).map(|i| self.at(i))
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
    pub key: &'static str,
    pub from_script_name: Option<TextList>,
    pub from_script_type: Option<CustomOptionScriptTypeEnum>,
    pub to_script_name: Option<TextList>,
    pub to_script_type: Option<CustomOptionScriptTypeEnum>,
    #[allow(dead_code)]
    pub check_in: CheckInEnum,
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
pub(crate) struct LipiData {
    /// One entry per script, in `script_list.json` order (= `ScriptListEnum` discriminant).
    pub(crate) script_data: Vec<ScriptData>,
    /// In `CustomOptions::KEYS` order (`custom_options.json` order).
    pub(crate) custom_options: Vec<CustomOptionInfo>,
}

static LIPI_DATA_CACHE: OnceBox<LipiData> = OnceBox::new();

/// The data of all scripts (checked and viewed on the first call).
#[inline]
pub(crate) fn get_lipi_data() -> &'static LipiData {
    LIPI_DATA_CACHE.get_or_init(|| Box::new(load(&LIPI_DATA.0)))
}

fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}

/// The bytes of section `index` of `b`, as `count` elements of `size` bytes
fn section_bytes(b: &'static [u8], index: usize, size: usize) -> &'static [u8] {
    let off = u32_at(b, 16 + index * 8) as usize;
    let count = u32_at(b, 20 + index * 8) as usize;
    b.get(off..off + count * size)
        .unwrap_or_else(|| panic!("lipi_data.bin: section {index} is out of bounds"))
}

/// The section `index` of `b` as elements of `T`
fn section<T: Pod>(b: &'static [u8], index: usize) -> &'static [T] {
    bytemuck::try_cast_slice(section_bytes(b, index, core::mem::size_of::<T>()))
        .unwrap_or_else(|e| panic!("lipi_data.bin: section {index} can not be read: {e:?}"))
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
    valid: impl Fn(&[u8]) -> bool,
) -> &'static [T] {
    let size = core::mem::size_of::<T>();
    let bytes = section_bytes(b, index, size);
    assert!(
        (bytes.as_ptr() as usize).is_multiple_of(core::mem::align_of::<T>()),
        "lipi_data.bin: section {index} is not aligned"
    );
    assert!(
        bytes.chunks_exact(size).all(valid),
        "lipi_data.bin: section {index} holds an invalid record"
    );
    // SAFETY: `bytes` is `'static`, aligned for `T` and holds `bytes.len() / size` elements of
    // `T`, each valid (the caller's contract, checked by `valid` above).
    unsafe { core::slice::from_raw_parts(bytes.as_ptr().cast::<T>(), bytes.len() / size) }
}

/// Whether `v` is a byte of `Option<ListKind>` (`0` none, `1..=4` the kinds)
fn is_list_kind(v: u8) -> bool {
    v <= 4
}

fn load(b: &'static [u8]) -> LipiData {
    let pools = get_pools();
    // SAFETY: `KramaMeta`, `ListMeta` and `CompactMapEntry` are `#[repr(C)]` records of integers
    // (any bytes) and of `Option<ListKind>` (`0..=4`, see `schema.rs`) / `KramaKind` (`0..=2`),
    // whose bytes are checked here (their offsets are asserted above).
    let krama_meta: &'static [KramaMeta] =
        unsafe { checked_section(b, sec::KRAMA_META, |r| is_list_kind(r[3])) };
    let list_meta: &'static [ListMeta] =
        unsafe { checked_section(b, sec::LIST_META, |r| is_list_kind(r[0])) };
    let compact_maps: &'static [CompactMapEntry] =
        unsafe { checked_section(b, sec::COMPACT_MAPS, |r| r[22] <= 2) };
    let map_text_off: &'static [u16] = section(b, sec::MAP_TEXT_OFF);
    let map_text_len: &'static [u8] = section(b, sec::MAP_TEXT_LEN);
    let map_krama: &'static [u16] = section(b, sec::MAP_KRAMA);
    let ov_recs: &'static [OverflowRec] = section(b, sec::OV_RECS);
    let customs: &'static [CustomRec] = section(b, sec::CUSTOMS);
    let scripts: &'static [ScriptRec] = section(b, sec::SCRIPTS);
    let options: &'static [OptionRec] = section(b, sec::OPTIONS);

    assert_eq!(
        scripts.len(),
        SCRIPTS.len(),
        "lipi_data.bin is out of sync with src/scripts.rs"
    );
    check_texts(pools, krama_meta, map_text_off, map_text_len, map_krama);
    for r in customs {
        pools.str(r.text);
    }
    for r in ov_recs {
        if r.d & OVERFLOW_TABLE == 0 {
            assert!(
                (r.a as usize + r.b as usize) <= pools.ov_chars.len(),
                "lipi_data.bin: overflow transitions are out of bounds"
            );
        } else {
            pools.check_char_table(r.char_table(), |_| true);
        }
    }

    let script_data = scripts
        .iter()
        .zip(SCRIPTS)
        .map(|(s, (name, id))| {
            let script_name = pools.str(s.name);
            assert!(
                script_name == *name && s.id == u32::from(*id),
                "lipi_data.bin is out of sync with src/scripts.rs"
            );
            let maps = s.maps.range();
            let typing_maps = s.typing_maps.range();
            let overflow = Overflow {
                recs: &ov_recs[s.ov_recs.range()],
                pools,
            };
            let map_table = |r: core::ops::Range<usize>| MapTable {
                compact: &compact_maps[r.clone()],
                text_off: &map_text_off[r.clone()],
                text_len: &map_text_len[r.clone()],
                krama: &map_krama[r],
                overflow,
                pools,
            };
            let kramas = &krama_meta[s.kramas.range()];
            let hash = |t: Table, records: usize| {
                let slots = &pools.u16s[t.range()];
                assert!(
                    (slots.is_empty() || slots.len().is_power_of_two())
                        && slots.iter().all(|&v| usize::from(v) <= records),
                    "lipi_data.bin: a hash table is malformed"
                );
                slots
            };
            let below = |n: usize| move |v: u16| usize::from(v) < n;
            // the combined tables: skip chars, map indexes and tagged krama indexes
            let combined = |v: u16| v == super::SKIP_CHAR_TAG || v & super::DIRECT_KRAMA_FLAG != 0;
            pools.check_char_table(s.krama_chars, below(kramas.len()));
            pools.check_char_table(s.map_chars, below(maps.len()));
            pools.check_char_table(s.typing_chars, below(typing_maps.len()));
            pools.check_char_table(s.combined_chars, |v| combined(v) || below(maps.len())(v));
            pools.check_char_table(s.typing_combined_chars, |v| {
                combined(v) || below(typing_maps.len())(v)
            });
            let common_script_attr = CommonScriptAttr {
                script_name,
                script_id: *id,
                text_to_krama_map: map_table(maps.clone()),
                typing_text_to_krama_map: map_table(typing_maps.clone()),
                custom_script_chars_arr: CustomChars {
                    recs: &customs[s.customs.range()],
                    pools,
                },
                krama_text_char_lookup: pools.char_table(s.krama_chars),
                text_to_krama_char_lookup: pools.char_table(s.map_chars),
                typing_text_to_krama_char_lookup: pools.char_table(s.typing_chars),
                combined_char_lookup: pools.char_table(s.combined_chars),
                typing_combined_char_lookup: pools.char_table(s.typing_combined_chars),
                krama_hash: hash(s.krama_hash, kramas.len()),
                map_hash: hash(s.map_hash, maps.len()),
                typing_hash: hash(s.typing_hash, typing_maps.len()),
                custom_hash: hash(s.custom_hash, s.customs.len as usize),
                compact_map: &compact_maps[maps],
                compact_typing_map: &compact_maps[typing_maps],
                overflow_transitions: overflow,
                dead_consonant_sign_index: usize::try_from(s.dead_consonant_sign).ok(),
                krama_text_blob: pools.strs,
                krama_meta: kramas,
                list_meta: &list_meta[s.lists.range()],
            };
            if s.kind == 1 {
                ScriptData::Brahmic {
                    common_script_attr,
                    schwa_property: s.schwa_property != 0,
                    halant: pools.str(s.halant),
                    nuqta: pools.opt_str(s.nuqta),
                }
            } else {
                ScriptData::Other {
                    common_script_attr,
                    schwa_character: pools.str(s.schwa_character),
                }
            }
        })
        .collect();

    assert_eq!(
        options.len(),
        CustomOptions::KEYS.len(),
        "lipi_data.bin is out of sync with src/custom_options.rs"
    );
    let custom_options = options
        .iter()
        .zip(CustomOptions::KEYS)
        .map(|(o, key)| {
            let k = pools.str(o.key);
            assert_eq!(
                k, *key,
                "lipi_data.bin is out of sync with src/custom_options.rs"
            );
            let names = |r: Ref| pools.refs(r).map(|refs| TextList { refs, pools });
            CustomOptionInfo {
                key: k,
                from_script_name: names(o.from_script_name),
                from_script_type: script_type_of(o.from_script_type),
                to_script_name: names(o.to_script_name),
                to_script_type: script_type_of(o.to_script_type),
                check_in: check_in_of(o.check_in).unwrap_or(CheckInEnum::Output),
                rules: match o.rules.get() {
                    Some((off, len)) => &pools.rules[off..off + len],
                    None => &[],
                },
                pools,
            }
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
        let off = m.text_offset as usize;
        assert!(
            pools.strs.get(off..off + m.text_len as usize).is_some(),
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

/// The hash of the lookup tables (the same as `hashText` of `lipi_data_bin.ts`)
#[inline]
pub(crate) fn hash_text(bytes: &[u8]) -> u32 {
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
pub(crate) fn hash_lookup(
    slots: &[u16],
    text: &str,
    key: impl Fn(usize) -> &'static str,
) -> Option<usize> {
    let mask = slots.len().checked_sub(1)?;
    let mut i = hash_text(text.as_bytes()) as usize & mask;
    loop {
        // SAFETY: every hash table was checked at load to be a power of two in size, so
        // `i & mask` (all `i` here) is in bounds.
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
}
