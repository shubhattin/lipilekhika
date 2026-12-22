//! The two encodings that the loops of `fast_paths.rs` read and write: UTF-8, and UTF-16 for the
//! bindings of the languages whose strings are UTF-16 (JavaScript, Java / Kotlin). For those a
//! transliteration in UTF-8 would be converted twice, which costs more than the transliteration.
//!
//! A loop is written once, for an [`Encoding`], and never looks at a unit itself. What is written
//! goes through an [`Out`].

use super::helpers::{decode_utf8_brahmic_unchecked, decode_utf8_unchecked};
use crate::script_data::usual_chars::{self as usual, UsualChars};
use crate::script_data::{KramaMeta, ScriptData, ShortText};
use alloc::string::String;
use alloc::vec::Vec;
use core::mem::ManuallyDrop;

/// Free units in the output at the start of a step of a loop. A step writes at most two joiners
/// and a krama (`JOINER_UNITS` and `KRAMA_UNITS` are stored for them); a longer text makes its own
/// room and leaves this much free again.
pub(crate) const ROOM: usize = 32;

/// The units stored for a krama whose text is not longer
const KRAMA_UNITS: usize = 8;

/// A character of the input of the loop of the usual ones: its index in `UsualChars::items`, its
/// length and its units
#[derive(Clone, Copy)]
pub(crate) struct UsualChar {
    pub index: usize,
    pub len: usize,
    units: u32,
}

pub(crate) trait Encoding: Copy + 'static {
    type Unit: Copy + Default + PartialEq + Into<u32> + 'static;
    /// A text, always read as a valid one
    type Text: ?Sized;
    type Buffer: Default;

    /// The units that are read for a usual character and the one after it
    const USUAL_CHARS_UNITS: usize;
    /// The units stored for a joiner (the 8 bytes of a [`ShortText`])
    const JOINER_UNITS: usize;

    fn units(text: &Self::Text) -> &[Self::Unit];
    fn into_units(buffer: Self::Buffer) -> Vec<Self::Unit>;
    /// # Safety
    /// `units` is a text of whole characters.
    unsafe fn from_units(units: Vec<Self::Unit>) -> Self::Buffer;

    /// Units to allocate for the output, so that it rarely has to grow
    ///
    /// - `num`: in UTF-8, `num / 2` for a unit of the input
    /// - `joiner`: [`Self::joiner`] of the target script
    fn capacity_for(input_len: usize, num: usize, joiner: ShortText) -> usize;

    /// The character at `pos` and its length
    ///
    /// # Safety
    /// `pos < units.len()`, `units` is of [`Self::units`] and a character starts at `pos`.
    unsafe fn decode(units: &[Self::Unit], pos: usize) -> (char, usize);

    /// [`Self::decode`], the characters of the brahmic scripts first
    ///
    /// # Safety
    /// As for [`Self::decode`].
    #[inline(always)]
    unsafe fn decode_brahmic(units: &[Self::Unit], pos: usize) -> (char, usize) {
        // SAFETY: the caller's contract.
        unsafe { Self::decode(units, pos) }
    }

    /// The last character of `units`, a text of whole characters
    fn last_char(units: &[Self::Unit]) -> Option<char>;

    /// Whether the last character of `units` is a Tamil-Extended superscript (² ³ ⁴)
    fn ends_with_superscript(units: &[Self::Unit]) -> bool;

    fn char_len(ch: char) -> usize;

    /// The length of `text` in this encoding
    fn text_len(text: &str) -> usize;

    /// Whether the character which starts with `unit` can be a combining mark (U+0300 - U+036F)
    fn can_be_combining_mark(unit: Self::Unit) -> bool;

    /// # Safety
    /// `USUAL_CHARS_UNITS / 2` units can be read at `at`, where a character starts.
    unsafe fn usual_char(at: *const Self::Unit, usual: &UsualChars) -> UsualChar;

    /// The kramas of `script_data`, with their texts in this encoding
    fn kramas(script_data: &ScriptData) -> Kramas<Self>;

    /// `ScriptData::joiner` in this encoding
    fn joiner(script_data: &ScriptData) -> ShortText;

    fn ascii(byte: u8) -> Self::Unit;

    /// Stores the units of `c` at `at`
    ///
    /// # Safety
    /// `USUAL_CHARS_UNITS / 2` units are free at `at`.
    unsafe fn store_usual_char(at: *mut Self::Unit, c: UsualChar);

    fn put_text(out: &mut Out<Self>, text: &str);

    /// Copies the character `ch` which is `units`
    fn put_char(out: &mut Out<Self>, ch: char, units: &[Self::Unit]);
}

#[derive(Clone, Copy)]
pub(crate) struct Utf8;

impl Encoding for Utf8 {
    type Unit = u8;
    type Text = str;
    type Buffer = String;

    const USUAL_CHARS_UNITS: usize = 8;
    const JOINER_UNITS: usize = 8;

    #[inline(always)]
    fn units(text: &str) -> &[u8] {
        text.as_bytes()
    }

    #[inline(always)]
    fn into_units(buffer: String) -> Vec<u8> {
        buffer.into_bytes()
    }

    #[inline(always)]
    unsafe fn from_units(units: Vec<u8>) -> String {
        // SAFETY: the caller's contract.
        unsafe { String::from_utf8_unchecked(units) }
    }

    #[inline(always)]
    fn capacity_for(input_len: usize, num: usize, _: ShortText) -> usize {
        (input_len.saturating_mul(num) >> 1).saturating_add(ROOM)
    }

    #[inline(always)]
    unsafe fn decode(units: &[u8], pos: usize) -> (char, usize) {
        // SAFETY: the caller's contract, a text is a `str`.
        unsafe { decode_utf8_unchecked(units, pos) }
    }

    #[inline(always)]
    unsafe fn decode_brahmic(units: &[u8], pos: usize) -> (char, usize) {
        // SAFETY: the caller's contract, a text is a `str`.
        unsafe { decode_utf8_brahmic_unchecked(units, pos) }
    }

    #[inline]
    fn last_char(units: &[u8]) -> Option<char> {
        // SAFETY: whole characters of a `str`.
        unsafe { core::str::from_utf8_unchecked(units) }
            .chars()
            .next_back()
    }

    #[inline(always)]
    fn ends_with_superscript(units: &[u8]) -> bool {
        matches!(units, [.., 0xC2, 0xB2 | 0xB3] | [.., 0xE2, 0x81, 0xB4])
    }

    #[inline(always)]
    fn char_len(ch: char) -> usize {
        ch.len_utf8()
    }

    #[inline(always)]
    fn text_len(text: &str) -> usize {
        text.len()
    }

    #[inline(always)]
    fn can_be_combining_mark(unit: u8) -> bool {
        unit & 0xFE == 0xCC
    }

    #[inline(always)]
    unsafe fn usual_char(at: *const u8, usual: &UsualChars) -> UsualChar {
        // SAFETY: the caller's contract.
        let units = u32::from_le(unsafe { (at as *const u32).read_unaligned() });
        let is_block = units & usual::BLOCK_KEY_MASK == usual.block_key;
        let place = (units >> 2 & 0x40) | (units >> 16 & 0x3f);
        let first = units & 0xff;
        let index = if is_block {
            0x80 | place as usize
        } else if first < 0x80 {
            first as usize
        } else {
            usual::NO_INDEX
        };
        UsualChar {
            index,
            // (not used without an index)
            len: if is_block { 3 } else { 1 },
            units,
        }
    }

    #[inline(always)]
    fn kramas(script_data: &ScriptData) -> Kramas<Utf8> {
        Kramas {
            meta: script_data.krama_meta.as_ptr(),
            blob: script_data.krama_text_blob.as_ptr(),
        }
    }

    #[inline(always)]
    fn joiner(script_data: &ScriptData) -> ShortText {
        script_data.joiner
    }

    #[inline(always)]
    fn ascii(byte: u8) -> u8 {
        byte
    }

    #[inline(always)]
    unsafe fn store_usual_char(at: *mut u8, c: UsualChar) {
        // SAFETY: the caller's contract.
        unsafe { (at as *mut u32).write_unaligned(c.units.to_le()) }
    }

    #[inline(always)]
    fn put_text(out: &mut Out<Utf8>, text: &str) {
        out.put_units(text.as_bytes());
    }

    #[inline(always)]
    fn put_char(out: &mut Out<Utf8>, _: char, units: &[u8]) {
        out.put_units(units);
    }
}

/// UTF-16 as the languages with such strings have it: a surrogate without its other half is read
/// (and written) as U+FFFD.
#[derive(Clone, Copy)]
pub(crate) struct Utf16;

impl Encoding for Utf16 {
    type Unit = u16;
    type Text = [u16];
    type Buffer = Vec<u16>;

    const USUAL_CHARS_UNITS: usize = 2;
    const JOINER_UNITS: usize = 4;

    #[inline(always)]
    fn units(text: &[u16]) -> &[u16] {
        text
    }

    #[inline(always)]
    fn into_units(buffer: Vec<u16>) -> Vec<u16> {
        buffer
    }

    #[inline(always)]
    unsafe fn from_units(units: Vec<u16>) -> Vec<u16> {
        units
    }

    #[inline(always)]
    fn capacity_for(input_len: usize, _: usize, joiner: ShortText) -> usize {
        // a character of a script outside the BMP (its halant too) is two units
        let is_in_bmp = joiner.len == 1;
        // (a very long text can still grow: the memory of a WASM module is 4 GB)
        let more = if is_in_bmp {
            (input_len / 4).min(1 << 20)
        } else {
            input_len
        };
        input_len.saturating_add(more).saturating_add(ROOM)
    }

    #[inline(always)]
    unsafe fn decode(units: &[u16], pos: usize) -> (char, usize) {
        // SAFETY: the caller's contract.
        let unit = u32::from(unsafe { *units.get_unchecked(pos) });
        match char::from_u32(unit) {
            Some(ch) => (ch, 1),
            None => decode_surrogate(unit, units.get(pos + 1).copied()),
        }
    }

    #[inline]
    fn last_char(units: &[u16]) -> Option<char> {
        let (&last, before) = units.split_last()?;
        Some(match char::from_u32(u32::from(last)) {
            Some(ch) => ch,
            None => before
                .last()
                .and_then(|&first| pair(u32::from(first), last))
                .unwrap_or(char::REPLACEMENT_CHARACTER),
        })
    }

    #[inline(always)]
    fn ends_with_superscript(units: &[u16]) -> bool {
        matches!(units, [.., 0xB2 | 0xB3 | 0x2074])
    }

    #[inline(always)]
    fn char_len(ch: char) -> usize {
        ch.len_utf16()
    }

    fn text_len(text: &str) -> usize {
        text.chars().map(char::len_utf16).sum()
    }

    #[inline(always)]
    fn can_be_combining_mark(unit: u16) -> bool {
        unit >> 8 == 3
    }

    #[inline(always)]
    unsafe fn usual_char(at: *const u16, usual: &UsualChars) -> UsualChar {
        // SAFETY: the caller's contract.
        let unit = u32::from(unsafe { *at });
        let index = if unit >> 7 == usual.block_id {
            0x80 | (unit & 0x7f) as usize
        } else if unit < 0x80 {
            unit as usize
        } else {
            usual::NO_INDEX
        };
        UsualChar {
            index,
            len: 1,
            units: unit,
        }
    }

    #[inline(always)]
    fn kramas(script_data: &ScriptData) -> Kramas<Utf16> {
        let texts = script_data.utf16_kramas();
        Kramas {
            meta: texts.meta.as_ptr(),
            blob: texts.blob.as_ptr(),
        }
    }

    #[inline(always)]
    fn joiner(script_data: &ScriptData) -> ShortText {
        script_data.utf16_kramas().joiner
    }

    #[inline(always)]
    fn ascii(byte: u8) -> u16 {
        u16::from(byte)
    }

    #[inline(always)]
    unsafe fn store_usual_char(at: *mut u16, c: UsualChar) {
        // SAFETY: the caller's contract.
        unsafe { *at = c.units as u16 }
    }

    fn put_text(out: &mut Out<Utf16>, text: &str) {
        let mut buf = out.take().into_vec();
        push_utf16(&mut buf, text);
        *out = Out::of(&mut ManuallyDrop::new(buf));
        out.make_room(ROOM);
    }

    #[inline(always)]
    fn put_char(out: &mut Out<Utf16>, ch: char, _: &[u16]) {
        // (`ch` and not the units: a surrogate alone is U+FFFD)
        out.make_room(2 + ROOM);
        let mut units = [0; 2];
        for &unit in ch.encode_utf16(&mut units).iter() {
            // SAFETY: there is room for both.
            unsafe { out.put(unit) };
        }
    }
}

/// Adds `text` to `units`
#[inline(never)]
pub(crate) fn push_utf16(units: &mut Vec<u16>, text: &str) {
    // (not more units than bytes)
    units.reserve(text.len());
    for unit in text.encode_utf16() {
        units.push(unit);
    }
}

/// The character of a surrogate pair, `None` if it is not one
#[inline]
fn pair(first: u32, second: u16) -> Option<char> {
    let second = u32::from(second);
    if first & 0xFC00 != 0xD800 || second & 0xFC00 != 0xDC00 {
        return None;
    }
    char::from_u32(0x10000 + ((first & 0x3FF) << 10 | second & 0x3FF))
}

/// The character at the surrogate `unit` and its length
#[inline]
fn decode_surrogate(unit: u32, next: Option<u16>) -> (char, usize) {
    match next.and_then(|next| pair(unit, next)) {
        Some(ch) => (ch, 2),
        None => (char::REPLACEMENT_CHARACTER, 1),
    }
}

/// The output of a fast path: a `Vec` taken apart (see the docs of `fast_paths.rs`).
///
/// Dropping it without [`Out::into_buffer`] leaks the buffer (only possible when a loop panics).
pub(crate) struct Out<E: Encoding> {
    /// the allocation
    start: *mut E::Unit,
    /// where the next unit goes
    at: *mut E::Unit,
    /// the end of the allocation
    end: *mut E::Unit,
}

/// `Vec::reserve` on an [`Out`], by value so that its parts can stay in registers
#[cold]
#[inline(never)]
fn grow<E: Encoding>(out: Out<E>, additional: usize) -> Out<E> {
    let mut buf = ManuallyDrop::new(out.into_vec());
    buf.reserve(additional);
    Out::of(&mut buf)
}

impl<E: Encoding> Out<E> {
    /// Reuses the allocation of `buf` (its contents are discarded)
    #[inline(always)]
    pub fn new(buf: E::Buffer, capacity: usize) -> Out<E> {
        let mut buf = E::into_units(buf);
        let mut buf = ManuallyDrop::new(if buf.capacity() == 0 {
            // nothing to reuse: allocate exactly, skipping `reserve`'s growth logic
            Vec::with_capacity(capacity)
        } else {
            buf.clear();
            buf.reserve(capacity);
            buf
        });
        Out::of(&mut buf)
    }

    #[inline(always)]
    fn of(buf: &mut ManuallyDrop<Vec<E::Unit>>) -> Out<E> {
        let (start, len, cap) = (buf.as_mut_ptr(), buf.len(), buf.capacity());
        // SAFETY: `len <= cap`, both inside (or at the end of) the allocation.
        let (at, end) = unsafe { (start.add(len), start.add(cap)) };
        Out { start, at, end }
    }

    /// The parts, to give the output to a call by value
    #[inline(always)]
    pub fn take(&mut self) -> Out<E> {
        Out { ..*self }
    }

    #[inline(always)]
    fn into_vec(self) -> Vec<E::Unit> {
        let len = self.len();
        let cap = Self::distance(self.start, self.end);
        // SAFETY: the parts are the ones of the `Vec` of `Out::of`, its first `len` units were
        // written.
        unsafe { Vec::from_raw_parts(self.start, len, cap) }
    }

    #[inline(always)]
    pub fn into_buffer(self) -> E::Buffer {
        // SAFETY: only whole texts were written (each write adds a text or a char).
        unsafe { E::from_units(self.into_vec()) }
    }

    #[inline(always)]
    fn distance(from: *mut E::Unit, to: *mut E::Unit) -> usize {
        (to as usize - from as usize) / size_of::<E::Unit>()
    }

    #[inline(always)]
    pub fn len(&self) -> usize {
        Self::distance(self.start, self.at)
    }

    #[inline(always)]
    fn free(&self) -> usize {
        Self::distance(self.at, self.end)
    }

    #[inline(always)]
    pub fn make_room(&mut self, additional: usize) {
        if self.free() < additional {
            *self = grow(self.take(), additional);
        }
    }

    /// Stores the 8 bytes of `text` and counts them if `condition`
    ///
    /// # Safety
    /// At least `JOINER_UNITS` units are free, `text` is an [`Encoding::joiner`].
    #[inline(always)]
    pub unsafe fn put_short_if(&mut self, text: ShortText, condition: bool) {
        debug_assert!(self.free() >= E::JOINER_UNITS);
        // SAFETY: the caller's contract.
        unsafe {
            (self.at as *mut u64).write_unaligned(text.word);
            self.at = self.at.add(if condition { text.len as usize } else { 0 });
        }
    }

    /// Copies a usual character
    ///
    /// # Safety
    /// At least `USUAL_CHARS_UNITS / 2` units are free.
    #[inline(always)]
    pub unsafe fn put_usual_char(&mut self, c: UsualChar) {
        debug_assert!(self.free() >= E::USUAL_CHARS_UNITS / 2);
        // SAFETY: the caller's contract.
        unsafe {
            E::store_usual_char(self.at, c);
            self.at = self.at.add(c.len);
        }
    }

    /// # Safety
    /// At least 1 unit is free.
    #[inline(always)]
    unsafe fn put(&mut self, unit: E::Unit) {
        debug_assert!(self.free() >= 1);
        // SAFETY: the caller's contract.
        unsafe {
            *self.at = unit;
            self.at = self.at.add(1);
        }
    }

    /// # Safety
    /// At least 1 unit is free, `byte` is ASCII.
    #[inline(always)]
    pub unsafe fn put_ascii(&mut self, byte: u8) {
        debug_assert!(byte < 0x80);
        // SAFETY: the caller's contract.
        unsafe { self.put(E::ascii(byte)) };
    }

    /// Copies `units`, a text of any length, and leaves `ROOM` units free
    #[inline(always)]
    fn put_units(&mut self, units: &[E::Unit]) {
        self.make_room(units.len() + ROOM);
        // SAFETY: `units.len()` units are free, a new allocation does not overlap `units`.
        unsafe {
            core::ptr::copy_nonoverlapping(units.as_ptr(), self.at, units.len());
            self.at = self.at.add(units.len());
        }
    }

    /// The text of a krama. `ROOM` units are free after it if they were before the step.
    ///
    /// # Safety
    /// At least `KRAMA_UNITS` units are free, `kramas` is the one of the script `km` is of.
    #[inline(always)]
    pub unsafe fn put_krama(&mut self, kramas: Kramas<E>, km: KramaMeta) {
        debug_assert!(self.free() >= KRAMA_UNITS);
        let len = km.text_len();
        // SAFETY: `text_offset + KRAMA_UNITS` and `text_offset + text_len` of every krama are in
        // `blob` (checked by the load of `lipi_data.bin`, and `Utf16Kramas::of` makes it so).
        // `KRAMA_UNITS` are free in the output (the caller's contract), `len` after `make_room`.
        unsafe {
            let src = kramas.blob.add(km.text_offset());
            if len <= KRAMA_UNITS {
                (self.at as *mut [E::Unit; KRAMA_UNITS])
                    .write_unaligned((src as *const [E::Unit; KRAMA_UNITS]).read_unaligned());
            } else {
                self.make_room(len + ROOM);
                core::ptr::copy_nonoverlapping(src, self.at, len);
            }
            self.at = self.at.add(len);
        }
    }

    /// What was written so far
    #[inline(always)]
    pub fn written(&mut self) -> &mut [E::Unit] {
        // SAFETY: the first `len` units of the allocation were written.
        unsafe { core::slice::from_raw_parts_mut(self.start, self.len()) }
    }

    /// Whether the text ends with a Tamil-Extended superscript (² ³ ⁴)
    #[inline(always)]
    pub fn ends_with_superscript(&self) -> bool {
        // SAFETY: the first `len` units were written.
        E::ends_with_superscript(unsafe { core::slice::from_raw_parts(self.start, self.len()) })
    }
}

/// The krama texts of the target script (`KramaMeta`s and the text they point into)
#[derive(Clone, Copy)]
pub(crate) struct Kramas<E: Encoding> {
    meta: *const KramaMeta,
    blob: *const E::Unit,
}

impl<E: Encoding> Kramas<E> {
    /// # Safety
    /// `index` comes from the lookup tables of a script (a char table, a map entry, or the mAtrA
    /// of a krama): the load of `lipi_data.bin` checked that they are below the number of kramas,
    /// which is the same for every script.
    #[inline(always)]
    pub unsafe fn get(self, index: usize) -> KramaMeta {
        // SAFETY: the caller's contract, `meta` points to the kramas of the script.
        unsafe { *self.meta.add(index) }
    }

    /// The mAtrA of the svara `km`, an empty text if it has none
    ///
    /// # Safety
    /// `km` is a krama of these.
    #[inline(always)]
    pub unsafe fn matra_of(self, km: KramaMeta) -> KramaMeta {
        let index = km.matra_krama_idx();
        if index < 0 {
            KramaMeta::default()
        } else {
            // SAFETY: the caller's contract (the load checked the mAtrA index of every krama).
            unsafe { self.get(index as usize) }
        }
    }
}

/// The characters of a text from the last to the first
pub(crate) struct CharsFromEnd<'a, E: Encoding>(pub &'a [E::Unit]);

impl<E: Encoding> Iterator for CharsFromEnd<'_, E> {
    type Item = char;

    #[inline]
    fn next(&mut self) -> Option<char> {
        let ch = E::last_char(self.0)?;
        self.0 = &self.0[..self.0.len() - E::char_len(ch)];
        Some(ch)
    }
}
