//! The action table of the usual characters of a script, for the loop of `engine.rs`.
//!
//! Most of a text is characters which are read on their own and written as one krama. Whether that
//! is so for a character depends on its combined lookup, the entry of the map it starts and the
//! character after it. Here all of it is one `u32` per character, so the loop needs one load and one
//! (well predicted) branch. A character the table can not describe has the `SLOW` bit: the loop
//! then leaves it to the general step, which is always right (the table only makes the usual case
//! fast).

use super::char_table::{DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG};
use super::script_data::{Entry, KRAMA_HALANT, ListKind, ScriptData};
use alloc::vec::Vec;

/// The index of a character without one in [`UsualChars::items`]
pub const NO_INDEX: usize = 256;

// Packed 32-bit action entry layout (`UsualChars::items` and `entry_items`):
//
//   bits  0..8  : `next_0` index (0..=255) of 1st continuation char in the map, or 0 = none
//   bits  8..16 : `next_1` index (0..=255) of 2nd continuation char in the map, or 0 = none
//   bits 16..24 : target krama index (0..=116) to emit
//   bits 24..30 : flags (see constants below)
//
// Why `0` means "no continuation": ASCII NUL (`0`) is always marked `SLOW`, and `follow_usual`
// bails out if `next.index == 0`, so an actual NUL byte can never falsely match an empty slot.
const NEXT_1_SHIFT: u32 = 8;
/// The krama that is written
pub const KRAMA_SHIFT: u32 = 16;
/// Not a vowel (sign) or halant that goes with a vyanjana before it: that one takes its joiner (the
/// inherent vowel to an `other` script, the halant to a brahmic one)
pub const TAKES_JOINER: u32 = 1 << 24;
pub const IS_VYANJANA: u32 = 1 << 25;
/// A character without an index (`NO_INDEX = 256`) can continue this entry (e.g. a non-ASCII
/// diacritic or character outside the script's 128-char block).
///
/// Branchless trick: `NO_INDEX` is `1 << 8` (`256`), so shifting `next.index << 18` produces
/// `1 << 26 == NEXT_NO_INDEX` iff `next.index == NO_INDEX`, and `0` at bit 26 for all `0..=255`.
/// This lets `read_usual` check `SLOW`, `IS_ASCII_DIGIT`, and `NEXT_NO_INDEX` in a single mask.
pub const NEXT_NO_INDEX: u32 = 1 << 26;
/// An ASCII digit (kept as it is when the native numerals are off)
pub const IS_ASCII_DIGIT: u32 = 1 << 27;
/// An ASCII character that is copied as it is, there is no krama
pub const COPY: u32 = 1 << 28;
/// From an `other` script: a svara, after a vyanjana it is its mAtrA
pub const IS_VOWEL_KEY: u32 = 1 << 29;
/// Everything else: see the module docs
pub const SLOW: u32 = 1 << 30;

#[derive(Debug)]
pub struct UsualChars {
    /// By index: an ASCII character is its code, one of the block of the script is `128 +` its
    /// place in it, every other one is [`NO_INDEX`] (`SLOW`)
    pub items: [u32; NO_INDEX + 1],
    /// The entry of the map that a character starts (same indexes)
    pub entries: [u16; NO_INDEX + 1],
    /// The item of each entry of the map, for the texts of more than one character, and the entries
    /// that its two characters lead to
    pub entry_items: Vec<(u32, [u16; 2])>,
    pub block: Block,
}

/// The block of a brahmic script, `u32::MAX` if there is none (or its characters are not 3 bytes
/// long in UTF-8)
#[derive(Debug, Clone, Copy)]
pub struct Block {
    /// `code point >> 7`
    pub id: u32,
    /// The bits of its characters read as a little-endian `u32` of UTF-8 (`& BLOCK_KEY_MASK`)
    pub key: u32,
}

/// Whether the character of the index `next` is one of the two that continue `item`
#[inline(always)]
pub fn continues(item: u32, next: usize) -> bool {
    let next = next as u32;
    (next == item & 0xff) | (next == item >> NEXT_1_SHIFT & 0xff)
}

/// Mask for checking whether a little-endian 4-byte UTF-8 load `[b0, b1, b2, b3]` belongs to a
/// specific 128-codepoint BMP Brahmic block (`U+0800..=U+D7FF`, always 3-byte UTF-8).
///
/// For any 3-byte UTF-8 char `cp` in block `block_id = cp >> 7`:
///   - `b0` = `1110_xxxx` = `0xE0 | (block_id >> 5)`         (all 8 bits fixed -> mask `0xFF`)
///   - `b1` = `10xx_xxxx` = `0x80 | ((block_id << 1) & 0x3E) | ((cp >> 6) & 1)`
///     Because input is valid UTF-8, `b0 = 1110_xxxx` already guarantees `b1`'s top bits are `10`.
///     Bits 1..=5 (`0x3E`) identify the block; bit 0 is bit 6 of `cp` (lower/upper 64 chars of the
///     block) and varies freely, so it is masked out.
///   - `b2` = `10xx_xxxx` holds bits 0..=5 of `cp` (varies freely -> mask `0x00`).
///
/// Hence little-endian mask `0x00_00_3E_FF` (`0x3eff`) tests block membership in one `AND` + `CMP`.
pub const BLOCK_KEY_MASK: u32 = 0x3eff;

impl UsualChars {
    pub(super) fn of(script_data: &ScriptData) -> UsualChars {
        let map = &script_data.map;
        let block_id = map.chars.block_id;
        let has_block = script_data.is_brahmic && (0x800..0xD800).contains(&(block_id << 7));
        let block_id = if has_block { block_id } else { u32::MAX };
        let mut usual = UsualChars {
            items: [SLOW; NO_INDEX + 1],
            entries: [0; NO_INDEX + 1],
            entry_items: Vec::with_capacity(map.entries.len()),
            block: Block {
                id: block_id,
                key: match block_id {
                    u32::MAX => u32::MAX,
                    id => ((0xe0 | id >> 5) | (0x80 | id << 1 & 0x3f) << 8) & BLOCK_KEY_MASK,
                },
            },
        };
        for (i, entry) in map.entries.iter().enumerate() {
            let is_sign = script_data.dead_consonant_sign == Some(i);
            let (item, targets) = entry_item(script_data, entry, block_id);
            let item = if is_sign { item | SLOW } else { item };
            usual.entry_items.push((item, targets));
        }
        // (NUL is always the general step, `0` is no character in an item)
        for i in 1..if has_block { NO_INDEX } else { 0x80 } {
            let code = if i < 0x80 {
                i as u32
            } else {
                block_id << 7 | (i as u32 & 0x7f)
            };
            let raw = map.chars.get(char::from_u32(code).unwrap_or_default());
            usual.items[i] = if raw >= SKIP_CHAR_TAG {
                if i < 0x80 { COPY | TAKES_JOINER } else { SLOW }
            } else if raw >= DIRECT_KRAMA_FLAG {
                krama_item(script_data, (raw & !DIRECT_KRAMA_FLAG) as i16)
            } else {
                usual.entries[i] = raw;
                usual.entry_items[usize::from(raw)].0
            };
            if (0x30..0x3a).contains(&i) {
                usual.items[i] |= IS_ASCII_DIGIT;
            }
        }
        usual
    }
}

impl UsualChars {
    /// The item and the entry that the character of the index `next` leads to from `entry`
    #[inline(always)]
    pub fn follow(&self, entry: usize, item: u32, next: usize) -> (u32, usize) {
        let (_, targets) = self.entry_items[entry];
        let entry = usize::from(targets[usize::from(next as u32 != item & 0xff)]);
        (self.entry_items[entry].0, entry)
    }
}

/// The index of a character in [`UsualChars::items`]
fn index_of(c: char, block_id: u32) -> usize {
    match c as usize {
        code @ 0..0x80 => code,
        code if c as u32 >> 7 == block_id => 0x80 | code & 0x7f,
        _ => NO_INDEX,
    }
}

/// The item of an entry, and the entries that its two characters lead to.
///
/// Any entry that cannot be emitted in one step by `read_usual` gets the `SLOW` bit so the hot
/// loop hands off to `Run::step`:
/// - multi-krama entries or prefix-only entries (no single krama)
/// - multi-char ॐ (e.g. `AUM`/`oṃ`): may need word-start or vowel-retraction checks
/// - entries whose explicit `kind` overrides the default krama kind
/// - entries with >2 continuation chars (only 2 fit in bits 0..16; `entry_items` still stores
///   the first two so `follow_usual` only needs 2 targets)
fn entry_item(script_data: &ScriptData, entry: &Entry, block_id: u32) -> (u32, [u16; 2]) {
    let mut item = match entry.krama {
        // ॐ (0) after a vyanjana or inside a word is not read as ॐ
        &[krama]
            if (krama > 0 || (krama == 0 && entry.text.chars().nth(1).is_none()))
                && entry.kind == ListKind::of_krama(krama) =>
        {
            krama_item(script_data, krama)
        }
        _ => SLOW,
    };
    let mut targets = [0; 2];
    let mut free = targets.iter_mut().zip([0, NEXT_1_SHIFT]);
    for &(c, target) in &entry.next {
        let index = index_of(c, block_id);
        if index == NO_INDEX {
            item |= NEXT_NO_INDEX;
        } else if let Some((slot, shift)) = free.next() {
            *slot = target;
            item |= (index as u32) << shift;
        } else {
            item |= SLOW;
        }
    }
    (item, targets)
}

fn krama_item(script_data: &ScriptData, krama: i16) -> u32 {
    let text = script_data.krama_text(krama);
    let is_halant = krama == KRAMA_HALANT || (script_data.is_brahmic && text == script_data.halant);
    let bits = match ListKind::of_krama(krama) {
        ListKind::Vyanjana => TAKES_JOINER | IS_VYANJANA,
        ListKind::Matra if !script_data.is_brahmic => SLOW,
        ListKind::Matra => 0,
        ListKind::Svara if !script_data.is_brahmic => IS_VOWEL_KEY,
        _ if is_halant && !script_data.is_brahmic => SLOW,
        _ if is_halant => 0,
        _ if script_data.is_brahmic && text == script_data.nuqta => SLOW,
        _ => TAKES_JOINER,
    };
    bits | (krama as u32) << KRAMA_SHIFT
}
