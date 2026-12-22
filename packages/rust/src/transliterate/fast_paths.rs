//! The streaming fast paths: plain transliterations (no custom rules, not from Tamil-Extended, no
//! Sinhala conjunct-enabling halant) read the UTF-8 input and write the output directly, with no
//! char table of the input and no context object. They are tested against the generic path
//! (`transliterate_text_core_with`), which stays the reference of the behaviour.
//!
//! What keeps the loops small:
//!
//! - The output is an [`Out`]: its pointer, length and capacity are local values of the loop
//!   (a `&mut String` passed to a call that is not inlined has to live in memory). Room for the
//!   texts of a step is made once at its start, the writes are then single 8-byte stores.
//! - A halant / inherent vowel that depends on the item before is always stored, only the length
//!   added for it depends on the condition: there is no branch to mispredict.
//! - The rare cases are calls that take the state by value and return it.

use super::helpers::{
    OM_KRAMA_INDEX, PrevContextBuilder, ZWJ, ZWNJ, decode_utf8_brahmic_unchecked,
    decode_utf8_unchecked, is_fully_read_krama, is_latin_combining_mark,
    is_ta_ext_superscript_tail, is_vedic_svara_tail, is_word_char, with_tail,
};
use crate::ScriptListEnum;
use crate::script_data::usual_chars::{self as usual, UsualChars};
use crate::script_data::{
    CharIndexTable, CompactMapEntry, DIRECT_KRAMA_FLAG, KramaKind, KramaMeta, ListKind, MapTable,
    SKIP_CHAR_TAG, ScriptData, ShortText,
};
use alloc::string::String;
use alloc::vec::Vec;
use core::mem::ManuallyDrop;

const ANYA: u32 = ListKind::Anya as u32;
const VYANJANA: u32 = ListKind::Vyanjana as u32;
const MATRA: u32 = ListKind::Matra as u32;
const SVARA: u32 = ListKind::Svara as u32;

/// Free bytes in the output at the start of a step of a loop. A step writes at most three short
/// texts (8-byte stores); a longer text makes its own room and leaves this much free again.
const ROOM: usize = 32;

/// The output of a fast path: a `String` taken apart (see the module docs).
///
/// Dropping it without [`Out::into_string`] leaks the buffer (only possible when a loop panics).
struct Out {
    /// the allocation
    start: *mut u8,
    /// where the next byte goes
    at: *mut u8,
    /// the end of the allocation
    end: *mut u8,
}

/// `Vec::reserve` on an [`Out`], by value so that its parts can stay in registers
#[cold]
#[inline(never)]
fn grow(out: Out, additional: usize) -> Out {
    let mut buf = ManuallyDrop::new(out.into_vec());
    buf.reserve(additional);
    Out::of(&mut buf)
}

impl Out {
    /// Reuses the allocation of `buf` (its contents are discarded)
    #[inline(always)]
    fn new(buf: String, capacity: usize) -> Out {
        let mut buf = ManuallyDrop::new(if buf.capacity() == 0 {
            // nothing to reuse: allocate exactly, skipping `reserve`'s growth logic
            Vec::with_capacity(capacity)
        } else {
            let mut buf = buf.into_bytes();
            buf.clear();
            buf.reserve(capacity);
            buf
        });
        Out::of(&mut buf)
    }

    #[inline(always)]
    fn of(buf: &mut ManuallyDrop<Vec<u8>>) -> Out {
        let (start, len, cap) = (buf.as_mut_ptr(), buf.len(), buf.capacity());
        // SAFETY: `len <= cap`, both inside (or at the end of) the allocation.
        let (at, end) = unsafe { (start.add(len), start.add(cap)) };
        Out { start, at, end }
    }

    #[inline(always)]
    fn into_vec(self) -> Vec<u8> {
        let len = self.len();
        let cap = self.end as usize - self.start as usize;
        // SAFETY: the parts are the ones of the `Vec<u8>` of `Out::of`, its first `len` bytes were
        // written.
        unsafe { Vec::from_raw_parts(self.start, len, cap) }
    }

    #[inline(always)]
    fn into_string(self) -> String {
        // SAFETY: only whole UTF-8 texts were written (each write adds a `&str` or a char of the
        // input).
        unsafe { String::from_utf8_unchecked(self.into_vec()) }
    }

    #[inline(always)]
    fn len(&self) -> usize {
        self.at as usize - self.start as usize
    }

    #[inline(always)]
    fn make_room(&mut self, additional: usize) {
        if (self.end as usize - self.at as usize) < additional {
            let Out { start, at, end } = *self;
            *self = grow(Out { start, at, end }, additional);
        }
    }

    /// Stores the 8 bytes of `text` and counts them if `condition`
    ///
    /// # Safety
    /// At least 8 bytes are free.
    #[inline(always)]
    unsafe fn put_short_if(&mut self, text: ShortText, condition: bool) {
        debug_assert!(self.end as usize - self.at as usize >= 8);
        // SAFETY: the caller's contract.
        unsafe {
            (self.at as *mut u64).write_unaligned(text.word);
            self.at = self.at.add(if condition { text.len as usize } else { 0 });
        }
    }

    /// The first `len` bytes of `utf8` (little-endian), which are whole characters
    ///
    /// # Safety
    /// At least 4 bytes are free, `len <= 4`.
    #[inline(always)]
    unsafe fn put_utf8(&mut self, utf8: u32, len: usize) {
        debug_assert!(self.end as usize - self.at as usize >= 4 && len <= 4);
        // SAFETY: the caller's contract.
        unsafe {
            (self.at as *mut u32).write_unaligned(utf8.to_le());
            self.at = self.at.add(len);
        }
    }

    /// # Safety
    /// At least 1 byte is free, `byte` is ASCII.
    #[inline(always)]
    unsafe fn put_ascii(&mut self, byte: u8) {
        debug_assert!(self.end > self.at && byte < 0x80);
        // SAFETY: the caller's contract.
        unsafe {
            *self.at = byte;
            self.at = self.at.add(1);
        }
    }

    /// Copies `text`, of any length, and leaves `ROOM` bytes free
    #[inline(always)]
    fn put_str(&mut self, text: &str) {
        self.make_room(text.len() + ROOM);
        // SAFETY: `text.len()` bytes are free, a new allocation does not overlap `text`.
        unsafe {
            core::ptr::copy_nonoverlapping(text.as_ptr(), self.at, text.len());
            self.at = self.at.add(text.len());
        }
    }

    /// Whether the text ends with a Tamil-Extended superscript (² ³ ⁴)
    #[inline(always)]
    fn ends_with_superscript(&self) -> bool {
        // SAFETY: the first `len` bytes were written, a superscript has at least two.
        self.len() >= 2
            && unsafe {
                match (*self.at.sub(2), *self.at.sub(1)) {
                    (0xC2, 0xB2 | 0xB3) => true,             // ² ³
                    (0x81, 0xB4) => *self.at.sub(3) == 0xE2, // ⁴ (0x81 is not the first byte of a char)
                    _ => false,
                }
            }
    }

    /// The text of a krama. `ROOM` bytes are free after it if they were before the step.
    ///
    /// # Safety
    /// At least 8 bytes are free, `kramas` is the one of the script `km` is of.
    #[inline(always)]
    unsafe fn put_krama(&mut self, kramas: Kramas, km: KramaMeta) {
        debug_assert!(self.end as usize - self.at as usize >= 8);
        let len = km.text_len();
        // SAFETY: the load of `lipi_data.bin` checked `text_offset + 8` and `text_offset +
        // text_len` for every krama to be in `blob`. 8 bytes are free in the output (the caller's
        // contract), `len` after `make_room`.
        unsafe {
            let src = kramas.blob.add(km.text_offset());
            if len <= 8 {
                (self.at as *mut u64).write_unaligned((src as *const u64).read_unaligned());
            } else {
                self.make_room(len + ROOM);
                core::ptr::copy_nonoverlapping(src, self.at, len);
            }
            self.at = self.at.add(len);
        }
    }
}

/// The krama texts of the target script (`KramaMeta`s and the text they point into)
#[derive(Clone, Copy)]
struct Kramas {
    meta: *const KramaMeta,
    blob: *const u8,
}

impl Kramas {
    #[inline(always)]
    fn of(script_data: &ScriptData) -> Kramas {
        Kramas {
            meta: script_data.krama_meta.as_ptr(),
            blob: script_data.krama_text_blob.as_ptr(),
        }
    }

    /// # Safety
    /// `index` comes from the lookup tables of a script (a char table, a map entry, or the mAtrA
    /// of a krama): the load of `lipi_data.bin` checked that they are below the number of kramas,
    /// which is the same for every script.
    #[inline(always)]
    unsafe fn get(self, index: usize) -> KramaMeta {
        // SAFETY: the caller's contract, `meta` points to the kramas of the script.
        unsafe { *self.meta.add(index) }
    }

    /// The mAtrA of the svara `km`, an empty text if it has none
    ///
    /// # Safety
    /// `km` is a krama of these.
    #[inline(always)]
    unsafe fn matra_of(self, km: KramaMeta) -> KramaMeta {
        let index = km.matra_krama_idx();
        if index < 0 {
            KramaMeta::default()
        } else {
            // SAFETY: the caller's contract (the load checked the mAtrA index of every krama).
            unsafe { self.get(index as usize) }
        }
    }
}

/// The entries of a map, by the indexes in its char table and in the transitions
#[derive(Clone, Copy)]
struct Entries(*const CompactMapEntry);

impl Entries {
    /// # Safety
    /// `index` comes from the char table of the map or from a transition of one of its entries
    /// (the load of `lipi_data.bin` checked that they are entries of the map).
    #[inline(always)]
    unsafe fn get(self, index: usize) -> &'static CompactMapEntry {
        // SAFETY: the caller's contract, the entries are in the embedded `lipi_data.bin`.
        unsafe { &*self.0.add(index) }
    }
}

/// The map read by a fast path and its chars: the one of the source script, or in typing the
/// typing map of the target script
#[inline(always)]
fn map_of(lookup_data: &ScriptData, typing: bool) -> (&CharIndexTable, &MapTable) {
    if typing {
        (lookup_data.typing_chars(), lookup_data.typing_map())
    } else {
        (
            &lookup_data.combined_char_lookup,
            &lookup_data.text_to_krama_map,
        )
    }
}

/// The index of the krama that an entry stands for, negative if it is not a single one.
/// (`fallback_krama_idx` is only set where there is no krama, both are `-1` else.)
#[inline(always)]
fn krama_of_entry(entry: &CompactMapEntry) -> i8 {
    entry.single_krama & entry.fallback_krama_idx
}

/// Capacity for an output of about `num / 2` times the input
#[inline(always)]
fn capacity_for(input_len: usize, num: usize) -> usize {
    (input_len.saturating_mul(num) >> 1).saturating_add(ROOM)
}

// ---------------------------------------------------------------------------------------------
// From a brahmic script
// ---------------------------------------------------------------------------------------------

/// Whether the text before `byte_pos` is a syllable base for a dead-consonant sign
/// (Tamil anusvAra ம்), operating directly on `&str` without a cursor buffer.
#[inline(never)]
fn sign_has_base_str(script_data: &ScriptData, text: &str, byte_pos: usize) -> bool {
    let Some(mut prefix) = text.get(..byte_pos) else {
        return false;
    };
    while let Some(c) = prefix.chars().next_back() {
        if is_vedic_svara_tail(Some(c)) {
            let Some(next) = prefix.get(..prefix.len() - c.len_utf8()) else {
                return false;
            };
            prefix = next;
        } else {
            break;
        }
    }
    let Some(prev) = prefix.chars().next_back() else {
        return false;
    };
    let krama_index = script_data.krama_index_of_char(prev).or_else(|| {
        let prev_start = prefix.len() - prev.len_utf8();
        let prev2 = prefix.get(..prev_start)?.chars().next_back()?;
        let start = prev_start - prev2.len_utf8();
        let map_index = script_data.text_to_krama_map_index(prefix.get(start..)?, false)?;
        usize::try_from(*script_data.text_to_krama_map.krama(map_index)?.last()?).ok()
    });
    krama_index
        .and_then(|i| script_data.krama_meta.get(i))
        .and_then(|m| m.kind())
        .is_some_and(|k| k.is_vyanjana() || k.is_svara() || k.is_matra())
}

/// brahmic -> other: what the inherent vowel depends on, the last item(s) read. (The other parts
/// of the context, which `PrevContextBuilder` has, are only seen in typing.)
mod base {
    use super::VYANJANA;

    /// not a vyanjana
    pub const NONE: u32 = 0;
    /// a vyanjana: it has its inherent vowel, unless a mAtrA, halant or nuqta follows
    pub const IS_VYANJANA: u32 = 1;
    /// a vyanjana + nuqta
    pub const VYANJANA_NUQTA: u32 = 2;

    #[inline(always)]
    pub fn after(base: u32, kind: u32, is_nuqta: bool) -> u32 {
        if kind == VYANJANA {
            IS_VYANJANA
        } else if is_nuqta && base == IS_VYANJANA {
            VYANJANA_NUQTA
        } else {
            NONE
        }
    }
}

/// A character of the input of the loop of the usual ones: its index in `UsualChars::items`, its
/// length and the 4 bytes at it
#[derive(Clone, Copy)]
struct UsualChar {
    index: usize,
    len: usize,
    utf8: u32,
}

impl UsualChar {
    /// # Safety
    /// 4 bytes can be read at `at`, which is a char boundary.
    #[inline(always)]
    unsafe fn read(at: *const u8, block_key: u32) -> UsualChar {
        // SAFETY: the caller's contract.
        let utf8 = u32::from_le(unsafe { (at as *const u32).read_unaligned() });
        let is_block = utf8 & usual::BLOCK_KEY_MASK == block_key;
        let place = (utf8 >> 2 & 0x40) | (utf8 >> 16 & 0x3f);
        let first = utf8 & 0xff;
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
            utf8,
        }
    }
}

/// To Tamil-Extended, after an item of the kind `kind` was written from the byte `start` on, by
/// value (see the module docs): if a superscript is before it, a mAtrA / halant or a Vedic svara
/// goes before the superscript, and of a mAtrA which starts with the halant (்ரு²) only that.
#[inline(never)]
fn move_before_superscript(out: Out, start: usize, kind: u32, halant: ShortText) -> Out {
    // (the bytes written are the ones of a `String` until it is put together again)
    let mut text = out.into_string();
    let superscript_at = text.get(..start).and_then(|before| {
        let last = before.chars().next_back();
        let is_superscript = is_ta_ext_superscript_tail(last);
        is_superscript.then(|| start - last.map_or(0, char::len_utf8))
    });
    if let Some(superscript_at) = superscript_at
        && let Some(item) = text.get(start..)
        && !item.is_empty()
    {
        let halant_len = halant.len as usize;
        let halant = &halant.word.to_le_bytes()[..halant_len];
        let is_halant_first = item.as_bytes().starts_with(halant);
        let moved = if is_halant_first && (kind == MATRA || item.len() == halant_len) {
            halant_len
        } else if kind == MATRA || is_vedic_svara_tail(item.chars().next_back()) {
            item.len()
        } else {
            0
        };
        // SAFETY: whole chars change places.
        unsafe {
            text.as_bytes_mut()[superscript_at..start + moved].rotate_left(start - superscript_at);
        }
    }
    Out::of(&mut ManuallyDrop::new(text.into_bytes()))
}

/// Whether `next` can make a longer text with the character of `item`, or `item` is one for the
/// general step (`slow_bits`)
#[inline(always)]
fn is_unusual(item: u32, next: usize, slow_bits: u32) -> bool {
    let next = next as u32;
    (next == item & usual::NEXT_0_MASK)
        | (next == item >> usual::NEXT_1_SHIFT & 0xff)
        | (item & (slow_bits | (next << 18 & usual::NEXT_NO_INDEX)) != 0)
}

/// The kind of the last one of the kramas `krama`
fn last_kind(script_data: &ScriptData, krama: &[i16]) -> u32 {
    let last = krama.last().map_or(-1, |&k| k);
    let km = script_data.krama_meta.get(last as usize);
    km.map_or(0, |km| km.kind_tag())
}

/// The loops have a copy for this target, so that the others do not look for a superscript after
/// every item. With the `compact-data` feature there is only that copy, which checks what the
/// target is.
fn may_be_tamil_ext(script_data: &ScriptData) -> bool {
    cfg!(feature = "compact-data") || is_tamil_ext(script_data)
}

fn is_tamil_ext(script_data: &ScriptData) -> bool {
    ScriptListEnum::from_id(script_data.script_id) == Some(ScriptListEnum::TamilExtended)
}

/// The texts of the kramas `krama` (`-1` has none), by value (see the module docs)
#[inline(never)]
fn put_kramas(mut out: Out, to_script_data: &ScriptData, krama: &[i16]) -> Out {
    let kramas = Kramas::of(to_script_data);
    for &k in krama {
        if let Some(&km) = to_script_data.krama_meta.get(k as usize) {
            out.make_room(ROOM);
            // SAFETY: `ROOM` bytes are free.
            unsafe { out.put_krama(kramas, km) };
        }
    }
    out
}

/// Plain Brahmic -> Brahmic (`TO_OTHER = false`: one item after the other, no context) and
/// Brahmic -> Other (`TO_OTHER = true`: the inherent vowel `schwa` is written after a vyanjana
/// without a mAtrA / halant; not with the preserve specific chars option).
///
/// To Tamil-Extended the loop of the usual characters stops after a superscript, the general step
/// writes the next item (see [`move_before_superscript`]).
pub(super) fn transliterate_from_brahmic_fast<const TO_OTHER: bool>(
    text: &str,
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    use_native_numerals: bool,
    out: String,
) -> String {
    let transliterate = if !TO_OTHER && may_be_tamil_ext(to_script_data) {
        from_brahmic::<TO_OTHER, true>
    } else {
        from_brahmic::<TO_OTHER, false>
    };
    transliterate(
        text,
        from_script_data,
        to_script_data,
        use_native_numerals,
        out,
    )
}

#[inline(never)]
fn from_brahmic<const TO_OTHER: bool, const MAY_BE_TAMIL_EXT: bool>(
    text: &str,
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    use_native_numerals: bool,
    out: String,
) -> String {
    // 1.5x avoids reallocs even for 3-byte -> 4-byte scripts (e.g. Devanagari -> Brahmi)
    let mut out = Out::new(out, capacity_for(text.len(), if TO_OTHER { 2 } else { 3 }));

    let (chars, map) = map_of(from_script_data, false);
    let chars = *chars;
    let entries = Entries(map.entries());
    let kramas = Kramas::of(to_script_data);
    let from_kramas = Kramas::of(from_script_data);
    let schwa = to_script_data.joiner;
    let halant_char = from_script_data.halant_char;
    let nuqta_char = from_script_data.nuqta_char;
    let dead_consonant_sign = from_script_data
        .dead_consonant_sign_index
        .unwrap_or(usize::MAX);
    let is_tamil_ext = MAY_BE_TAMIL_EXT && is_tamil_ext(to_script_data);
    let mut base = base::NONE;
    let usual: &UsualChars = from_script_data.usual_chars();
    let slow_bits = if use_native_numerals {
        usual::SLOW
    } else {
        usual::SLOW | usual::IS_ASCII_DIGIT
    };

    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut pos = 0usize;
    // SAFETY (of the unchecked calls in the loop): `pos` and `scan` are below `len` where a char
    // is read and only advance by whole chars, so they are char boundaries of `text`. `ROOM`
    // bytes are free at the start of a step. The indexes come from the tables of the scripts.
    while pos < len {
        let after_superscript = is_tamil_ext && out.ends_with_superscript();
        // The usual characters, while the 4 bytes of one and of the next can be read
        if pos + 8 <= len && !after_superscript {
            let mut c = unsafe { UsualChar::read(bytes.as_ptr().add(pos), usual.block_key) };
            while pos + 8 <= len {
                let item = unsafe { *usual.items.get_unchecked(c.index) };
                let next =
                    unsafe { UsualChar::read(bytes.as_ptr().add(pos + c.len), usual.block_key) };
                if is_unusual(item, next.index, slow_bits) {
                    break;
                }
                out.make_room(ROOM);
                if TO_OTHER {
                    let owes_schwa = (base != base::NONE) & (item & usual::ENDS_SYLLABLE != 0);
                    unsafe { out.put_short_if(schwa, owes_schwa) };
                    base = (item & usual::IS_VYANJANA != 0) as u32;
                }
                if item & usual::COPY != 0 {
                    unsafe { out.put_utf8(c.utf8, c.len) };
                } else {
                    let krama_index = (item >> usual::KRAMA_SHIFT & 0xff) as usize;
                    unsafe { out.put_krama(kramas, kramas.get(krama_index)) };
                }
                pos += c.len;
                c = next;
                if is_tamil_ext && out.ends_with_superscript() {
                    break;
                }
            }
            if is_tamil_ext && out.ends_with_superscript() {
                continue;
            }
        }

        out.make_room(ROOM);
        let start = out.len();
        let b0 = unsafe { *bytes.get_unchecked(pos) };
        let (ch, ch_len, raw);
        if b0 < 0x80 {
            raw = chars.get_ascii(b0);
            if raw >= SKIP_CHAR_TAG || (!use_native_numerals && b0.is_ascii_digit()) {
                if TO_OTHER {
                    unsafe { out.put_short_if(schwa, base != base::NONE) };
                    base = base::NONE;
                }
                unsafe { out.put_ascii(b0) };
                pos += 1;
                continue;
            }
            (ch, ch_len) = (b0 as char, 1);
        } else {
            (ch, ch_len) = unsafe { decode_utf8_brahmic_unchecked(bytes, pos) };
            raw = chars.get_raw_non_ascii(ch);
        }

        // the krama a char or a match stands for, and the kind of its item
        let krama_index;
        let mut item_kind = 0;
        if raw >= DIRECT_KRAMA_FLAG {
            if raw >= SKIP_CHAR_TAG {
                // an unknown char is copied
                if !TO_OTHER {
                    out.put_str(unsafe { text.get_unchecked(pos..pos + ch_len) });
                } else if ch != ZWJ && ch != ZWNJ {
                    // (a ZWJ / ZWNJ is not written in an `other` script and does not end the
                    // syllable, see `emit_unknown_char`)
                    let joins = ch as u32 == halant_char || ch as u32 == nuqta_char;
                    unsafe { out.put_short_if(schwa, base != base::NONE && !joins) };
                    base = base::NONE;
                    out.put_str(unsafe { text.get_unchecked(pos..pos + ch_len) });
                }
                pos += ch_len;
                continue;
            }
            krama_index = (raw & !DIRECT_KRAMA_FLAG) as usize;
            pos += ch_len;
        } else {
            // the char starts an entry of the map: follow the transitions to the longest text
            let mut index = raw as usize;
            let mut entry = unsafe { entries.get(index) };
            let mut scan = pos + ch_len;
            while entry.has_transitions() && scan < len {
                let (next_ch, next_len) = unsafe { decode_utf8_brahmic_unchecked(bytes, scan) };
                let Some(target) = entry.next_target(next_ch, &map.overflow) else {
                    break;
                };
                index = target;
                entry = unsafe { entries.get(index) };
                scan += next_len;
            }

            let single = krama_of_entry(entry);
            if index == dead_consonant_sign && !sign_has_base_str(from_script_data, text, pos) {
                // Tamil ம் without a syllable to go with: only the consonant is read here
                match from_script_data.krama_index_of_char(ch) {
                    Some(i) => krama_index = i,
                    None => {
                        if TO_OTHER {
                            unsafe { out.put_short_if(schwa, base != base::NONE) };
                            base = base::NONE;
                        }
                        out.put_str(unsafe { text.get_unchecked(pos..pos + ch_len) });
                        pos += ch_len;
                        continue;
                    }
                }
                pos += ch_len;
            } else if single >= 0 {
                krama_index = single as usize;
                item_kind = entry.fallback_kind_tag();
                pos = scan;
            } else {
                // several kramas, or a text without any (copied)
                let krama = map.krama(index).unwrap_or_default();
                let has_output = entry.krama_kind() == KramaKind::HasOutput;
                if TO_OTHER && !has_output && scan == pos + ch_len && (ch == ZWJ || ch == ZWNJ) {
                    // (not written, like an unknown one below)
                    pos = scan;
                    continue;
                }
                if TO_OTHER {
                    let kind = match (has_output, entry.fallback_kind_tag(), krama.first()) {
                        (true, 0, Some(&k)) if k >= 0 => {
                            from_script_data.krama_meta_of(k as usize).kind_tag()
                        }
                        (true, kind, _) => kind,
                        _ => 0,
                    };
                    unsafe {
                        out.put_short_if(schwa, base != base::NONE && kind != MATRA);
                    }
                    base = base::after(base, kind, false);
                }
                if has_output {
                    out = put_kramas(out, to_script_data, krama);
                    if after_superscript {
                        let kind = last_kind(to_script_data, krama);
                        out = move_before_superscript(out, start, kind, to_script_data.joiner);
                    }
                } else {
                    out.put_str(map.text(index));
                }
                pos = scan;
                continue;
            }
        }

        if TO_OTHER {
            let from_km = unsafe { from_kramas.get(krama_index) };
            let kind = if item_kind != 0 {
                item_kind
            } else {
                from_km.kind_tag()
            };
            let owes_schwa = (base != base::NONE) & (kind != MATRA) & !from_km.is_halant_or_nuqta();
            unsafe { out.put_short_if(schwa, owes_schwa) };
            base = base::after(base, kind, from_km.is_nuqta());
        }
        let km = unsafe { kramas.get(krama_index) };
        unsafe { out.put_krama(kramas, km) };
        if after_superscript {
            out = move_before_superscript(out, start, km.kind_tag(), to_script_data.joiner);
        }
    }

    if TO_OTHER && base != base::NONE {
        // the inherent vowel of a last vyanjana
        out.make_room(ROOM);
        unsafe { out.put_short_if(schwa, true) };
    }
    out.into_string()
}

// ---------------------------------------------------------------------------------------------
// From an `other` script (typing too)
// ---------------------------------------------------------------------------------------------

/// Where an incremental (typing) transliteration can resume: the state right before the last
/// token of the input, which the next key can still change. Everything before it is settled.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct TypingCheckpoint {
    /// byte position of the token in the input
    pub(crate) in_pos: usize,
    /// length of the output before the token
    pub(crate) out_len: usize,
    /// the context before the token
    pub(crate) prev_ctx: PrevContextBuilder,
}

/// Result of the streaming fast paths that can resume from a [`TypingCheckpoint`]
#[derive(Debug, Clone, Copy)]
pub(crate) struct CheckpointResult {
    /// (only in typing mode)
    pub(crate) context_length: usize,
    /// The checkpoint at the start of the last token (only with `TRACK_CHECKPOINT`). Its
    /// `out_len` is relative to the output of this call (which starts at `start_pos`).
    pub(crate) checkpoint: TypingCheckpoint,
}

/// Decomposed (NFD) split helper directly over `&str` (cold path: only runs when a multi-char
/// match is immediately followed by a Unicode combining diacritical mark U+0300..=U+036F).
#[inline(never)]
fn nfd_split_before_marked_letter_str(
    lookup_data: &ScriptData,
    text_to_krama_map: &MapTable,
    use_typing_map: bool,
    match_index: usize,
    matched_text: &str,
    mark: char,
) -> Option<usize> {
    if !is_latin_combining_mark(mark)
        || text_to_krama_map
            .next_transitions(match_index)
            .contains(mark)
    {
        return None;
    }
    let last = matched_text.chars().next_back()?;
    let head = matched_text.get(..matched_text.len() - last.len_utf8())?;
    let head_index = lookup_data.text_to_krama_map_index(head, use_typing_map)?;
    if !is_fully_read_krama(text_to_krama_map.krama(head_index)) {
        return None;
    }
    lookup_data.text_to_krama_map_index(
        &with_tail(last.encode_utf8(&mut [0u8; 4]), Some(mark)),
        use_typing_map,
    )?;
    Some(head_index)
}

/// A match of Step 1: the entry of the map, up to the byte `end` of the input
#[derive(Clone, Copy)]
struct Match {
    entry: &'static CompactMapEntry,
    end: usize,
}

/// After a vyanjana, a match that starts with a vowel and then becomes something else (`kAUM`:
/// `A` `AU` `AUM` = ॐ) is read only up to that vowel. Walks `matched_text` again and returns the
/// entry and the length of the vowel, `None` if the match is kept.
///
/// Only called for a match without a single krama or of ॐ ([`longest_match`]).
#[inline(never)]
fn retract_to_vowel(
    lookup_data: &ScriptData,
    typing: bool,
    to_script_data: &ScriptData,
    matched_text: &str,
) -> Option<(&'static CompactMapEntry, usize)> {
    let (char_table, map) = map_of(lookup_data, typing);
    let mut chars = matched_text.chars();
    let mut index = char_table.get_raw(chars.next()?) as usize;
    let mut vowel = None;
    loop {
        let entry = map.entry_ref(index);
        let first_krama = map.krama(index).and_then(|k| k.first().copied());
        let is_vowel = entry.single_krama >= 0
            && to_script_data
                .krama_kind(i16::from(entry.single_krama))
                .is_some_and(|k| k.is_svara() || k.is_matra());
        if is_vowel {
            vowel = Some((entry, matched_text.len() - chars.as_str().len()));
        } else if vowel.is_some() && first_krama.is_some_and(|k| k >= 0) {
            return vowel;
        }
        index = entry.next_target(chars.next()?, &map.overflow)?;
    }
}

/// [`nfd_split_before_marked_letter_str`] at the end of the match `matched_text` of `text`
#[inline(never)]
fn split_before_mark(
    lookup_data: &ScriptData,
    typing: bool,
    entry: &'static CompactMapEntry,
    matched_text: &str,
    rest: &str,
) -> Option<(&'static CompactMapEntry, usize)> {
    let (_, map) = map_of(lookup_data, typing);
    let index = nfd_split_before_marked_letter_str(
        lookup_data,
        map,
        typing,
        map.index_of(entry),
        matched_text,
        rest.chars().next()?,
    )?;
    Some((map.entry_ref(index), map.text(index).len()))
}

/// The longest match of Step 1 at `pos`, whose first char ends at `first_end` and is the entry
/// `index` of the map.
///
/// `prev`: the context, for [`retract_to_vowel`] (`None` if there is no vyanjana to go with).
///
/// # Safety
/// `entries` is the map of `map_of(lookup_data, typing)`, `index` comes from its char table,
/// `pos < first_end` are char boundaries of `text`.
#[inline(always)]
#[allow(clippy::too_many_arguments)]
unsafe fn longest_match(
    entries: Entries,
    lookup_data: &ScriptData,
    to_script_data: &ScriptData,
    typing: bool,
    text: &str,
    pos: usize,
    first_end: usize,
    index: usize,
    prev: Option<PrevContextBuilder>,
) -> Match {
    let bytes = text.as_bytes();
    // SAFETY: the caller's contract, and a target of an entry below.
    let mut entry = unsafe { entries.get(index) };
    let mut end = first_end;
    while entry.has_transitions() && end < bytes.len() {
        // SAFETY: `end` is below the length and on a char boundary.
        let (next_ch, next_len) = unsafe { decode_utf8_unchecked(bytes, end) };
        let Some(target) = entry.next_target(next_ch, &map_of(lookup_data, typing).1.overflow)
        else {
            break;
        };
        entry = unsafe { entries.get(target) };
        end += next_len;
    }
    if end != first_end {
        // SAFETY: `pos..end` are whole chars of `text`.
        let matched_text = unsafe { text.get_unchecked(pos..end) };
        // A match past a vowel that is not one has no single krama, or is ॐ (`0`): checked for
        // every map by the test `retracted_matches_have_no_single_krama`.
        let mut shorter = None;
        if entry.single_krama <= 0 && prev.is_some_and(|prev| prev.ends_with_vyanjana()) {
            shorter = retract_to_vowel(lookup_data, typing, to_script_data, matched_text);
        }
        // the combining marks U+0300..=U+036F start with the byte 0xCC or 0xCD
        if shorter.is_none() && end < bytes.len() && bytes[end] & 0xFE == 0xCC {
            let rest = unsafe { text.get_unchecked(end..) };
            shorter = split_before_mark(lookup_data, typing, entry, matched_text, rest);
        }
        if let Some((entry, len)) = shorter {
            return Match {
                entry,
                end: pos + len,
            };
        }
    }
    Match { entry, end }
}

/// How an item joins the one before it when writing a brahmic script
#[derive(Clone, Copy)]
struct Joiner {
    halant: ShortText,
    include_inherent_vowel: bool,
    /// The script is Tamil-Extended: every item but the usual ones is written by the general
    /// functions ([`emit_other_match`], [`emit_sign`]), see [`move_before_superscript`]
    is_tamil_ext: bool,
}

/// An item to write in a brahmic script (the general case, see [`Joiner::join`])
struct Item<'a> {
    kind: Option<ListKind>,
    /// for a svara, its mAtrA (an empty text if none)
    matra: KramaMeta,
    /// what is written for a mAtrA after a vyanjana
    text: &'a str,
    is_halant: bool,
    is_nuqta: bool,
    /// longer keys start with this one (typing)
    has_next: bool,
    /// typing into Tamil-Extended: it ends with a superscript, a Vedic svara typed next goes
    /// before that (the context is kept for it)
    ends_with_superscript: bool,
}

impl Joiner {
    /// [`move_before_superscript`] of the halant or mAtrA written from `start` on
    fn move_sign(self, out: &mut Out, start: usize) {
        let Out { start: s, at, end } = *out;
        *out = move_before_superscript(Out { start: s, at, end }, start, MATRA, self.halant);
    }

    /// Whether the vyanjana before the item takes a halant (the item is not its vowel)
    #[inline(always)]
    fn owes_halant(
        self,
        prev: &PrevContextBuilder,
        kind: Option<ListKind>,
        is_halant: bool,
    ) -> bool {
        if self.include_inherent_vowel {
            kind == Some(ListKind::Vyanjana) && prev.ends_with_vyanjana()
        } else {
            prev.last_is_vyanjana() & !is_halant
        }
    }

    /// Writes what the vyanjana before `item` still needs: the halant, or `item` itself as its
    /// mAtrA (returns `true`). Then `item` is added to the context.
    fn join<const TYPING_MODE: bool>(
        self,
        out: &mut Out,
        prev: &mut PrevContextBuilder,
        kramas: Kramas,
        item: &Item,
    ) -> bool {
        out.make_room(ROOM);
        let start = out.len();
        if item.kind == Some(ListKind::Anya) {
            prev.clear_if_vyanjana_matra();
        }
        let is_vowel = matches!(item.kind, Some(ListKind::Matra | ListKind::Svara));
        let written = is_vowel && prev.last_is_vyanjana();
        if written {
            if item.kind == Some(ListKind::Matra) {
                out.put_str(item.text);
            } else {
                // SAFETY: `ROOM` bytes are free, `item.matra` is a krama of the script.
                unsafe { out.put_krama(kramas, item.matra) };
            }
        } else if item.kind != Some(ListKind::Matra)
            && self.owes_halant(prev, item.kind, item.is_halant)
        {
            // SAFETY: `ROOM` bytes are free.
            unsafe { out.put_short_if(self.halant, true) };
        }
        if self.is_tamil_ext {
            self.move_sign(out, start);
        }
        let keeps_context =
            self.is_tamil_ext && (item.ends_with_superscript || out.ends_with_superscript());
        if TYPING_MODE && !item.has_next && item.kind != Some(ListKind::Vyanjana) && !keeps_context
        {
            prev.clear();
        } else {
            prev.push_item(item.kind, item.is_nuqta);
        }
        written
    }
}

/// [`Joiner::join`] and the text of the krama `km` (not a mAtrA), without branches on what it is.
/// The item is not added to the context.
///
/// # Safety
/// `ROOM` bytes are free, `km` is one of `kramas`.
#[inline(always)]
unsafe fn put_joined(
    out: &mut Out,
    prev: &PrevContextBuilder,
    joiner: Joiner,
    kramas: Kramas,
    km: KramaMeta,
    is_halant: bool,
) {
    let kind = km.kind_tag();
    let after_vyanjana = prev.last_is_vyanjana();
    let is_matra_of_prev = after_vyanjana & (kind == SVARA);
    let owes_halant = if joiner.include_inherent_vowel {
        kind == VYANJANA && prev.ends_with_vyanjana()
    } else {
        after_vyanjana & (kind != SVARA) & !is_halant
    };
    // SAFETY: the caller's contract, two texts of 8 bytes fit in `ROOM`.
    unsafe {
        out.put_short_if(joiner.halant, owes_halant);
        let written = if is_matra_of_prev {
            kramas.matra_of(km)
        } else {
            km
        };
        out.put_krama(kramas, written);
    }
}

/// The matches of Step 1 that [`transliterate_other_to_brahmic_fast`] does not write itself:
/// custom chars (typing), several kramas, a text without a krama, a mAtrA key, ॐ.
///
/// Takes the output and the context by value (see the module docs).
#[inline(never)]
fn emit_other_match<const TYPING_MODE: bool>(
    mut out: Out,
    mut prev: PrevContextBuilder,
    joiner: Joiner,
    map: &MapTable,
    to_script_data: &ScriptData,
    entry: &'static CompactMapEntry,
    match_text: &str,
) -> (Out, PrevContextBuilder) {
    let kramas = Kramas::of(to_script_data);
    let mut item = Item {
        kind: None,
        matra: KramaMeta::default(),
        text: match_text,
        is_halant: false,
        is_nuqta: false,
        has_next: entry.has_next(),
        ends_with_superscript: false,
    };

    if TYPING_MODE
        && entry.custom_back_ref >= 0
        && (entry.custom_back_ref as usize) < to_script_data.custom_script_chars_arr.len()
    {
        let (text, kind, _) = to_script_data
            .custom_script_chars_arr
            .at(entry.custom_back_ref as usize);
        let mut chars = match_text.chars();
        let ch = chars.next().map_or(0, u32::from);
        let is_char = chars.as_str().is_empty();
        item.kind = kind;
        item.is_halant = is_char && ch == to_script_data.halant_char;
        item.is_nuqta = is_char && ch == to_script_data.nuqta_char;
        joiner.join::<TYPING_MODE>(&mut out, &mut prev, kramas, &item);
        out.put_str(text);
        return (out, prev);
    }

    let fallback = [i16::from(entry.fallback_krama_idx)];
    let krama: &[i16] = match entry.krama_kind() {
        KramaKind::HasOutput => map.krama(map.index_of(entry)).unwrap_or_default(),
        KramaKind::None if fallback[0] >= 0 => {
            item.has_next = false;
            &fallback
        }
        KramaKind::PrefixOnly | KramaKind::None => {
            // written as it is, it ends the context (in typing not a prefix of longer keys, while
            // one can follow)
            let is_prefix = entry.krama_kind() == KramaKind::PrefixOnly;
            item.has_next &= is_prefix;
            joiner.join::<TYPING_MODE>(&mut out, &mut prev, kramas, &item);
            if !(TYPING_MODE && is_prefix) {
                prev.clear();
            }
            out.put_str(match_text);
            return (out, prev);
        }
    };

    let first = krama
        .first()
        .and_then(|&k| to_script_data.krama_meta.get(k as usize))
        .copied()
        .unwrap_or_default();
    if entry.krama_kind() == KramaKind::HasOutput {
        item.is_halant = krama.len() == 1 && first.is_halant();
        item.kind = entry.fallback_list_kind;
        item.ends_with_superscript = joiner.is_tamil_ext
            && krama.last().is_some_and(|&k| {
                let text = to_script_data.krama_text_or_empty(k);
                is_ta_ext_superscript_tail(text.chars().next_back())
            });
    }
    if item.kind.is_none() {
        item.kind = first.kind();
        // SAFETY: `first` is a krama of the script (or the default one, without a mAtrA).
        item.matra = unsafe { kramas.matra_of(first) };
    }
    if item.is_halant
        && let ScriptData::Brahmic { halant, .. } = to_script_data
    {
        item.text = halant;
    }
    if !joiner.join::<TYPING_MODE>(&mut out, &mut prev, kramas, &item) {
        let start = out.len();
        out = put_kramas(out, to_script_data, krama);
        if joiner.is_tamil_ext {
            let kind = last_kind(to_script_data, krama);
            out = move_before_superscript(out, start, kind, joiner.halant);
        }
    }
    (out, prev)
}

/// A char read in the krama texts (Step 2) that [`transliterate_other_to_brahmic_fast`] does not
/// write itself: the halant, the nuqta or a mAtrA of the target script (to Tamil-Extended any)
#[inline(never)]
fn emit_sign<const TYPING_MODE: bool>(
    mut out: Out,
    mut prev: PrevContextBuilder,
    joiner: Joiner,
    to_script_data: &ScriptData,
    km: KramaMeta,
    text: &str,
) -> (Out, PrevContextBuilder) {
    let kramas = Kramas::of(to_script_data);
    let ch = text.chars().next().map_or(0, u32::from);
    let item = Item {
        kind: km.kind(),
        // SAFETY: `km` is a krama of the script.
        matra: unsafe { kramas.matra_of(km) },
        text,
        is_halant: ch == to_script_data.halant_char,
        is_nuqta: ch == to_script_data.nuqta_char,
        has_next: false,
        ends_with_superscript: false,
    };
    if !joiner.join::<TYPING_MODE>(&mut out, &mut prev, kramas, &item) {
        out.make_room(ROOM);
        let start = out.len();
        // SAFETY: `ROOM` bytes are free.
        unsafe { out.put_krama(kramas, km) };
        if joiner.is_tamil_ext {
            out = move_before_superscript(out, start, km.kind_tag(), joiner.halant);
        }
    }
    (out, prev)
}

/// Plain Other -> Brahmic, one-shot (`TYPING_MODE = false`) and typing emulation
/// (`TYPING_MODE = true`).
///
/// - `DEFAULT_OPTS`: `use_native_numerals` is `true` and `include_inherent_vowel` is `false` (the
///   arguments are ignored), which removes their checks from the loop.
/// - `start_pos` / `start_prev_ctx`: the transliteration starts at this byte of `text` with this
///   context (a [`TypingCheckpoint`]); `out` gets only the output from there.
/// - `TRACK_CHECKPOINT`: returns the checkpoint before the last token of `text`. A token is read
///   only from the text from its start (the longest match never looks back), and a vowel
///   retraction (`kAUM`) happens on a prefix of the match, so the next key can only change the
///   last token: a match which got to the end of the text is the last token. (Tamil-Extended: a
///   sign goes before a superscript already written, the checkpoint is not moved past one.)
#[allow(clippy::too_many_arguments)]
#[inline]
pub(crate) fn transliterate_other_to_brahmic_fast<
    const TYPING_MODE: bool,
    const TRACK_CHECKPOINT: bool,
    const DEFAULT_OPTS: bool,
>(
    text: &str,
    start_pos: usize,
    start_prev_ctx: PrevContextBuilder,
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
    out: String,
) -> (String, CheckpointResult) {
    let transliterate = if may_be_tamil_ext(to_script_data) {
        other_to_brahmic::<TYPING_MODE, TRACK_CHECKPOINT, DEFAULT_OPTS, true>
    } else {
        other_to_brahmic::<TYPING_MODE, TRACK_CHECKPOINT, DEFAULT_OPTS, false>
    };
    transliterate(
        text,
        start_pos,
        start_prev_ctx,
        from_script_data,
        to_script_data,
        use_native_numerals,
        include_inherent_vowel,
        out,
    )
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn other_to_brahmic<
    const TYPING_MODE: bool,
    const TRACK_CHECKPOINT: bool,
    const DEFAULT_OPTS: bool,
    const MAY_BE_TAMIL_EXT: bool,
>(
    text: &str,
    start_pos: usize,
    start_prev_ctx: PrevContextBuilder,
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
    out: String,
) -> (String, CheckpointResult) {
    let use_native_numerals = DEFAULT_OPTS || use_native_numerals;
    let mut out = Out::new(out, capacity_for(text.len() - start_pos, 6));

    let lookup_data = if TYPING_MODE {
        to_script_data
    } else {
        from_script_data
    };
    let (chars, map) = map_of(lookup_data, TYPING_MODE);
    let chars = *chars;
    let entries = Entries(map.entries());
    let kramas = Kramas::of(to_script_data);
    let joiner = Joiner {
        halant: to_script_data.joiner,
        include_inherent_vowel: !DEFAULT_OPTS && include_inherent_vowel,
        is_tamil_ext: MAY_BE_TAMIL_EXT && is_tamil_ext(to_script_data),
    };
    let is_tamil_ext = MAY_BE_TAMIL_EXT && joiner.is_tamil_ext;
    let halant_char = to_script_data.halant_char;
    let nuqta_char = to_script_data.nuqta_char;

    // (typing reads one or two tokens per key)
    let usual_items = if TYPING_MODE {
        None
    } else {
        Some(&from_script_data.usual_chars().items)
    };
    let slow_bits = if use_native_numerals {
        usual::SLOW
    } else {
        usual::SLOW | usual::IS_ASCII_DIGIT
    };

    let mut prev = start_prev_ctx;
    let mut checkpoint = TypingCheckpoint {
        in_pos: start_pos,
        out_len: 0,
        prev_ctx: start_prev_ctx,
    };

    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut pos = start_pos;
    // SAFETY (of the unchecked calls in the loop): `pos` is below `len` and only advances by
    // whole chars from `start_pos` (a checkpoint is at the start of a token), so it is a char
    // boundary of `text`. `ROOM` bytes are free at the start of a step. The indexes come from the
    // tables of the scripts.
    while pos < len {
        // The usual ASCII characters (one-shot), while there is one after it
        while let Some(items) = usual_items
            && pos + 1 < len
            && !(is_tamil_ext && out.ends_with_superscript())
        {
            let ch = unsafe { *bytes.get_unchecked(pos) };
            let next = unsafe { *bytes.get_unchecked(pos + 1) };
            if ch >= 0x80 {
                break;
            }
            let item = unsafe { *items.get_unchecked(ch as usize) };
            let next = if next < 0x80 {
                next as usize
            } else {
                usual::NO_INDEX
            };
            let km = unsafe { kramas.get((item >> usual::KRAMA_SHIFT & 0xff) as usize) };
            if is_unusual(item, next, slow_bits) || km.kind_tag() == MATRA {
                break;
            }
            out.make_room(ROOM);
            pos += 1;
            if item & usual::COPY != 0 {
                let owes_halant = !joiner.include_inherent_vowel & prev.last_is_vyanjana();
                unsafe {
                    out.put_short_if(joiner.halant, owes_halant);
                    out.put_ascii(ch);
                }
                prev.clear();
                continue;
            }
            unsafe { put_joined(&mut out, &prev, joiner, kramas, km, km.is_halant()) };
            prev.push_tag(km.kind_tag(), false);
        }
        if pos >= len {
            break;
        }

        let after_superscript = is_tamil_ext && out.ends_with_superscript();
        if TRACK_CHECKPOINT && !after_superscript {
            checkpoint = TypingCheckpoint {
                in_pos: pos,
                out_len: out.len(),
                prev_ctx: prev,
            };
        }
        out.make_room(ROOM);

        let b0 = unsafe { *bytes.get_unchecked(pos) };
        let (ch, ch_len, raw);
        if b0 < 0x80 {
            (ch, ch_len) = (b0 as char, 1);
            raw = if !use_native_numerals && b0.is_ascii_digit() {
                SKIP_CHAR_TAG
            } else {
                chars.get_ascii(b0)
            };
        } else {
            (ch, ch_len) = unsafe { decode_utf8_unchecked(bytes, pos) };
            raw = chars.get_raw_non_ascii(ch);
        }

        // the krama to write, its item is not a custom char and has no kind of its own
        let km;
        let (has_next, is_halant);
        if raw < DIRECT_KRAMA_FLAG {
            let m = unsafe {
                longest_match(
                    entries,
                    lookup_data,
                    to_script_data,
                    TYPING_MODE,
                    text,
                    pos,
                    pos + ch_len,
                    raw as usize,
                    Some(prev),
                )
            };
            let single = krama_of_entry(m.entry);
            if single >= 0 {
                km = unsafe { kramas.get(single as usize) };
                let has_krama = m.entry.single_krama >= 0;
                has_next = has_krama & m.entry.has_next();
                is_halant = has_krama & km.is_halant();
            } else {
                km = KramaMeta::default();
                (has_next, is_halant) = (false, false);
            }
            if single < 0
                || m.entry.fallback_list_kind.is_some()
                || (TYPING_MODE && m.entry.custom_back_ref >= 0)
                || km.kind_tag() == MATRA
                || is_tamil_ext
            {
                let match_text = unsafe { text.get_unchecked(pos..m.end) };
                (out, prev) = emit_other_match::<TYPING_MODE>(
                    out,
                    prev,
                    joiner,
                    map,
                    to_script_data,
                    m.entry,
                    match_text,
                );
                pos = m.end;
                continue;
            }
            pos = m.end;
        } else if raw < SKIP_CHAR_TAG {
            // read in the krama texts (Step 2)
            km = unsafe { kramas.get((raw & !DIRECT_KRAMA_FLAG) as usize) };
            (has_next, is_halant) = (false, false);
            if km.kind_tag() == MATRA
                || is_tamil_ext
                || (ch_len > 1 && (ch as u32 == halant_char || ch as u32 == nuqta_char))
            {
                let text = unsafe { text.get_unchecked(pos..pos + ch_len) };
                (out, prev) = emit_sign::<TYPING_MODE>(out, prev, joiner, to_script_data, km, text);
                pos += ch_len;
                continue;
            }
            pos += ch_len;
        } else {
            // a skip char, a digit that is kept, or an unknown char: copied, it ends the context
            // (a digit does not, but nothing after it can tell)
            let owes = !joiner.include_inherent_vowel
                && prev.last_is_vyanjana()
                && ch as u32 != halant_char;
            let start = out.len();
            unsafe { out.put_short_if(joiner.halant, owes) };
            if after_superscript {
                joiner.move_sign(&mut out, start);
            }
            if after_superscript && !use_native_numerals && b0.is_ascii_digit() {
                // (the context is kept for a Vedic svara typed after a superscript)
                prev.push_tag(0, false);
            } else {
                prev.clear();
            }
            if b0 < 0x80 {
                unsafe { out.put_ascii(b0) };
            } else {
                out.put_str(unsafe { text.get_unchecked(pos..pos + ch_len) });
            }
            pos += ch_len;
            continue;
        }

        // `Joiner::join` and the krama, without branches on what the item is
        let kind = km.kind_tag();
        if TYPING_MODE && kind == ANYA {
            prev.clear_if_vyanjana_matra();
        }
        unsafe { put_joined(&mut out, &prev, joiner, kramas, km, is_halant) };
        if TYPING_MODE && !has_next && kind != VYANJANA {
            prev.clear();
        } else {
            prev.push_tag(kind, false);
        }
    }

    // the halant of a last vyanjana
    if TYPING_MODE {
        prev.clear_if_vyanjana_matra();
    }
    if !joiner.include_inherent_vowel && prev.last_is_vyanjana() {
        out.make_room(ROOM);
        let start = out.len();
        unsafe { out.put_short_if(joiner.halant, true) };
        if is_tamil_ext {
            joiner.move_sign(&mut out, start);
        }
    }

    (
        out.into_string(),
        CheckpointResult {
            context_length: prev.length(),
            checkpoint,
        },
    )
}

/// ॐ inside a word (`split_om_inside_word` of the matcher) directly over `&str`: the longest
/// fully read part of the text of the ॐ match `match_index` at `byte_pos`, when the character
/// before is a letter (cold path: only runs for a match of ॐ).
#[inline(never)]
fn split_om_inside_word_str(
    lookup_data: &ScriptData,
    text_to_krama_map: &MapTable,
    use_typing_map: bool,
    match_index: usize,
    text: &str,
    byte_pos: usize,
) -> Option<usize> {
    let prev = text.get(..byte_pos)?.chars().next_back()?;
    if !is_word_char(prev) || text_to_krama_map.krama(match_index) != Some(&[OM_KRAMA_INDEX]) {
        return None;
    }
    let matched_text = text_to_krama_map.text(match_index);
    matched_text
        .char_indices()
        .rev()
        .map(|(end, _)| end)
        .filter(|&end| end > 0)
        .find_map(|end| {
            lookup_data
                .text_to_krama_map_index(matched_text.get(..end)?, use_typing_map)
                .filter(|&index| is_fully_read_krama(text_to_krama_map.krama(index)))
        })
}

/// Plain Other -> Other (not to `Normal` with `preserve_specific_chars`, no `use_typing_chars`):
/// one-shot (`TYPING_MODE = false`, no context) and typing into an `other` script
/// (`TYPING_MODE = true`, `TypingToOther`: only the typing context clear is used, there is no
/// halant or inherent vowel).
///
/// `start_pos`, `start_prev_ctx` and `TRACK_CHECKPOINT` are as in
/// [`transliterate_other_to_brahmic_fast`]. ॐ inside a word is split after the longest match,
/// which can change when the next key extends the match: the checkpoint is not moved past a
/// match that got to the end of the text.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn transliterate_other_to_other_fast<
    const TYPING_MODE: bool,
    const TRACK_CHECKPOINT: bool,
>(
    text: &str,
    start_pos: usize,
    start_prev_ctx: PrevContextBuilder,
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    use_native_numerals: bool,
    om_only_at_word_start: bool,
    out: String,
) -> (String, CheckpointResult) {
    let mut out = Out::new(out, capacity_for(text.len() - start_pos, 3));

    let lookup_data = if TYPING_MODE {
        to_script_data
    } else {
        from_script_data
    };
    let (chars, map) = map_of(lookup_data, TYPING_MODE);
    let chars = *chars;
    let entries = Entries(map.entries());
    let kramas = Kramas::of(to_script_data);

    // typing: the context clear of `update_prev_context` (only its length is returned, the
    // kinds matter for a custom typing character); one-shot: no context
    let mut prev = start_prev_ctx;
    let mut checkpoint = TypingCheckpoint {
        in_pos: start_pos,
        out_len: 0,
        prev_ctx: prev,
    };
    let mut checkpoint_frozen = false;

    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut pos = start_pos;
    // SAFETY (of the unchecked calls in the loop): as in `transliterate_other_to_brahmic_fast`.
    while pos < len {
        if TRACK_CHECKPOINT && !checkpoint_frozen {
            checkpoint = TypingCheckpoint {
                in_pos: pos,
                out_len: out.len(),
                prev_ctx: prev,
            };
        }
        out.make_room(ROOM);

        let b0 = unsafe { *bytes.get_unchecked(pos) };
        let (ch_len, raw);
        if b0 < 0x80 {
            ch_len = 1;
            raw = chars.get_ascii(b0);
            if raw >= SKIP_CHAR_TAG || (!use_native_numerals && b0.is_ascii_digit()) {
                unsafe { out.put_ascii(b0) };
                prev.clear();
                pos += 1;
                continue;
            }
        } else {
            let ch;
            (ch, ch_len) = unsafe { decode_utf8_unchecked(bytes, pos) };
            raw = chars.get_raw_non_ascii(ch);
        }

        if raw >= DIRECT_KRAMA_FLAG {
            // a direct krama (Step 2 without a match) or an unknown char: they end the context
            if raw < SKIP_CHAR_TAG {
                let krama_index = (raw & !DIRECT_KRAMA_FLAG) as usize;
                unsafe { out.put_krama(kramas, kramas.get(krama_index)) };
            } else {
                out.put_str(unsafe { text.get_unchecked(pos..pos + ch_len) });
            }
            prev.clear();
            pos += ch_len;
            continue;
        }

        let mut m = unsafe {
            longest_match(
                entries,
                lookup_data,
                to_script_data,
                TYPING_MODE,
                text,
                pos,
                pos + ch_len,
                raw as usize,
                None,
            )
        };
        if TRACK_CHECKPOINT && m.end == len {
            // the next key can extend this match, the ones after it (a split ॐ) are not settled
            checkpoint_frozen = true;
        }
        if om_only_at_word_start
            && i16::from(m.entry.single_krama) == OM_KRAMA_INDEX
            && let Some(index) = split_om_inside_word_str(
                lookup_data,
                map,
                TYPING_MODE,
                map.index_of(m.entry),
                text,
                pos,
            )
        {
            m = Match {
                entry: map.entry_ref(index),
                end: pos + map.text(index).len(),
            };
        }
        let entry = m.entry;
        let match_text = unsafe { text.get_unchecked(pos..m.end) };
        pos = m.end;

        let mut item_kind = None;
        let mut has_next = entry.has_next();
        if TYPING_MODE
            && entry.custom_back_ref >= 0
            && (entry.custom_back_ref as usize) < to_script_data.custom_script_chars_arr.len()
        {
            let (text, kind, _) = to_script_data
                .custom_script_chars_arr
                .at(entry.custom_back_ref as usize);
            item_kind = kind;
            out.put_str(text);
        } else {
            let single = krama_of_entry(entry);
            if single >= 0 {
                unsafe { out.put_krama(kramas, kramas.get(single as usize)) };
            } else if entry.krama_kind() == KramaKind::HasOutput {
                let krama = map.krama(map.index_of(entry)).unwrap_or_default();
                out = put_kramas(out, to_script_data, krama);
            } else {
                // a text without a krama ends the context, a prefix of longer keys does not
                has_next &= entry.krama_kind() == KramaKind::PrefixOnly;
                out.put_str(match_text);
            }
        }
        if TYPING_MODE {
            if item_kind == Some(ListKind::Anya) {
                prev.clear_if_vyanjana_matra();
            }
            if !has_next && item_kind != Some(ListKind::Vyanjana) {
                prev.clear();
            } else {
                prev.push_item(item_kind, false);
            }
        }
    }

    if TYPING_MODE {
        prev.clear_if_vyanjana_matra();
    }
    (
        out.into_string(),
        CheckpointResult {
            context_length: if TYPING_MODE { prev.length() } else { 0 },
            checkpoint,
        },
    )
}
