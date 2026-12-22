//! The streaming fast paths: plain transliterations (no custom rules, not from Tamil-Extended, no
//! Sinhala conjunct-enabling halant) read the input and write the output directly, with no char
//! table of the input and no context object. They are tested against the generic path
//! (`transliterate_generic`), which stays the reference of the behaviour.
//!
//! The texts are UTF-8 or UTF-16 (`encoding.rs`), a position is an index in their units.
//!
//! What keeps the loops small:
//!
//! - The output is an [`Out`]: its pointer, length and capacity are local values of the loop
//!   (a `&mut String` passed to a call that is not inlined has to live in memory). Room for the
//!   texts of a step is made once at its start, the writes are then single stores.
//! - A halant / inherent vowel that depends on the item before is always stored, only the length
//!   added for it depends on the condition: there is no branch to mispredict.
//! - The rare cases are calls that take the state by value and return it.

use super::encoding::{CharsFromEnd, Encoding, Krama, Kramas, Out, ROOM};
use super::helpers::{
    OM_KRAMA_INDEX, PrevContextBuilder, ZWJ, ZWNJ, is_superscript, is_vedic_svara,
};
use super::matcher::{self, sign_has_base, split_om_inside_word};
use crate::ScriptListEnum;
use crate::script_data::usual_chars::{self as usual, UsualChars};
use crate::script_data::{
    CharIndexTable, CompactMapEntry, DIRECT_KRAMA_FLAG, KramaKind, ListKind, MapTable,
    SKIP_CHAR_TAG, ScriptData, ShortText,
};

const ANYA: u32 = ListKind::Anya as u32;
const VYANJANA: u32 = ListKind::Vyanjana as u32;
const MATRA: u32 = ListKind::Matra as u32;
const SVARA: u32 = ListKind::Svara as u32;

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

// ---------------------------------------------------------------------------------------------
// From a brahmic script
// ---------------------------------------------------------------------------------------------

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

/// To Tamil-Extended, after an item of the kind `kind` was written from `start` on, by value (see
/// the module docs): if a superscript is before it, a mAtrA / halant or a Vedic svara goes before
/// the superscript, and of a mAtrA which starts with the halant (்ரு²) only that.
#[inline(never)]
fn move_before_superscript<E: Encoding>(
    mut out: Out<E>,
    start: usize,
    kind: u32,
    halant: u32,
) -> Out<E> {
    let written = out.written();
    let (before, item) = written.split_at(start);
    if !E::ends_with_superscript(before) || item.is_empty() {
        return out;
    }
    let superscript_at = start - E::last_char(before).map_or(0, E::char_len);
    // SAFETY: the item is a text of whole chars which is not empty.
    let (first, first_len) = unsafe { E::decode(item, 0) };
    let is_halant_first = first as u32 == halant;
    let moved = if is_halant_first && (kind == MATRA || item.len() == first_len) {
        first_len
    } else if kind == MATRA || is_vedic_svara(E::last_char(item)) {
        item.len()
    } else {
        0
    };
    // (whole chars change places)
    written[superscript_at..start + moved].rotate_left(start - superscript_at);
    out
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
    script_data.is(ScriptListEnum::TamilExtended)
}

/// The texts of the kramas `krama` (`-1` has none), by value (see the module docs)
#[inline(never)]
fn put_kramas<E: Encoding>(
    mut out: Out<E>,
    to_script_data: &'static ScriptData,
    krama: &[i16],
) -> Out<E> {
    let kramas = E::kramas(to_script_data);
    for &k in krama {
        if (k as usize) < to_script_data.krama_meta.len() {
            out.make_room(ROOM);
            // SAFETY: `ROOM` units are free, there is such a krama. (The place of its text is the
            // one of this encoding, `krama_meta` has the one in UTF-8.)
            unsafe { out.put_krama(kramas, kramas.get(k as usize)) };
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
pub(super) fn transliterate_from_brahmic_fast<E: Encoding, const TO_OTHER: bool>(
    text: &E::Text,
    from_script_data: &'static ScriptData,
    to_script_data: &'static ScriptData,
    use_native_numerals: bool,
    out: E::Buffer,
) -> E::Buffer {
    let transliterate = if !TO_OTHER && may_be_tamil_ext(to_script_data) {
        from_brahmic::<E, TO_OTHER, true>
    } else {
        from_brahmic::<E, TO_OTHER, false>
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
fn from_brahmic<E: Encoding, const TO_OTHER: bool, const MAY_BE_TAMIL_EXT: bool>(
    text: &E::Text,
    from_script_data: &'static ScriptData,
    to_script_data: &'static ScriptData,
    use_native_numerals: bool,
    out: E::Buffer,
) -> E::Buffer {
    let units = E::units(text);
    let len = units.len();
    // 1.5x avoids reallocs even for 3-byte -> 4-byte scripts (e.g. Devanagari -> Brahmi)
    let schwa = E::joiner(to_script_data);
    let capacity = E::capacity_for(len, if TO_OTHER { 2 } else { 3 }, schwa);
    let mut out: Out<E> = Out::new(out, capacity);

    let (chars, map) = map_of(from_script_data, false);
    let chars = *chars;
    let entries = Entries(map.entries());
    let kramas = E::kramas(to_script_data);
    let from_kramas = from_script_data.krama_meta.as_ptr();
    let halant_char = from_script_data.halant_char;
    let nuqta_char = from_script_data.nuqta_char;
    let dead_consonant_sign = from_script_data
        .dead_consonant_sign_index
        .unwrap_or(usize::MAX);
    let is_tamil_ext = MAY_BE_TAMIL_EXT && is_tamil_ext(to_script_data);
    let mut base = base::NONE;
    let usual: &UsualChars = from_script_data.usual_chars();
    let block = E::block_of(usual);
    let slow_bits = if use_native_numerals {
        usual::SLOW
    } else {
        usual::SLOW | usual::IS_ASCII_DIGIT
    };

    let mut pos = 0usize;
    // SAFETY (of the unchecked calls in the loop): `pos` and `scan` are below `len` where a char
    // is read and only advance by whole chars, so they are char boundaries of `text`. `ROOM`
    // units are free at the start of a step. The indexes come from the tables of the scripts.
    while pos < len {
        let after_superscript = is_tamil_ext && out.ends_with_superscript();
        // The usual characters, while the units of one and of the next can be read
        if pos + E::USUAL_CHARS_UNITS <= len && !after_superscript {
            let mut c = unsafe { E::usual_char(units.as_ptr().add(pos), block) };
            while pos + E::USUAL_CHARS_UNITS <= len {
                let item = unsafe { *usual.items.get_unchecked(c.index) };
                let next = unsafe { E::usual_char(units.as_ptr().add(pos + c.len), block) };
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
                    unsafe { out.put_usual_char(c) };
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
        let first: u32 = unsafe { *units.get_unchecked(pos) }.into();
        let (ch, ch_len, raw);
        if first < 0x80 {
            let b0 = first as u8;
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
            (ch, ch_len) = unsafe { E::decode_brahmic(units, pos) };
            raw = chars.get_raw_non_ascii(ch);
        }

        // the krama a char or a match stands for, and the kind of its item
        let krama_index;
        let mut item_kind = 0;
        if raw >= DIRECT_KRAMA_FLAG {
            if raw >= SKIP_CHAR_TAG {
                // an unknown char is copied
                let char_units = unsafe { units.get_unchecked(pos..pos + ch_len) };
                if !TO_OTHER {
                    E::put_char(&mut out, ch, char_units);
                } else if ch != ZWJ && ch != ZWNJ {
                    // (a ZWJ / ZWNJ is not written in an `other` script and does not end the
                    // syllable, see `emit_unknown_char`)
                    let joins = ch as u32 == halant_char || ch as u32 == nuqta_char;
                    unsafe { out.put_short_if(schwa, base != base::NONE && !joins) };
                    base = base::NONE;
                    E::put_char(&mut out, ch, char_units);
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
                let (next_ch, next_len) = unsafe { E::decode_brahmic(units, scan) };
                let Some(target) = entry.next_target(next_ch, &map.overflow) else {
                    break;
                };
                index = target;
                entry = unsafe { entries.get(index) };
                scan += next_len;
            }

            let single = krama_of_entry(entry);
            if index == dead_consonant_sign
                && !sign_has_base(from_script_data, CharsFromEnd::<E>(&units[..pos]))
            {
                // Tamil ம் without a syllable to go with: only the consonant is read here
                match from_script_data.krama_index_of_char(ch) {
                    Some(i) => krama_index = i,
                    None => {
                        if TO_OTHER {
                            unsafe { out.put_short_if(schwa, base != base::NONE) };
                            base = base::NONE;
                        }
                        E::put_char(&mut out, ch, &units[pos..pos + ch_len]);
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
                            from_script_data.krama_meta_of(k).kind_tag()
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
                        out = move_before_superscript(out, start, kind, to_script_data.halant_char);
                    }
                } else {
                    E::put_text(&mut out, map.text(index));
                }
                pos = scan;
                continue;
            }
        }

        if TO_OTHER {
            let from_km = unsafe { *from_kramas.add(krama_index) };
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
            let halant = to_script_data.halant_char;
            out = move_before_superscript(out, start, km.kind_tag(), halant);
        }
    }

    if TO_OTHER && base != base::NONE {
        // the inherent vowel of a last vyanjana
        out.make_room(ROOM);
        unsafe { out.put_short_if(schwa, true) };
    }
    out.into_buffer()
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

/// A match of Step 1: the entry of the map, up to the byte `end` of the input
#[derive(Clone, Copy)]
struct Match {
    entry: &'static CompactMapEntry,
    end: usize,
}

/// After a vyanjana, a match that starts with a vowel and then becomes something else (`kAUM`:
/// `A` `AU` `AUM` = ॐ) is read only up to that vowel. Walks the text of the match `entry` again and
/// returns the entry of the vowel, `None` if the match is kept.
///
/// Only called for a match without a single krama or of ॐ ([`longest_match`]).
#[inline(never)]
fn retract_to_vowel(
    lookup_data: &ScriptData,
    typing: bool,
    to_script_data: &'static ScriptData,
    entry: &'static CompactMapEntry,
) -> Option<&'static CompactMapEntry> {
    let (char_table, map) = map_of(lookup_data, typing);
    let mut chars = map.text(map.index_of(entry)).chars();
    let mut index = char_table.get_raw(chars.next()?) as usize;
    let mut vowel = None;
    loop {
        let entry = map.entry_ref(index);
        let first_krama = map.krama(index).and_then(|k| k.first().copied());
        let is_vowel = entry.single_krama >= 0
            && to_script_data
                .krama_kind(i16::from(entry.single_krama))
                .is_some_and(|k| matches!(k, ListKind::Svara | ListKind::Matra));
        if is_vowel {
            vowel = Some(entry);
        } else if vowel.is_some() && first_krama.is_some_and(|k| k >= 0) {
            return vowel;
        }
        index = entry.next_target(chars.next()?, &map.overflow)?;
    }
}

/// [`matcher::split_before_mark`] of the match `entry`, `next` is the char after it
#[inline(never)]
fn split_before_mark(
    lookup_data: &ScriptData,
    typing: bool,
    entry: &'static CompactMapEntry,
    next: char,
) -> Option<&'static CompactMapEntry> {
    let (_, map) = map_of(lookup_data, typing);
    let text = map.text(map.index_of(entry));
    let index = matcher::split_before_mark(lookup_data, typing, map, text, Some(next))?;
    Some(map.entry_ref(index))
}

/// The longest match of Step 1 at `pos`, whose first char ends at `first_end` and is the entry
/// `index` of the map.
///
/// `prev`: the context, for [`retract_to_vowel`] (`None` if there is no vyanjana to go with).
///
/// # Safety
/// `entries` is the map of `map_of(lookup_data, typing)`, `index` comes from its char table,
/// `units` is a text, `pos < first_end` are char boundaries of it.
#[inline(always)]
#[allow(clippy::too_many_arguments)]
unsafe fn longest_match<E: Encoding>(
    entries: Entries,
    lookup_data: &ScriptData,
    to_script_data: &'static ScriptData,
    typing: bool,
    units: &[E::Unit],
    pos: usize,
    first_end: usize,
    index: usize,
    prev: Option<PrevContextBuilder>,
) -> Match {
    // SAFETY: the caller's contract, and a target of an entry below.
    let mut entry = unsafe { entries.get(index) };
    let mut end = first_end;
    while entry.has_transitions() && end < units.len() {
        // SAFETY: `end` is below the length and on a char boundary.
        let (next_ch, next_len) = unsafe { E::decode(units, end) };
        let Some(target) = entry.next_target(next_ch, &map_of(lookup_data, typing).1.overflow)
        else {
            break;
        };
        entry = unsafe { entries.get(target) };
        end += next_len;
    }
    if end != first_end {
        // A match past a vowel that is not one has no single krama, or is ॐ (`0`): checked for
        // every map by the test `retracted_matches_have_no_single_krama`.
        let mut shorter = None;
        if entry.single_krama <= 0 && prev.is_some_and(|prev| prev.ends_with_vyanjana()) {
            shorter = retract_to_vowel(lookup_data, typing, to_script_data, entry);
        }
        if shorter.is_none() && end < units.len() && E::can_be_combining_mark(units[end]) {
            // SAFETY: as above.
            let (next, _) = unsafe { E::decode(units, end) };
            shorter = split_before_mark(lookup_data, typing, entry, next);
        }
        if let Some(entry) = shorter {
            let (_, map) = map_of(lookup_data, typing);
            return Match {
                entry,
                end: pos + E::text_len(map.text(map.index_of(entry))),
            };
        }
    }
    Match { entry, end }
}

/// How an item joins the one before it when writing a brahmic script
#[derive(Clone, Copy)]
struct Joiner {
    halant: ShortText,
    halant_char: u32,
    include_inherent_vowel: bool,
    /// The script is Tamil-Extended: every item but the usual ones is written by the general
    /// functions ([`emit_other_match`], [`emit_sign`]), see [`move_before_superscript`]
    is_tamil_ext: bool,
}

/// An item to write in a brahmic script (the general case, see [`Joiner::join`])
struct Item<'a, E: Encoding> {
    kind: Option<ListKind>,
    /// for a svara, its mAtrA (an empty text if none)
    matra: Krama<E>,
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
    fn move_sign<E: Encoding>(self, out: &mut Out<E>, start: usize) {
        *out = move_before_superscript(out.take(), start, MATRA, self.halant_char);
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
    fn join<E: Encoding, const TYPING_MODE: bool>(
        self,
        out: &mut Out<E>,
        prev: &mut PrevContextBuilder,
        kramas: Kramas<E>,
        item: &Item<E>,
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
                E::put_text(out, item.text);
            } else {
                // SAFETY: `ROOM` units are free, `item.matra` is a krama of the script.
                unsafe { out.put_krama(kramas, item.matra) };
            }
        } else if item.kind != Some(ListKind::Matra)
            && self.owes_halant(prev, item.kind, item.is_halant)
        {
            // SAFETY: `ROOM` units are free.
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

/// The matches of Step 1 that [`transliterate_other_to_brahmic_fast`] does not write itself:
/// custom chars (typing), several kramas, a text without a krama, a mAtrA key, ॐ.
///
/// Takes the output and the context by value (see the module docs).
#[inline(never)]
fn emit_other_match<E: Encoding, const TYPING_MODE: bool>(
    mut out: Out<E>,
    mut prev: PrevContextBuilder,
    joiner: Joiner,
    map: &MapTable,
    to_script_data: &'static ScriptData,
    entry: &'static CompactMapEntry,
) -> (Out<E>, PrevContextBuilder) {
    let kramas = E::kramas(to_script_data);
    let match_text = map.text(map.index_of(entry));
    let mut item = Item {
        kind: None,
        matra: kramas.none(),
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
        joiner.join::<E, TYPING_MODE>(&mut out, &mut prev, kramas, &item);
        E::put_text(&mut out, text);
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
            joiner.join::<E, TYPING_MODE>(&mut out, &mut prev, kramas, &item);
            if !(TYPING_MODE && is_prefix) {
                prev.clear();
            }
            E::put_text(&mut out, match_text);
            return (out, prev);
        }
    };

    let first = krama
        .first()
        .filter(|&&k| (k as usize) < to_script_data.krama_meta.len())
        // SAFETY: there is such a krama.
        .map_or(kramas.none(), |&k| unsafe { kramas.get(k as usize) });
    if entry.krama_kind() == KramaKind::HasOutput {
        item.is_halant = krama.len() == 1 && first.is_halant();
        item.kind = entry.fallback_list_kind;
        item.ends_with_superscript = joiner.is_tamil_ext
            && krama.last().is_some_and(|&k| {
                let text = to_script_data.krama_text_or_empty(k);
                is_superscript(text.chars().next_back())
            });
    }
    if item.kind.is_none() {
        item.kind = first.kind();
        item.matra = kramas.matra_of(first);
    }
    if item.is_halant
        && let ScriptData::Brahmic { halant, .. } = to_script_data
    {
        item.text = halant;
    }
    if !joiner.join::<E, TYPING_MODE>(&mut out, &mut prev, kramas, &item) {
        let start = out.len();
        out = put_kramas(out, to_script_data, krama);
        if joiner.is_tamil_ext {
            let kind = last_kind(to_script_data, krama);
            out = move_before_superscript(out, start, kind, joiner.halant_char);
        }
    }
    (out, prev)
}

/// A char read in the krama texts (Step 2) that [`transliterate_other_to_brahmic_fast`] does not
/// write itself: the halant, the nuqta or a mAtrA of the target script (to Tamil-Extended any)
#[inline(never)]
fn emit_sign<E: Encoding, const TYPING_MODE: bool>(
    mut out: Out<E>,
    mut prev: PrevContextBuilder,
    joiner: Joiner,
    to_script_data: &'static ScriptData,
    km: Krama<E>,
    ch: char,
) -> (Out<E>, PrevContextBuilder) {
    let kramas = E::kramas(to_script_data);
    let mut utf8 = [0; 4];
    let item = Item {
        kind: km.kind(),
        // SAFETY: `km` is a krama of the script.
        matra: kramas.matra_of(km),
        text: ch.encode_utf8(&mut utf8),
        is_halant: ch as u32 == to_script_data.halant_char,
        is_nuqta: ch as u32 == to_script_data.nuqta_char,
        has_next: false,
        ends_with_superscript: false,
    };
    if !joiner.join::<E, TYPING_MODE>(&mut out, &mut prev, kramas, &item) {
        out.make_room(ROOM);
        let start = out.len();
        // SAFETY: `ROOM` units are free.
        unsafe { out.put_krama(kramas, km) };
        if joiner.is_tamil_ext {
            out = move_before_superscript(out, start, km.kind_tag(), joiner.halant_char);
        }
    }
    (out, prev)
}

/// Plain Other -> Brahmic, one-shot (`TYPING_MODE = false`) and typing emulation
/// (`TYPING_MODE = true`).
///
/// - `DEFAULT_OPTS`: `use_native_numerals` is `true` and `include_inherent_vowel` is `false` (the
///   arguments are ignored), which removes their checks from the loop.
/// - `start_pos` / `start_prev_ctx`: the transliteration starts at this unit of `text` with this
///   context (a [`TypingCheckpoint`]); `out` gets only the output from there.
/// - `TRACK_CHECKPOINT`: returns the checkpoint before the last token of `text`. A token is read
///   only from the text from its start (the longest match never looks back), and a vowel
///   retraction (`kAUM`) happens on a prefix of the match, so the next key can only change the
///   last token: a match which got to the end of the text is the last token. (Tamil-Extended: a
///   sign goes before a superscript already written, the checkpoint is not moved past one.)
#[allow(clippy::too_many_arguments)]
#[inline]
pub(crate) fn transliterate_other_to_brahmic_fast<
    E: Encoding,
    const TYPING_MODE: bool,
    const TRACK_CHECKPOINT: bool,
    const DEFAULT_OPTS: bool,
>(
    text: &E::Text,
    start_pos: usize,
    start_prev_ctx: PrevContextBuilder,
    from_script_data: &'static ScriptData,
    to_script_data: &'static ScriptData,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
    out: E::Buffer,
) -> (E::Buffer, CheckpointResult) {
    let transliterate = if may_be_tamil_ext(to_script_data) {
        other_to_brahmic::<E, TYPING_MODE, TRACK_CHECKPOINT, DEFAULT_OPTS, true>
    } else {
        other_to_brahmic::<E, TYPING_MODE, TRACK_CHECKPOINT, DEFAULT_OPTS, false>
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
    E: Encoding,
    const TYPING_MODE: bool,
    const TRACK_CHECKPOINT: bool,
    const DEFAULT_OPTS: bool,
    const MAY_BE_TAMIL_EXT: bool,
>(
    text: &E::Text,
    start_pos: usize,
    start_prev_ctx: PrevContextBuilder,
    from_script_data: &'static ScriptData,
    to_script_data: &'static ScriptData,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
    out: E::Buffer,
) -> (E::Buffer, CheckpointResult) {
    let use_native_numerals = DEFAULT_OPTS || use_native_numerals;
    let units = E::units(text);
    let len = units.len();
    let mut out: Out<E> = Out::new(
        out,
        E::capacity_for(len - start_pos, 6, E::joiner(to_script_data)),
    );

    let lookup_data = if TYPING_MODE {
        to_script_data
    } else {
        from_script_data
    };
    let (chars, map) = map_of(lookup_data, TYPING_MODE);
    let chars = *chars;
    let entries = Entries(map.entries());
    let kramas = E::kramas(to_script_data);
    let joiner = Joiner {
        halant: E::joiner(to_script_data),
        halant_char: to_script_data.halant_char,
        include_inherent_vowel: !DEFAULT_OPTS && include_inherent_vowel,
        is_tamil_ext: MAY_BE_TAMIL_EXT && is_tamil_ext(to_script_data),
    };
    let is_tamil_ext = MAY_BE_TAMIL_EXT && joiner.is_tamil_ext;
    let halant_char = to_script_data.halant_char;
    let nuqta_char = to_script_data.nuqta_char;

    // (typing reads one or two tokens per key)
    let usual_items = if TYPING_MODE || joiner.include_inherent_vowel {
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

    let mut pos = start_pos;
    // SAFETY (of the unchecked calls in the loop): `pos` is below `len` and only advances by
    // whole chars from `start_pos` (a checkpoint is at the start of a token), so it is a char
    // boundary of `text`. `ROOM` units are free at the start of a step. The indexes come from the
    // tables of the scripts.
    while pos < len {
        // The usual ASCII characters (one-shot), while there is one after it
        if let Some(items) = usual_items
            && !(is_tamil_ext && out.ends_with_superscript())
        {
            let mut after_vyanjana = prev.last_is_vyanjana();
            let mut kinds = prev.kinds();
            while pos + 1 < len {
                let ch: u32 = unsafe { *units.get_unchecked(pos) }.into();
                let next: u32 = unsafe { *units.get_unchecked(pos + 1) }.into();
                if ch >= 0x80 {
                    break;
                }
                let item = unsafe { *items.get_unchecked(ch as usize) };
                let next = if next < 0x80 {
                    next as usize
                } else {
                    usual::NO_INDEX
                };
                let krama_index = (item >> usual::KRAMA_SHIFT & 0xff) as usize;
                let km = unsafe { kramas.get(krama_index) };
                let kind = km.kind_tag();
                if is_unusual(item, next, slow_bits) || kind == MATRA {
                    break;
                }
                out.make_room(ROOM);
                pos += 1;
                if item & usual::COPY != 0 {
                    unsafe {
                        out.put_short_if(joiner.halant, after_vyanjana);
                        out.put_ascii(ch as u8);
                    }
                    (after_vyanjana, kinds) = (false, 0);
                    continue;
                }
                // the halant or the mAtrA, without branches on what the item is
                unsafe {
                    out.put_short_if(joiner.halant, after_vyanjana & km.takes_halant);
                    out.put_krama(kramas, kramas.get_after(krama_index, km, after_vyanjana));
                }
                after_vyanjana = kind == VYANJANA;
                kinds = kinds << 8 | kind;
                if is_tamil_ext && out.ends_with_superscript() {
                    break;
                }
            }
            prev = PrevContextBuilder::of_kinds(kinds);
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

        let first: u32 = unsafe { *units.get_unchecked(pos) }.into();
        // (an ASCII digit only)
        let is_digit = first.wrapping_sub(0x30) < 10;
        let (ch, ch_len, raw);
        if first < 0x80 {
            let b0 = first as u8;
            (ch, ch_len) = (b0 as char, 1);
            raw = if !use_native_numerals && is_digit {
                SKIP_CHAR_TAG
            } else {
                chars.get_ascii(b0)
            };
        } else {
            (ch, ch_len) = unsafe { E::decode(units, pos) };
            raw = chars.get_raw_non_ascii(ch);
        }

        // the krama to write, its item is not a custom char and has no kind of its own
        let (krama_index, km);
        let (has_next, is_halant);
        if raw < DIRECT_KRAMA_FLAG {
            let m = unsafe {
                longest_match::<E>(
                    entries,
                    lookup_data,
                    to_script_data,
                    TYPING_MODE,
                    units,
                    pos,
                    pos + ch_len,
                    raw as usize,
                    Some(prev),
                )
            };
            let single = krama_of_entry(m.entry);
            if single >= 0 {
                krama_index = single as usize;
                km = unsafe { kramas.get(krama_index) };
                let has_krama = m.entry.single_krama >= 0;
                has_next = has_krama & m.entry.has_next();
                is_halant = has_krama & km.is_halant();
            } else {
                (krama_index, km) = (0, kramas.none());
                (has_next, is_halant) = (false, false);
            }
            if single < 0
                || m.entry.fallback_list_kind.is_some()
                || (TYPING_MODE && m.entry.custom_back_ref >= 0)
                || km.kind_tag() == MATRA
                || is_tamil_ext
            {
                (out, prev) = emit_other_match::<E, TYPING_MODE>(
                    out,
                    prev,
                    joiner,
                    map,
                    to_script_data,
                    m.entry,
                );
                pos = m.end;
                continue;
            }
            pos = m.end;
        } else if raw < SKIP_CHAR_TAG {
            // read in the krama texts (Step 2)
            krama_index = (raw & !DIRECT_KRAMA_FLAG) as usize;
            km = unsafe { kramas.get(krama_index) };
            (has_next, is_halant) = (false, false);
            if km.kind_tag() == MATRA
                || is_tamil_ext
                || (ch_len > 1 && (ch as u32 == halant_char || ch as u32 == nuqta_char))
            {
                (out, prev) =
                    emit_sign::<E, TYPING_MODE>(out, prev, joiner, to_script_data, km, ch);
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
            if after_superscript && !use_native_numerals && is_digit {
                // (the context is kept for a Vedic svara typed after a superscript)
                prev.push_tag(0, false);
            } else {
                prev.clear();
            }
            if first < 0x80 {
                unsafe { out.put_ascii(first as u8) };
            } else {
                E::put_char(&mut out, ch, &units[pos..pos + ch_len]);
            }
            pos += ch_len;
            continue;
        }

        // `Joiner::join` and the krama, without branches on what the item is
        let kind = km.kind_tag();
        if TYPING_MODE && kind == ANYA {
            prev.clear_if_vyanjana_matra();
        }
        let after_vyanjana = prev.last_is_vyanjana();
        let owes_halant = if joiner.include_inherent_vowel {
            kind == VYANJANA && prev.ends_with_vyanjana()
        } else {
            after_vyanjana & (kind != SVARA) & !is_halant
        };
        unsafe {
            out.put_short_if(joiner.halant, owes_halant);
            out.put_krama(kramas, kramas.get_after(krama_index, km, after_vyanjana));
        }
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
        out.into_buffer(),
        CheckpointResult {
            context_length: prev.length(),
            checkpoint,
        },
    )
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
    E: Encoding,
    const TYPING_MODE: bool,
    const TRACK_CHECKPOINT: bool,
>(
    text: &E::Text,
    start_pos: usize,
    start_prev_ctx: PrevContextBuilder,
    from_script_data: &'static ScriptData,
    to_script_data: &'static ScriptData,
    use_native_numerals: bool,
    om_only_at_word_start: bool,
    out: E::Buffer,
) -> (E::Buffer, CheckpointResult) {
    let units = E::units(text);
    let len = units.len();
    let mut out: Out<E> = Out::new(
        out,
        E::capacity_for(len - start_pos, 3, E::joiner(to_script_data)),
    );

    let lookup_data = if TYPING_MODE {
        to_script_data
    } else {
        from_script_data
    };
    let (chars, map) = map_of(lookup_data, TYPING_MODE);
    let chars = *chars;
    let entries = Entries(map.entries());
    let kramas = E::kramas(to_script_data);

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

    // typing: the context clear of `update_prev_context` (only its length is returned, the
    // kinds matter for a custom typing character); one-shot: no context
    let mut prev = start_prev_ctx;
    let mut checkpoint = TypingCheckpoint {
        in_pos: start_pos,
        out_len: 0,
        prev_ctx: prev,
    };
    let mut checkpoint_frozen = false;

    let mut pos = start_pos;
    // SAFETY (of the unchecked calls in the loop): as in `transliterate_other_to_brahmic_fast`.
    while pos < len {
        // The usual ASCII characters (one-shot), while there is one after it
        while let Some(items) = usual_items
            && pos + 1 < len
        {
            let ch: u32 = unsafe { *units.get_unchecked(pos) }.into();
            let next: u32 = unsafe { *units.get_unchecked(pos + 1) }.into();
            if ch >= 0x80 {
                break;
            }
            let item = unsafe { *items.get_unchecked(ch as usize) };
            let next = if next < 0x80 {
                next as usize
            } else {
                usual::NO_INDEX
            };
            if is_unusual(item, next, slow_bits) {
                break;
            }
            out.make_room(ROOM);
            pos += 1;
            if item & usual::COPY != 0 {
                unsafe { out.put_ascii(ch as u8) };
            } else {
                let krama_index = (item >> usual::KRAMA_SHIFT & 0xff) as usize;
                unsafe { out.put_krama(kramas, kramas.get(krama_index)) };
            }
        }
        if pos >= len {
            break;
        }

        if TRACK_CHECKPOINT && !checkpoint_frozen {
            checkpoint = TypingCheckpoint {
                in_pos: pos,
                out_len: out.len(),
                prev_ctx: prev,
            };
        }
        out.make_room(ROOM);

        let first: u32 = unsafe { *units.get_unchecked(pos) }.into();
        let (ch, ch_len, raw);
        if first < 0x80 {
            let b0 = first as u8;
            (ch, ch_len) = (b0 as char, 1);
            raw = chars.get_ascii(b0);
            if raw >= SKIP_CHAR_TAG || (!use_native_numerals && b0.is_ascii_digit()) {
                unsafe { out.put_ascii(b0) };
                prev.clear();
                pos += 1;
                continue;
            }
        } else {
            (ch, ch_len) = unsafe { E::decode(units, pos) };
            raw = chars.get_raw_non_ascii(ch);
        }

        if raw >= DIRECT_KRAMA_FLAG {
            // a direct krama (Step 2 without a match) or an unknown char: they end the context
            if raw < SKIP_CHAR_TAG {
                let krama_index = (raw & !DIRECT_KRAMA_FLAG) as usize;
                unsafe { out.put_krama(kramas, kramas.get(krama_index)) };
            } else {
                E::put_char(&mut out, ch, &units[pos..pos + ch_len]);
            }
            prev.clear();
            pos += ch_len;
            continue;
        }

        let mut m = unsafe {
            longest_match::<E>(
                entries,
                lookup_data,
                to_script_data,
                TYPING_MODE,
                units,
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
            && let Some(index) = split_om_inside_word(
                lookup_data,
                TYPING_MODE,
                map,
                map.index_of(m.entry),
                E::last_char(&units[..pos]),
            )
        {
            m = Match {
                entry: map.entry_ref(index),
                end: pos + E::text_len(map.text(index)),
            };
        }
        let entry = m.entry;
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
            E::put_text(&mut out, text);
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
                E::put_text(&mut out, map.text(map.index_of(entry)));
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
        out.into_buffer(),
        CheckpointResult {
            context_length: if TYPING_MODE { prev.length() } else { 0 },
            checkpoint,
        },
    )
}
