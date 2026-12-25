//! Step 1 of the transliteration: the entry of the text to krama map to read at a position.
//!
//! The map holds the texts of more than one character (and the ones that do not map to a single
//! krama entry). Every entry has the characters that can continue it, `match_text_to_krama`
//! follows them to the longest text. It does not back out of a longer text, the few cases where the
//! longest text is not the one to read are handled here by name.

use super::encoding::Encoding;
use super::engine::{Mode, Run};
use super::helpers::{
    OM_KRAMA_INDEX, is_latin_combining_mark, is_om_only_at_word_start, is_vedic_svara,
};
use crate::ScriptListEnum;
use crate::script_data::{ListKind, Map};
use alloc::string::String;

/// Decomposed (NFD) text: a letter is its base + combining marks (ī is i + U+0304), and the base
/// can continue the letter before it (a + i is ai, k + h is kh). When the match `text` cannot take
/// the `mark` after it but its last letter can, the match stops before that letter: kaī is k a ī
/// (कई), not kai + U+0304
///
/// Returns the index in the map of the match without its last letter
fn split_before_mark(map: &Map, text: &str, mark: char) -> Option<usize> {
    let mut chars = text.chars();
    let letter = String::from_iter([chars.next_back()?, mark]);
    let head = map.index_of(chars.as_str())?;
    (map.entries[head].is_fully_read() && map.index_of(&letter).is_some()).then_some(head)
}

/// ॐ inside a word (after a letter) is read as the letters of its text, the longest part of it
/// which is read: IAST logoṃ is लोगों, SLP1 jAUM जाऊं (to a brahmic script the same is done after a
/// vyanjana)
fn split_om(map: &Map, om: &str) -> Option<usize> {
    let ends = om.char_indices().rev().map(|(end, _)| end);
    let mut parts = ends.filter_map(|end| map.index_of(&om[..end]));
    parts.find(|&part| map.entries[part].is_fully_read())
}

impl<E: Encoding> Run<'_, '_, E> {
    /// The characters before the unit `end`, the last one first
    pub(super) fn chars_before(&self, mut end: usize) -> impl Iterator<Item = char> {
        let units = E::units(self.text);
        core::iter::from_fn(move || {
            let c = E::last_char(&units[..end])?;
            end -= E::char_len(c);
            Some(c)
        })
    }

    /// Whether the text before `start` is a syllable that a sign written as a dead consonant (the
    /// Tamil anusvAra ம், see `dead_consonant_sign`) can go with: a vyanjana (with its inherent
    /// vowel), a svara or a mAtrA, looking past Vedic svaras. Else (the start of a word, after a
    /// halant, a digit or a sign) it is the consonant + halant (ஸாத்ம்ய -> सात्म्य, not सात्ंय).
    fn sign_has_base(&self, start: usize) -> bool {
        let from = self.config.from;
        let mut before = self
            .chars_before(start)
            .skip_while(|&c| is_vedic_svara(Some(c)));
        let Some(prev) = before.next() else {
            return false;
        };
        let mut krama = from.krama_of_char(prev);
        if krama == -1
            && let Some(first) = before.next()
            && let Some(parts) = from.map.index_of(&String::from_iter([first, prev]))
        {
            // a vowel sign or vowel written as its parts (ௌ as ெ + ௗ): the text of the last two
            krama = from.map.entries[parts].krama.last().map_or(-1, |&k| k);
        }
        !matches!(from.krama_kind(krama), ListKind::None | ListKind::Anya)
    }

    /// After a vyanjana, a match that starts with a vowel and then becomes something else (`kAUM`:
    /// `A` `AU` `AUM` = ॐ) is read only up to that vowel.
    ///
    /// Only for a match without a single krama, or ॐ (`0`): no other one is past a vowel and
    /// something else (the test `retracted_matches_have_no_single_krama`).
    ///
    /// - `text`: of the match
    fn retract_to_vowel(&self, text: &str) -> Option<usize> {
        let map = self.config.map;
        let mut chars = text.chars();
        let mut index = usize::from(map.chars.get(chars.next()?));
        let mut vowel = None;
        loop {
            let entry = &map.entries[index];
            let kind = match entry.krama {
                &[krama] if entry.has_krama => self.config.to.krama_kind(krama),
                _ => ListKind::None,
            };
            if matches!(kind, ListKind::Svara | ListKind::Matra) {
                vowel = Some(index);
            } else if vowel.is_some() && entry.has_krama {
                return vowel;
            }
            index = entry.next(chars.next()?)?;
        }
    }

    /// From an `other` script: the entry to read when the longest match `index` from `start` on, of
    /// several characters, is not the one
    fn shorten_match(&mut self, index: usize, start: usize) -> Option<usize> {
        let (map, from, to) = (self.config.map, self.config.from, self.config.to);
        let entry = &map.entries[index];
        let is_om = entry.has_krama && matches!(entry.krama, [OM_KRAMA_INDEX]);
        let has_single_krama = entry.has_krama && matches!(entry.krama, &[krama] if krama > 0);
        if !has_single_krama
            && self.config.mode == Mode::OtherToBrahmic
            && self.prev.ends_with_vyanjana()
            && let Some(vowel) = self.retract_to_vowel(entry.text)
        {
            return Some(vowel);
        }
        let next = E::char_at(self.text, self.pos);
        if let Some(mark) = next.filter(|&c| is_latin_combining_mark(c))
            && let Some(head) = split_before_mark(map, entry.text, mark)
        {
            return Some(head);
        }
        // (a character of a word is a letter, Unicode `Alphabetic`, or a Latin combining mark)
        let is_in_word = |c: char| c.is_alphabetic() || is_latin_combining_mark(c);
        if is_om
            && is_om_only_at_word_start(from, to)
            && self.chars_before(start).next().is_some_and(is_in_word)
        {
            // (the next key can change where it is split, see `type_text`)
            self.is_om_split_at_end = next.is_none();
            return split_om(map, entry.text);
        }
        None
    }

    /// Step 1: the entry of the map to read, `pos` is moved to the end of its text.
    ///
    /// - `first_index`: the entry of the first character, which starts at `start` (`pos` is after
    ///   it)
    ///
    /// Returns `None` if only the first character is read (in Step 2)
    pub(super) fn match_text_to_krama(
        &mut self,
        first_index: usize,
        start: usize,
    ) -> Option<usize> {
        let (map, from) = (self.config.map, self.config.from);
        let first_end = self.pos;
        let mut index = first_index;
        if from.script == ScriptListEnum::TamilExtended {
            index = self.ta_ext_walk(first_index).unwrap_or(usize::MAX);
        } else {
            while !map.entries[index].next.is_empty()
                && let Some(c) = E::char_at(self.text, self.pos)
                && let Some(next) = map.entries[index].next(c)
            {
                index = next;
                self.pos += E::char_len(c);
            }
        }
        if from.is_brahmic {
            // (a sign written as a dead consonant (Tamil anusvAra ம்) with no syllable to go with,
            // at the start of a word or after a halant: only the consonant is read, the halant next)
            let is_sign = Some(index) == from.dead_consonant_sign;
            if index == usize::MAX || (is_sign && !self.sign_has_base(start)) {
                self.pos = first_end;
                return None;
            }
        } else if self.pos != first_end
            && let Some(shorter) = self.shorten_match(index, start)
        {
            self.pos = start + E::encode(map.entries[shorter].text).count();
            return Some(shorter);
        }
        Some(index)
    }

    /// Whether the character `c`, which was just read, is not read by itself but starts a longer
    /// text that is. The Sinhala ZWJ + al-lakuna `‍්` is a halant, while the ZWJ by itself is a
    /// custom script character.
    pub(super) fn is_only_read_in_longer_text(&self, c: char) -> bool {
        let from = self.config.from;
        let mut index = from.map.index_of(c.encode_utf8(&mut [0; 4]));
        if from.krama_of_char(c) != -1 {
            return false;
        }
        let mut pos = self.pos;
        let mut is_first = true;
        while let Some(entry) = index.map(|index| &from.map.entries[index]) {
            if entry.has_krama && entry.has_output() {
                return !is_first;
            }
            is_first = false;
            let next = E::char_at(self.text, pos);
            index = next.and_then(|c| entry.next(c));
            pos += next.map_or(0, E::char_len);
        }
        false
    }
}
