//! Step 1 of the transliteration: the entry of the text to krama map to read at a position.
//!
//! The map holds the texts of more than one character (and the ones that do not map to a single
//! krama entry). Every entry has the characters that can continue it, the scan follows them to
//! the longest text. It does not back out of a longer text, the few cases where the longest text
//! is not the one to read are handled here by name (also for `fast_paths.rs`).

use super::context::{ContextMode, TransliterateCtx};
use super::helpers::{
    OM_KRAMA_INDEX, char_at, is_latin_combining_mark, is_superscript, is_vedic_svara, is_word_char,
};
use super::tamil_ext::TaExtSuperscript;
use crate::script_data::{DIRECT_KRAMA_FLAG, KramaKind, ListKind, MapTable, ScriptData};
use alloc::string::String;

/// A krama that is read as a whole: not empty, and no `-1` (prefix only) entry
fn is_fully_read(krama: Option<&[i16]>) -> bool {
    krama.is_some_and(|krama| !krama.is_empty() && !krama.contains(&-1))
}

/// Whether the text before a sign written as a dead consonant (the Tamil anusvAra ம், see
/// `dead_consonant_sign_index`) is a syllable that it can go with: a vyanjana (with its inherent
/// vowel), a svara or a mAtrA, looking past Vedic svaras. Else (the start of a word, after a
/// halant, a digit or a sign) it is the consonant + halant (ஸாத்ம்ய -> सात्म्य, not सात्ंय).
///
/// - `before`: the characters before the sign, the last one first
#[inline(never)]
pub(super) fn sign_has_base(script_data: &ScriptData, before: impl Iterator<Item = char>) -> bool {
    let mut before = before.skip_while(|&c| is_vedic_svara(Some(c)));
    let Some(prev) = before.next() else {
        return false;
    };
    let krama_index = match script_data.krama_index_of_char(prev) {
        Some(i) => i as i16,
        // a vowel sign or vowel written as its parts (ௌ as ெ + ௗ): the text of the last two
        None => before
            .next()
            .map(|first| String::from_iter([first, prev]))
            .and_then(|parts| script_data.text_to_krama_map_index(&parts, false))
            .and_then(|i| script_data.text_to_krama_map.krama(i)?.last().copied())
            .unwrap_or(-1),
    };
    matches!(
        script_data.krama_kind(krama_index),
        Some(ListKind::Vyanjana | ListKind::Svara | ListKind::Matra)
    )
}

/// Decomposed (NFD) text: a letter is its base + combining marks (ī is i + U+0304), and the base
/// can continue the letter before it (a + i is ai, k + h is kh). When the match cannot take the
/// mark after it but its last letter can, the match stops before that letter: kaī is k a ī (कई),
/// not kai + U+0304
///
/// - `lookup_data`: the script of the map (`typing`: of its typing map)
/// - `matched_text`: the text of the match, `next` is the char after it (which does not continue it)
///
/// Returns the index in the map of the match without its last letter
#[inline(never)]
pub(super) fn split_before_mark(
    lookup_data: &ScriptData,
    typing: bool,
    map: &MapTable,
    matched_text: &str,
    next: Option<char>,
) -> Option<usize> {
    let mark = next.filter(|&c| is_latin_combining_mark(c))?;
    let mut chars = matched_text.chars();
    let last = chars.next_back()?;
    let head = lookup_data.text_to_krama_map_index(chars.as_str(), typing)?;
    let letter = String::from_iter([last, mark]);
    lookup_data.text_to_krama_map_index(&letter, typing)?;
    is_fully_read(map.krama(head)).then_some(head)
}

/// ॐ inside a word (after a letter) is read as the letters of its text, the longest part of it
/// which is read: IAST logoṃ is लोगों, SLP1 jAUM जाऊं (to a brahmic script the same is done after a
/// vyanjana)
///
/// - `lookup_data`, `typing`: as in [`split_before_mark`]
/// - `prev`: the character before the match `index`
///
/// Returns the index in the map of that part, `None` if the match is not ॐ inside a word
#[inline(never)]
pub(super) fn split_om_inside_word(
    lookup_data: &ScriptData,
    typing: bool,
    map: &MapTable,
    index: usize,
    prev: Option<char>,
) -> Option<usize> {
    if !is_word_char(prev?) || i16::from(map.entry_ref(index).single_krama) != OM_KRAMA_INDEX {
        return None;
    }
    let mut part = map.text(index).chars();
    loop {
        part.next_back()?;
        let index = lookup_data.text_to_krama_map_index(part.as_str(), typing);
        if index.is_some_and(|i| is_fully_read(map.krama(i))) {
            return index;
        }
    }
}

/// Whether the character at the byte `pos` is not read by itself but starts a longer text that
/// is. The Sinhala ZWJ + al-lakuna `‍්` is a halant, while the ZWJ by itself is a custom script
/// character.
pub(super) fn only_read_in_longer_text(script_data: &ScriptData, text: &str, pos: usize) -> bool {
    let map = &script_data.text_to_krama_map;
    let mut chars = text.get(pos..).unwrap_or_default().chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if script_data.krama_index_of_char(first).is_some() {
        return false;
    }
    let mut index = script_data.text_to_krama_map_char_index(first, false);
    let mut is_first = true;
    while let Some(i) = index {
        let entry = map.entry_ref(i);
        if entry.krama_kind() == KramaKind::HasOutput {
            return !is_first;
        }
        is_first = false;
        index = chars
            .next()
            .and_then(|c| entry.next_target(c, &map.overflow));
    }
    false
}

/// The result of Step 1
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct TextMatch {
    /// Index in the map of the text to read, `None` if no match
    pub(super) index: Option<usize>,
    /// From Tamil-Extended: the superscript read with the match, which is skipped later
    pub(super) superscript: Option<TaExtSuperscript>,
}

impl<'a> TransliterateCtx<'a> {
    /// The script whose map (`reads_typing_map`: typing map) is read
    fn lookup_data(&self) -> &'a ScriptData {
        if self.reads_typing_map {
            self.to
        } else {
            self.from
        }
    }

    /// The characters before `pos`, the last one first
    fn chars_before(&self) -> impl Iterator<Item = char> + use<'a> {
        self.text.get(..self.pos).unwrap_or_default().chars().rev()
    }

    /// Follows the transitions of the entries of the map to the longest text.
    ///
    /// In a vyanjana + vowel context the last text which is a single vowel (svara / mAtrA) is
    /// kept, the match goes back to it if a longer text is something else, eg: for kAUM :- काऊं
    ///
    /// While a Tamil-Extended superscript is being skipped (`skipped_superscript`) it is left out
    /// of the text, usage example: க்⁴ரு² -> ghR
    ///
    /// - `index`: the entry of the first character, which ends at the byte `end`
    fn scan_longest_match(&self, mut index: usize, mut end: usize) -> TextMatch {
        let (text, map) = (self.text, self.map);
        let first_end = end;
        let mut vowel_index = None;
        let check_vowels =
            self.mode == ContextMode::OtherToBrahmic && self.prev.ends_with_vyanjana();
        let of = |index: usize| TextMatch {
            index: Some(index),
            superscript: None,
        };

        loop {
            let mut next = char_at(text, end);
            if self.skipped_superscript.is_some()
                && let Some(c) = next.filter(|&c| is_superscript(Some(c)))
            {
                if self.skipped_superscript != Some(end) {
                    let Some(target) = map.entry_ref(index).next_target(c, &map.overflow) else {
                        return TextMatch::default();
                    };
                    index = target;
                }
                end += c.len_utf8();
                next = char_at(text, end);
            }
            let entry = map.entry_ref(index);

            if check_vowels {
                let kind = self.to.krama_kind(i16::from(entry.single_krama));
                if matches!(kind, Some(ListKind::Svara | ListKind::Matra)) {
                    vowel_index = Some(index);
                } else if let Some(vowel_index) = vowel_index
                    && map.krama(index).and_then(|k| k.first()) >= Some(&0)
                {
                    return of(vowel_index);
                }
            }

            if self.is_from_tamil_ext && entry.has_transitions() {
                if let Some(text_match) = self.ta_ext_match_with_superscript(entry, end) {
                    return text_match;
                }
                if let Some(c) = next
                    && entry.next_target(c, &map.overflow).is_none()
                    && let Some(index) = self.ta_ext_split_before_halant_matra(map.text(index), end)
                {
                    return of(index);
                }
            }

            let target = next.and_then(|c| Some((c, entry.next_target(c, &map.overflow)?)));
            let Some((c, target)) = target else {
                break;
            };
            index = target;
            end += c.len_utf8();
        }
        if end > first_end
            && !self.from.is_brahmic()
            && let Some(matched_text) = text.get(self.pos..end)
            && let Some(head) = split_before_mark(
                self.lookup_data(),
                self.reads_typing_map,
                map,
                matched_text,
                char_at(text, end),
            )
        {
            return of(head);
        }
        of(index)
    }

    /// Step 1: the entry of the map to read at `pos`
    ///
    /// Only reads the context: a Tamil-Extended superscript read with the match is returned (the
    /// loop then skips it), also when the match itself is dropped here.
    ///
    /// - `first_index`: what the first character starts, from `chars`. It ends at the byte `end`.
    pub(super) fn match_text_to_krama(&self, first_index: u16, end: usize) -> TextMatch {
        if first_index >= DIRECT_KRAMA_FLAG {
            return TextMatch::default();
        }
        let mut text_match = self.scan_longest_match(usize::from(first_index), end);
        let Some(index) = text_match.index else {
            return text_match;
        };
        if !self.reads_typing_map
            && Some(index) == self.from.dead_consonant_sign_index
            && !sign_has_base(self.from, self.chars_before())
        {
            // A sign written as a dead consonant (Tamil anusvAra ம்) with no syllable to go with
            // (the start of a word, after a halant): only the consonant is read (in Step 2), the
            // halant next
            text_match.index = None;
        } else if self.om_only_at_word_start
            && let Some(part) = split_om_inside_word(
                self.lookup_data(),
                self.reads_typing_map,
                self.map,
                index,
                self.chars_before().next(),
            )
        {
            text_match.index = Some(part);
        }
        text_match
    }
}
