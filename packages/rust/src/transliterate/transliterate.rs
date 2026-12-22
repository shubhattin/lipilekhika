//! The transliteration core.
//!
//! Plain transliterations take the streaming loops of `fast_paths.rs`. Everything else (custom
//! rules, from Tamil-Extended, the options that read or write the typing characters) is
//! [`transliterate_generic`], which reads the input once, character by character:
//!
//! 1. A character that is copied as it is (space, punctuation, an ASCII digit when native
//!    numerals are off, a preserved custom character) is emitted and the loop goes on.
//! 2. Step 1 (`matcher.rs`): the longest text of the text to krama map at this position.
//!    `emit_match` writes its krama in the target script.
//! 3. Step 2 (`emit_krama_text`): a character without a match (or a match without a krama of its
//!    own) is the krama with the same text. An unknown character is copied.
//! 4. Before every item is written `prev_context_cleanup` (`context.rs`) looks at the last items:
//!    between a brahmic and an `other` script the inherent vowel, the halant and the mAtrA form
//!    of a vowel depend on what came before (`ContextMode`).
//! 5. After every match the custom rules of the enabled options are applied on the end of the
//!    result (`custom_rules.rs`). The ones that are a plain replace are applied on the input
//!    before, and on the output at the end.
//!
//! Tamil-Extended has its own handling in Step 1 and when writing (`tamil_ext.rs`).
//!
//! It is also the reference of the behaviour that the fast paths are tested against, so it is
//! written to be read, not to be fast.

use super::context::{ContextMode, Item, TransliterateCtx};
use super::custom_rules::apply_custom_replace_rules;
use super::encoding::{Encoding, Utf8, Utf16, push_utf16};
use super::fast_paths::{
    transliterate_from_brahmic_fast, transliterate_other_to_brahmic_fast,
    transliterate_other_to_other_fast,
};
use super::helpers::{
    PrevContextBuilder, ZWJ, ZWNJ, apply_typing_input_aliases, char_at, is_om_only_at_word_start,
    is_superscript,
};
use super::matcher::{TextMatch, only_read_in_longer_text};
use crate::custom_options::CustomOptions;
use crate::script_data::{
    CheckInEnum, DIRECT_KRAMA_FLAG, KramaKind, ListKind, Rule, SKIP_CHAR_TAG, ScriptData,
};
use crate::scripts::ScriptListEnum;
use alloc::borrow::Cow;
use alloc::string::String;
use alloc::vec::Vec;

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

impl<'a> TransliterateCtx<'a> {
    /// Preserve mode: custom script chars when converting to Normal
    /// (unless it starts a longer text, the Sinhala ZWJ + al-lakuna `‍්` is a halant)
    ///
    /// Returns `true` when the character `text` was a custom script character (written as its
    /// Normal key)
    fn emit_preserved_custom_char(&mut self, text: &'a str) -> bool {
        let from = self.from;
        let Some(index) = from.custom_script_char_index_of_text(text) else {
            return false;
        };
        if only_read_in_longer_text(from, self.text, self.pos) {
            return false;
        }
        let (_, kind, back_ref) = from.custom_script_chars_arr.at(index);
        self.prev_context_cleanup(Item {
            kind,
            ..Item::of_text(text)
        });
        let typing_map = from.typing_map();
        if let Some(key) = back_ref.map(|i| i as usize)
            && key < typing_map.len()
        {
            self.result.emit(typing_map.text(key));
        }
        true
    }

    /// brahmic -> other: the kind that stands for a match of the brahmic text
    fn source_kind_of_match(&self, krama: &[i16]) -> Option<ListKind> {
        let kind_of = |k: Option<&i16>| self.from.krama_kind(*k?);
        if self.is_from_tamil_ext {
            let any_is =
                |kind: Option<ListKind>| krama.iter().any(|&k| self.from.krama_kind(k) == kind);
            // a mixture of vyanjana and mAtrA is an anya
            if any_is(Some(ListKind::Matra)) && any_is(Some(ListKind::Vyanjana)) {
                return Some(ListKind::Anya);
            }
            if any_is(None) {
                return kind_of(krama.last());
            }
        }
        kind_of(krama.first())
    }

    /// The item of a match with a krama
    fn item_of_match(
        &self,
        text: &'a str,
        krama: &[i16],
        fallback_kind: Option<ListKind>,
    ) -> Item<'a> {
        let brahmic_side = match self.mode {
            ContextMode::BrahmicToOther => self.from,
            ContextMode::OtherToBrahmic => self.to,
            ContextMode::TypingToOther | ContextMode::None => return Item::of_text(text),
        };
        let first = brahmic_side.krama_meta_of(krama.first().map_or(-1, |&k| k));
        // A match which is the halant is passed as the halant itself, so that the cleanup does not
        // add an inherent vowel or a second halant before it: a halant variant matched as a whole
        // (Sinhala al-lakuna + ZWJ `්‍`, ක්‍ෂ -> kSha, not kaSha), or the halant typed by its own
        // key (`.h`, k.h -> क्, not क््)
        let is_halant = krama.len() == 1 && first.is_halant();
        let mut item = Item::of_krama(if is_halant { self.halant } else { text }, first);
        if fallback_kind.is_some() {
            item.kind = fallback_kind;
            item.matra = -1;
        } else if self.mode == ContextMode::BrahmicToOther {
            item.kind = self.source_kind_of_match(krama);
        }
        item.ends_with_superscript = self.is_to_tamil_ext
            && krama.last().is_some_and(|&k| {
                is_superscript(self.to.krama_text_or_empty(k).chars().next_back())
            });
        item
    }

    /// Writes the krama of a match (which are not in the context already). The rules that can
    /// apply inside a match see every piece of it, not only the last: Romanized sh (स्ह) ->
    /// ස්‍හ with the Sinhala conjunct ZWJ, Sinhala ඟ (ङ्ग) -> nga, or -> ंग with the anusvAra option
    fn emit_krama(&mut self, krama: &[i16], match_start: usize) {
        if self.result_ends_with_superscript() {
            self.emit_krama_after_superscript(krama);
            return;
        }
        for (i, &k) in krama.iter().enumerate() {
            let piece = self.to.krama_text_or_empty(k);
            self.result.emit(piece);
            if self.has_in_match_rules && !piece.is_empty() && i + 1 < krama.len() {
                self.apply_custom_trans_rules(match_start, &krama[..=i], Some(krama[i + 1]));
            }
        }
    }

    /// Writes the match of Step 1 and advances over it.
    ///
    /// Returns `false` when the entry has no krama of its own: its text is read in Step 2
    fn emit_match(&mut self, index: usize, text_match: TextMatch) -> bool {
        let map = self.map;
        let entry = map.entry_ref(index);
        let matched_text = map.text(index);
        let krama = map.krama(index);
        let match_start = self.pos;
        let is_superscript_later =
            self.ta_ext_superscript_is_later(text_match.superscript, matched_text, krama);
        // (counted in characters: with a skipped superscript inside the match, that one stands for
        // the last one of the match, which then is the one that is skipped)
        for _ in usize::from(is_superscript_later)..usize::from(entry.char_len()) {
            self.pos += char_at(self.text, self.pos).map_or(0, char::len_utf8);
        }

        let mut item = Item::of_text(matched_text);
        item.has_next = entry.has_next();
        let customs = self.to.custom_script_chars_arr;
        if self.reads_typing_map
            && let Ok(custom) = usize::try_from(entry.custom_back_ref)
            && custom < customs.len()
        {
            // A key that is a custom character of the target script.
            // cleanup first, so a pending halant goes before the custom character
            // (kqq -> क्q, k.qSha -> क्‍ष)
            // custom characters are never svara/mAtrA, so cleanup never emits them itself
            let (text, kind, _) = customs.at(custom);
            item.kind = kind;
            self.prev_context_cleanup(item);
            self.result.emit(text);
            return true;
        }

        match (entry.krama_kind(), krama) {
            (KramaKind::HasOutput, Some(krama)) => {
                item = Item {
                    has_next: item.has_next,
                    ..self.item_of_match(matched_text, krama, entry.fallback_list_kind)
                };
                if !self.prev_context_cleanup(item) {
                    self.emit_krama(krama, match_start);
                }
                self.apply_custom_trans_rules(match_start, krama, None);
            }
            (KramaKind::PrefixOnly, _) => {
                // Only the start of longer texts (like `c` of `ch` or `S` of `Sh`), emitted as it
                // is. Cleanup first, so a pending halant goes before the text (kc -> क्c)
                if self.typing_mode {
                    self.prev_context_cleanup(item);
                } else {
                    self.end_context(matched_text);
                }
                self.result.emit(matched_text);
            }
            _ => return false,
        }
        true
    }

    /// Step 2: a text without a match, or without a krama of its own, read as the krama with the
    /// same text. It is already advanced over.
    ///
    /// - `has_next`: longer keys start with it (typing)
    fn emit_krama_text(&mut self, text: &'a str, krama_index: Option<usize>, has_next: bool) {
        let Some(krama_index) = krama_index.map(|i| i as i16) else {
            // text not matched so ignore and return as it is
            // A ZWJ / ZWNJ only changes how a Brahmic text is shown (a conjunct, half form or
            // the eyelash ra र‍्), it is not written in Normal / Romanized and does not end the
            // syllable: क्‍ष and क‍्ष are kSha (were k‍Sha and ka‍Sha)
            if self.mode == ContextMode::BrahmicToOther
                && matches!(char_at(text, 0), Some(ZWJ | ZWNJ))
            {
                return;
            }
            self.end_context(text);
            self.result.emit(text);
            return;
        };
        let item = match self.mode {
            ContextMode::BrahmicToOther => {
                Item::of_krama(text, self.from.krama_meta_of(krama_index))
            }
            ContextMode::OtherToBrahmic => Item::of_krama(text, self.to.krama_meta_of(krama_index)),
            // Typing into an `other` script: a key with no krama in the typing map (Romanized
            // `sh` / `ch`, prefixes of `shh` / `sh^` / `chh`) is resolved here. Pass its `next`
            // as in Step 1, so the context is kept while more keys can follow (else `shh` at
            // the start of a word comes out as `śh`), and cleared like in Step 1 when none can.
            ContextMode::TypingToOther | ContextMode::None => Item {
                has_next,
                ..Item::of_text(text)
            },
        };
        if self.prev_context_cleanup(item) {
            return;
        }
        if self.result_ends_with_superscript() {
            self.emit_krama_after_superscript(&[krama_index]);
        } else {
            self.result.emit(self.to.krama_text_or_empty(krama_index));
        }
    }

    /// Reads the text at `pos`: one character or one match
    fn step(&mut self, ch: char) {
        let input = self.text;
        let start = self.pos;
        let end = start + ch.len_utf8();
        let char_text = input.get(start..end).unwrap_or_default();

        // a Tamil-Extended superscript that was read with a match before it
        if self
            .skipped_superscript
            .is_some_and(|skipped| start >= skipped)
        {
            self.skipped_superscript = None;
            self.pos = end;
            return;
        }
        let first_index = self.chars.get_raw(ch);
        if first_index == SKIP_CHAR_TAG {
            // blank spaces and punctuation, they also end the context
            self.pos = end;
            self.end_context(char_text);
            self.result.emit(char_text);
            return;
        }
        if !self.use_native_numerals && ch.is_ascii_digit() {
            self.pos = end;
            // cleanup first, so a pending halant/schwa goes before the digit (k0 -> क्0)
            self.prev_context_cleanup(Item::of_text(char_text));
            self.result.emit(char_text);
            return;
        }
        if self.preserve_specific_chars && self.emit_preserved_custom_char(char_text) {
            self.pos = end;
            return;
        }

        // Step 1: Search for the character in the text to krama map
        let text_match = self.match_text_to_krama(first_index, end);
        // a Tamil-Extended superscript read with the match is skipped when the loop gets there
        if let Some(superscript) = text_match.superscript {
            self.skipped_superscript = Some(superscript.pos);
        }
        let (text, krama_index, has_next) = match text_match.index {
            Some(index) => {
                if self.emit_match(index, text_match) {
                    return;
                }
                let entry = self.map.entry_ref(index);
                let krama_index = usize::try_from(entry.fallback_krama_idx).ok();
                (self.map.text(index), krama_index, entry.has_next())
            }
            None => {
                self.pos = end;
                let krama_index = if (DIRECT_KRAMA_FLAG..SKIP_CHAR_TAG).contains(&first_index) {
                    Some(usize::from(first_index & !DIRECT_KRAMA_FLAG))
                } else {
                    self.from.krama_index_of_char(ch)
                };
                (char_text, krama_index, false)
            }
        };
        // Step 2: Search for it in the krama texts
        self.emit_krama_text(text, krama_index, has_next);
        // (the start given to the rules is one character before the end, as it always was: for a
        // match of several characters without krama that is not the start of the match)
        if let Some(krama_index) = krama_index {
            let read = input.get(..self.pos).unwrap_or_default();
            let last_len = read.chars().next_back().map_or(0, char::len_utf8);
            self.apply_custom_trans_rules(self.pos - last_len, &[krama_index as i16], None);
        }
    }
}

/// The generic path (see the module docs), on the prepared input
fn transliterate_generic(
    text: &str,
    from: &ScriptData,
    to: &ScriptData,
    trans_options: &CustomOptions,
    custom_rules: &[Rule],
    opts: TransliterationFnOptions,
) -> TransliterationOutput {
    let mut ctx = TransliterateCtx::new(text, from, to, trans_options, custom_rules, opts);
    while let Some(ch) = char_at(text, ctx.pos) {
        ctx.step(ch);
    }
    // the inherent vowel / halant of a last vyanjana
    ctx.flush_prev_context();
    TransliterationOutput {
        context_length: ctx.prev.length(),
        output: ctx.result.into_string(),
    }
}

/// Whether only the generic path can do it: custom rules, from Tamil-Extended, typing into
/// `Normal` (it has no typing map) and the options that read or write the typing characters
fn needs_generic_path(
    from: &ScriptData,
    to: &ScriptData,
    trans_options: &CustomOptions,
    custom_rules: &[Rule],
    typing_mode: bool,
) -> bool {
    !custom_rules.is_empty()
        || from.is(ScriptListEnum::TamilExtended)
        || (typing_mode && to.is(ScriptListEnum::Normal))
        || trans_options.normal_to_all_use_typing_chars
        || trans_options.all_to_normal_preserve_specific_chars
        || trans_options.all_to_sinhala_use_conjunct_enabling_halant
}

/// The custom options turn these on too (the typing context passes them as `opts`)
fn with_custom_options(
    mut opts: TransliterationFnOptions,
    trans_options: &CustomOptions,
) -> TransliterationFnOptions {
    opts.use_native_numerals &= !trans_options.normal_to_brahmic_keep_ascii_numerals;
    opts.include_inherent_vowel |= trans_options.normal_to_brahmic_include_inherent_vowel;
    opts
}

/// A plain transliteration (not [`needs_generic_path`]), with the streaming loops of
/// `fast_paths.rs`: the output and the context length (typing)
#[inline]
fn transliterate_plain<E: Encoding>(
    text: &E::Text,
    from: &'static ScriptData,
    to: &'static ScriptData,
    opts: TransliterationFnOptions,
) -> (E::Buffer, usize) {
    let TransliterationFnOptions {
        typing_mode,
        use_native_numerals,
        include_inherent_vowel,
    } = opts;
    let out = E::Buffer::default();
    let prev = PrevContextBuilder::new();
    match (from.is_brahmic(), to.is_brahmic()) {
        (true, to_brahmic) => {
            let transliterate = if to_brahmic {
                transliterate_from_brahmic_fast::<E, false>
            } else {
                transliterate_from_brahmic_fast::<E, true>
            };
            (transliterate(text, from, to, use_native_numerals, out), 0)
        }
        (false, true) => {
            let transliterate = if typing_mode {
                transliterate_other_to_brahmic_fast::<E, true, true, false>
            } else {
                transliterate_other_to_brahmic_fast::<E, false, false, false>
            };
            let (output, result) = transliterate(
                text,
                0,
                prev,
                from,
                to,
                use_native_numerals,
                include_inherent_vowel,
                out,
            );
            (output, result.context_length)
        }
        (false, false) => {
            let transliterate = if typing_mode {
                transliterate_other_to_other_fast::<E, true, true>
            } else {
                transliterate_other_to_other_fast::<E, false, false>
            };
            let om_only_at_word_start = is_om_only_at_word_start(from, to);
            let (output, result) = transliterate(
                text,
                0,
                prev,
                from,
                to,
                use_native_numerals,
                om_only_at_word_start,
                out,
            );
            (output, result.context_length)
        }
    }
}

/// The generic path and the plain replace rules before and after it
fn transliterate_with_rules(
    text: Cow<str>,
    from: &'static ScriptData,
    to: &'static ScriptData,
    trans_options: &CustomOptions,
    custom_rules: &[Rule],
    opts: TransliterationFnOptions,
) -> TransliterationOutput {
    let text = apply_custom_replace_rules(text, from, custom_rules, CheckInEnum::Input);
    let mut result = transliterate_generic(&text, from, to, trans_options, custom_rules, opts);
    let output = Cow::Owned(result.output);
    result.output =
        apply_custom_replace_rules(output, to, custom_rules, CheckInEnum::Output).into_owned();
    result
}

/// Synchronous core transliterator
pub fn transliterate_text_core(
    text: &str,
    from: &'static ScriptData,
    to: &'static ScriptData,
    trans_options: &CustomOptions,
    custom_rules: &[Rule],
    opts: TransliterationFnOptions,
) -> TransliterationOutput {
    let opts = with_custom_options(opts, trans_options);
    let typing_mode = opts.typing_mode;
    let text = if typing_mode {
        // (only called with `Normal` as the input, by `typing.rs`)
        apply_typing_input_aliases(text, to)
    } else {
        Cow::Borrowed(text)
    };
    if needs_generic_path(from, to, trans_options, custom_rules, typing_mode) {
        return transliterate_with_rules(text, from, to, trans_options, custom_rules, opts);
    }
    let (output, context_length) = transliterate_plain::<Utf8>(&text, from, to, opts);
    TransliterationOutput {
        output,
        context_length,
    }
}

/// [`transliterate_text`] of a UTF-16 text. Only a plain transliteration is done in UTF-16, for
/// the others the text is converted.
pub fn transliterate_utf16(
    text: &[u16],
    from: ScriptListEnum,
    to: ScriptListEnum,
    custom_options: Option<&CustomOptions>,
) -> Vec<u16> {
    let from = ScriptData::get_script_data(&from);
    let to = ScriptData::get_script_data(&to);
    let ResolvedTransliterationRules {
        trans_options,
        custom_rules,
    } = resolve_transliteration_rules(from, to, custom_options);
    let opts = with_custom_options(TransliterationFnOptions::default(), &trans_options);
    if needs_generic_path(from, to, &trans_options, &custom_rules, false) {
        let text = Cow::Owned(String::from_utf16_lossy(text));
        let result = transliterate_with_rules(text, from, to, &trans_options, &custom_rules, opts);
        let mut output = Vec::new();
        push_utf16(&mut output, &result.output);
        return output;
    }
    transliterate_plain::<Utf16>(text, from, to, opts).0
}

pub fn transliterate_text(
    text: impl AsRef<str>,
    from_script: ScriptListEnum,
    to_script: ScriptListEnum,
    transliteration_input_options: Option<&CustomOptions>,
    options: Option<TransliterationFnOptions>,
) -> TransliterationOutput {
    let from = ScriptData::get_script_data(&from_script);
    let to = ScriptData::get_script_data(&to_script);

    // Keep only the custom options active for this script pair and flatten the rules of the
    // enabled ones into one list: the core reads these, not the input options.
    let ResolvedTransliterationRules {
        trans_options,
        custom_rules,
    } = resolve_transliteration_rules(from, to, transliteration_input_options);

    transliterate_text_core(
        text.as_ref(),
        from,
        to,
        &trans_options,
        &custom_rules,
        options.unwrap_or_default(),
    )
}

/// The generic path with the default options and no custom rules: the reference the fast paths
/// are tested against.
#[cfg(test)]
pub(crate) fn transliterate_plain_generic(
    text: &str,
    from: ScriptListEnum,
    to: ScriptListEnum,
    opts: TransliterationFnOptions,
) -> TransliterationOutput {
    let to = ScriptData::get_script_data(&to);
    let text = if opts.typing_mode {
        apply_typing_input_aliases(text, to)
    } else {
        Cow::Borrowed(text)
    };
    transliterate_generic(
        &text,
        ScriptData::get_script_data(&from),
        to,
        &CustomOptions::default(),
        &[],
        opts,
    )
}

#[cfg(test)]
mod fast_path_parity_tests {
    use super::*;

    fn run_generic(
        text: &str,
        from: ScriptListEnum,
        to: ScriptListEnum,
        opts: TransliterationFnOptions,
    ) -> TransliterationOutput {
        transliterate_plain_generic(text, from, to, opts)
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
        for_random_texts(60, |text, from, to, opts| {
            assert_fast_matches_generic(text, from, to, opts);
        });
    }

    /// The UTF-16 fast paths give what the UTF-8 ones give, also with a surrogate which is alone
    /// (it is U+FFFD) and with the options which are done by the generic path
    #[test]
    fn utf16_matches_utf8() {
        let mut count = 0u32;
        for_random_texts(40, |text, from, to, opts| {
            let mut units: Vec<u16> = text.encode_utf16().collect();
            count += 1;
            if count.is_multiple_of(4) {
                // the text cut inside a character, or a surrogate somewhere in it
                let at = count as usize / 4 % (units.len() + 1);
                match count % 3 {
                    0 => units.truncate(at),
                    1 => units.insert(at, 0xD801),
                    _ => units.insert(at, 0xDC01),
                }
            }
            let options = CustomOptions {
                normal_to_brahmic_keep_ascii_numerals: !opts.use_native_numerals,
                normal_to_brahmic_include_inherent_vowel: opts.include_inherent_vowel,
                normal_to_all_use_typing_chars: count.is_multiple_of(7),
                all_to_normal_preserve_specific_chars: count.is_multiple_of(7),
                ..Default::default()
            };
            let utf8 = String::from_utf16_lossy(&units);
            let expected = transliterate_text(&utf8, from, to, Some(&options), None).output;
            let output = transliterate_utf16(&units, from, to, Some(&options));
            assert_eq!(
                String::from_utf16(&output).ok(),
                Some(expected),
                "mismatch {from:?}->{to:?} {options:?} input={units:x?}"
            );
        });
    }

    /// Calls `check` with `texts` random texts for every script pair, each with the options that
    /// the fast paths have
    fn for_random_texts(
        texts: usize,
        mut check: impl FnMut(&str, ScriptListEnum, ScriptListEnum, TransliterationFnOptions),
    ) {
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
                for _ in 0..texts {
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
                        check(&text, from, to, opts);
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
                .is_some_and(|k| matches!(k, ListKind::Svara | ListKind::Matra))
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
                    assert!(data.krama_meta_of(krama).is_halant(), "{script:?}");
                }
                if Some(map.text(i)) == *nuqta {
                    assert!(data.krama_meta_of(krama).is_nuqta(), "{script:?}");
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
