use alloc::borrow::Cow;
use alloc::string::String;
use alloc::vec::Vec;
// indexmap is built with `default-features = false` for no_std; without `std` there is no
// default hasher, so `indexmap::IndexMap<K, V>` needs a third type param. foldhash matches
// hashbrown's default hasher in this crate.
use foldhash::fast::RandomState as IndexMapHasher;
use indexmap::IndexMap as IndexMapImpl;
use serde::{Deserialize, Serialize};

use super::store::{Columns, Overflow};
use crate::transliterate::encoding::push_utf16;

type IndexMap<K, V> = IndexMapImpl<K, V, IndexMapHasher>;

/*
The runtime records below (`KramaMeta`, `CompactMapEntry`) are `#[repr(C)]`: they are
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

// `KramaMeta` / `CompactMapEntry` are cast from the bytes of `lipi_data.bin`,
// where `0` is a `None` kind: the compiler must lay `Option<ListKind>` out that way.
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

pub const KRAMA_FLAG_HALANT: u32 = 1 << 29;
pub const KRAMA_FLAG_NUQTA: u32 = 1 << 30;

/// Packed 4-byte per-krama metadata + slice coordinates into `krama_text_blob`:
/// - bits 0..14: `text_offset` (0..16383)
/// - bits 14..19: `text_len` (0..31)
/// - bits 19..22: `Option<ListKind>` (0 = None, 1..=4 = ListKind)
/// - bits 22..29: `matra_krama_idx + 1` (0 = -1/none, 1..=127 = 0..=126)
/// - bit 29: `KRAMA_FLAG_HALANT`, bit 30: `KRAMA_FLAG_NUQTA`
#[derive(Debug, Clone, Copy, Default, bytemuck::Zeroable, bytemuck::Pod)]
#[repr(transparent)]
pub struct KramaMeta(pub u32);

impl KramaMeta {
    #[inline(always)]
    pub const fn text_offset(self) -> usize {
        (self.0 & 0x3FFF) as usize
    }

    #[inline(always)]
    pub const fn text_len(self) -> usize {
        ((self.0 >> 14) & 0x1F) as usize
    }

    /// This with the text at another place
    pub fn with_text(self, offset: usize, len: usize) -> KramaMeta {
        debug_assert!(offset <= 0x3FFF && len <= 0x1F);
        KramaMeta(self.0 & !0x7_FFFF | (len as u32) << 14 | offset as u32)
    }

    /// [`Self::kind`] as its number, `0` if none. The loops compare it: the `match` of `kind` is
    /// a jump table there.
    #[inline(always)]
    pub const fn kind_tag(self) -> u32 {
        (self.0 >> 19) & 0x7
    }

    #[inline(always)]
    pub const fn kind(self) -> Option<ListKind> {
        match self.kind_tag() {
            1 => Some(ListKind::Anya),
            2 => Some(ListKind::Vyanjana),
            3 => Some(ListKind::Matra),
            4 => Some(ListKind::Svara),
            _ => None,
        }
    }

    #[inline(always)]
    pub const fn matra_krama_idx(self) -> i8 {
        (((self.0 >> 22) & 0x7F) as i8) - 1
    }

    #[inline(always)]
    pub const fn is_halant(self) -> bool {
        (self.0 & KRAMA_FLAG_HALANT) != 0
    }

    #[inline(always)]
    pub const fn is_nuqta(self) -> bool {
        (self.0 & KRAMA_FLAG_NUQTA) != 0
    }

    #[inline(always)]
    pub const fn is_halant_or_nuqta(self) -> bool {
        (self.0 & (KRAMA_FLAG_HALANT | KRAMA_FLAG_NUQTA)) != 0
    }
}

/// A text of at most 8 bytes, to be stored with one 8-byte write
#[derive(Debug, Clone, Copy, Default)]
pub struct ShortText {
    /// The bytes of the text, then zeros
    pub word: u64,
    pub len: u8,
}

impl ShortText {
    /// `None` if `text` is longer than 8 bytes
    pub fn of(text: &str) -> Option<ShortText> {
        let mut word = [0u8; 8];
        for (i, &b) in text.as_bytes().iter().enumerate() {
            *word.get_mut(i)? = b;
        }
        Some(ShortText {
            word: u64::from_le_bytes(word),
            len: text.len() as u8,
        })
    }
}

/// The units of a krama text that are stored in place (and written with one store)
pub const KRAMA_UNITS: usize = 8;

/// A krama as the fast paths read it: its text (UTF-8 or UTF-16) next to its metadata
#[derive(Debug, Clone, Copy)]
#[repr(C, align(8))]
pub struct KramaText<U: 'static> {
    /// The first [`KRAMA_UNITS`] units of the text, then zeros
    pub units: [U; KRAMA_UNITS],
    /// The length and the place of the text are in the units of `KramaTexts::blob`
    pub meta: KramaMeta,
    /// What is written for this krama after a vyanjana (to a brahmic script), as an index in
    /// `KramaTexts::texts`: of a svara its mAtrA, else itself
    pub after_vyanjana: u8,
    /// A vyanjana before it takes a halant: it is not a svara or the halant
    pub takes_halant: bool,
}

impl<U: Copy + Default> KramaText<U> {
    /// - `index`: in `KramaTexts::texts`
    /// - `text`: of `meta`
    fn of(index: usize, meta: KramaMeta, text: &[U]) -> KramaText<U> {
        let mut units = [U::default(); KRAMA_UNITS];
        for (unit, &from) in units.iter_mut().zip(text) {
            *unit = from;
        }
        let is_svara = meta.kind_tag() == ListKind::Svara as u32;
        KramaText {
            units,
            meta,
            after_vyanjana: if is_svara {
                (meta.matra_krama_idx() + 1) as u8
            } else {
                index as u8
            },
            takes_halant: !is_svara && !meta.is_halant(),
        }
    }
}

/// The kramas of a script for the fast paths
#[derive(Debug)]
pub struct KramaTexts<U: Clone + 'static> {
    /// `krama_meta`, after one krama without a text (which is the mAtrA `-1`)
    pub texts: Vec<KramaText<U>>,
    /// the texts, one after the other
    pub blob: Cow<'static, [U]>,
    /// `ScriptData::joiner`: the first 8 bytes of the text
    pub joiner: ShortText,
}

impl KramaTexts<u8> {
    pub(super) fn of(
        krama_meta: &[KramaMeta],
        blob: &'static str,
        joiner: ShortText,
    ) -> KramaTexts<u8> {
        let blob = blob.as_bytes();
        let kramas = [KramaMeta::default()]
            .into_iter()
            .chain(krama_meta.iter().copied());
        KramaTexts {
            texts: kramas
                .enumerate()
                .map(|(i, meta)| {
                    KramaText::of(i, meta, &blob[meta.text_offset()..][..meta.text_len()])
                })
                .collect(),
            blob: Cow::Borrowed(blob),
            joiner,
        }
    }
}

impl KramaTexts<u16> {
    pub(super) fn of(
        krama_meta: &[KramaMeta],
        utf8_blob: &'static str,
        joiner: ShortText,
    ) -> KramaTexts<u16> {
        // the joiner first (the longest is a halant outside the BMP, 2 units)
        let mut blob = Vec::with_capacity(krama_meta.len() * 4);
        let joiner_bytes = joiner.word.to_le_bytes();
        let joiner_text = core::str::from_utf8(&joiner_bytes[..joiner.len as usize]);
        push_utf16(&mut blob, joiner_text.unwrap_or_default());
        let (mut word, mut len) = (0, 0);
        for &unit in &blob {
            word |= u64::from(unit) << (16 * len);
            len += 1;
        }
        let joiner = ShortText { word, len };

        let mut texts = Vec::with_capacity(krama_meta.len() + 1);
        texts.push(KramaText::of(0, KramaMeta::default(), &[]));
        for km in krama_meta {
            let start = blob.len();
            let text = &utf8_blob[km.text_offset()..][..km.text_len()];
            push_utf16(&mut blob, text);
            let meta = km.with_text(start, blob.len() - start);
            texts.push(KramaText::of(texts.len(), meta, &blob[start..]));
        }
        KramaTexts {
            texts,
            blob: Cow::Owned(blob),
            joiner,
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

/// Compact 12-byte entry of `text_to_krama_map` / `typing_text_to_krama_map` for
/// L1-cache-resident trie walks and single-krama emission.
#[derive(Debug, Clone, Copy)]
#[repr(C)]
pub struct CompactMapEntry {
    /// First two BMP single-char trie transitions stored inline (`0xD800` = unused slot, a UTF-16
    /// surrogate that can never equal any valid Rust `char as u32`). Non-BMP transitions and any
    /// 3rd+ transitions live in `overflow`.
    pub t0_char: u16,
    pub t1_char: u16,
    pub t0_target: u8,
    pub t1_target: u8,
    /// Index into the overflow transitions of this map table, or `u8::MAX` if all transitions fit
    /// in `t0`/`t1`.
    pub overflow_idx: u8,
    /// Single non-negative krama index (`>= 0`), or `-1`.
    pub single_krama: i8,
    /// Precomputed `krama_text_arr` index for `KramaKind::None` entries, or `-1`.
    pub fallback_krama_idx: i8,
    /// `custom_back_ref` (`>= 0`), or `-1`.
    pub custom_back_ref: i8,
    /// Resolved `ListKind` of `fallback_list_ref`, or `None`.
    pub fallback_list_kind: Option<ListKind>,
    /// Bits 0..2 = `KramaKind`, bit 2 = `has_next`, bit 3 = `has_transitions`,
    /// bits 4..8 = number of characters of the key.
    pub flags: u8,
}

impl CompactMapEntry {
    pub const NO_CHAR: u16 = 0xD800;
    pub const FLAG_HAS_NEXT: u8 = 1 << 2;
    pub const FLAG_HAS_TRANS: u8 = 1 << 3;

    #[inline(always)]
    pub fn krama_kind(&self) -> KramaKind {
        match self.flags & 0x3 {
            1 => KramaKind::HasOutput,
            2 => KramaKind::PrefixOnly,
            _ => KramaKind::None,
        }
    }

    #[inline(always)]
    pub fn has_next(&self) -> bool {
        (self.flags & Self::FLAG_HAS_NEXT) != 0
    }

    #[inline(always)]
    pub fn has_transitions(&self) -> bool {
        (self.flags & Self::FLAG_HAS_TRANS) != 0
    }

    /// `fallback_list_kind` as its number, `0` if none
    #[inline(always)]
    pub fn fallback_kind_tag(&self) -> u32 {
        self.fallback_list_kind.map_or(0, |k| k as u32)
    }

    /// The number of characters of the key
    #[inline(always)]
    pub fn char_len(&self) -> u8 {
        self.flags >> 4
    }

    #[inline(always)]
    pub fn next_target(&self, ch: char, overflow: &Overflow) -> Option<usize> {
        let c = ch as u32;
        if u32::from(self.t0_char) == c {
            Some(self.t0_target as usize)
        } else if u32::from(self.t1_char) == c {
            Some(self.t1_target as usize)
        } else if self.overflow_idx != u8::MAX {
            overflow.get(self.overflow_idx as usize, ch)
        } else {
            None
        }
    }
}

/// An entry of `text_to_krama_map` / `typing_text_to_krama_map` (see [`MapTable::iter`]).
#[derive(Debug, Clone, Copy)]
pub struct TextToKramaMap {
    /// The key
    pub text: &'static str,
    pub krama: Option<&'static [i16]>,
    /// only in `typing_text_to_krama_map`
    pub custom_back_ref: Option<i16>,
    /// Whether `next` is non-empty: longer keys start with this one.
    pub has_next: bool,
}

/// `text_to_krama_map` / `typing_text_to_krama_map` of a script.
///
/// The hot fields of an entry are in `compact` ([`CompactMapEntry`]), the key and the `krama`
/// list in columns of their own.
#[derive(Debug, Clone, Copy)]
pub struct MapTable {
    pub(super) compact: &'static [CompactMapEntry],
    pub(super) columns: Columns,
    pub(crate) overflow: Overflow,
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
        self.columns.text(i)
    }

    /// The `krama` list of entry `i`
    #[inline(always)]
    pub fn krama(&self, i: usize) -> Option<&'static [i16]> {
        self.columns.krama(i)
    }

    /// The hot fields of entry `i`
    #[inline(always)]
    pub fn entry(&self, i: usize) -> CompactMapEntry {
        self.compact[i]
    }

    /// The hot fields of every entry, `len()` of them
    #[inline(always)]
    pub fn entries(&self) -> *const CompactMapEntry {
        self.compact.as_ptr()
    }

    /// [`Self::entry`] in place
    #[inline(always)]
    pub fn entry_ref(&self, i: usize) -> &'static CompactMapEntry {
        &self.compact[i]
    }

    /// The index of `entry`, which must be one of this table
    #[inline]
    pub fn index_of(&self, entry: &'static CompactMapEntry) -> usize {
        let offset = entry as *const CompactMapEntry as usize - self.compact.as_ptr() as usize;
        offset / core::mem::size_of::<CompactMapEntry>()
    }

    /// The entries in order
    pub fn iter(&self) -> impl Iterator<Item = TextToKramaMap> + '_ {
        (0..self.len()).map(|i| {
            let entry = &self.compact[i];
            TextToKramaMap {
                text: self.text(i),
                krama: self.krama(i),
                custom_back_ref: (entry.custom_back_ref >= 0)
                    .then_some(i16::from(entry.custom_back_ref)),
                has_next: entry.has_next(),
            }
        })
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
