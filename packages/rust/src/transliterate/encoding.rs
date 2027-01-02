//! The two encodings that the engine reads and writes: UTF-8, and UTF-16 for the bindings of the
//! languages whose strings are UTF-16 (JavaScript, Java / Kotlin). For those a transliteration in
//! UTF-8 would be converted twice, which costs more than the transliteration.

use super::helpers::is_superscript;
use crate::script_data::usual_chars::{BLOCK_KEY_MASK, Block, NO_INDEX};
use crate::script_data::{Krama, NOT_USUAL, ScriptData, TEXT_UNITS};
use alloc::boxed::Box;

/// A character of the input of the loop of the usual ones: its index in `UsualChars::items` and its
/// length
#[derive(Clone, Copy)]
pub(crate) struct UsualChar {
    pub index: usize,
    pub len: usize,
}

impl UsualChar {
    /// The end of the text. (The length is not used, one that every character can have is faster.)
    pub const END: UsualChar = UsualChar {
        index: NO_INDEX,
        len: 1,
    };
}

pub(crate) trait Encoding: Copy + 'static {
    type Unit: Copy + Default + PartialEq + 'static;
    /// A text, always read as a valid one
    type Text: ?Sized;

    fn units(text: &Self::Text) -> &[Self::Unit];

    /// Units to allocate for the output of an input of `len` units, so that it rarely has to grow
    fn capacity_for(len: usize, from: &ScriptData, to: &ScriptData) -> usize;

    /// The character at `pos`, `None` at the end of the text
    fn char_at(text: &Self::Text, pos: usize) -> Option<char>;
    /// The last character of `units`, a text of whole characters
    fn last_char(units: &[Self::Unit]) -> Option<char>;
    fn char_len(c: char) -> usize;
    fn encode(text: &str) -> impl Iterator<Item = Self::Unit>;

    /// The character at `pos` for the loop of the usual ones, [`UsualChar::END`] at the end
    fn usual_char(units: &[Self::Unit], pos: usize, block: Block) -> UsualChar;

    /// The kramas of `script_data` in this encoding
    fn kramas(script_data: &'static ScriptData) -> &'static [Krama<Self::Unit>];

    /// The krama with the text of `joiner` and `text` together
    fn krama_of(joiner: &str, text: &str) -> Krama<Self::Unit> {
        let mut units = [Self::Unit::default(); TEXT_UNITS];
        let mut len = 0u8;
        for unit in Self::encode(joiner).chain(Self::encode(text)) {
            if let Some(slot) = units.get_mut(usize::from(len)) {
                *slot = unit;
            }
            len = len.saturating_add(1);
        }
        let ends_with_superscript = text.chars().next_back().is_some_and(is_superscript);
        let is_usual = usize::from(len) <= TEXT_UNITS && !ends_with_superscript;
        Krama {
            units,
            len,
            usual_len: if is_usual { len } else { NOT_USUAL },
            ends_with_superscript,
            written: 0,
            has_joiner: false,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Utf8;

impl Encoding for Utf8 {
    type Unit = u8;
    type Text = str;

    fn units(text: &str) -> &[u8] {
        text.as_bytes()
    }

    fn capacity_for(len: usize, from: &ScriptData, to: &ScriptData) -> usize {
        // ASCII to 3 bytes, or 3 to 4 bytes (or to a letter and its inherent vowel)
        let is_ascii_to_brahmic = !from.is_brahmic && to.is_brahmic;
        len.saturating_mul(if is_ascii_to_brahmic { 6 } else { 3 }) / 2
    }

    #[inline(always)]
    fn char_at(text: &str, pos: usize) -> Option<char> {
        text.get(pos..)?.chars().next()
    }

    fn last_char(units: &[u8]) -> Option<char> {
        // SAFETY: whole characters of a `str`.
        let text = unsafe { core::str::from_utf8_unchecked(units) };
        text.chars().next_back()
    }

    #[inline(always)]
    fn char_len(c: char) -> usize {
        c.len_utf8()
    }

    fn encode(text: &str) -> impl Iterator<Item = u8> {
        text.bytes()
    }

    #[inline(always)]
    fn usual_char(units: &[u8], pos: usize, block: Block) -> UsualChar {
        // Load 4 bytes starting at `pos` as a little-endian u32 `[b0, b1, b2, b3]` so we can
        // classify ASCII (1 byte) or a 3-byte Brahmic block char without UTF-8 branch chains.
        let units = if let Some(&[a, b, c, d]) = units.get(pos..pos + 4) {
            u32::from_le_bytes([a, b, c, d])
        } else if pos < units.len() {
            cold();
            // Near the end of the slice (< 4 bytes left): assemble up to 3 bytes safely.
            let at = |i| {
                units
                    .get(pos + i)
                    .map_or(0, |&byte| u32::from(byte) << (8 * i))
            };
            at(0) | at(1) | at(2)
        } else {
            cold();
            return UsualChar::END;
        };
        // See `BLOCK_KEY_MASK` in `usual_chars.rs` for the UTF-8 bit layout:
        // - `is_block` checks `b0` (all 8 bits) and `b1` (bits 1..=5) against `block.key`.
        // - `place` reconstructs the 7-bit offset `cp & 0x7F` inside the 128-char block:
        //     bit 6 of `cp` is bit 0 of `b1` (bit 8 of `units`), shifted right by 2 -> bit 6 (`0x40`)
        //     bits 0..=5 of `cp` are bits 0..=5 of `b2` (bits 16..=21 of `units`) -> `0x3f`
        let is_block = units & BLOCK_KEY_MASK == block.key;
        let place = (units >> 2 & 0x40) | (units >> 16 & 0x3f);
        let first = units & 0xff;
        let index = if is_block {
            0x80 | place as usize
        } else if first < 0x80 {
            first as usize
        } else {
            NO_INDEX
        };
        UsualChar {
            index,
            // (not used without an index)
            len: if is_block { 3 } else { 1 },
        }
    }

    fn kramas(script_data: &'static ScriptData) -> &'static [Krama<u8>] {
        script_data
            .utf8_kramas
            .get_or_init(|| Box::new(script_data.make_kramas::<Utf8>()))
    }
}

/// Marks a branch as a rare one, so that its code is not in between the one of the loop (that is 10%
/// of its time)
#[cold]
#[inline(always)]
pub(super) fn cold() {}

/// The character of two units, U+FFFD if they are not a surrogate pair
#[inline(never)]
fn char_of_pair(high: u16, low: u16) -> char {
    match (high, low) {
        (0xd800..0xdc00, 0xdc00..0xe000) => {
            let bits = u32::from(high & 0x3ff) << 10 | u32::from(low & 0x3ff);
            char::from_u32(0x10000 + bits).unwrap_or_default()
        }
        _ => char::REPLACEMENT_CHARACTER,
    }
}

/// UTF-16 as the languages with such strings have it: a surrogate without its other half is read
/// (and written) as U+FFFD.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Utf16;

impl Encoding for Utf16 {
    type Unit = u16;
    type Text = [u16];

    fn units(text: &[u16]) -> &[u16] {
        text
    }

    fn capacity_for(len: usize, _: &ScriptData, to: &ScriptData) -> usize {
        // a character of a script outside the BMP (its halant too) is two units
        let is_in_bmp = to.joiner.encode_utf16().count() == 1;
        // (a very long text can still grow: the memory of a WASM module is 4 GB)
        len.saturating_add(if is_in_bmp {
            (len / 4).min(1 << 20)
        } else {
            len
        })
    }

    #[inline(always)]
    fn char_at(text: &[u16], pos: usize) -> Option<char> {
        let &unit = text.get(pos)?;
        // (`None` for a surrogate)
        let c = char::from_u32(unit.into());
        Some(c.unwrap_or_else(|| {
            let next = text.get(pos + 1).copied();
            char_of_pair(unit, next.unwrap_or_default())
        }))
    }

    fn last_char(units: &[u16]) -> Option<char> {
        let (&last, before) = units.split_last()?;
        let c = char::from_u32(last.into());
        Some(c.unwrap_or_else(|| {
            let prev = before.last().copied();
            char_of_pair(prev.unwrap_or_default(), last)
        }))
    }

    #[inline(always)]
    fn char_len(c: char) -> usize {
        c.len_utf16()
    }

    fn encode(text: &str) -> impl Iterator<Item = u16> {
        text.encode_utf16()
    }

    #[inline(always)]
    fn usual_char(units: &[u16], pos: usize, block: Block) -> UsualChar {
        let Some(&unit) = units.get(pos) else {
            cold();
            return UsualChar::END;
        };
        let code = usize::from(unit);
        let index = if code >> 7 == block.id as usize {
            0x80 | code & 0x7f
        } else if code < 0x80 {
            code
        } else {
            NO_INDEX
        };
        UsualChar { index, len: 1 }
    }

    fn kramas(script_data: &'static ScriptData) -> &'static [Krama<u16>] {
        script_data
            .utf16_kramas
            .get_or_init(|| Box::new(script_data.make_kramas::<Utf16>()))
    }
}
