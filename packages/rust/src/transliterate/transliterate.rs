//! The transliteration core.
//!
//! [`transliterate_text_core_with`] reads the input once, character by character:
//!
//! 1. The input is prepared: the typing aliases, then the custom rules that are a plain replace
//!    on the input (`apply_custom_replace_rules`).
//! 2. A character that is copied as it is (space, punctuation, an ASCII digit when native
//!    numerals are off, a preserved custom character) is emitted and the loop goes on.
//! 3. Step 1 (`matcher.rs`): the longest text of the text to krama map at this position.
//!    `emit_match` writes its krama in the target script.
//! 4. Step 2 (`emit_krama_char`): a character without a match (or a match without a krama of its
//!    own) is looked up in the krama array directly. An unknown character is copied.
//! 5. Before every item is written `prev_context_cleanup` (`context.rs`) looks at the last items
//!    (`prev_context`): between a brahmic and an `other` script the inherent vowel, the halant
//!    and the mAtrA form of a vowel depend on what came before (`ContextMode`).
//! 6. After every match the custom rules of the enabled options are applied on the end of the
//!    result (`custom_rules.rs`), and at the end the ones that are a plain replace on the output.
//!
//! Tamil-Extended has its own handling in Step 1 and when writing (`tamil_ext.rs`).
//!
//! ## Inlining
//!
//! The steps are separate functions to be read, not to be called: the ones that run for every
//! character are `#[inline(always)]`, so the compiled loop is one function as before the split.
//! As calls, the fields of the context have to be reloaded after each of them, and the copy of
//! the core in the typing context is not specialised for its fixed options (measured: 6 to 13%
//! slower). The rare cases (Tamil-Extended, NFD, ॐ inside a word, unknown characters, the
//! in-match rules) are `#[inline(never)]`, to keep them out of that loop. Run `cargo bench`
//! before and after changing any of these attributes.

use super::context::{ContextMode, TransliterateCtx, context_text_of_match};
use super::custom_rules::apply_custom_replace_rules;
use super::helpers::{
    self, InputTextCursor, OM_KRAMA_INDEX, PrevContextBuilder, ResultStringBuilder, ZWJ, ZWNJ,
    char_eq_str, decode_utf8_brahmic_unchecked, decode_utf8_unchecked, emit_krama_pieces,
    is_fully_read_krama, is_latin_combining_mark, is_script_tamil_ext, is_skip_char,
    is_standard_scheme, is_ta_ext_superscript_tail, is_vedic_svara_tail, is_word_char,
    push_krama_index_fast, push_krama_meta_fast, push_str_small, with_tail,
};
use super::matcher::only_read_in_longer_text;
use crate::custom_options::CustomOptions;
use crate::script_data::{
    CheckInEnum, DIRECT_KRAMA_FLAG, KRAMA_FLAG_HALANT, KRAMA_FLAG_NUQTA, KramaKind, ListKind,
    ListMeta, MapTable, Rule, SKIP_CHAR_TAG, ScriptData, TextToKramaMap,
};
use crate::scripts::ScriptListEnum;
use alloc::borrow::Cow;
use alloc::string::String;
use alloc::vec::Vec;
use core::borrow::Borrow;

pub use super::options::{
    ResolvedTransliterationRules, get_active_custom_options, resolve_transliteration_rules,
};

const DEFAULT_USE_NATIVE_NUMERALS_MODE: bool = true;
const DEFAULT_INCLUDE_INHERENT_VOWEL_MODE: bool = false;

#[derive(Debug, Clone, Copy)]
pub struct TransliterationFnOptions {
    pub typing_mode: bool,
    pub use_native_numerals: bool,
    pub include_inherent_vowel: bool,
}

impl Default for TransliterationFnOptions {
    fn default() -> Self {
        Self {
            typing_mode: false,
            use_native_numerals: DEFAULT_USE_NATIVE_NUMERALS_MODE,
            include_inherent_vowel: DEFAULT_INCLUDE_INHERENT_VOWEL_MODE,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TransliterationOutput {
    pub output: String,
    #[allow(dead_code)]
    pub context_length: usize,
}

#[inline]
#[allow(dead_code)]
fn is_single_ascii_digit(s: &str) -> bool {
    s.len() == 1 && s.chars().next().is_some_and(|c| c.is_ascii_digit())
}

/// Where [`transliterate_text_core_with`] gets its working buffers from and returns them to.
///
/// Generic (rather than always passing a scratch struct) so that the plain one-shot path
/// monomorphizes to exactly the allocate-fresh code, with no reuse bookkeeping.
pub trait CoreBuffers {
    /// Buffer for the input char table (contents are discarded).
    fn take_chars(&mut self) -> Vec<(char, usize)>;
    /// Buffer for the output (contents are discarded).
    fn take_out(&mut self) -> String;
    /// Hands the char-table buffer back after the call.
    fn put_chars(&mut self, chars: Vec<(char, usize)>);
}

/// Allocates fresh buffers on every call (the one-shot transliteration path).
pub struct FreshBuffers;

impl CoreBuffers for FreshBuffers {
    #[inline(always)]
    fn take_chars(&mut self) -> Vec<(char, usize)> {
        Vec::new()
    }
    #[inline(always)]
    fn take_out(&mut self) -> String {
        String::new()
    }
    #[inline(always)]
    fn put_chars(&mut self, _chars: Vec<(char, usize)>) {}
}

/// Reusable buffers, so repeated calls (typing mode re-transliterates the context on
/// every key) avoid per-call allocations. Give an output allocation back via `out`.
#[derive(Debug, Default)]
pub struct TransliterateScratch {
    /// char table of the input (see `InputTextCursor`)
    chars: Vec<(char, usize)>,
    /// Spare allocation used for the next call's output.
    pub out: String,
}

impl CoreBuffers for &mut TransliterateScratch {
    #[inline(always)]
    fn take_chars(&mut self) -> Vec<(char, usize)> {
        core::mem::take(&mut self.chars)
    }
    #[inline(always)]
    fn take_out(&mut self) -> String {
        core::mem::take(&mut self.out)
    }
    #[inline(always)]
    fn put_chars(&mut self, chars: Vec<(char, usize)>) {
        self.chars = chars;
    }
}

impl<'a, R> TransliterateCtx<'a, R>
where
    R: Borrow<Rule>,
{
    /// The superscript of a Tamil-Extended match that was read with it (see
    /// `ta_ext_skip_index`)
    #[inline(always)]
    fn skip_consumed_ta_ext_superscript(&mut self, text_index: usize) -> bool {
        if self.ta_ext_skip_index == -1 || (text_index as isize) < self.ta_ext_skip_index {
            return false;
        }
        self.ta_ext_skip_index = -1;
        self.cursor.advance(1);
        true
    }

    /// skip certain chars (preserve as-is), they also end the context
    fn emit_skip_char(&mut self, ch: char) {
        self.cursor.advance(1);
        if self.mode != ContextMode::None {
            self.prev_context_cleanup((Some(" "), ListMeta::EMPTY), false);
            self.prev_context.clear();
        }
        self.result.emit_char(ch);
    }

    /// latin digits passthrough if native numerals disabled
    #[inline(never)]
    fn emit_ascii_digit(&mut self, ch: char) {
        self.cursor.advance(1);
        if self.mode != ContextMode::None {
            const DIGIT_STRS: [&str; 10] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
            let digit_str = DIGIT_STRS[(ch as u8 - b'0') as usize];
            // cleanup first, so a pending halant/schwa goes before the digit (k0 -> क्0)
            let _ = self.prev_context_cleanup((Some(digit_str), ListMeta::EMPTY), false);
        }
        self.result.emit_char(ch);
    }

    /// Preserve mode: custom script chars when converting to Normal
    /// (unless it starts a longer text, the Sinhala ZWJ + al-lakuna `‍්` is a halant)
    ///
    /// Returns `true` when the character was a custom script character (written as its Normal
    /// key)
    #[inline(never)]
    fn emit_preserved_custom_char(&mut self, ch: char, text_index: usize) -> bool {
        let from_script_data = self.from_script_data;
        let mut ch_buf = [0u8; 4];
        let ch_str = ch.encode_utf8(&mut ch_buf);
        let Some(custom_idx) = from_script_data.custom_script_char_index_of_text(ch_str) else {
            return false;
        };
        if only_read_in_longer_text(from_script_data, self.cursor, text_index) {
            return false;
        }
        let (custom_text, list_ref_opt, back_ref_opt) =
            from_script_data.custom_script_chars_arr.at(custom_idx);
        let list_meta = list_ref_opt.map_or(ListMeta::EMPTY, |i| from_script_data.list_meta_of(i));
        self.prev_context_cleanup((Some(custom_text), list_meta), false);

        let typing_map = from_script_data.typing_text_to_krama_map;
        let normal_text = back_ref_opt
            .map(|i| i as usize)
            .filter(|&i| i < typing_map.len())
            .map(|i| typing_map.text(i))
            .unwrap_or_default();
        self.result.emit(normal_text);
        self.cursor.advance(custom_text.chars().count());
        true
    }

    /// The characters that are copied as they are (not looked up in the script data).
    ///
    /// Returns `true` when the character was one of them (it is emitted and advanced over)
    #[inline(always)]
    fn emit_passthrough_char(&mut self, ch: char, text_index: usize) -> bool {
        if is_skip_char(ch) && !(ch == '~' && self.tilde_is_text) {
            self.emit_skip_char(ch);
            return true;
        }
        if ch.is_ascii_digit() && !self.use_native_numerals {
            self.emit_ascii_digit(ch);
            return true;
        }
        self.preserve_specific_chars && self.emit_preserved_custom_char(ch, text_index)
    }

    /// brahmic -> other: the list metadata (type info) that stands for a match of the brahmic text
    #[inline(always)]
    fn source_list_meta_of_match(&self, map: &TextToKramaMap, krama: &[i16]) -> ListMeta {
        let from_script_data = self.from_script_data;
        // pick a brahmic list item (from-script) if available
        if !self.use_typing_chars
            && let Some(i) = map.fallback_list_ref
        {
            let meta = from_script_data.list_meta_of(i);
            if meta.kind.is_some() {
                return meta;
            }
        }
        if krama.is_empty() {
            return ListMeta::EMPTY;
        }
        if self.is_from_tamil_ext {
            let any_is = |test: fn(ListKind) -> bool| {
                krama
                    .iter()
                    .any(|&k| from_script_data.krama_kind(k).is_some_and(test))
            };
            // a mixture of vyanjana and mAtrA is an anya
            if any_is(ListKind::is_matra) && any_is(ListKind::is_vyanjana) {
                return ListMeta::ANYA;
            }
            if krama.len() > 1
                && krama
                    .iter()
                    .any(|&k| from_script_data.krama_kind(k).is_none())
            {
                return krama
                    .last()
                    .map_or(ListMeta::EMPTY, |&k| from_script_data.krama_list_meta(k));
            }
        }
        krama
            .first()
            .map_or(ListMeta::EMPTY, |&k| from_script_data.krama_list_meta(k))
    }

    /// other -> brahmic: the context update for a match, the item is of the brahmic target
    #[inline(always)]
    fn update_context_for_brahmic_target(
        &mut self,
        matched_text: &'a str,
        map: &TextToKramaMap,
        krama: &[i16],
    ) -> bool {
        let to_script_data = self.to_script_data;
        let item: ListMeta = if let Some(f) = map.fallback_list_ref {
            to_script_data.list_meta_of(f)
        } else {
            krama
                .first()
                .map_or(ListMeta::EMPTY, |&k| to_script_data.krama_list_meta(k))
        };

        let typing_from_normal = self.typing_mode && *self.from_script == ScriptListEnum::Normal;
        let next_list = typing_from_normal && map.has_next;
        // The halant typed by its own key (`.h`) is passed as the halant
        // itself, so that the cleanup does not add a second one after a
        // vyanjana (k.h -> क्, not क््)
        let item_text =
            context_text_of_match(to_script_data, krama, matched_text, self.brahmic_halant);
        let emits_ta_ext_superscript_tail = typing_from_normal
            && self.is_to_tamil_ext
            && krama.last().is_some_and(|&k| {
                is_ta_ext_superscript_tail(to_script_data.krama_text_or_empty(k).chars().last())
            });
        self.prev_context_cleanup_ext(
            (Some(item_text), item),
            next_list,
            emits_ta_ext_superscript_tail,
        )
    }

    /// The context update for a match with a krama, by the mode.
    ///
    /// Returns `true` when the cleanup already wrote the item (as the mAtrA of the vyanjana
    /// before)
    #[inline(always)]
    fn update_context_for_match(
        &mut self,
        matched_text: &'a str,
        map: &TextToKramaMap,
        krama: &[i16],
    ) -> bool {
        match self.mode {
            ContextMode::BrahmicToOther => {
                let item = self.source_list_meta_of_match(map, krama);
                // A halant variant matched as a whole (Sinhala al-lakuna + ZWJ `්‍`)
                // is passed as the halant itself, so that the cleanup does not add an
                // inherent vowel before it (ක්‍ෂ -> kSha, not kaSha)
                let item_text = context_text_of_match(
                    self.from_script_data,
                    krama,
                    matched_text,
                    self.brahmic_halant,
                );
                self.prev_context_cleanup((Some(item_text), item), false)
            }
            ContextMode::OtherToBrahmic => {
                self.update_context_for_brahmic_target(matched_text, map, krama)
            }
            ContextMode::TypingToOther => {
                self.prev_context_cleanup((Some(matched_text), ListMeta::EMPTY), map.has_next)
            }
            ContextMode::None => false,
        }
    }

    /// Emits the krama piece by piece, the rules that can apply inside a match see every piece
    /// of it, not only the last: Romanized sh (स्ह) -> ස්‍හ with the Sinhala conjunct
    /// ZWJ, Sinhala ඟ (ङ्ग) -> nga, or -> ंग with the anusvAra option
    #[inline(never)]
    fn emit_krama_with_in_match_rules(&mut self, krama: &[i16], match_start: usize) {
        let to_script_data = self.to_script_data;
        for (i, &k) in krama.iter().enumerate() {
            if k < 0 {
                continue;
            }
            let piece = to_script_data.krama_text_or_empty(k);
            self.result.emit(piece);
            if !piece.is_empty() && i + 1 < krama.len() {
                let next_index = self.cursor.pos() as isize;
                self.apply_custom_trans_rules(
                    match_start as isize,
                    next_index,
                    &krama[..=i],
                    Some(krama[i + 1]),
                );
            }
        }
    }

    /// A match with a krama (at least one entry is not `-1`): emitted directly
    #[inline(always)]
    fn emit_match_krama(
        &mut self,
        matched_text: &'a str,
        map: &TextToKramaMap,
        krama: &[i16],
        match_start: usize,
    ) {
        let to_script_data = self.to_script_data;
        // prev-context bookkeeping
        let result_concat_status = self.update_context_for_match(matched_text, map, krama);
        if !result_concat_status {
            // Tamil-Extended output reorder (matra/halant after superscript)
            if let ScriptData::Brahmic {
                halant: to_halant, ..
            } = to_script_data
                && self.result_ends_with_ta_ext_superscript()
            {
                self.emit_krama_after_ta_ext_superscript(krama, to_halant);
            } else if self.has_in_match_rules && krama.len() > 1 {
                self.emit_krama_with_in_match_rules(krama, match_start);
            } else {
                emit_krama_pieces(self.result, to_script_data, krama);
            }
        }

        if !self.custom_rules.is_empty() {
            let next_index = self.cursor.pos() as isize;
            self.apply_custom_trans_rules(match_start as isize, next_index, krama, None);
        }
    }

    /// krama contains -1 entries: emit raw match
    /// (prefix-only entries like `c` of `ch` or `S` of `Sh`)
    #[inline(never)]
    fn emit_prefix_only_match(&mut self, matched_text: &'a str, has_next: bool) {
        // cleanup first, so a pending halant goes before the text (kc -> क्c)
        if self.typing_mode {
            self.prev_context_cleanup((Some(matched_text), ListMeta::EMPTY), has_next);
        } else if self.mode != ContextMode::None {
            // like an unknown character (see Step 2), `kca` -> क्cअ
            self.prev_context_cleanup((Some(matched_text), ListMeta::EMPTY), false);
            self.prev_context.clear();
        }
        self.result.emit(matched_text);
    }

    /// Writes the match of Step 1 and advances over it. The cursor is on the first character
    /// of the match, `ch`.
    ///
    /// Returns `false` when the entry has no krama of its own: its text is read in Step 2
    ///
    /// - `superscript_detached`: see [`super::tamil_ext::TaExtSuperscript::detached`]
    #[inline(always)]
    fn emit_match(&mut self, match_index: usize, superscript_detached: bool) -> bool {
        let text_to_krama_map = self.text_to_krama_map;
        let to_script_data = self.to_script_data;
        let map = text_to_krama_map.get(match_index);
        let matched_text = map.text;
        let map = &map;
        let match_start = self.cursor.pos();
        let matched_char_count = map.char_len as usize;
        let matched_len_units = matched_char_count
            - self.ta_ext_unconsumed_superscript_units(
                superscript_detached,
                matched_text,
                matched_char_count,
                map,
            );
        self.cursor.advance(matched_len_units);

        if self.use_typing_chars
            && let Some(custom_back_ref) = map.custom_back_ref
            && custom_back_ref >= 0
            && (custom_back_ref as usize) < to_script_data.custom_script_chars_arr.len()
        {
            let custom_item = to_script_data
                .custom_script_chars_arr
                .at(custom_back_ref as usize);
            let list_meta = custom_item
                .1
                .map_or(ListMeta::EMPTY, |li| to_script_data.list_meta_of(li));
            // cleanup first, so a pending halant goes before the custom character
            // (kqq -> क्q, k.qSha -> क्‍ष)
            // custom characters are never svara/mAtrA, so cleanup never emits them itself
            self.prev_context_cleanup((Some(matched_text), list_meta), map.has_next);
            self.result.emit(custom_item.0);
            return true;
        }

        match map.krama_kind {
            KramaKind::HasOutput => {
                let krama = map.krama.unwrap_or_default();
                self.emit_match_krama(matched_text, map, krama, match_start);
                true
            }
            KramaKind::PrefixOnly => {
                self.emit_prefix_only_match(matched_text, map.has_next);
                true
            }
            KramaKind::None => false,
        }
    }

    /// text not matched so ignore and return as it is
    #[inline(never)]
    fn emit_unknown_char(&mut self, text: &'a str) {
        // A ZWJ / ZWNJ only changes how a Brahmic text is shown (a conjunct, half form or
        // the eyelash ra र‍्), it is not written in Normal / Romanized and does not end the
        // syllable: क्‍ष and क‍्ष are kSha (were k‍Sha and ka‍Sha)
        if self.mode == ContextMode::BrahmicToOther
            && (char_eq_str(ZWJ, text) || char_eq_str(ZWNJ, text))
        {
            return;
        }
        if self.mode != ContextMode::None {
            self.prev_context_cleanup((Some(text), ListMeta::EMPTY), false);
            self.prev_context.clear();
        }
        self.result.emit(text);
    }

    /// The context update for the krama entry `index` read in Step 2, by the mode
    #[inline(always)]
    fn update_context_for_krama_char(
        &mut self,
        text: &'a str,
        index: usize,
        has_next: bool,
    ) -> bool {
        match self.mode {
            ContextMode::BrahmicToOther => {
                let from_script_data = self.from_script_data;
                let item = from_script_data.krama_list_meta_of_index(index);
                self.prev_context_cleanup((Some(text), item), false)
            }
            ContextMode::OtherToBrahmic => {
                let to_script_data = self.to_script_data;
                let item = to_script_data.krama_list_meta_of_index(index);
                self.prev_context_cleanup((Some(text), item), false)
            }
            ContextMode::TypingToOther => {
                // Typing into an `other` script: a key with no krama in the typing map (Romanized
                // `sh` / `ch`, prefixes of `shh` / `sh^` / `chh`) is resolved here. Pass its `next`
                // as in Step 1, so the context is kept while more keys can follow (else `shh` at
                // the start of a word comes out as `śh`), and cleared like in Step 1 when none can.
                self.prev_context_cleanup((Some(text), ListMeta::EMPTY), has_next);
                false
            }
            ContextMode::None => false,
        }
    }

    /// Step 2: Search in krama_text_arr
    ///
    /// The cursor is already after the character `ch` (or after the match without krama,
    /// `match_index`).
    #[inline(always)]
    fn emit_krama_char(&mut self, ch: char, match_index: Option<usize>) {
        let from_script_data = self.from_script_data;
        let to_script_data = self.to_script_data;
        let text_to_krama_map = self.text_to_krama_map;
        let text_to_krama_item = match_index.map(|i| (i, text_to_krama_map.entry(i)));
        let char_to_search: &'a str = match text_to_krama_item {
            Some((i, _)) => text_to_krama_map.text(i),
            None => self
                .cursor
                .peek_at_str(self.cursor.pos().saturating_sub(1))
                // pos - 1 as fallback consumed(advanced 1) the previous character
                .unwrap_or_default(),
        };

        let idx = match text_to_krama_item {
            None => from_script_data.krama_index_of_char(ch),
            Some((_, map)) if map.krama_kind == KramaKind::None => {
                (map.fallback_krama_idx >= 0).then_some(map.fallback_krama_idx as usize)
            }
            Some(_) => from_script_data.krama_index_of_text(char_to_search),
        };
        let Some(index) = idx else {
            self.emit_unknown_char(char_to_search);
            return;
        };

        let result_concat_status = self.update_context_for_krama_char(
            char_to_search,
            index,
            text_to_krama_item.is_some_and(|(_, m)| m.has_next()),
        );
        if !result_concat_status {
            if let ScriptData::Brahmic {
                halant: to_halant, ..
            } = to_script_data
                && self.result_ends_with_ta_ext_superscript()
            {
                self.emit_piece_after_ta_ext_superscript(index, to_halant);
            } else {
                self.result
                    .emit(to_script_data.krama_text_or_empty(index as i16));
            }
        }

        // (the start given to the rules is one character before the cursor, as it always was:
        // for a match of several characters without krama that is not the start of the match)
        if !self.custom_rules.is_empty() {
            let next_index = self.cursor.pos() as isize;
            self.apply_custom_trans_rules(next_index - 1, next_index, &[index as i16], None);
        }
    }
}

/// Whether the text before `byte_pos` is a syllable base for a dead-consonant sign
/// (Tamil anusvAra ம்), operating directly on `&str` without a cursor buffer.
#[inline(never)]
fn sign_has_base_str(script_data: &ScriptData, text: &str, byte_pos: usize) -> bool {
    let mut prefix = &text[..byte_pos];
    while let Some(c) = prefix.chars().next_back() {
        if is_vedic_svara_tail(Some(c)) {
            prefix = &prefix[..prefix.len() - c.len_utf8()];
        } else {
            break;
        }
    }
    let Some(prev) = prefix.chars().next_back() else {
        return false;
    };
    let krama_index = script_data.krama_index_of_char(prev).or_else(|| {
        let prev_start = prefix.len() - prev.len_utf8();
        let prev2 = prefix[..prev_start].chars().next_back()?;
        let start = prev_start - prev2.len_utf8();
        let map_index = script_data.text_to_krama_map_index(&prefix[start..], false)?;
        usize::try_from(*script_data.text_to_krama_map.krama(map_index)?.last()?).ok()
    });
    krama_index
        .and_then(|i| script_data.krama_meta.get(i))
        .and_then(|m| m.kind)
        .is_some_and(|k| k.is_vyanjana() || k.is_svara() || k.is_matra())
}

/// Fast path for plain Brahmic -> Brahmic transliteration (no custom rules, not Tamil-Extended,
/// no Sinhala conjunct-enabling halant): zero cursor allocation, single combined char-table
/// lookup per character (covering skip chars, map entries, and direct krama), and branchless
/// 8-byte krama emission into the output `String`.
#[inline(never)]
fn transliterate_brahmic_to_brahmic_fast(
    text: &str,
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    use_native_numerals: bool,
    mut out: String,
) -> TransliterationOutput {
    // 1.5x + 8 avoids reallocs even for 3-byte -> 4-byte scripts (e.g. Devanagari -> Brahmi)
    // and guarantees >= 8 bytes of spare capacity for the final branchless write.
    let cap = text.len().saturating_add(text.len() >> 1).saturating_add(8);
    if out.capacity() == 0 {
        out = String::with_capacity(cap);
    } else {
        out.clear();
        out.reserve(cap);
    }

    let from_combined = &from_script_data.combined_char_lookup;
    let from_map = &from_script_data.text_to_krama_map;
    let from_compact = &from_script_data.compact_map;
    let from_overflow = &from_script_data.overflow_transitions;
    let dead_consonant_sign_index = from_script_data.dead_consonant_sign_index;
    let to_blob = &to_script_data.krama_text_blob;
    let to_meta = &to_script_data.krama_meta;

    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut byte_pos = 0usize;
    while byte_pos < len {
        // SAFETY: `byte_pos < len` and always advances by valid UTF-8 char lengths.
        let (ch, ch_len) = unsafe { decode_utf8_brahmic_unchecked(bytes, byte_pos) };

        if !use_native_numerals && ch.is_ascii_digit() {
            out.push(ch);
            byte_pos += 1;
            continue;
        }

        let raw = from_combined.get_raw_brahmic(ch);
        if raw >= DIRECT_KRAMA_FLAG {
            if raw < SKIP_CHAR_TAG {
                let krama_idx = (raw & !DIRECT_KRAMA_FLAG) as usize;
                if let Some(&km) = to_meta.get(krama_idx) {
                    push_krama_meta_fast(&mut out, to_blob, km);
                }
            } else if raw == SKIP_CHAR_TAG {
                out.push(ch);
            } else {
                // SAFETY: `byte_pos..byte_pos + ch_len` is the exact UTF-8 span of `ch`.
                push_str_small(&mut out, unsafe {
                    text.get_unchecked(byte_pos..byte_pos + ch_len)
                });
            }
            byte_pos += ch_len;
            continue;
        }

        // Character starts an entry in `from_script_data.text_to_krama_map`:
        // follow direct compact trie transitions to the longest match.
        let mut match_index = raw as usize;
        let mut scan_pos = byte_pos + ch_len;
        let mut entry = from_compact[match_index];
        while entry.has_transitions() && scan_pos < len {
            let (next_ch, next_len) = unsafe { decode_utf8_brahmic_unchecked(bytes, scan_pos) };
            if let Some(next_idx) = entry.next_target(next_ch, from_overflow) {
                match_index = next_idx;
                scan_pos += next_len;
                entry = from_compact[match_index];
            } else {
                break;
            }
        }

        // Tamil dead-consonant anusvAra check (only active for Tamil).
        if dead_consonant_sign_index == Some(match_index)
            && !sign_has_base_str(from_script_data, text, byte_pos)
        {
            if let Some(krama_idx) = from_script_data.krama_index_of_char(ch) {
                push_krama_index_fast(&mut out, to_script_data, krama_idx);
            } else {
                push_str_small(&mut out, unsafe {
                    text.get_unchecked(byte_pos..byte_pos + ch_len)
                });
            }
            byte_pos += ch_len;
            continue;
        }

        byte_pos = scan_pos;
        if entry.single_krama >= 0 {
            if let Some(&km) = to_meta.get(entry.single_krama as usize) {
                push_krama_meta_fast(&mut out, to_blob, km);
            }
        } else {
            let matched_text = from_map.text(match_index);
            match entry.krama_kind {
                KramaKind::HasOutput => {
                    if let Some(krama) = from_map.krama(match_index) {
                        for &k in krama {
                            if k >= 0 {
                                push_krama_index_fast(&mut out, to_script_data, k as usize);
                            }
                        }
                    }
                }
                KramaKind::PrefixOnly => {
                    push_str_small(&mut out, matched_text);
                }
                KramaKind::None => {
                    if entry.fallback_krama_idx >= 0 {
                        push_krama_index_fast(
                            &mut out,
                            to_script_data,
                            entry.fallback_krama_idx as usize,
                        );
                    } else {
                        push_str_small(&mut out, matched_text);
                    }
                }
            }
        }
    }

    TransliterationOutput {
        output: out,
        context_length: 0,
    }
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
    let head = &matched_text[..matched_text.len() - last.len_utf8()];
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
    pub(crate) context_length: usize,
    /// The checkpoint at the start of the last token (only with `TRACK_CHECKPOINT`). Its
    /// `out_len` is relative to the output of this call (which starts at `start_pos`).
    pub(crate) checkpoint: TypingCheckpoint,
}

/// Fast path for plain Other -> Brahmic transliteration (no custom rules, not Tamil-Extended,
/// no Sinhala conjunct-enabling halant), specialized for both one-shot (`TYPING_MODE = false`)
/// and typing emulation (`TYPING_MODE = true`). Zero cursor allocation, direct UTF-8 streaming,
/// single combined lookup table, compact 24-byte trie table, and register-resident `PrevContextBuilder`.
///
/// - `DEFAULT_OPTS`: `use_native_numerals` is `true` and `include_inherent_vowel` is `false` (the
///   arguments are ignored), which removes their checks from the loop.
/// - `start_pos` / `start_prev_ctx`: the transliteration starts at this byte of `text` with this
///   context (a [`TypingCheckpoint`]); `out` gets only the output from there.
/// - `TRACK_CHECKPOINT`: returns the checkpoint before the last token of `text`. A token is read
///   only from the text from its start (the longest match never looks back), and a vowel
///   retraction (`kAUM`) happens on a prefix of the match, so the next key can only change the
///   last token: a match which got to the end of the text is the last token.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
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
    halant: &str,
    nuqta: Option<&str>,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
    mut out: String,
) -> (String, CheckpointResult) {
    let use_native_numerals = DEFAULT_OPTS || use_native_numerals;
    let include_inherent_vowel = !DEFAULT_OPTS && include_inherent_vowel;
    let result_capacity = (text.len() - start_pos).saturating_mul(3).saturating_add(8);
    if out.capacity() == 0 {
        out = String::with_capacity(result_capacity);
    } else {
        out.clear();
        out.reserve(result_capacity);
    }

    let lookup_data = if TYPING_MODE {
        to_script_data
    } else {
        from_script_data
    };
    let combined = if TYPING_MODE {
        &to_script_data.typing_combined_char_lookup
    } else {
        &from_script_data.combined_char_lookup
    };
    let compact_map = if TYPING_MODE {
        &to_script_data.compact_typing_map
    } else {
        &from_script_data.compact_map
    };
    let overflow = &lookup_data.overflow_transitions;
    let text_to_krama_map = if TYPING_MODE {
        &to_script_data.typing_text_to_krama_map
    } else {
        &from_script_data.text_to_krama_map
    };
    let to_blob = &to_script_data.krama_text_blob;
    let to_meta = &to_script_data.krama_meta;

    let mut prev_context = start_prev_ctx;
    let mut checkpoint = TypingCheckpoint {
        in_pos: start_pos,
        out_len: 0,
        prev_ctx: start_prev_ctx,
    };

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    fn cleanup_and_update<const TYPING_MODE: bool>(
        prev_context: &mut PrevContextBuilder,
        out: &mut String,
        to_script_data: &ScriptData,
        halant: &str,
        include_inherent_vowel: bool,
        item_text: Option<&str>,
        item_meta: ListMeta,
        item_is_halant: bool,
        item_is_nuqta: bool,
        has_next: bool,
    ) -> bool {
        if item_meta.kind == Some(ListKind::Anya) {
            prev_context.clear_if_vyanjana_matra();
        }
        let prev_is_vyanjana = prev_context.last_is_vyanjana();
        let mut written = false;
        if prev_is_vyanjana && matches!(item_meta.kind, Some(ListKind::Matra | ListKind::Svara)) {
            if item_meta.kind == Some(ListKind::Svara) {
                if item_meta.matra_krama_idx >= 0 {
                    push_krama_index_fast(out, to_script_data, item_meta.matra_krama_idx as usize);
                }
            } else if let Some(t) = item_text {
                push_str_small(out, t);
            }
            written = true;
        } else if (!include_inherent_vowel
            && prev_is_vyanjana
            && item_meta.kind != Some(ListKind::Matra)
            && !item_is_halant)
            || (include_inherent_vowel
                && item_meta.kind == Some(ListKind::Vyanjana)
                && prev_context.ends_with_vyanjana())
        {
            push_str_small(out, halant);
        }

        if TYPING_MODE {
            if !has_next && item_meta.kind != Some(ListKind::Vyanjana) {
                prev_context.clear();
            } else {
                prev_context.push(item_text, item_meta.kind, item_is_nuqta);
            }
        } else {
            prev_context.push(item_text, item_meta.kind, item_is_nuqta);
        }
        written
    }

    const DIGIT_STRS: [&str; 10] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut byte_pos = start_pos;

    while byte_pos < len {
        if TRACK_CHECKPOINT {
            checkpoint = TypingCheckpoint {
                in_pos: byte_pos,
                out_len: out.len(),
                prev_ctx: prev_context,
            };
        }
        // SAFETY: `byte_pos < len` and always advances by valid UTF-8 char lengths
        // (`start_pos` is a char boundary: a checkpoint is at the start of a token).
        let (ch, ch_len) = unsafe { decode_utf8_unchecked(bytes, byte_pos) };

        if !use_native_numerals && ch.is_ascii_digit() {
            let digit_str = DIGIT_STRS[(ch as u8 - b'0') as usize];
            cleanup_and_update::<TYPING_MODE>(
                &mut prev_context,
                &mut out,
                to_script_data,
                halant,
                include_inherent_vowel,
                Some(digit_str),
                ListMeta::EMPTY,
                false,
                false,
                false,
            );
            out.push(ch);
            byte_pos += 1;
            continue;
        }

        // Single combined char-table lookup covers skip chars, Step 1 starts, Step 2 direct krama, and unknown chars.
        let raw = combined.get_raw(ch);
        if raw >= DIRECT_KRAMA_FLAG {
            if raw < SKIP_CHAR_TAG {
                let ch_slice = unsafe { text.get_unchecked(byte_pos..byte_pos + ch_len) };
                byte_pos += ch_len;
                let krama_idx = (raw & !DIRECT_KRAMA_FLAG) as usize;
                let km = to_meta.get(krama_idx).copied().unwrap_or_default();
                let is_halant = ch_len > 1 && ch_slice == halant;
                let is_nuqta = ch_len > 1 && nuqta == Some(ch_slice);
                if !cleanup_and_update::<TYPING_MODE>(
                    &mut prev_context,
                    &mut out,
                    to_script_data,
                    halant,
                    include_inherent_vowel,
                    Some(ch_slice),
                    km.list_meta(),
                    is_halant,
                    is_nuqta,
                    false,
                ) {
                    push_krama_meta_fast(&mut out, to_blob, km);
                }
            } else if raw == SKIP_CHAR_TAG {
                cleanup_and_update::<TYPING_MODE>(
                    &mut prev_context,
                    &mut out,
                    to_script_data,
                    halant,
                    include_inherent_vowel,
                    Some(" "),
                    ListMeta::EMPTY,
                    false,
                    false,
                    false,
                );
                prev_context.clear();
                out.push(ch);
                byte_pos += 1;
            } else {
                let ch_slice = unsafe { text.get_unchecked(byte_pos..byte_pos + ch_len) };
                byte_pos += ch_len;
                let is_halant = ch_len > 1 && ch_slice == halant;
                let is_nuqta = ch_len > 1 && nuqta == Some(ch_slice);
                cleanup_and_update::<TYPING_MODE>(
                    &mut prev_context,
                    &mut out,
                    to_script_data,
                    halant,
                    include_inherent_vowel,
                    Some(ch_slice),
                    ListMeta::EMPTY,
                    is_halant,
                    is_nuqta,
                    false,
                );
                prev_context.clear();
                push_str_small(&mut out, ch_slice);
            }
            continue;
        }

        // Step 1 longest-match trie walk using the compact 24-byte table.
        let mut match_index = raw as usize;
        let mut entry = compact_map[match_index];
        let mut scan_pos = byte_pos + ch_len;
        if entry.has_transitions() && scan_pos < len {
            let check_vowel_retraction = prev_context.ends_with_vyanjana();
            let mut last_valid_vowel: Option<(usize, usize)> = None;

            loop {
                let has_trans = entry.has_transitions();
                if check_vowel_retraction && (last_valid_vowel.is_some() || has_trans) {
                    if entry.single_krama >= 0 {
                        let is_single_vowel = to_script_data
                            .krama_kind(entry.single_krama)
                            .is_some_and(|t| t.is_svara() || t.is_matra());
                        if is_single_vowel {
                            last_valid_vowel = Some((match_index, scan_pos));
                        } else if let Some((v_idx, v_end)) = last_valid_vowel {
                            match_index = v_idx;
                            scan_pos = v_end;
                            entry = compact_map[match_index];
                            break;
                        }
                    } else if let Some((v_idx, v_end)) = last_valid_vowel
                        && let Some(krama) = text_to_krama_map.krama(match_index)
                        && krama.first().is_some_and(|&id| id >= 0)
                    {
                        match_index = v_idx;
                        scan_pos = v_end;
                        entry = compact_map[match_index];
                        break;
                    }
                }

                if scan_pos < len {
                    let is_multi = scan_pos > byte_pos + ch_len;
                    if has_trans || is_multi {
                        let (next_ch, next_len) = unsafe { decode_utf8_unchecked(bytes, scan_pos) };
                        if has_trans && let Some(next_idx) = entry.next_target(next_ch, overflow) {
                            match_index = next_idx;
                            scan_pos += next_len;
                            entry = compact_map[match_index];
                            continue;
                        }
                        if is_multi
                            && is_latin_combining_mark(next_ch)
                            && let Some(head_index) = nfd_split_before_marked_letter_str(
                                lookup_data,
                                text_to_krama_map,
                                TYPING_MODE,
                                match_index,
                                unsafe { text.get_unchecked(byte_pos..scan_pos) },
                                next_ch,
                            )
                        {
                            match_index = head_index;
                            scan_pos = byte_pos + text_to_krama_map.text(head_index).len();
                            entry = compact_map[match_index];
                        }
                    }
                }
                break;
            }
        }

        let match_slice = unsafe { text.get_unchecked(byte_pos..scan_pos) };
        byte_pos = scan_pos;

        if TYPING_MODE
            && entry.custom_back_ref >= 0
            && (entry.custom_back_ref as usize) < to_script_data.custom_script_chars_arr.len()
        {
            let custom_item = to_script_data
                .custom_script_chars_arr
                .at(entry.custom_back_ref as usize);
            let list_meta = custom_item
                .1
                .map_or(ListMeta::EMPTY, |li| to_script_data.list_meta_of(li));
            let is_halant = match_slice == halant;
            let is_nuqta = nuqta == Some(match_slice);
            cleanup_and_update::<TYPING_MODE>(
                &mut prev_context,
                &mut out,
                to_script_data,
                halant,
                include_inherent_vowel,
                Some(match_slice),
                list_meta,
                is_halant,
                is_nuqta,
                entry.has_next(),
            );
            push_str_small(&mut out, custom_item.0);
            continue;
        }

        if entry.single_krama >= 0 {
            let k = entry.single_krama as usize;
            let km = to_meta.get(k).copied().unwrap_or_default();
            let meta = if entry.fallback_list_ref >= 0 {
                to_script_data.list_meta_of(entry.fallback_list_ref)
            } else {
                km.list_meta()
            };
            let is_halant = (km.flags & KRAMA_FLAG_HALANT) != 0;
            let item_text = if is_halant { halant } else { match_slice };
            if !cleanup_and_update::<TYPING_MODE>(
                &mut prev_context,
                &mut out,
                to_script_data,
                halant,
                include_inherent_vowel,
                Some(item_text),
                meta,
                is_halant,
                false,
                entry.has_next(),
            ) {
                push_krama_meta_fast(&mut out, to_blob, km);
            }
            continue;
        }

        match entry.krama_kind {
            KramaKind::HasOutput => {
                let krama = text_to_krama_map.krama(match_index).unwrap_or_default();
                let meta = if entry.fallback_list_ref >= 0 {
                    to_script_data.list_meta_of(entry.fallback_list_ref)
                } else {
                    krama
                        .first()
                        .map_or(ListMeta::EMPTY, |&k| to_script_data.krama_list_meta(k))
                };
                let is_halant = krama.len() == 1 && to_script_data.krama_is_halant(krama[0]);
                let item_text = if is_halant { halant } else { match_slice };
                if !cleanup_and_update::<TYPING_MODE>(
                    &mut prev_context,
                    &mut out,
                    to_script_data,
                    halant,
                    include_inherent_vowel,
                    Some(item_text),
                    meta,
                    is_halant,
                    false,
                    entry.has_next(),
                ) {
                    for &k in krama {
                        if k >= 0 {
                            push_krama_index_fast(&mut out, to_script_data, k as usize);
                        }
                    }
                }
            }
            KramaKind::PrefixOnly => {
                if TYPING_MODE {
                    cleanup_and_update::<TYPING_MODE>(
                        &mut prev_context,
                        &mut out,
                        to_script_data,
                        halant,
                        include_inherent_vowel,
                        Some(match_slice),
                        ListMeta::EMPTY,
                        false,
                        false,
                        entry.has_next(),
                    );
                } else {
                    cleanup_and_update::<TYPING_MODE>(
                        &mut prev_context,
                        &mut out,
                        to_script_data,
                        halant,
                        include_inherent_vowel,
                        Some(match_slice),
                        ListMeta::EMPTY,
                        false,
                        false,
                        false,
                    );
                    prev_context.clear();
                }
                push_str_small(&mut out, match_slice);
            }
            KramaKind::None => {
                if entry.fallback_krama_idx >= 0 {
                    let km = to_meta
                        .get(entry.fallback_krama_idx as usize)
                        .copied()
                        .unwrap_or_default();
                    if !cleanup_and_update::<TYPING_MODE>(
                        &mut prev_context,
                        &mut out,
                        to_script_data,
                        halant,
                        include_inherent_vowel,
                        Some(match_slice),
                        km.list_meta(),
                        false,
                        false,
                        false,
                    ) {
                        push_krama_meta_fast(&mut out, to_blob, km);
                    }
                } else {
                    cleanup_and_update::<TYPING_MODE>(
                        &mut prev_context,
                        &mut out,
                        to_script_data,
                        halant,
                        include_inherent_vowel,
                        Some(match_slice),
                        ListMeta::EMPTY,
                        false,
                        false,
                        false,
                    );
                    prev_context.clear();
                    push_str_small(&mut out, match_slice);
                }
            }
        }
    }

    // Flush pending halant for a trailing vyanjana.
    prev_context.clear_if_vyanjana_matra();
    if !include_inherent_vowel && prev_context.last_is_vyanjana() {
        push_str_small(&mut out, halant);
    }

    (
        out,
        CheckpointResult {
            context_length: prev_context.length(),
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
    // SAFETY: `byte_pos` is a char boundary of `text`.
    let prev = unsafe { text.get_unchecked(..byte_pos) }
        .chars()
        .next_back()?;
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
                .text_to_krama_map_index(&matched_text[..end], use_typing_map)
                .filter(|&index| is_fully_read_krama(text_to_krama_map.krama(index)))
        })
}

/// Fast path for plain Other -> Other transliteration (no custom rules, not to `Normal` with
/// `preserve_specific_chars`, no `use_typing_chars`): one-shot (`TYPING_MODE = false`, no
/// context) and typing into an `other` script (`TYPING_MODE = true`, `TypingToOther`: only the
/// typing context clear is used, there is no halant or inherent vowel).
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
    mut out: String,
) -> (String, CheckpointResult) {
    let tail_len = text.len() - start_pos;
    let cap = tail_len.saturating_add(tail_len >> 1).saturating_add(8);
    if out.capacity() == 0 {
        out = String::with_capacity(cap);
    } else {
        out.clear();
        out.reserve(cap);
    }

    let lookup_data = if TYPING_MODE {
        to_script_data
    } else {
        from_script_data
    };
    let combined = if TYPING_MODE {
        &to_script_data.typing_combined_char_lookup
    } else {
        &from_script_data.combined_char_lookup
    };
    let compact_map = if TYPING_MODE {
        &to_script_data.compact_typing_map
    } else {
        &from_script_data.compact_map
    };
    let overflow = &lookup_data.overflow_transitions;
    let text_to_krama_map = if TYPING_MODE {
        &to_script_data.typing_text_to_krama_map
    } else {
        &from_script_data.text_to_krama_map
    };
    let to_blob = &to_script_data.krama_text_blob;
    let to_meta = &to_script_data.krama_meta;

    // typing: the context clear of `update_prev_context` (only its length is returned, the
    // kinds matter for a custom typing character); one-shot: no context
    let mut prev_context = if TYPING_MODE {
        start_prev_ctx
    } else {
        PrevContextBuilder::new()
    };
    let mut checkpoint = TypingCheckpoint {
        in_pos: start_pos,
        out_len: 0,
        prev_ctx: prev_context,
    };
    let mut checkpoint_frozen = false;

    #[inline(always)]
    fn typing_update(
        prev_context: &mut PrevContextBuilder,
        item_text: &str,
        item_meta: ListMeta,
        has_next: bool,
    ) {
        if item_meta.kind == Some(ListKind::Anya) {
            prev_context.clear_if_vyanjana_matra();
        }
        if !has_next && item_meta.kind != Some(ListKind::Vyanjana) {
            prev_context.clear();
        } else {
            prev_context.push(Some(item_text), item_meta.kind, false);
        }
    }

    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut byte_pos = start_pos;

    while byte_pos < len {
        if TRACK_CHECKPOINT && !checkpoint_frozen {
            checkpoint = TypingCheckpoint {
                in_pos: byte_pos,
                out_len: out.len(),
                prev_ctx: prev_context,
            };
        }
        // SAFETY: `byte_pos < len` and always advances by valid UTF-8 char lengths.
        let (ch, ch_len) = unsafe { decode_utf8_unchecked(bytes, byte_pos) };

        if !use_native_numerals && ch.is_ascii_digit() {
            if TYPING_MODE {
                prev_context.clear();
            }
            out.push(ch);
            byte_pos += 1;
            continue;
        }

        let raw = combined.get_raw(ch);
        if raw >= DIRECT_KRAMA_FLAG {
            // a direct krama (Step 2 without a match), a skip char, or an unknown char: all of
            // them end the typing context
            if TYPING_MODE {
                prev_context.clear();
            }
            if raw < SKIP_CHAR_TAG {
                let krama_idx = (raw & !DIRECT_KRAMA_FLAG) as usize;
                if let Some(&km) = to_meta.get(krama_idx) {
                    push_krama_meta_fast(&mut out, to_blob, km);
                }
            } else {
                // SAFETY: `byte_pos..byte_pos + ch_len` is the exact UTF-8 span of `ch`.
                push_str_small(&mut out, unsafe {
                    text.get_unchecked(byte_pos..byte_pos + ch_len)
                });
            }
            byte_pos += ch_len;
            continue;
        }

        // Step 1 longest-match trie walk using the compact 24-byte table.
        let mut match_index = raw as usize;
        let mut entry = compact_map[match_index];
        let mut scan_pos = byte_pos + ch_len;
        if entry.has_transitions() && scan_pos < len {
            loop {
                if scan_pos < len {
                    let has_trans = entry.has_transitions();
                    let is_multi = scan_pos > byte_pos + ch_len;
                    if has_trans || is_multi {
                        let (next_ch, next_len) = unsafe { decode_utf8_unchecked(bytes, scan_pos) };
                        if has_trans && let Some(next_idx) = entry.next_target(next_ch, overflow) {
                            match_index = next_idx;
                            scan_pos += next_len;
                            entry = compact_map[match_index];
                            continue;
                        }
                        if is_multi
                            && is_latin_combining_mark(next_ch)
                            && let Some(head_index) = nfd_split_before_marked_letter_str(
                                lookup_data,
                                text_to_krama_map,
                                TYPING_MODE,
                                match_index,
                                unsafe { text.get_unchecked(byte_pos..scan_pos) },
                                next_ch,
                            )
                        {
                            match_index = head_index;
                            scan_pos = byte_pos + text_to_krama_map.text(head_index).len();
                            entry = compact_map[match_index];
                        }
                    }
                }
                break;
            }
        }
        if TRACK_CHECKPOINT && scan_pos == len {
            // the next key can extend this match, the ones after it (a split ॐ) are not settled
            checkpoint_frozen = true;
        }

        if om_only_at_word_start
            && entry.single_krama == OM_KRAMA_INDEX
            && byte_pos > 0
            && let Some(part_index) = split_om_inside_word_str(
                lookup_data,
                text_to_krama_map,
                TYPING_MODE,
                match_index,
                text,
                byte_pos,
            )
        {
            match_index = part_index;
            scan_pos = byte_pos + text_to_krama_map.text(part_index).len();
            entry = compact_map[match_index];
        }

        // SAFETY: `byte_pos..scan_pos` is a span of whole chars of `text`.
        let match_slice = unsafe { text.get_unchecked(byte_pos..scan_pos) };
        byte_pos = scan_pos;

        if TYPING_MODE
            && entry.custom_back_ref >= 0
            && (entry.custom_back_ref as usize) < to_script_data.custom_script_chars_arr.len()
        {
            let custom_item = to_script_data
                .custom_script_chars_arr
                .at(entry.custom_back_ref as usize);
            let list_meta = custom_item
                .1
                .map_or(ListMeta::EMPTY, |li| to_script_data.list_meta_of(li));
            typing_update(&mut prev_context, match_slice, list_meta, entry.has_next());
            push_str_small(&mut out, custom_item.0);
            continue;
        }

        if entry.single_krama >= 0 {
            if TYPING_MODE {
                typing_update(
                    &mut prev_context,
                    match_slice,
                    ListMeta::EMPTY,
                    entry.has_next(),
                );
            }
            if let Some(&km) = to_meta.get(entry.single_krama as usize) {
                push_krama_meta_fast(&mut out, to_blob, km);
            }
            continue;
        }

        match entry.krama_kind {
            KramaKind::HasOutput => {
                if TYPING_MODE {
                    typing_update(
                        &mut prev_context,
                        match_slice,
                        ListMeta::EMPTY,
                        entry.has_next(),
                    );
                }
                if let Some(krama) = text_to_krama_map.krama(match_index) {
                    for &k in krama {
                        if k >= 0 {
                            push_krama_index_fast(&mut out, to_script_data, k as usize);
                        }
                    }
                }
            }
            KramaKind::PrefixOnly => {
                if TYPING_MODE {
                    typing_update(
                        &mut prev_context,
                        match_slice,
                        ListMeta::EMPTY,
                        entry.has_next(),
                    );
                }
                push_str_small(&mut out, match_slice);
            }
            KramaKind::None => {
                if entry.fallback_krama_idx >= 0 {
                    if TYPING_MODE {
                        typing_update(
                            &mut prev_context,
                            match_slice,
                            ListMeta::EMPTY,
                            entry.has_next(),
                        );
                    }
                    push_krama_index_fast(
                        &mut out,
                        to_script_data,
                        entry.fallback_krama_idx as usize,
                    );
                } else {
                    if TYPING_MODE {
                        prev_context.clear();
                    }
                    push_str_small(&mut out, match_slice);
                }
            }
        }
    }

    if TYPING_MODE {
        prev_context.clear_if_vyanjana_matra();
    }
    (
        out,
        CheckpointResult {
            context_length: if TYPING_MODE {
                prev_context.length()
            } else {
                0
            },
            checkpoint,
        },
    )
}

/// Fast path for plain Brahmic -> Other transliteration (no custom rules, not Tamil-Extended,
/// no preserve_specific_chars): zero cursor allocation, combined char-table lookup, direct
/// UTF-8 streaming, register-resident `PrevContextBuilder`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn transliterate_brahmic_to_other_fast(
    text: &str,
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    halant: &str,
    nuqta: Option<&str>,
    schwa_character: &str,
    use_native_numerals: bool,
    mut out: String,
) -> TransliterationOutput {
    let cap = text.len().saturating_add(8);
    if out.capacity() == 0 {
        out = String::with_capacity(cap);
    } else {
        out.clear();
        out.reserve(cap);
    }

    let from_combined = &from_script_data.combined_char_lookup;
    let from_map = &from_script_data.text_to_krama_map;
    let from_compact = &from_script_data.compact_map;
    let from_overflow = &from_script_data.overflow_transitions;
    let from_meta = &from_script_data.krama_meta;
    let to_blob = &to_script_data.krama_text_blob;
    let to_meta = &to_script_data.krama_meta;
    let dead_consonant_sign_index = from_script_data.dead_consonant_sign_index;
    let mut prev_context = PrevContextBuilder::new();

    #[inline(always)]
    fn cleanup_and_push(
        prev_context: &mut PrevContextBuilder,
        out: &mut String,
        schwa_character: &str,
        item_text: Option<&str>,
        item_kind: Option<ListKind>,
        item_is_halant: bool,
        item_is_nuqta: bool,
    ) {
        if item_kind == Some(ListKind::Anya) {
            prev_context.clear_if_vyanjana_matra();
        }
        if item_kind != Some(ListKind::Matra)
            && prev_context.ends_with_vyanjana()
            && !item_is_halant
            && !item_is_nuqta
        {
            push_str_small(out, schwa_character);
        }
        prev_context.push(item_text, item_kind, item_is_nuqta);
    }

    const DIGIT_STRS: [&str; 10] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut byte_pos = 0usize;

    while byte_pos < len {
        // SAFETY: `byte_pos < len` and always advances by valid UTF-8 char lengths.
        let (ch, ch_len) = unsafe { decode_utf8_brahmic_unchecked(bytes, byte_pos) };

        if !use_native_numerals && ch.is_ascii_digit() {
            let digit_str = DIGIT_STRS[(ch as u8 - b'0') as usize];
            cleanup_and_push(
                &mut prev_context,
                &mut out,
                schwa_character,
                Some(digit_str),
                None,
                false,
                false,
            );
            out.push(ch);
            byte_pos += 1;
            continue;
        }

        let raw = from_combined.get_raw_brahmic(ch);
        if raw >= DIRECT_KRAMA_FLAG {
            if raw < SKIP_CHAR_TAG {
                let ch_slice = unsafe { text.get_unchecked(byte_pos..byte_pos + ch_len) };
                byte_pos += ch_len;
                let krama_idx = (raw & !DIRECT_KRAMA_FLAG) as usize;
                let fm = from_meta.get(krama_idx).copied().unwrap_or_default();
                cleanup_and_push(
                    &mut prev_context,
                    &mut out,
                    schwa_character,
                    Some(ch_slice),
                    fm.kind,
                    (fm.flags & KRAMA_FLAG_HALANT) != 0,
                    (fm.flags & KRAMA_FLAG_NUQTA) != 0,
                );
                if let Some(&tm) = to_meta.get(krama_idx) {
                    push_krama_meta_fast(&mut out, to_blob, tm);
                }
            } else if raw == SKIP_CHAR_TAG {
                cleanup_and_push(
                    &mut prev_context,
                    &mut out,
                    schwa_character,
                    Some(" "),
                    None,
                    false,
                    false,
                );
                prev_context.clear();
                out.push(ch);
                byte_pos += 1;
            } else {
                let ch_slice = unsafe { text.get_unchecked(byte_pos..byte_pos + ch_len) };
                byte_pos += ch_len;
                if ch != ZWJ && ch != ZWNJ {
                    cleanup_and_push(
                        &mut prev_context,
                        &mut out,
                        schwa_character,
                        Some(ch_slice),
                        None,
                        ch_slice == halant,
                        nuqta == Some(ch_slice),
                    );
                    prev_context.clear();
                    push_str_small(&mut out, ch_slice);
                }
            }
            continue;
        }

        // Longest-match compact trie walk in `from_script_data.compact_map`.
        let mut match_index = raw as usize;
        let mut scan_pos = byte_pos + ch_len;
        let mut entry = from_compact[match_index];
        while entry.has_transitions() && scan_pos < len {
            let (next_ch, next_len) = unsafe { decode_utf8_brahmic_unchecked(bytes, scan_pos) };
            if let Some(next_idx) = entry.next_target(next_ch, from_overflow) {
                match_index = next_idx;
                scan_pos += next_len;
                entry = from_compact[match_index];
            } else {
                break;
            }
        }

        if dead_consonant_sign_index == Some(match_index)
            && !sign_has_base_str(from_script_data, text, byte_pos)
        {
            let ch_slice = unsafe { text.get_unchecked(byte_pos..byte_pos + ch_len) };
            byte_pos += ch_len;
            if let Some(krama_idx) = from_script_data.krama_index_of_char(ch) {
                let fm = from_meta.get(krama_idx).copied().unwrap_or_default();
                cleanup_and_push(
                    &mut prev_context,
                    &mut out,
                    schwa_character,
                    Some(ch_slice),
                    fm.kind,
                    (fm.flags & KRAMA_FLAG_HALANT) != 0,
                    (fm.flags & KRAMA_FLAG_NUQTA) != 0,
                );
                push_krama_index_fast(&mut out, to_script_data, krama_idx);
            } else if ch != ZWJ && ch != ZWNJ {
                cleanup_and_push(
                    &mut prev_context,
                    &mut out,
                    schwa_character,
                    Some(ch_slice),
                    None,
                    ch_slice == halant,
                    nuqta == Some(ch_slice),
                );
                prev_context.clear();
                push_str_small(&mut out, ch_slice);
            }
            continue;
        }

        byte_pos = scan_pos;
        let map = from_map.get(match_index);
        let matched_text = map.text;
        if map.single_krama >= 0 {
            let k = map.single_krama as usize;
            let fm = from_meta.get(k).copied().unwrap_or_default();
            let kind = map
                .fallback_list_ref
                .and_then(|i| from_script_data.list_meta_of(i).kind)
                .or(fm.kind);
            let is_halant = (fm.flags & KRAMA_FLAG_HALANT) != 0 || matched_text == halant;
            let is_nuqta = (fm.flags & KRAMA_FLAG_NUQTA) != 0 || nuqta == Some(matched_text);
            cleanup_and_push(
                &mut prev_context,
                &mut out,
                schwa_character,
                Some(if is_halant { halant } else { matched_text }),
                kind,
                is_halant,
                is_nuqta,
            );
            if let Some(&tm) = to_meta.get(k) {
                push_krama_meta_fast(&mut out, to_blob, tm);
            }
            continue;
        }

        match map.krama_kind {
            KramaKind::HasOutput => {
                let krama = map.krama.unwrap_or_default();
                let kind = map
                    .fallback_list_ref
                    .and_then(|i| from_script_data.list_meta_of(i).kind)
                    .or_else(|| krama.first().and_then(|&k| from_script_data.krama_kind(k)));
                let is_halant = (krama.len() == 1 && from_script_data.krama_is_halant(krama[0]))
                    || matched_text == halant;
                let is_nuqta = nuqta == Some(matched_text);
                cleanup_and_push(
                    &mut prev_context,
                    &mut out,
                    schwa_character,
                    Some(if is_halant { halant } else { matched_text }),
                    kind,
                    is_halant,
                    is_nuqta,
                );
                for &k in krama {
                    if k >= 0 {
                        push_krama_index_fast(&mut out, to_script_data, k as usize);
                    }
                }
            }
            KramaKind::PrefixOnly => {
                cleanup_and_push(
                    &mut prev_context,
                    &mut out,
                    schwa_character,
                    Some(matched_text),
                    None,
                    matched_text == halant,
                    nuqta == Some(matched_text),
                );
                prev_context.clear();
                push_str_small(&mut out, matched_text);
            }
            KramaKind::None => {
                if map.fallback_krama_idx >= 0 {
                    let krama_idx = map.fallback_krama_idx as usize;
                    let fm = from_meta.get(krama_idx).copied().unwrap_or_default();
                    cleanup_and_push(
                        &mut prev_context,
                        &mut out,
                        schwa_character,
                        Some(matched_text),
                        fm.kind,
                        (fm.flags & KRAMA_FLAG_HALANT) != 0,
                        (fm.flags & KRAMA_FLAG_NUQTA) != 0,
                    );
                    push_krama_index_fast(&mut out, to_script_data, krama_idx);
                } else if !char_eq_str(ZWJ, matched_text) && !char_eq_str(ZWNJ, matched_text) {
                    cleanup_and_push(
                        &mut prev_context,
                        &mut out,
                        schwa_character,
                        Some(matched_text),
                        None,
                        matched_text == halant,
                        nuqta == Some(matched_text),
                    );
                    prev_context.clear();
                    push_str_small(&mut out, matched_text);
                }
            }
        }
    }

    // Flush pending schwa for a trailing vyanjana.
    prev_context.clear_if_vyanjana_matra();
    if prev_context.ends_with_vyanjana() {
        push_str_small(&mut out, schwa_character);
    }

    TransliterationOutput {
        output: out,
        context_length: prev_context.length(),
    }
}

/// Synchronous core transliterator
#[allow(clippy::too_many_arguments)]
pub fn transliterate_text_core(
    text: &str,
    from_script: &ScriptListEnum,
    to_script: &ScriptListEnum,
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    trans_options_in: &CustomOptions,
    custom_rules: &[impl Borrow<Rule>],
    options: Option<TransliterationFnOptions>,
) -> TransliterationOutput {
    transliterate_text_core_with(
        text,
        from_script,
        to_script,
        from_script_data,
        to_script_data,
        trans_options_in,
        custom_rules,
        options,
        FreshBuffers,
    )
}

/// [`transliterate_text_core`] taking its working buffers from `buffers`.
///
/// `#[inline]`: the typing context calls it with fixed options (typing mode, from `Normal`), in
/// its own copy the compiler drops the branches that never run there (measured: about 10% of the
/// typing time).
#[inline(always)]
#[allow(clippy::too_many_arguments)]
pub fn transliterate_text_core_with(
    text: &str,
    from_script: &ScriptListEnum,
    to_script: &ScriptListEnum,
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    trans_options_in: &CustomOptions,
    custom_rules: &[impl Borrow<Rule>],
    options: Option<TransliterationFnOptions>,
    mut buffers: impl CoreBuffers,
) -> TransliterationOutput {
    let mut opts = options.unwrap_or_default();
    // the custom options turn these on too (the typing context passes them as `opts`)
    opts.use_native_numerals &= !trans_options_in.normal_to_brahmic_keep_ascii_numerals;
    opts.include_inherent_vowel |= trans_options_in.normal_to_brahmic_include_inherent_vowel;

    if opts.typing_mode && *from_script != ScriptListEnum::Normal {
        panic!("Typing mode is only supported with Normal script as the input");
        // ^ this is just a assertion, this will never be done in this codebase
        // as it is only called internally in `typing.rs` with from always being "Normal"
    }

    let trans_options = trans_options_in;

    let text = if opts.typing_mode && *from_script == ScriptListEnum::Normal {
        helpers::apply_typing_input_aliases(text, to_script)
    } else {
        Cow::Borrowed(text)
    };

    let text = apply_custom_replace_rules(
        text.as_ref(),
        from_script_data,
        custom_rules,
        CheckInEnum::Input,
    );

    let mode = ContextMode::of(
        from_script,
        from_script_data,
        to_script_data,
        opts.typing_mode,
    );
    let track_result_pieces = !custom_rules.is_empty()
        || (*to_script == ScriptListEnum::Sinhala
            && trans_options.all_to_sinhala_use_conjunct_enabling_halant);

    // Fast paths for plain transliterations without custom rules or Tamil-Extended reordering:
    // zero cursor allocation, direct UTF-8 streaming, and mode-specialized inner loops.
    if !track_result_pieces && !is_script_tamil_ext(from_script) && !is_script_tamil_ext(to_script)
    {
        match mode {
            ContextMode::None
                if matches!(from_script_data, ScriptData::Brahmic { .. })
                    && matches!(to_script_data, ScriptData::Brahmic { .. })
                    && !opts.typing_mode
                    && !trans_options.normal_to_all_use_typing_chars =>
            {
                return transliterate_brahmic_to_brahmic_fast(
                    text.as_ref(),
                    from_script_data,
                    to_script_data,
                    opts.use_native_numerals,
                    buffers.take_out(),
                );
            }
            ContextMode::None
                if matches!(from_script_data, ScriptData::Other { .. })
                    && matches!(to_script_data, ScriptData::Other { .. })
                    && !opts.typing_mode
                    && !trans_options.normal_to_all_use_typing_chars
                    && !(trans_options.all_to_normal_preserve_specific_chars
                        && *to_script == ScriptListEnum::Normal) =>
            {
                let om_only_at_word_start =
                    is_standard_scheme(from_script) || is_standard_scheme(to_script);
                let (output, res) = transliterate_other_to_other_fast::<false, false>(
                    text.as_ref(),
                    0,
                    PrevContextBuilder::new(),
                    from_script_data,
                    to_script_data,
                    opts.use_native_numerals,
                    om_only_at_word_start,
                    buffers.take_out(),
                );
                return TransliterationOutput {
                    output,
                    context_length: res.context_length,
                };
            }
            ContextMode::TypingToOther if *to_script != ScriptListEnum::Normal => {
                let om_only_at_word_start =
                    is_standard_scheme(from_script) || is_standard_scheme(to_script);
                let (output, res) = transliterate_other_to_other_fast::<true, true>(
                    text.as_ref(),
                    0,
                    PrevContextBuilder::new(),
                    from_script_data,
                    to_script_data,
                    opts.use_native_numerals,
                    om_only_at_word_start,
                    buffers.take_out(),
                );
                return TransliterationOutput {
                    output,
                    context_length: res.context_length,
                };
            }
            ContextMode::OtherToBrahmic
                if opts.typing_mode || !trans_options.normal_to_all_use_typing_chars =>
            {
                if let ScriptData::Brahmic { halant, nuqta, .. } = to_script_data {
                    let (output, res) = if opts.typing_mode {
                        transliterate_other_to_brahmic_fast::<true, true, false>(
                            text.as_ref(),
                            0,
                            PrevContextBuilder::new(),
                            from_script_data,
                            to_script_data,
                            halant,
                            *nuqta,
                            opts.use_native_numerals,
                            opts.include_inherent_vowel,
                            buffers.take_out(),
                        )
                    } else {
                        transliterate_other_to_brahmic_fast::<false, false, false>(
                            text.as_ref(),
                            0,
                            PrevContextBuilder::new(),
                            from_script_data,
                            to_script_data,
                            halant,
                            *nuqta,
                            opts.use_native_numerals,
                            opts.include_inherent_vowel,
                            buffers.take_out(),
                        )
                    };
                    return TransliterationOutput {
                        output,
                        context_length: res.context_length,
                    };
                }
            }
            ContextMode::BrahmicToOther
                if !opts.typing_mode
                    && !trans_options.normal_to_all_use_typing_chars
                    && !(trans_options.all_to_normal_preserve_specific_chars
                        && *to_script == ScriptListEnum::Normal) =>
            {
                if let (
                    ScriptData::Brahmic { halant, nuqta, .. },
                    ScriptData::Other {
                        schwa_character, ..
                    },
                ) = (from_script_data, to_script_data)
                {
                    return transliterate_brahmic_to_other_fast(
                        text.as_ref(),
                        from_script_data,
                        to_script_data,
                        halant,
                        *nuqta,
                        schwa_character,
                        opts.use_native_numerals,
                        buffers.take_out(),
                    );
                }
            }
            _ => {}
        }
    }
    // ^ as currently we are using rewrite_at only for sinhala target
    let result_capacity = if mode == ContextMode::OtherToBrahmic {
        text.len().saturating_mul(3)
        // brahmic script usually use 3x more bytes
    } else {
        text.len()
    };
    let mut result =
        ResultStringBuilder::new_in(buffers.take_out(), result_capacity, track_result_pieces);
    let mut cursor = InputTextCursor::new_in(text.as_ref(), buffers.take_chars());
    let mut prev_context = PrevContextBuilder::new();

    let mut ctx = TransliterateCtx::new(
        mode,
        from_script,
        to_script,
        from_script_data,
        to_script_data,
        trans_options,
        custom_rules,
        opts,
        &mut cursor,
        &mut result,
        &mut prev_context,
    );

    let chars_len = ctx.cursor.char_count();
    while ctx.cursor.pos() < chars_len {
        let text_index = ctx.cursor.pos();
        let Some(ch) = ctx.cursor.peek() else {
            break;
        };

        if ctx.skip_consumed_ta_ext_superscript(text_index) {
            continue;
        }
        if ctx.emit_passthrough_char(ch, text_index) {
            continue;
        }

        // Step 1: match text_to_krama_map / typing_text_to_krama_map
        let text_match = ctx.match_text_to_krama(ch, text_index);
        // a Tamil-Extended superscript read with the match is skipped when the cursor gets there
        if let Some(superscript) = text_match.superscript {
            ctx.ta_ext_skip_index = superscript.index as isize;
        }
        match text_match.index {
            Some(match_index) => {
                let detached = text_match.superscript.is_some_and(|s| s.detached);
                if ctx.emit_match(match_index, detached) {
                    continue;
                }
            }
            None => ctx.cursor.advance(1),
        }

        // Step 2: Search in krama_text_arr
        ctx.emit_krama_char(ch, text_match.index);
    }
    // the inherent vowel / halant of a last vyanjana
    ctx.flush_prev_context();

    let context_length = ctx.prev_context.length();
    // (taken via `ctx`: `cursor` stays borrowed for its whole lifetime)
    buffers.put_chars(ctx.cursor.take_buffer());

    let output = result.into_string();
    let output = if custom_rules.is_empty() {
        output
    } else {
        // `Borrowed`: no rule changed the text, keep `output` instead of copying it
        match apply_custom_replace_rules(&output, to_script_data, custom_rules, CheckInEnum::Output)
        {
            Cow::Owned(replaced) => replaced,
            Cow::Borrowed(_) => output,
        }
    };

    TransliterationOutput {
        output,
        context_length,
    }
}

pub fn transliterate_text(
    text: impl AsRef<str>,
    from_script: ScriptListEnum,
    to_script: ScriptListEnum,
    transliteration_input_options: Option<&CustomOptions>,
    options: Option<TransliterationFnOptions>,
) -> TransliterationOutput {
    let text = text.as_ref();

    let from_data = ScriptData::get_script_data(&from_script);
    let to_data = ScriptData::get_script_data(&to_script);

    // Keep only the custom options active for this script pair and flatten the rules of the
    // enabled ones into one list: the core reads these, not the input options.
    let ResolvedTransliterationRules {
        trans_options: active_resolved_trans_options,
        custom_rules: resolved_custom_rules,
    } = resolve_transliteration_rules(from_data, to_data, transliteration_input_options);

    transliterate_text_core(
        text,
        &from_script,
        &to_script,
        from_data,
        to_data,
        &active_resolved_trans_options,
        &resolved_custom_rules,
        options,
    )
}

/// The generic cursor path without the fast paths, with the default options and no custom
/// rules: the reference the fast paths are tested against.
#[cfg(test)]
pub(crate) fn transliterate_generic(
    text: &str,
    from: ScriptListEnum,
    to: ScriptListEnum,
    opts: TransliterationFnOptions,
) -> TransliterationOutput {
    let from_data = ScriptData::get_script_data(&from);
    let to_data = ScriptData::get_script_data(&to);
    let trans_options = CustomOptions::default();
    let custom_rules: &[&crate::script_data::Rule] = &[];
    let prepared = if opts.typing_mode && from == ScriptListEnum::Normal {
        helpers::apply_typing_input_aliases(text, &to)
    } else {
        Cow::Borrowed(text)
    };
    let mode = ContextMode::of(&from, from_data, to_data, opts.typing_mode);
    let cap = if mode == ContextMode::OtherToBrahmic {
        prepared.len() * 3
    } else {
        prepared.len()
    };
    let mut result = ResultStringBuilder::new_in(String::new(), cap, false);
    let mut cursor = InputTextCursor::new_in(prepared.as_ref(), alloc::vec::Vec::new());
    let mut prev_context = PrevContextBuilder::new();
    let mut ctx = TransliterateCtx::new(
        mode,
        &from,
        &to,
        from_data,
        to_data,
        &trans_options,
        custom_rules,
        opts,
        &mut cursor,
        &mut result,
        &mut prev_context,
    );
    let chars_len = ctx.cursor.char_count();
    while ctx.cursor.pos() < chars_len {
        let text_index = ctx.cursor.pos();
        let Some(ch) = ctx.cursor.peek() else {
            break;
        };
        if ctx.skip_consumed_ta_ext_superscript(text_index) {
            continue;
        }
        if ctx.emit_passthrough_char(ch, text_index) {
            continue;
        }
        let text_match = ctx.match_text_to_krama(ch, text_index);
        if let Some(superscript) = text_match.superscript {
            ctx.ta_ext_skip_index = superscript.index as isize;
        }
        match text_match.index {
            Some(match_index) => {
                let detached = text_match.superscript.is_some_and(|s| s.detached);
                if ctx.emit_match(match_index, detached) {
                    continue;
                }
            }
            None => ctx.cursor.advance(1),
        }
        ctx.emit_krama_char(ch, text_match.index);
    }
    ctx.flush_prev_context();
    let context_length = ctx.prev_context.length();
    TransliterationOutput {
        output: result.into_string(),
        context_length,
    }
}

#[cfg(test)]
mod fast_path_parity_tests {
    use super::*;
    use crate::scripts::ScriptListEnum;

    fn run_generic(
        text: &str,
        from: ScriptListEnum,
        to: ScriptListEnum,
        opts: TransliterationFnOptions,
    ) -> TransliterationOutput {
        transliterate_generic(text, from, to, opts)
    }

    #[test]
    fn fast_paths_match_generic_path() {
        let pairs: &[(ScriptListEnum, ScriptListEnum, &[&str])] = &[
            (
                ScriptListEnum::Devanagari,
                ScriptListEnum::Telugu,
                &[
                    "नमस्कारः श्रीकृष्णः १२३ 0123",
                    "क्‍ष क‍्ष र‍्य क़ ड़ ॐ ~ !@#",
                    "क\u{093c}ख\u{094d}ग\u{093e}",
                ],
            ),
            (
                ScriptListEnum::Tamil,
                ScriptListEnum::Devanagari,
                &["ஸாத்ம்ய கம் கௌம் ம் ம்ஹ க॒ம்", "கொம் 123 ~"],
            ),
            (
                ScriptListEnum::Devanagari,
                ScriptListEnum::Brahmi,
                &["नमस्कारः शङ्खः ०१२३"],
            ),
            (
                ScriptListEnum::Brahmi,
                ScriptListEnum::Tamil,
                &["𑀰𑀗𑁆𑀔 𑀓𑀹 𑁇 𑁈"],
            ),
            (
                ScriptListEnum::Devanagari,
                ScriptListEnum::Normal,
                &[
                    "नमस्कारः क्‍ष क‍्ष र‍्य क़ ड़ 123 ~",
                    "क\u{094d} क\u{093c} क\u{093c}ा क\u{093c}\u{094d}",
                ],
            ),
            (
                ScriptListEnum::Tamil,
                ScriptListEnum::Iast,
                &["ஸாத்ம்ய கம் கௌம் ம் க॒ம் 123"],
            ),
            (
                ScriptListEnum::Normal,
                ScriptListEnum::Devanagari,
                &[
                    "namaskAraH kAUM k.h kqq kc k0 x #x",
                    "k\u{094d} k\u{093c} ~ !@ 12345",
                    "ka\u{0069}\u{0304} k\u{0068}\u{0323} shhaShTha",
                ],
            ),
            (
                ScriptListEnum::Iast,
                ScriptListEnum::Devanagari,
                &["saṃskṛtam Kṛṣṇa ka\u{0069}\u{0304} k\u{0068}\u{0323} oṃ 123"],
            ),
            (
                ScriptListEnum::HarvardKyoto,
                ScriptListEnum::Devanagari,
                &["kRSNa ~a 123"],
            ),
            (
                ScriptListEnum::Normal,
                ScriptListEnum::Brahmi,
                &["namaskAraH shaGkhaH k.A1 123"],
            ),
            (
                ScriptListEnum::Normal,
                ScriptListEnum::Iast,
                &[
                    "namaskAraH AUM logoM kRShNa shh chh aiI .L 123",
                    "ka\u{0069}\u{0304} k\u{0068}\u{0323} ~ !@ jAUM",
                ],
            ),
            (
                ScriptListEnum::Normal,
                ScriptListEnum::Romanized,
                &["namaskAraH shh sh^ chh aiI .L 123 AUM"],
            ),
            (
                ScriptListEnum::Normal,
                ScriptListEnum::Itrans,
                &["namaskAraH AUM kRShNa 123 x"],
            ),
            (
                ScriptListEnum::Normal,
                ScriptListEnum::Normal,
                &["namaskAraH AUM x kSh 123"],
            ),
            (
                ScriptListEnum::Iast,
                ScriptListEnum::Normal,
                &["saṃskṛtam Kṛṣṇa oṃ logoṃ ka\u{0069}\u{0304} k\u{0068}\u{0323} 123 ~"],
            ),
            (
                ScriptListEnum::Slp1,
                ScriptListEnum::Iast,
                &["jAUM saMskftam OM kfzRa 123"],
            ),
            (
                ScriptListEnum::HarvardKyoto,
                ScriptListEnum::Itrans,
                &["kRSNa ~a OM 123"],
            ),
            (
                ScriptListEnum::Romanized,
                ScriptListEnum::Slp1,
                &["saṁskr̥tam kr̥ṣṇa ōm 123"],
            ),
        ];

        for &(from, to, inputs) in pairs {
            for &input in inputs {
                for use_native_numerals in [true, false] {
                    for include_inherent_vowel in [false, true] {
                        let typing_modes: &[bool] = if from == ScriptListEnum::Normal {
                            &[false, true]
                        } else {
                            &[false]
                        };
                        for &typing_mode in typing_modes {
                            let opts = TransliterationFnOptions {
                                typing_mode,
                                use_native_numerals,
                                include_inherent_vowel,
                            };
                            let fast = transliterate_text(input, from, to, None, Some(opts));
                            let generic = run_generic(input, from, to, opts);
                            assert_eq!(
                                (fast.output.as_str(), fast.context_length),
                                (generic.output.as_str(), generic.context_length),
                                "mismatch {from:?}->{to:?} opts={opts:?} input={input:?}"
                            );
                        }
                    }
                }
            }
        }
    }

    fn all_scripts() -> Vec<ScriptListEnum> {
        (1..=u8::MAX)
            .filter_map(crate::scripts::Script::from_id)
            .map(ScriptListEnum::from)
            .collect()
    }

    fn assert_fast_matches_generic(
        text: &str,
        from: ScriptListEnum,
        to: ScriptListEnum,
        opts: TransliterationFnOptions,
    ) {
        let fast = transliterate_text(text, from, to, None, Some(opts));
        let generic = run_generic(text, from, to, opts);
        assert_eq!(
            (fast.output.as_str(), fast.context_length),
            (generic.output.as_str(), generic.context_length),
            "mismatch {from:?}->{to:?} opts={opts:?} input={text:?}"
        );
    }

    /// The inputs of the YAML test data without options, as (from, to, input)
    fn yaml_inputs() -> Vec<(String, String, String)> {
        use serde_yaml_ng as yaml;
        use std::path::{Path, PathBuf};

        #[derive(serde::Deserialize)]
        struct Case {
            from: String,
            to: String,
            input: String,
            #[serde(default)]
            options: Option<serde_yaml_ng::Value>,
        }
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    walk(&path, out);
                } else if path.extension().is_some_and(|e| e == "yaml") {
                    out.push(path);
                }
            }
        }
        let root =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test_data/transliteration");
        let mut files = Vec::new();
        walk(&root, &mut files);
        files.sort();
        assert!(
            !files.is_empty(),
            "no test data, run `bun run gen:test-data`"
        );
        let mut out = Vec::new();
        for file in files {
            let cases: Vec<Case> =
                yaml::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            for case in cases {
                if case.options.is_none() {
                    out.push((case.from, case.to, case.input));
                }
            }
        }
        out
    }

    /// Every input of the test data (without options) through the fast paths and the generic
    /// path; the `Normal` inputs also in typing mode into every script
    #[test]
    fn fast_paths_match_generic_path_on_test_data() {
        use core::str::FromStr;
        let scripts = all_scripts();
        let mut count = 0usize;
        for (from, to, input) in yaml_inputs() {
            let from = ScriptListEnum::from(crate::scripts::Script::from_str(&from).unwrap());
            let to = ScriptListEnum::from(crate::scripts::Script::from_str(&to).unwrap());
            for (use_native_numerals, include_inherent_vowel) in
                [(true, false), (false, false), (true, true)]
            {
                let opts = TransliterationFnOptions {
                    typing_mode: false,
                    use_native_numerals,
                    include_inherent_vowel,
                };
                assert_fast_matches_generic(&input, from, to, opts);
                count += 1;
            }
            if from == ScriptListEnum::Normal {
                for &typing_to in &scripts {
                    let opts = TransliterationFnOptions {
                        typing_mode: true,
                        ..Default::default()
                    };
                    assert_fast_matches_generic(&input, from, typing_to, opts);
                    count += 1;
                }
            }
        }
        assert!(count > 10_000, "only {count} comparisons");
    }

    /// Random keys (from the typing map of each script) in typing mode, every prefix
    #[test]
    fn typing_fast_paths_match_generic_path_fuzz() {
        let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for to in all_scripts() {
            let to_data = ScriptData::get_script_data(&to);
            let map = to_data.typing_text_to_krama_map;
            let mut keys: Vec<&str> = (0..map.len())
                .map(|i| map.text(i))
                .filter(|t| !t.is_empty())
                .collect();
            keys.extend([
                " ", "a", "k", "x", "1", "~", ".", "\u{0304}", "\u{0323}", "AUM",
            ]);
            for _ in 0..300 {
                let mut text = String::new();
                for _ in 0..(1 + next() % 6) {
                    text.push_str(keys[(next() % keys.len() as u64) as usize]);
                }
                for (use_native_numerals, include_inherent_vowel) in [(true, false), (false, true)]
                {
                    let opts = TransliterationFnOptions {
                        typing_mode: true,
                        use_native_numerals,
                        include_inherent_vowel,
                    };
                    for (end, _) in text.char_indices().skip(1) {
                        assert_fast_matches_generic(&text[..end], ScriptListEnum::Normal, to, opts);
                    }
                    assert_fast_matches_generic(&text, ScriptListEnum::Normal, to, opts);
                }
            }
        }
    }
}
