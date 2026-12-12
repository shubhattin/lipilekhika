use alloc::string::String;
use alloc::vec::Vec;
// indexmap is built with `default-features = false` for no_std; without `std` there is no
// default hasher, so `indexmap::IndexMap<K, V>` needs a third type param. foldhash matches
// hashbrown's default hasher in this crate.
use foldhash::fast::RandomState as IndexMapHasher;
use indexmap::IndexMap as IndexMapImpl;
use serde::{Deserialize, Serialize};

use super::blob::{Overflow, Pools};

type IndexMap<K, V> = IndexMapImpl<K, V, IndexMapHasher>;

/*
The runtime records below (`KramaMeta`, `ListMeta`, `CompactMapEntry`) are `#[repr(C)]`: they are
read in place from `lipi_data.bin` (written by `lipi_script_data/src/lipi_data_bin.ts`, which
lays them out byte for byte), after `blob.rs` checked every enum byte of them once at load.
*/

/// Variant tag of a `list` item.
///
/// Stored as a 1-byte tag (with `Option<ListKind>` also 1 byte, `0` being `None`, see the check
/// below) so hot-path code never chases the list itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ListKind {
    Anya = 1,
    Vyanjana = 2,
    Matra = 3,
    Svara = 4,
}

// `KramaMeta` / `ListMeta` are cast from the bytes of `lipi_data.bin`, where `0` is a `None`
// kind: the compiler must lay `Option<ListKind>` out that way (it does, checked at build time).
const _: () = {
    use core::mem::transmute;
    assert!(core::mem::size_of::<Option<ListKind>>() == 1);
    // SAFETY: `Option<ListKind>` is one byte (asserted above), any value of it is a valid `u8`.
    unsafe {
        assert!(transmute::<Option<ListKind>, u8>(None) == 0);
        assert!(transmute::<Option<ListKind>, u8>(Some(ListKind::Anya)) == 1);
        assert!(transmute::<Option<ListKind>, u8>(Some(ListKind::Vyanjana)) == 2);
        assert!(transmute::<Option<ListKind>, u8>(Some(ListKind::Matra)) == 3);
        assert!(transmute::<Option<ListKind>, u8>(Some(ListKind::Svara)) == 4);
    }
};

impl ListKind {
    #[inline(always)]
    pub fn is_anya(self) -> bool {
        self == ListKind::Anya
    }
    #[inline(always)]
    pub fn is_vyanjana(self) -> bool {
        self == ListKind::Vyanjana
    }
    #[inline(always)]
    pub fn is_matra(self) -> bool {
        self == ListKind::Matra
    }
    #[inline(always)]
    pub fn is_svara(self) -> bool {
        self == ListKind::Svara
    }
}

/// Compact per-`list` metadata (4 bytes) for hot-path lookups.
#[derive(Debug, Clone, Copy, Default)]
#[repr(C)]
pub struct ListMeta {
    pub kind: Option<ListKind>,
    /// For a svara, the first entry of its `mAtrA_krama_ref`, else `-1`.
    pub matra_krama_idx: i16,
}

impl ListMeta {
    pub const EMPTY: Self = Self {
        kind: None,
        matra_krama_idx: -1,
    };
    pub const ANYA: Self = Self {
        kind: Some(ListKind::Anya),
        matra_krama_idx: -1,
    };
}

pub const KRAMA_FLAG_HALANT: u16 = 1 << 0;
pub const KRAMA_FLAG_NUQTA: u16 = 1 << 1;

/// Compact per-krama metadata + slice coordinates into `krama_text_blob` (8 bytes).
#[derive(Debug, Clone, Copy, Default)]
#[repr(C)]
pub struct KramaMeta {
    pub text_offset: u16,
    pub text_len: u8,
    pub kind: Option<ListKind>,
    /// For a svara, the first entry of its `mAtrA_krama_ref`, else `-1`.
    pub matra_krama_idx: i16,
    /// Bitflags (`KRAMA_FLAG_HALANT`, `KRAMA_FLAG_NUQTA`).
    pub flags: u16,
}

impl KramaMeta {
    #[inline(always)]
    pub fn list_meta(self) -> ListMeta {
        ListMeta {
            kind: self.kind,
            matra_krama_idx: self.matra_krama_idx,
        }
    }
}

/// Precomputed classification of the `krama` of a map entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[repr(u8)]
pub enum KramaKind {
    #[default]
    None = 0,
    /// Contains at least one non-negative krama index.
    HasOutput = 1,
    /// Contains only `-1` entries (prefix-only key like `c` of `ch`).
    PrefixOnly = 2,
}

/// Compact 24-byte entry of `text_to_krama_map` / `typing_text_to_krama_map` for
/// L1-cache-resident trie walks and single-krama emission.
#[derive(Debug, Clone, Copy)]
#[repr(C)]
pub struct CompactMapEntry {
    /// First two single-char trie transitions stored inline as Unicode scalar values
    /// (`u32::MAX` = unused slot, which can never match any valid `char`).
    /// Covers >99.9% of all transition checks with 2 register compares.
    pub t0_char: u32,
    pub t1_char: u32,
    pub t0_target: u16,
    pub t1_target: u16,
    /// Index into the overflow transitions of the script, or `u16::MAX` if all transitions fit
    /// in `t0`/`t1`.
    pub overflow_idx: u16,
    /// Single non-negative krama index (`>= 0`), or `-1`.
    pub single_krama: i16,
    /// `fallback_list_ref` (`>= 0`), or `-1`.
    pub fallback_list_ref: i16,
    /// Precomputed `krama_text_arr` index for `KramaKind::None` entries, or `-1`.
    pub fallback_krama_idx: i16,
    /// `custom_back_ref` (`>= 0`), or `-1`.
    pub custom_back_ref: i16,
    pub krama_kind: KramaKind,
    /// Bit 0 = `has_next`, bit 1 = `has_transitions`, bits 2..8 = the number of characters of
    /// the key.
    pub flags: u8,
}

impl CompactMapEntry {
    pub const NO_CHAR: u32 = u32::MAX;
    pub const FLAG_HAS_NEXT: u8 = 1 << 0;
    pub const FLAG_HAS_TRANS: u8 = 1 << 1;

    #[inline(always)]
    pub fn has_next(self) -> bool {
        (self.flags & Self::FLAG_HAS_NEXT) != 0
    }

    #[inline(always)]
    pub fn has_transitions(self) -> bool {
        (self.flags & Self::FLAG_HAS_TRANS) != 0
    }

    /// The number of characters of the key
    #[inline(always)]
    pub fn char_len(self) -> u8 {
        self.flags >> 2
    }

    #[inline(always)]
    pub fn next_target(self, ch: char, overflow: &Overflow) -> Option<usize> {
        let c = ch as u32;
        if self.t0_char == c {
            Some(self.t0_target as usize)
        } else if self.t1_char == c {
            Some(self.t1_target as usize)
        } else if self.overflow_idx != u16::MAX {
            overflow.get(self.overflow_idx as usize, ch)
        } else {
            None
        }
    }
}

/// The single-char trie transitions of an entry of the map (`next_char -> next_map_index`).
#[derive(Debug, Clone, Copy)]
pub struct NextTransitions {
    entry: &'static CompactMapEntry,
    overflow: Overflow,
}

impl NextTransitions {
    #[inline(always)]
    pub fn is_empty(&self) -> bool {
        !self.entry.has_transitions()
    }

    #[inline(always)]
    pub fn get(&self, ch: char) -> Option<usize> {
        self.entry.next_target(ch, &self.overflow)
    }

    #[inline(always)]
    pub fn contains(&self, ch: char) -> bool {
        self.get(ch).is_some()
    }
}

/// An entry of `text_to_krama_map` / `typing_text_to_krama_map` (see [`MapTable::get`]).
#[derive(Debug, Clone, Copy)]
pub struct TextToKramaMap {
    /// The key
    pub text: &'static str,
    pub krama: Option<&'static [i16]>,
    pub fallback_list_ref: Option<i16>,
    /// only in `typing_text_to_krama_map`
    pub custom_back_ref: Option<i16>,
    /// Direct single-char trie transitions `(next_char -> next_map_index)`.
    pub next_transitions: NextTransitions,
    /// Exact character count of the key.
    pub char_len: u8,
    /// Precomputed classification of `krama` (`None`, `HasOutput`, or `PrefixOnly`).
    pub krama_kind: KramaKind,
    /// When `krama` has exactly one non-negative entry, that index; otherwise `-1`.
    pub single_krama: i16,
    /// For entries with `KramaKind::None`: precomputed index of the key in the `krama_text_arr`
    /// (of `Normal` for the typing map), or `-1` if absent.
    pub fallback_krama_idx: i16,
    /// Whether `next` is non-empty: longer keys start with this one.
    pub has_next: bool,
}

/// `text_to_krama_map` / `typing_text_to_krama_map` of a script, read in place.
///
/// The hot fields of an entry are in `compact` ([`CompactMapEntry`]), the key and the `krama`
/// list in columns of their own.
#[derive(Debug, Clone, Copy)]
pub struct MapTable {
    pub(super) compact: &'static [CompactMapEntry],
    pub(super) text_off: &'static [u16],
    pub(super) text_len: &'static [u8],
    pub(super) krama: &'static [u16],
    pub(super) overflow: Overflow,
    pub(super) pools: &'static Pools,
}

impl MapTable {
    #[inline(always)]
    pub fn len(&self) -> usize {
        self.compact.len()
    }

    #[inline(always)]
    pub fn is_empty(&self) -> bool {
        self.compact.is_empty()
    }

    /// The key of entry `i`
    #[inline(always)]
    pub fn text(&self, i: usize) -> &'static str {
        // SAFETY: the columns of a `MapTable` are only built by `blob::load`, which checked every
        // `(text_off, text_len)` pair (`check_texts`).
        unsafe {
            self.pools
                .map_text(self.text_off[i] as usize, self.text_len[i] as usize)
        }
    }

    /// The `krama` list of entry `i`
    #[inline(always)]
    pub fn krama(&self, i: usize) -> Option<&'static [i16]> {
        // SAFETY: the columns of a `MapTable` are only built by `blob::load`, which checked every
        // `map_krama` value (`check_texts`).
        unsafe { self.pools.map_krama(self.krama[i]) }
    }

    #[inline(always)]
    pub fn next_transitions(&self, i: usize) -> NextTransitions {
        NextTransitions {
            entry: &self.compact[i],
            overflow: self.overflow,
        }
    }

    /// The hot fields of entry `i`
    #[inline(always)]
    pub fn entry(&self, i: usize) -> CompactMapEntry {
        self.compact[i]
    }

    /// Entry `i`
    #[inline(always)]
    pub fn get(&self, i: usize) -> TextToKramaMap {
        let entry = &self.compact[i];
        let opt = |v: i16| if v < 0 { None } else { Some(v) };
        TextToKramaMap {
            text: self.text(i),
            krama: self.krama(i),
            fallback_list_ref: opt(entry.fallback_list_ref),
            custom_back_ref: opt(entry.custom_back_ref),
            next_transitions: NextTransitions {
                entry,
                overflow: self.overflow,
            },
            char_len: entry.char_len(),
            krama_kind: entry.krama_kind,
            single_krama: entry.single_krama,
            fallback_krama_idx: entry.fallback_krama_idx,
            has_next: entry.has_next(),
        }
    }

    /// The entries in order
    pub fn iter(&self) -> impl Iterator<Item = TextToKramaMap> + '_ {
        (0..self.len()).map(|i| self.get(i))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CustomOptionScriptTypeEnum {
    Brahmic,
    Other,
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckInEnum {
    Input,
    Output,
}

#[derive(Serialize, Deserialize)]
pub struct ScriptListData {
    pub scripts: Vec<String>,
    pub langs: Vec<String>,
    pub lang_script_map: IndexMap<String, String>,
    pub script_alternates_map: IndexMap<String, String>,
}
