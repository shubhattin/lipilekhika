//! The action table of the usual characters of a script, for the loop of `engine.rs`.
//!
//! Most of a text is characters which are read on their own and written as one krama. Whether that
//! is so for a character depends on its combined lookup, the entry of the map it starts and the
//! character after it. Here all of it is one [`Item`] per character, so the loop needs one load and
//! one (well predicted) branch. A character the table can not describe has the `SLOW` bit: the loop
//! then leaves it to the general step, which is always right (the table only makes the usual case
//! fast).

use super::char_table::{DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG};
use super::script_data::{Entry, KRAMA_HALANT, ListKind, ScriptData};
use alloc::vec::Vec;

/// The index of a character without one in [`UsualChars::items`]
pub const NO_INDEX: usize = 256;

/// What to do with a character or a text of several ones, in one number:
///
///   bits  0..16 : the classes of the characters that continue it to a longer text
///   bits 16..18 : `SLOW`, `IS_ASCII_DIGIT`
///   bits 20..28 : the krama to write
///   bit  28     : it is a vyanjana (`STATE_MASK` of what comes next)
///   bits 32..48 : the class of the character itself
///
/// A script has at most some 10 characters that continue a text (but ITRANS has 21), each has a
/// class: a bit. So the class of the next character `&` the ones that an item takes tells that it
/// does not continue it, in the same test as `SLOW`. Else the map is followed.
pub type Item = u64;

const CLASSES: u32 = 15;
/// The class of the characters without an index, eg. a diacritic or one outside the script's block
const NO_INDEX_CLASS: Item = 1 << CLASSES;
/// From the class of a character to the classes that an item takes
pub const CLASS_SHIFT: u32 = 32;
/// Everything else: see the module docs
pub const SLOW: Item = 1 << 16;
/// An ASCII digit (kept as it is when the native numerals are off)
pub const IS_ASCII_DIGIT: Item = 1 << 17;
/// The krama that is written
pub const KRAMA_SHIFT: u32 = 20;
/// An ASCII character that is copied as it is, is the "krama" of this index + its code
pub const FIRST_COPIED: usize = 0x80;
/// The place of the kramas as they are written after a vyanjana (see `ScriptData::make_kramas`).
/// An item of a vyanjana has this bit next to its krama.
pub const AFTER_VYANJANA: usize = 0x100;
const IS_VYANJANA: Item = (AFTER_VYANJANA as Item) << KRAMA_SHIFT;

/// The item of an entry of the map, and the first two characters that continue it: their indexes
/// (`0`: none, as NUL is always `SLOW`) and the entries they lead to
#[derive(Debug)]
pub struct EntryItem {
    pub item: Item,
    pub next: [u8; 2],
    pub longer: [u16; 2],
}

#[derive(Debug)]
pub struct UsualChars {
    /// By index: an ASCII character is its code, one of the block of the script is `128 +` its
    /// place in it, every other one is [`NO_INDEX`]
    pub items: [Item; NO_INDEX + 1],
    /// The entry of the map that a character starts (same indexes)
    pub entries: [u16; NO_INDEX + 1],
    /// By entry of the map, for the texts of more than one character
    pub entry_items: Vec<EntryItem>,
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
        // the class of each character, as they come up (with more than `CLASSES` some share one)
        let mut classes: [Item; NO_INDEX] = [0; NO_INDEX];
        let mut used = 0;
        let mut entry_items = Vec::with_capacity(map.entries.len());
        for (i, entry) in map.entries.iter().enumerate() {
            let mut entry_item = entry_item(script_data, entry, block_id);
            if script_data.dead_consonant_sign == Some(i) {
                entry_item.item |= SLOW;
            }
            for next in entry_item.next.into_iter().filter(|&next| next != 0) {
                let class = &mut classes[usize::from(next)];
                if *class == 0 {
                    *class = 1 << (used % CLASSES);
                    used += 1;
                }
                entry_item.item |= *class;
            }
            entry_items.push(entry_item);
        }
        let mut items = [SLOW; NO_INDEX + 1];
        let mut entries = [0; NO_INDEX + 1];
        items[NO_INDEX] |= NO_INDEX_CLASS << CLASS_SHIFT;
        // (NUL is always the general step, `0` is no character in `EntryItem::next`)
        for i in 1..if has_block { NO_INDEX } else { 0x80 } {
            let code = if i < 0x80 {
                i as u32
            } else {
                block_id << 7 | (i as u32 & 0x7f)
            };
            let raw = map.chars.get(char::from_u32(code).unwrap_or_default());
            items[i] = if raw >= SKIP_CHAR_TAG {
                if i < 0x80 {
                    ((FIRST_COPIED + i) as Item) << KRAMA_SHIFT
                } else {
                    SLOW
                }
            } else if raw >= DIRECT_KRAMA_FLAG {
                krama_item(script_data, (raw & !DIRECT_KRAMA_FLAG) as i16)
            } else {
                entries[i] = raw;
                entry_items[usize::from(raw)].item
            };
            items[i] |= classes[i] << CLASS_SHIFT;
            if (0x30..0x3a).contains(&i) {
                items[i] |= IS_ASCII_DIGIT;
            }
        }
        UsualChars {
            items,
            entries,
            entry_items,
            block: Block {
                id: block_id,
                key: match block_id {
                    u32::MAX => u32::MAX,
                    id => ((0xe0 | id >> 5) | (0x80 | id << 1 & 0x3f) << 8) & BLOCK_KEY_MASK,
                },
            },
        }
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

/// Any entry that cannot be emitted in one step by `read_usual` gets the `SLOW` bit so the hot
/// loop hands off to `Run::step`:
/// - multi-krama entries or prefix-only entries (no single krama)
/// - multi-char ॐ (e.g. `AUM`/`oṃ`): may need word-start or vowel-retraction checks
/// - entries whose explicit `kind` overrides the default krama kind
/// - entries with >2 continuation chars (only 2 fit)
fn entry_item(script_data: &ScriptData, entry: &Entry, block_id: u32) -> EntryItem {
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
    let (mut next, mut longer) = ([0; 2], [0; 2]);
    let mut free = next.iter_mut().zip(&mut longer);
    for &(c, target) in &entry.next {
        let index = index_of(c, block_id);
        if index == NO_INDEX {
            item |= NO_INDEX_CLASS;
        } else if let Some((next, longer)) = free.next() {
            (*next, *longer) = (index as u8, target);
        } else {
            item |= SLOW;
        }
    }
    EntryItem { item, next, longer }
}

fn krama_item(script_data: &ScriptData, krama: i16) -> Item {
    let text = script_data.krama_text(krama);
    let kind = ListKind::of_krama(krama);
    let is_slow = if script_data.is_brahmic {
        // (only the halant of `KRAMA_HALANT` is written without a joiner, see `make_kramas`)
        text == script_data.nuqta || (krama != KRAMA_HALANT && text == script_data.halant)
    } else {
        krama == KRAMA_HALANT || kind == ListKind::Matra
    };
    let slow = if is_slow { SLOW } else { 0 };
    let vyanjana = if kind == ListKind::Vyanjana {
        IS_VYANJANA
    } else {
        0
    };
    (krama as Item) << KRAMA_SHIFT | slow | vyanjana
}
