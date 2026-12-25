//! The two encodings that the engine reads and writes: UTF-8, and UTF-16 for the bindings of the
//! languages whose strings are UTF-16 (JavaScript, Java / Kotlin). For those a transliteration in
//! UTF-8 would be converted twice, which costs more than the transliteration.

use super::helpers::is_superscript;
use crate::script_data::{Krama, Kramas, ScriptData};
use alloc::vec::Vec;
use kernel::reading::{self, Block, NO_INDEX, Usual};
use kernel::{text, units};

pub(crate) trait Encoding: Copy + 'static {
    type Unit: Copy + Default + PartialEq + 'static;
    /// A reference to a text, always read as a valid one
    type Text<'a>: Copy;
    /// A short text that is written with one store
    type Piece: Copy + 'static;
    /// A text that is written
    type Output: 'static;

    fn units<'a>(text: Self::Text<'a>) -> &'a [Self::Unit];

    /// Units to allocate for the output of an input of `len` units, so that it rarely has to grow
    fn capacity_for(len: usize, from: &ScriptData, to: &ScriptData) -> usize;

    /// The character at `pos`, `None` at the end of the text
    fn char_at(text: Self::Text<'_>, pos: usize) -> Option<char>;
    /// The last character of `units`, a text of whole characters
    fn last_char(units: &[Self::Unit]) -> Option<char>;
    fn char_len(c: char) -> usize;
    fn encode(text: &str) -> impl Iterator<Item = Self::Unit>;

    /// `None` if the text is longer than a piece
    fn piece(text: &str) -> Option<Self::Piece>;
    fn new_output(capacity: usize) -> Self::Output;
    fn written(out: &Self::Output) -> &[Self::Unit];
    fn len(out: &Self::Output) -> usize;
    fn clear(out: &mut Self::Output);
    fn truncate(out: &mut Self::Output, len: usize);
    fn push(out: &mut Self::Output, piece: &Self::Piece);
    /// Pushes `joiner` only if `takes_joiner`, without a branch
    fn push_joined(
        out: &mut Self::Output,
        joiner: &Self::Piece,
        takes_joiner: bool,
        piece: &Self::Piece,
    );
    fn push_text(out: &mut Self::Output, text: &str);
    /// Moves what is from `middle` to `end` before what is from `start` to `middle`
    fn move_before(out: &mut Self::Output, start: usize, middle: usize, end: usize);

    /// The character at `pos` for the loop of the usual ones, which has no index at the end
    fn usual_char(units: &[Self::Unit], pos: usize, block: Block) -> Usual;

    /// The kramas of `script_data` in this encoding
    fn kramas(script_data: &'static ScriptData) -> &'static Kramas<Self::Piece>;

    /// `text` as a krama, which is not a svara
    fn krama_of(text: &str) -> Krama<Self::Piece> {
        let piece = Self::piece(text);
        let (is_long, ends_with_superscript) =
            (piece.is_none(), is_superscript(text.chars().next_back()));
        Krama {
            is_long,
            is_empty: text.is_empty(),
            piece: piece.or_else(|| Self::piece("")).expect("no text is short"),
            after_vyanjana: 0,
            ends_with_superscript,
            is_special: is_long || ends_with_superscript,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Utf8;

impl Encoding for Utf8 {
    type Unit = u8;
    type Text<'a> = &'a str;
    type Piece = text::Piece;
    type Output = text::Text;

    fn units<'a>(text: &'a str) -> &'a [u8] {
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
        let start = units.iter().rposition(|&unit| unit & 0xc0 != 0x80)?;
        core::str::from_utf8(&units[start..]).ok()?.chars().next()
    }

    #[inline(always)]
    fn char_len(c: char) -> usize {
        c.len_utf8()
    }

    fn encode(text: &str) -> impl Iterator<Item = u8> {
        text.bytes()
    }

    fn piece(text: &str) -> Option<text::Piece> {
        text::Piece::new(text)
    }

    fn new_output(capacity: usize) -> text::Text {
        text::Text::with_capacity(capacity)
    }

    #[inline(always)]
    fn written(out: &text::Text) -> &[u8] {
        out.as_str().as_bytes()
    }

    #[inline(always)]
    fn len(out: &text::Text) -> usize {
        out.len()
    }

    fn clear(out: &mut text::Text) {
        out.clear();
    }

    fn truncate(out: &mut text::Text, len: usize) {
        out.truncate(len);
    }

    #[inline(always)]
    fn push(out: &mut text::Text, piece: &text::Piece) {
        out.push(piece);
    }

    #[inline(always)]
    fn push_joined(
        out: &mut text::Text,
        joiner: &text::Piece,
        takes_joiner: bool,
        piece: &text::Piece,
    ) {
        out.push_joined(joiner, takes_joiner, piece);
    }

    fn push_text(out: &mut text::Text, text: &str) {
        out.push_str(text);
    }

    fn move_before(out: &mut text::Text, start: usize, middle: usize, end: usize) {
        out.move_before(start, middle, end);
    }

    #[inline(always)]
    fn usual_char(units: &[u8], pos: usize, block: Block) -> Usual {
        reading::usual_at(units, pos, block)
    }

    fn kramas(script_data: &'static ScriptData) -> &'static Kramas<text::Piece> {
        script_data
            .utf8_kramas
            .get_or_init(|| script_data.make_kramas::<Utf8>())
    }
}

/// UTF-16 as the languages with such strings have it: a surrogate without its other half is read
/// (and written) as U+FFFD.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Utf16;

impl Encoding for Utf16 {
    type Unit = u16;
    type Text<'a> = &'a [u16];
    type Piece = units::Piece;
    type Output = units::Text;

    fn units<'a>(text: &'a [u16]) -> &'a [u16] {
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
        let units = text.get(pos..)?.iter().take(2).copied();
        let c = char::decode_utf16(units).next()?;
        Some(c.unwrap_or(char::REPLACEMENT_CHARACTER))
    }

    fn last_char(units: &[u16]) -> Option<char> {
        let last_units = units.iter().skip(units.len().saturating_sub(2)).copied();
        let c = char::decode_utf16(last_units).last()?;
        Some(c.unwrap_or(char::REPLACEMENT_CHARACTER))
    }

    #[inline(always)]
    fn char_len(c: char) -> usize {
        c.len_utf16()
    }

    fn encode(text: &str) -> impl Iterator<Item = u16> {
        text.encode_utf16()
    }

    fn piece(text: &str) -> Option<units::Piece> {
        units::Piece::new(&text.encode_utf16().collect::<Vec<u16>>())
    }

    fn new_output(capacity: usize) -> units::Text {
        units::Text::with_capacity(capacity)
    }

    #[inline(always)]
    fn written(out: &units::Text) -> &[u16] {
        out.as_slice()
    }

    #[inline(always)]
    fn len(out: &units::Text) -> usize {
        out.len()
    }

    fn clear(out: &mut units::Text) {
        out.clear();
    }

    fn truncate(out: &mut units::Text, len: usize) {
        out.truncate(len);
    }

    #[inline(always)]
    fn push(out: &mut units::Text, piece: &units::Piece) {
        out.push(piece);
    }

    #[inline(always)]
    fn push_joined(
        out: &mut units::Text,
        joiner: &units::Piece,
        takes_joiner: bool,
        piece: &units::Piece,
    ) {
        out.push_joined(joiner, takes_joiner, piece);
    }

    fn push_text(out: &mut units::Text, text: &str) {
        out.push_slice(&text.encode_utf16().collect::<Vec<u16>>());
    }

    fn move_before(out: &mut units::Text, start: usize, middle: usize, end: usize) {
        out.move_before(start, middle, end);
    }

    #[inline(always)]
    fn usual_char(units: &[u16], pos: usize, block: Block) -> Usual {
        let index = match units.get(pos).map(|&unit| usize::from(unit)) {
            Some(code) if code >> 7 == block.id() as usize => 0x80 | code & 0x7f,
            Some(code) if code < 0x80 => code,
            _ => NO_INDEX,
        };
        Usual { index, len: 1 }
    }

    fn kramas(script_data: &'static ScriptData) -> &'static Kramas<units::Piece> {
        script_data
            .utf16_kramas
            .get_or_init(|| script_data.make_kramas::<Utf16>())
    }
}
