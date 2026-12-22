//! The action table of the usual characters of a script, for the loops of `fast_paths.rs`.
//!
//! Most of a text is characters which are read on their own and written as one krama. Whether that
//! is so for a character depends on its combined lookup, the entry of the map it starts and the
//! character after it. Here all of it is one `u32` per character, so a loop needs one load and one
//! (well predicted) branch. A character the table can not describe has the `SLOW` bit: the loop
//! then takes the general step, which is always right (the table only makes the usual case fast).

use alloc::boxed::Box;

use super::char_table::{CharIndexTable, DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG};
use super::schema::{CompactMapEntry, KramaMeta, ListKind, MapTable};

/// The index of a character without one in [`UsualChars::items`]
pub const NO_INDEX: usize = 256;

/// The indexes of two characters that continue this one (a longer text of the map), `0` none.
/// (`0` is the index of NUL: after it a text just takes the general step.)
pub const NEXT_0_MASK: u32 = 0xff;
pub const NEXT_1_SHIFT: u32 = 8;
/// The krama that is written
pub const KRAMA_SHIFT: u32 = 16;
/// Not a mAtrA or halant: a vyanjana before it keeps its inherent vowel
pub const ENDS_SYLLABLE: u32 = 1 << 24;
pub const IS_VYANJANA: u32 = 1 << 25;
/// A character without an index can continue this one. The bit is `NO_INDEX << 18`.
pub const NEXT_NO_INDEX: u32 = 1 << 26;
/// An ASCII digit (kept as it is when the native numerals are off)
pub const IS_ASCII_DIGIT: u32 = 1 << 27;
/// Copied as it is, there is no krama
pub const COPY: u32 = 1 << 28;
/// Everything else: see the module docs
pub const SLOW: u32 = 1 << 29;

#[derive(Debug)]
pub struct UsualChars {
    /// By index: an ASCII character is its code, one of the block of the script is `128 +` its
    /// place in it, every other one is [`NO_INDEX`] (`SLOW`)
    pub items: [u32; NO_INDEX + 1],
    /// The block of the script, as the bits of its characters read as a little-endian `u32` of
    /// UTF-8 (`utf8 & BLOCK_KEY_MASK`). `0` (no character) if they are not 3 bytes long.
    pub block_key: u32,
    /// The block of the script (`code point >> 7`), `u32::MAX` if its characters are not in the
    /// table
    pub block_id: u32,
}

/// The first byte and the bits of the second one which are the same in a block of 128 characters
/// of 3 bytes
pub const BLOCK_KEY_MASK: u32 = 0x3eff;

impl UsualChars {
    /// `with_block`: also for the characters of the primary block
    pub(super) fn of(
        chars: &CharIndexTable,
        map: &MapTable,
        krama_meta: &[KramaMeta],
        with_block: bool,
    ) -> Box<UsualChars> {
        let block = chars.primary_block_id << 7;
        let with_block = with_block && (0x800..0xD800).contains(&block);
        let index_of = |c: u32| match c {
            0..0x80 => c as usize,
            _ if with_block && c >> 7 == chars.primary_block_id => 0x80 | (c as usize & 0x7f),
            _ => NO_INDEX,
        };
        let mut items = [SLOW; NO_INDEX + 1];
        for (i, item) in items.iter_mut().enumerate().take(NO_INDEX) {
            let raw = if i < 0x80 {
                chars.ascii[i]
            } else if with_block {
                chars.primary_block[i & 0x7f]
            } else {
                continue;
            };
            *item = item_of(raw, map, krama_meta, index_of);
            if (0x30..0x3a).contains(&i) {
                *item |= IS_ASCII_DIGIT;
            }
        }
        // the UTF-8 of the first character of the block
        let block_key = if with_block {
            (0xe0 | block >> 12) | (0x80 | block >> 6 & 0x3f) << 8
        } else {
            0
        };
        Box::new(UsualChars {
            items,
            block_key: block_key & BLOCK_KEY_MASK,
            block_id: if with_block {
                chars.primary_block_id
            } else {
                u32::MAX
            },
        })
    }
}

/// The item of a character whose combined lookup is `raw`
fn item_of(
    raw: u16,
    map: &MapTable,
    krama_meta: &[KramaMeta],
    index_of: impl Fn(u32) -> usize,
) -> u32 {
    if raw >= SKIP_CHAR_TAG {
        return COPY | ENDS_SYLLABLE;
    }
    let mut item = 0;
    let krama = if raw >= DIRECT_KRAMA_FLAG {
        (raw & !DIRECT_KRAMA_FLAG) as usize
    } else {
        let entry = map.entry(raw as usize);
        let krama = entry.single_krama & entry.fallback_krama_idx;
        if krama < 0 || entry.fallback_list_kind.is_some() || entry.overflow_idx != u8::MAX {
            return SLOW;
        }
        for (shift, next) in [(0, entry.t0_char), (NEXT_1_SHIFT, entry.t1_char)] {
            if next == CompactMapEntry::NO_CHAR {
                continue;
            }
            match index_of(u32::from(next)) {
                NO_INDEX => item |= NEXT_NO_INDEX,
                index => item |= (index as u32) << shift,
            }
        }
        krama as usize
    };
    let Some(km) = krama_meta.get(krama) else {
        return SLOW;
    };
    if km.is_nuqta() {
        return SLOW;
    }
    if km.kind() != Some(ListKind::Matra) && !km.is_halant() {
        item |= ENDS_SYLLABLE;
    }
    if km.kind() == Some(ListKind::Vyanjana) {
        item |= IS_VYANJANA;
    }
    item | (krama as u32) << KRAMA_SHIFT
}
