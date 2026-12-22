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
use super::fast_paths::{
    transliterate_from_brahmic_fast, transliterate_other_to_brahmic_fast,
    transliterate_other_to_other_fast,
};
use super::helpers::{
    self, InputTextCursor, PrevContextBuilder, ResultStringBuilder, ZWJ, ZWNJ, char_eq_str,
    emit_krama_pieces, is_script_tamil_ext, is_skip_char, is_standard_scheme,
    is_ta_ext_superscript_tail,
};
use super::matcher::only_read_in_longer_text;
use crate::custom_options::CustomOptions;
use crate::script_data::{
    CheckInEnum, KramaKind, ListKind, ListMeta, Rule, ScriptData, TextToKramaMap,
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
    /// The length of the context after the text, `0` if it can be cleared. Only for typing mode
    /// (the fast paths do not count it else).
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
    #[cfg_attr(not(feature = "compact-data"), inline(always))]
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
        let (custom_text, kind_opt, back_ref_opt) =
            from_script_data.custom_script_chars_arr.at(custom_idx);
        let list_meta = kind_opt.map_or(ListMeta::EMPTY, ListMeta::of_kind);
        self.prev_context_cleanup((Some(custom_text), list_meta), false);

        let typing_map = from_script_data.typing_map();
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
    #[cfg_attr(not(feature = "compact-data"), inline(always))]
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
    #[cfg_attr(not(feature = "compact-data"), inline(always))]
    fn source_list_meta_of_match(&self, map: &TextToKramaMap, krama: &[i16]) -> ListMeta {
        let from_script_data = self.from_script_data;
        // pick a brahmic list item (from-script) if available
        if !self.use_typing_chars
            && let Some(kind) = map.fallback_list_kind
        {
            return ListMeta::of_kind(kind);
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
    #[cfg_attr(not(feature = "compact-data"), inline(always))]
    fn update_context_for_brahmic_target(
        &mut self,
        matched_text: &'a str,
        map: &TextToKramaMap,
        krama: &[i16],
    ) -> bool {
        let to_script_data = self.to_script_data;
        let item: ListMeta = if let Some(kind) = map.fallback_list_kind {
            ListMeta::of_kind(kind)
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
    #[cfg_attr(not(feature = "compact-data"), inline(always))]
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
    #[cfg_attr(not(feature = "compact-data"), inline(always))]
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
    #[cfg_attr(not(feature = "compact-data"), inline(always))]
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
            let list_meta = custom_item.1.map_or(ListMeta::EMPTY, ListMeta::of_kind);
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
    #[cfg_attr(not(feature = "compact-data"), inline(always))]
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
    #[cfg_attr(not(feature = "compact-data"), inline(always))]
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
            Some((_, map)) if map.krama_kind() == KramaKind::None => {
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
#[cfg_attr(not(feature = "compact-data"), inline(always))]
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
                return TransliterationOutput {
                    output: transliterate_from_brahmic_fast::<false>(
                        text.as_ref(),
                        from_script_data,
                        to_script_data,
                        opts.use_native_numerals,
                        buffers.take_out(),
                    ),
                    context_length: 0,
                };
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
                let transliterate = if opts.typing_mode {
                    transliterate_other_to_brahmic_fast::<true, true, false>
                } else {
                    transliterate_other_to_brahmic_fast::<false, false, false>
                };
                let (output, res) = transliterate(
                    text.as_ref(),
                    0,
                    PrevContextBuilder::new(),
                    from_script_data,
                    to_script_data,
                    opts.use_native_numerals,
                    opts.include_inherent_vowel,
                    buffers.take_out(),
                );
                return TransliterationOutput {
                    output,
                    context_length: res.context_length,
                };
            }
            ContextMode::BrahmicToOther
                if !opts.typing_mode
                    && !trans_options.normal_to_all_use_typing_chars
                    && !(trans_options.all_to_normal_preserve_specific_chars
                        && *to_script == ScriptListEnum::Normal) =>
            {
                return TransliterationOutput {
                    output: transliterate_from_brahmic_fast::<true>(
                        text.as_ref(),
                        from_script_data,
                        to_script_data,
                        opts.use_native_numerals,
                        buffers.take_out(),
                    ),
                    context_length: 0,
                };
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

    /// The same output, in typing mode the same context length too
    fn assert_same(
        fast: &TransliterationOutput,
        generic: &TransliterationOutput,
        from: ScriptListEnum,
        to: ScriptListEnum,
        opts: TransliterationFnOptions,
        text: &str,
    ) {
        let of = |r: &TransliterationOutput| {
            let context_length = opts.typing_mode.then_some(r.context_length);
            (r.output.clone(), context_length)
        };
        assert_eq!(
            of(fast),
            of(generic),
            "mismatch {from:?}->{to:?} opts={opts:?} input={text:?}"
        );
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
                            assert_same(&fast, &generic, from, to, opts, input);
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
        assert_same(&fast, &generic, from, to, opts, text);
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

    /// Random texts of the characters, the map keys and the signs of the source script, for every
    /// script pair (one-shot)
    #[test]
    fn one_shot_fast_paths_match_generic_path_fuzz() {
        let mut seed: u64 = 0xD1B5_4A32_D192_ED03;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for from in all_scripts() {
            let from_data = ScriptData::get_script_data(&from);
            let map = from_data.text_to_krama_map;
            let mut parts: Vec<&str> = (0..map.len()).map(|i| map.text(i)).collect();
            parts.extend(from_data.krama_texts().map(|(t, _)| t));
            let customs = from_data.custom_script_chars_arr;
            parts.extend((0..customs.len()).map(|i| customs.text(i)));
            // the signs which change what is around them come up often
            if let ScriptData::Brahmic { halant, nuqta, .. } = from_data {
                for _ in 0..30 {
                    parts.extend([Some(*halant), *nuqta].into_iter().flatten());
                }
            }
            for _ in 0..4 {
                parts.extend([
                    " ", "\n", "~", ".", "-", "1", "0", "q", "\u{0304}", "\u{0323}", "\u{200D}",
                    "\u{200C}", "\u{0951}", "\u{0952}", "é", "字", "😀", "्", "k", "A",
                ]);
            }
            for to in all_scripts() {
                if from == to {
                    continue;
                }
                for _ in 0..60 {
                    let mut text = String::new();
                    for _ in 0..(1 + next() % 12) {
                        text.push_str(parts[(next() % parts.len() as u64) as usize]);
                    }
                    for (use_native_numerals, include_inherent_vowel) in
                        [(true, false), (false, false), (true, true)]
                    {
                        let opts = TransliterationFnOptions {
                            typing_mode: false,
                            use_native_numerals,
                            include_inherent_vowel,
                        };
                        assert_fast_matches_generic(&text, from, to, opts);
                    }
                }
            }
        }
    }

    /// `longest_match` looks for a vowel to go back to (`kAUM`) only for a match without a single
    /// krama and for ॐ: no other entry is past a vowel and a text that is not one
    #[test]
    fn retracted_matches_have_no_single_krama() {
        let vowels = ScriptData::get_script_data(&ScriptListEnum::Devanagari);
        let is_vowel = |k: i16| {
            vowels
                .krama_kind(k)
                .is_some_and(|k| k.is_svara() || k.is_matra())
        };
        for script in all_scripts() {
            let data = ScriptData::get_script_data(&script);
            for (map, typing) in [(data.text_to_krama_map, false), (*data.typing_map(), true)] {
                if data.is_brahmic() && !typing {
                    continue;
                }
                for i in 0..map.len() {
                    let text = map.text(i);
                    let mut vowel = false;
                    for (end, c) in text.char_indices() {
                        let part = &text[..end + c.len_utf8()];
                        let Some(krama) = data
                            .text_to_krama_map_index(part, typing)
                            .and_then(|i| map.krama(i))
                        else {
                            continue;
                        };
                        match krama {
                            &[k] if is_vowel(k) => vowel = true,
                            [k, ..] if vowel && *k >= 0 => {
                                assert!(map.entry(i).single_krama <= 0, "{script:?} {text:?}");
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }

    /// Brahmic -> other reads a halant / nuqta from the flags of the krama: the entry of one in
    /// the map has that krama
    #[test]
    fn halant_and_nuqta_entries_have_their_krama() {
        for script in all_scripts() {
            let data = ScriptData::get_script_data(&script);
            let ScriptData::Brahmic { halant, nuqta, .. } = data else {
                continue;
            };
            let map = data.text_to_krama_map;
            for i in 0..map.len() {
                let entry = map.entry(i);
                let krama = i16::from(entry.single_krama & entry.fallback_krama_idx);
                if map.text(i) == *halant {
                    assert!(data.krama_is_halant(krama), "{script:?}");
                }
                if Some(map.text(i)) == *nuqta {
                    assert!(data.krama_meta_of(krama as usize).is_nuqta(), "{script:?}");
                }
                if entry.krama_kind() == KramaKind::None {
                    assert!(entry.fallback_list_kind.is_none(), "{script:?}");
                }
                assert!(entry.single_krama == -1 || entry.fallback_krama_idx == -1);
            }
        }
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
            let map = to_data.typing_map();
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
