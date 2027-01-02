//! Per-key typing emulation: stateful [`TypingContext`], diffs for incremental UI updates,
//! and script typing-data helpers. Enable the crate `std` feature for idle auto-clear via
//! `std::time`; otherwise clear context explicitly.

use crate::scripts::{Script, ScriptListEnum};
use alloc::borrow::ToOwned;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};

#[cfg(feature = "std")]
use std::time::Instant;

use crate::script_data::{ListKind, get_script_data, get_typing_map};
use crate::transliterate::encoding::Utf8;
use crate::transliterate::engine::{Checkpoints, Config, MAX_TYPED_LEN, Run};
use crate::transliterate::helpers::{
    common_prefix_len, is_in_word, is_om_only_at_word_start, typing_alias,
};

/// Default time in milliseconds after which the context will be cleared automatically.
pub const DEFAULT_AUTO_CONTEXT_CLEAR_TIME_MS: u64 = 4500;

/// Typing keeps the input of the current context: a key transliterates it from the last token on
/// (see `TypingContext::checkpoints`), an option change all of it. The context is cleared at a space
/// or punctuation, but a long run of letters would keep growing.
/// Once the context input is `CONTEXT_TRIM_LENGTH` keys (chars) long, its start is committed,
/// keeping about the last `CONTEXT_KEEP_LENGTH` (see [`TypingContext::commit_context_start`]).
/// Counted in chars, like the TS (code points) and Go (runes) versions, so all of them commit at
/// the same keys.
const CONTEXT_TRIM_LENGTH: usize = 64;
const CONTEXT_KEEP_LENGTH: usize = 32;
/// Number of split points tried for one commit
const CONTEXT_TRIM_TRIES: usize = 4;
/// Default value for using native numerals while typing.
pub const DEFAULT_USE_NATIVE_NUMERALS: bool = true;
/// Default value for including inherent vowels while typing.
/// By default avoids schwa deletion.
pub const DEFAULT_INCLUDE_INHERENT_VOWEL: bool = false;

/// Options for configuring a typing context.
#[derive(Debug, Clone)]
pub struct TypingContextOptions {
    /// The time in milliseconds after which the context will be cleared automatically.
    /// `0` clears it after any pause. Defaults to [`DEFAULT_AUTO_CONTEXT_CLEAR_TIME_MS`].
    pub auto_context_clear_time_ms: u64,
    /// Use native numerals in transliteration/typing.
    /// Defaults to `DEFAULT_USE_NATIVE_NUMERALS`
    pub use_native_numerals: bool,
    /// Include inherent vowels (schwa character) in transliteration/typing.
    ///
    /// - `true`: `k` -> `क` (Eg. Hindi, Bengali, Gujarati, etc.)
    /// - `false`: `k` -> `क्` (Default behavior in transliteration. Eg. Sanskrit, Telugu, Tamil, Kannada, etc.)
    ///
    /// Defaults to `DEFAULT_INCLUDE_INHERENT_VOWEL`
    pub include_inherent_vowel: bool,
}

impl Default for TypingContextOptions {
    fn default() -> Self {
        Self {
            auto_context_clear_time_ms: DEFAULT_AUTO_CONTEXT_CLEAR_TIME_MS,
            use_native_numerals: DEFAULT_USE_NATIVE_NUMERALS,
            include_inherent_vowel: DEFAULT_INCLUDE_INHERENT_VOWEL,
        }
    }
}

/// Result of processing a single key in a typing context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypingDiff {
    /// Number of characters that should be deleted from the current "app" input state.
    ///
    /// Counted in `char`s (code points). A char outside the BMP (eg. Brahmi `𑀓`) is 2 UTF-16 code
    /// units: for a UTF-16 text (JS, Java, ...) there is
    /// [`TypingContext::take_key_input_char_utf16`].
    pub to_delete_chars_count: usize,
    /// Text that should be inserted into the current "app" input state.
    pub diff_add_text: String,
    /// Can be used to determine if the context should be cleared
    pub context_length: usize,
}

/// Stateful isolated context for character-by-character input typing.
///
/// With the `std` feature, idle time between keys (via `std::time`) can auto-clear the
/// context per [`TypingContextOptions::auto_context_clear_time_ms`]; without `std`, call
/// [`Self::clear_context`] yourself.
#[derive(Debug)]
pub struct TypingContext {
    config: Config<'static, Utf8, true>,

    curr_input: String,
    curr_output: String,
    /// The key before `curr_input` is a letter of the same word: its context was cleared as no key
    /// changes it any more, or committed. (Between two romanizations ॐ is read only at the start of
    /// a word.)
    starts_in_word: bool,
    /// context length returned for the last key (0 after a clear)
    curr_context_length: usize,
    /// `curr_input` length at which [`Self::commit_context_start`] is tried next
    next_trim_length: usize,
    /// `curr_input` length in chars (keys)
    curr_input_length: usize,

    #[cfg(feature = "std")]
    auto_context_clear_time_ms: u64,
    #[cfg(feature = "std")]
    last_time: Option<Instant>,

    /// Where the transliteration of the next key resumes: only the rest of `curr_input` is
    /// transliterated and diffed (O(1) per key instead of the whole context).
    checkpoints: Checkpoints,
    /// The output of the last key from its checkpoint on. Its allocation is reused by the next
    /// key: steady-state typing allocates only the returned diff text.
    last_output: String,
    /// where the diff text of the last key starts in `last_output`
    diff_start: usize,
}

impl TypingContext {
    /// Creates a new typing context for the given script/language.
    pub fn new(typing_script: Script, options: Option<TypingContextOptions>) -> Self {
        let opts = options.unwrap_or_default();
        let from = get_script_data(ScriptListEnum::Normal);
        let mut config = Config::new(from, get_script_data(typing_script.into()));
        config.use_native_numerals = opts.use_native_numerals;
        config.include_inherent_vowel = opts.include_inherent_vowel;
        Self {
            config,
            curr_input: String::new(),
            curr_output: String::new(),
            starts_in_word: false,
            curr_context_length: 0,
            next_trim_length: CONTEXT_TRIM_LENGTH,
            curr_input_length: 0,
            #[cfg(feature = "std")]
            auto_context_clear_time_ms: opts.auto_context_clear_time_ms,
            #[cfg(feature = "std")]
            last_time: None,
            checkpoints: Checkpoints::default(),
            last_output: String::new(),
            diff_start: 0,
        }
    }

    /// Clears all internal state and contexts.
    pub fn clear_context(&mut self) {
        #[cfg(feature = "std")]
        {
            self.last_time = None;
        }
        self.curr_input.clear();
        self.curr_output.clear();
        self.starts_in_word = false;
        self.curr_context_length = 0;
        self.next_trim_length = CONTEXT_TRIM_LENGTH;
        self.curr_input_length = 0;
        self.checkpoints = Checkpoints::default();
    }

    /// Commits the start of a long context, so that a long run of letters does not make each
    /// key slower (quadratic time). The input is split into a head and about the last
    /// `CONTEXT_KEEP_LENGTH` of it, the split is only used when it does not change anything:
    /// the head and the tail transliterated on their own give the current output, and the tail
    /// keeps the whole context. The head's output is then final, the context continues with
    /// the tail.
    #[cold]
    #[inline(never)]
    fn commit_context_start(&mut self) {
        // start of the last `CONTEXT_KEEP_LENGTH` chars, each try moves one char back
        let starts = self.curr_input.char_indices().rev().map(|(i, _)| i);
        let splits = starts
            .skip(CONTEXT_KEEP_LENGTH - 1)
            .take(CONTEXT_TRIM_TRIES);
        let splits: Vec<usize> = splits.take_while(|&split| split > 0).collect();
        for (tries, split) in splits.into_iter().enumerate() {
            let start = Checkpoints::default;
            let (head, tail) = self.curr_input.split_at(split);
            let tail_in_word = self.ends_in_word(head);
            let (_, tail_output, context_length) =
                Run::type_text(&self.config, tail, tail_in_word, &mut start(), Vec::new());
            let curr_output = self.curr_output.as_bytes();
            let Some(settled) = curr_output.strip_suffix(tail_output.as_slice()) else {
                continue;
            };
            if tail_output.is_empty() || context_length != self.curr_context_length {
                continue;
            }
            // The inherent vowel option is only for the last vyanjana of the text, not for the one
            // of the head (`kkk` is क्क्क, its head `kk` on its own would be क्क)
            let mut head_config = self.config;
            head_config.include_inherent_vowel = false;
            let (_, head_output, _) = Run::type_text(
                &head_config,
                head,
                self.starts_in_word,
                &mut start(),
                Vec::new(),
            );
            if head_output != settled {
                continue;
            }
            self.curr_input.drain(..split);
            self.curr_input_length = CONTEXT_KEEP_LENGTH + tries;
            self.curr_output = string_of(tail_output);
            self.starts_in_word = tail_in_word;
            self.next_trim_length = CONTEXT_TRIM_LENGTH;
            // the input and output were cut: start over (once) from the tail
            self.checkpoints = Checkpoints::default();
            return;
        }
        // no split point found, try again after some more keys
        self.next_trim_length = self.curr_input_length + CONTEXT_KEEP_LENGTH;
    }

    /// Accepts character-by-character input and returns the diff relative to the previous output.
    pub fn take_key_input<T: AsRef<str>>(&mut self, key: T) -> TypingDiff {
        let key = key.as_ref();
        // an empty key changes nothing (not even the idle timer)
        let Some(ch) = key.chars().next() else {
            return TypingDiff {
                to_delete_chars_count: 0,
                diff_add_text: String::new(),
                context_length: self.curr_context_length,
            };
        };

        self.take_key_input_char(ch)
    }

    /// Process one character of typing input.
    ///
    /// When the `std` feature is enabled, the context is cleared automatically if the
    /// elapsed time since the previous key exceeds
    /// [`TypingContextOptions::auto_context_clear_time_ms`].
    ///
    /// Without the `std` feature, there is no automatic time-based context clearing; call
    /// [`Self::clear_context`] yourself when the session should reset.
    pub fn take_key_input_char(&mut self, ch: char) -> TypingDiff {
        let (to_delete_chars_count, diff_add_text, context_length) =
            self.take_key_input_char_borrowed(ch);
        TypingDiff {
            to_delete_chars_count,
            diff_add_text: diff_add_text.to_owned(),
            context_length,
        }
    }

    /// [`Self::take_key_input_char`] without allocating the diff text: returns
    /// `(to_delete_chars_count, diff_add_text, context_length)` (see [`TypingDiff`]), with the
    /// diff text borrowed from the context until the next call.
    pub fn take_key_input_char_borrowed(&mut self, ch: char) -> (usize, &str, usize) {
        let (deleted, context_length) = self.take_key::<false>(ch);
        (deleted, self.last_diff_text(), context_length)
    }

    /// [`Self::take_key_input_char_borrowed`] for an app whose text is UTF-16 (JS, Java, ...): the
    /// deleted count is in UTF-16 code units.
    pub fn take_key_input_char_utf16(&mut self, ch: char) -> (usize, &str, usize) {
        let (deleted, context_length) = self.take_key::<true>(ch);
        (deleted, self.last_diff_text(), context_length)
    }

    /// The diff text of the last key (until the context is given another one)
    #[inline]
    pub fn last_diff_text(&self) -> &str {
        &self.last_output[self.diff_start..]
    }

    /// Returns how much is deleted (in chars, or in UTF-16 units) and the context length, the diff
    /// text is [`Self::last_diff_text`]
    fn take_key<const UTF16: bool>(&mut self, ch: char) -> (usize, usize) {
        #[cfg(feature = "std")]
        let now = Instant::now();
        #[cfg(feature = "std")]
        if let Some(last) = self.last_time
            // whole milliseconds, like JS `Date.now()`, so that `0` behaves the same
            && now.duration_since(last).as_millis() > u128::from(self.auto_context_clear_time_ms)
        {
            self.clear_context();
        }

        if self.curr_input.len() > MAX_TYPED_LEN {
            self.clear_context();
        }

        match typing_alias(ch, self.config.to) {
            Some(alias) => self.curr_input.push_str(alias),
            None => self.curr_input.push(ch),
        }
        self.curr_input_length += 1;

        let out = core::mem::take(&mut self.last_output).into_bytes();
        let checkpoints = &mut self.checkpoints;
        let (settled, output, context_length) = Run::type_text(
            &self.config,
            &self.curr_input,
            self.starts_in_word,
            checkpoints,
            out,
        );
        let output = string_of(output);

        // the output before `settled` is the same, diff the rest (up to a char boundary, two
        // multi-byte chars can share leading bytes)
        let prev_output = &self.curr_output[settled..];
        let mut common = common_prefix_len(prev_output.as_bytes(), output.as_bytes());
        while !prev_output.is_char_boundary(common) {
            common -= 1;
        }
        let deleted = prev_output[common..].chars();
        let deleted = if UTF16 {
            deleted.map(char::len_utf16).sum()
        } else {
            deleted.count()
        };

        if context_length > 0 {
            self.curr_output.truncate(settled + common);
            self.curr_output.push_str(&output[common..]);
            self.curr_context_length = context_length;
            if self.curr_input_length >= self.next_trim_length {
                self.commit_context_start();
            }
        } else {
            let starts_in_word = self.ends_in_word(&self.curr_input);
            self.clear_context();
            self.starts_in_word = starts_in_word;
        }
        (self.last_output, self.diff_start) = (output, common);

        #[cfg(feature = "std")]
        {
            self.last_time = Some(now);
        }
        (deleted, context_length)
    }

    /// Whether what is typed after `input` goes on in a word (`false` if ॐ is read anywhere)
    fn ends_in_word(&self, input: &str) -> bool {
        is_om_only_at_word_start(self.config.from, self.config.to)
            && input.chars().next_back().is_some_and(is_in_word)
    }

    /// Updates whether native numerals should be used for subsequent typing.
    pub fn update_use_native_numerals(&mut self, use_native_numerals: bool) {
        if self.config.use_native_numerals != use_native_numerals {
            self.config.use_native_numerals = use_native_numerals;
            // the settled output was for the other option
            self.checkpoints = Checkpoints::default();
        }
    }

    /// Updates whether inherent vowels should be included for subsequent typing.
    pub fn update_include_inherent_vowel(&mut self, include_inherent_vowel: bool) {
        if self.config.include_inherent_vowel != include_inherent_vowel {
            self.config.include_inherent_vowel = include_inherent_vowel;
            self.checkpoints = Checkpoints::default();
        }
    }

    pub fn get_use_native_numerals(&self) -> bool {
        self.config.use_native_numerals
    }

    pub fn get_include_inherent_vowel(&self) -> bool {
        self.config.include_inherent_vowel
    }

    /// Returns the normalized script name for this typing context.
    pub fn get_normalized_script(&self) -> &str {
        self.config.to.script_name
    }
}

/// The output of the engine, which writes whole characters
fn string_of(output: Vec<u8>) -> String {
    // SAFETY: see above.
    unsafe { String::from_utf8_unchecked(output) }
}

/// Helper used in tests to emulate per-key typing and accumulate the final output.
///
pub fn emulate_typing(
    text: impl AsRef<str>,
    typing_lang: Script,
    options: Option<TypingContextOptions>,
) -> String {
    let mut ctx = TypingContext::new(typing_lang, options);
    let mut result = String::with_capacity(text.as_ref().len() * 3);
    for ch in text.as_ref().chars() {
        let (to_delete_chars_count, diff_add_text, _) = ctx.take_key_input_char_borrowed(ch);
        for _ in 0..to_delete_chars_count {
            result.pop();
        }
        result.push_str(diff_add_text);
    }
    result
}

/// Type of a character in a script's list.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ListType {
    Anya,
    Vyanjana,
    Matra,
    Svara,
}

impl ListType {
    /// The type of a list item kind (`None`, no list item: anya).
    fn from_kind(kind: ListKind) -> Self {
        match kind {
            ListKind::None | ListKind::Anya => ListType::Anya,
            ListKind::Vyanjana => ListType::Vyanjana,
            ListKind::Matra => ListType::Matra,
            ListKind::Svara => ListType::Svara,
        }
    }
}

/// An item in the typing data map containing the text, its type, and associated input mappings.
pub type TypingDataMapItem = (String, ListType, Vec<String>);

/// Result of [`get_script_typing_data_map`] containing typing data for a script.
#[derive(Debug)]
pub struct ScriptTypingDataMap {
    /// Mappings for common characters across scripts (from krama_text_arr).
    pub common_krama_map: Vec<TypingDataMapItem>,
    /// Mappings for script-specific characters (from custom_script_chars_arr).
    /// Duplicate key mappings are handled in the common_krama_map.
    pub script_specific_krama_map: Vec<TypingDataMapItem>,
}

/// Returns the typing data map for a script.
///
/// - `script` - The script/language name to get the typing data map for.
///
/// Returns the typing data map for the script, containing mappings for
/// both common characters and script-specific characters.
///
/// Returns an error if the script name is invalid or is 'Normal' (English).
pub fn get_script_typing_data_map(typing_script: Script) -> ScriptTypingDataMap {
    let script_data = get_script_data(typing_script.into());
    let typing_map = get_typing_map(script_data);
    let item = |(text, list_type)| (text, list_type, Vec::new());
    let mut common: Vec<TypingDataMapItem> = get_script_krama_data(typing_script)
        .into_iter()
        .map(item)
        .collect();
    let customs = typing_map.customs.iter();
    let mut script_specific: Vec<TypingDataMapItem> = customs
        .map(|custom| item((custom.text.to_string(), ListType::from_kind(custom.kind))))
        .collect();
    let mut multi_krama_keys: Vec<TypingDataMapItem> = Vec::new();

    for entry in &typing_map.map.entries {
        let key = entry.text.to_string();
        match (entry.custom, entry.krama) {
            _ if key.is_empty() => {}
            (Some(custom), _) => script_specific[usize::from(custom)].2.push(key),
            // (one without a krama of its own is a prefix of longer keys which is a character too:
            // `sh` -> श, the start of `shh`)
            (None, &[krama]) => {
                if let Some(item) = common.get_mut(krama as usize) {
                    item.2.push(key);
                }
            }
            (None, krama) => {
                // A key of several krama (`x` -> क्ष). An intermediate typing state (`AU` of `AUM`)
                // is not a key of its own
                if let Some(&last) = krama.last()
                    && entry.next.is_empty()
                    && entry.is_fully_read()
                {
                    let text = krama.iter().map(|&k| script_data.krama_text(k)).collect();
                    let list_type = ListType::from_kind(script_data.krama_kind(last));
                    multi_krama_keys.push((text, list_type, [key].into()));
                }
            }
        }
    }
    // the keys which are not in the typing map at all (`m` -> म), read by their code point
    let normal = get_script_data(ScriptListEnum::Normal);
    for (i, &text) in normal.krama_texts.iter().enumerate() {
        let mut chars = text.chars();
        if let (Some(c), None) = (chars.next(), chars.next())
            && normal.krama_of_char(c) == i as i16
            && typing_map.map.index_of(text).is_none()
        {
            common[i].2.push(text.to_string());
        }
    }

    common.append(&mut multi_krama_keys);
    ScriptTypingDataMap {
        common_krama_map: merge_items(common),
        script_specific_krama_map: merge_items(script_specific),
    }
}

/// The items with the same text (and type) as one. A key whose character the script lacks falls back
/// to an empty text (`.a1` to the a1 mAtrA, which is the empty a mAtrA in Devanagari), nothing to
/// show for it. The context clearing `q` has no text either.
fn merge_items(items: Vec<TypingDataMapItem>) -> Vec<TypingDataMapItem> {
    let mut merged: Vec<TypingDataMapItem> = Vec::new();
    for (text, list_type, mappings) in items {
        if text.is_empty() || mappings.is_empty() {
            continue;
        }
        let is_same = |item: &&mut TypingDataMapItem| item.0 == text && item.1 == list_type;
        let Some((.., all)) = merged.iter_mut().find(is_same) else {
            merged.push((text, list_type, mappings));
            continue;
        };
        for mapping in mappings {
            if !all.contains(&mapping) {
                all.push(mapping);
            }
        }
    }
    merged
}

/// Type alias for krama data items used in script comparison.
/// Each item is (character_text, list_type).
pub type KramaDataItem = (String, ListType);

/// Returns the krama data for a script (character + type pairs).
///
/// Used for comparing character sets between scripts. Each script's krama array
/// has a 1:1 correspondence at the same indices, making it useful for side-by-side
/// comparison of characters across Brahmic scripts.
///
/// - `script` - The script/language name to get krama data for.
///
/// Returns an error if the script name is invalid or is 'Normal' (English).
pub fn get_script_krama_data(script: Script) -> Vec<KramaDataItem> {
    let script_data = get_script_data(script.into());
    let kramas = script_data.krama_texts.iter().zip(0..);
    kramas
        .map(|(text, i)| {
            (
                text.to_string(),
                ListType::from_kind(script_data.krama_kind(i)),
            )
        })
        .collect()
}

/// Returns every text a script reads when converting from it, in the order of its script data:
/// the main text of each character and its other spellings (`R^i` beside `RRi` in ITRANS,
/// `x` for क्ष). The texts which are only a step towards a longer one are included too (`O`
/// of ITRANS, on the way to `OM`), so to get the other spellings of a text keep the ones
/// which convert to the same text as it.
///
/// - `script` - The script/language name to get the texts for.
pub fn get_script_input_texts(script: Script) -> Vec<String> {
    let entries = get_script_data(script.into()).map.entries.iter();
    entries
        .filter(|entry| !entry.text.is_empty() && entry.is_fully_read())
        .map(|entry| entry.text.to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const VEDIC_SVARAS: [char; 4] = ['॒', '॑', '᳚', '᳛'];

    #[test]
    fn input_texts_include_the_other_spellings() {
        let itrans = get_script_input_texts(Script::Itrans);
        for text in ["RRi", "R^i", "Ch", "chh", "x", "GY"] {
            assert!(
                itrans.iter().any(|t| t == text),
                "ITRANS should read {text}"
            );
        }
        assert!(!itrans.iter().any(|t| t.is_empty()));
        let normal = get_script_input_texts(Script::Normal);
        assert!(normal.iter().any(|t| t == "chh"));
    }

    use crate::scripts::Script;
    use alloc::{format, vec};
    use hashbrown::HashMap;
    use serde::Deserialize;
    use std::fs;
    use std::fs::OpenOptions;
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::println;
    use std::str::FromStr;

    fn assert_send_sync<T: Send + Sync>() {}

    #[test]
    fn public_typing_types_are_send_sync() {
        assert_send_sync::<TypingContext>();
        assert_send_sync::<TypingContextOptions>();
        assert_send_sync::<TypingDiff>();
        assert_send_sync::<ScriptTypingDataMap>();
    }

    /// For transliteration auto tests, `index` can be string or number in YAML.
    fn de_index<'de, D>(deserializer: D) -> Result<String, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct IndexVisitor;

        impl serde::de::Visitor<'_> for IndexVisitor {
            type Value = String;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a yaml index (number or string)")
            }

            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                Ok(v.to_string())
            }

            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                Ok(v.to_string())
            }

            fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                Ok(v.to_string())
            }

            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                Ok(v.to_string())
            }

            fn visit_string<E>(self, v: String) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                Ok(v)
            }
        }

        deserializer.deserialize_any(IndexVisitor)
    }

    /// Schema matching transliteration YAML test data used in emulate-typing tests.
    #[derive(Debug, Deserialize)]
    struct TransliterationTestCase {
        #[serde(deserialize_with = "de_index")]
        #[allow(dead_code)]
        index: String,
        from: String,
        to: String,
        input: String,
        output: String,
        #[serde(default)]
        #[allow(dead_code)]
        options: Option<HashMap<String, bool>>,
        #[serde(default)]
        #[allow(dead_code)]
        reversible: Option<bool>,
        #[serde(default)]
        todo: Option<bool>,
    }

    fn transliteration_test_data_root() -> PathBuf {
        // `packages/rust` -> `../../test_data/transliteration`
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        manifest_dir
            .join("..")
            .join("..")
            .join("test_data")
            .join("transliteration")
    }

    #[test]
    fn emulate_typing_auto_transliteration_yaml() {
        use serde_yaml_ng as yaml;

        let root = transliteration_test_data_root();
        let input_dirs = [root.join("auto-nor-brahmic"), root.join("auto-nor-other")];

        // Basic reporting counters
        let mut total_emulations: usize = 0;
        let mut auto_vedic_skipped: usize = 0;

        for folder in &input_dirs {
            let entries = fs::read_dir(folder).unwrap_or_else(|e| {
                panic!("Failed listing YAML files in `{}`: {e}", folder.display())
            });

            for entry in entries {
                let entry = entry.expect("Failed to read directory entry");
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("yaml") {
                    continue;
                }

                let yaml_text = fs::read_to_string(&path).unwrap_or_else(|e| {
                    panic!("Failed reading YAML file `{}`: {e}", path.display())
                });
                let cases: Vec<TransliterationTestCase> = yaml::from_str(&yaml_text)
                    .unwrap_or_else(|e| {
                        panic!("Failed parsing YAML file `{}`: {e}", path.display())
                    });

                let file_name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("<unknown>")
                    .to_string();

                for case in cases {
                    if case.todo.unwrap_or(false) {
                        continue;
                    }
                    if case.from != "Normal" || case.to == "Normal" {
                        continue;
                    }

                    let input = &case.input;
                    total_emulations += 1;
                    let to_script = Script::from_str(case.to.as_str()).unwrap_or_else(|e| {
                        panic!("invalid script {:?} in {}: {e}", case.to, path.display())
                    });
                    let result = emulate_typing(input, to_script, None);

                    let error_message = format!(
                        "Emulate Typing failed:\n  From: {}\n  To: {}\n  Input: \"{}\"\n  Expected: \"{}\"\n  Actual: \"{}\"",
                        case.from, case.to, case.input, case.output, result
                    );

                    if file_name.starts_with("auto")
                        && case.to == "Tamil-Extended"
                        && VEDIC_SVARAS.iter().any(|sv| result.contains(*sv))
                    {
                        auto_vedic_skipped += 1;
                        continue;
                    }

                    assert_eq!(result, case.output, "{}", error_message);
                }
            }
        }

        let passed = total_emulations.saturating_sub(auto_vedic_skipped);
        let summary = format!(
            "Emulate Typing (auto transliteration): total_emulations={}, auto_vedic_skipped={}, passed={}",
            total_emulations, auto_vedic_skipped, passed
        );
        println!("{}", summary);

        // Also write summary to a log file so it's visible even when tests succeed.
        let _ = std::fs::create_dir_all("test_log");
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open("test_log/typing_auto_emulate_log.txt")
        {
            let _ = writeln!(file, "{}", summary);
        }
    }

    /// Typed view of typing options from YAML.
    #[derive(Debug, Deserialize, Default)]
    struct TypingOptionsYaml {
        #[serde(rename = "useNativeNumerals")]
        #[serde(default)]
        use_native_numerals: Option<bool>,

        #[serde(rename = "includeInherentVowel")]
        #[serde(default)]
        include_inherent_vowel: Option<bool>,

        #[serde(rename = "autoContextTClearTimeMs")]
        #[serde(default)]
        auto_context_clear_time_ms: Option<u64>,
    }

    /// Schema for typing-mode YAML tests (`test_data/typing`).
    #[derive(Debug, Deserialize)]
    struct TypingTestCase {
        index: i64,
        text: String,
        output: String,
        script: String,
        #[serde(default)]
        preserve_check: bool,
        #[serde(default)]
        todo: bool,
        #[serde(default)]
        options: Option<TypingOptionsYaml>,
    }

    fn typing_test_data_root() -> PathBuf {
        // `packages/rust` -> `../../test_data/typing`
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        manifest_dir
            .join("..")
            .join("..")
            .join("test_data")
            .join("typing")
    }

    fn list_yaml_files_typing(dir: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.is_dir() {
                if path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n == "context")
                {
                    continue;
                }
                list_yaml_files_typing(&path, out)?;
            } else if path.extension().and_then(|e| e.to_str()) == Some("yaml") {
                out.push(path);
            }
        }
        Ok(())
    }

    fn build_typing_options(opts: &Option<TypingOptionsYaml>) -> Option<TypingContextOptions> {
        let some_opts = opts.as_ref()?;

        let mut rust_opts = TypingContextOptions::default();
        if let Some(v) = some_opts.use_native_numerals {
            rust_opts.use_native_numerals = v;
        }
        if let Some(v) = some_opts.include_inherent_vowel {
            rust_opts.include_inherent_vowel = v;
        }
        if let Some(v) = some_opts.auto_context_clear_time_ms {
            rust_opts.auto_context_clear_time_ms = v;
        }

        Some(rust_opts)
    }

    #[test]
    fn typing_mode_yaml_tests() {
        use serde_yaml_ng as yaml;

        let root = typing_test_data_root();
        let mut files: Vec<PathBuf> = Vec::new();
        list_yaml_files_typing(&root, &mut files)
            .unwrap_or_else(|e| panic!("Failed listing YAML files in `{}`: {e}", root.display()));
        files.sort();

        assert!(
            !files.is_empty(),
            "No YAML typing test files found in `{}`",
            root.display()
        );

        // Basic reporting counters
        let mut total_emulations: usize = 0;
        let mut preserve_checks: usize = 0;

        for file in files {
            let yaml_text = fs::read_to_string(&file)
                .unwrap_or_else(|e| panic!("Failed reading YAML file `{}`: {e}", file.display()));
            let cases: Vec<TypingTestCase> = yaml::from_str(&yaml_text)
                .unwrap_or_else(|e| panic!("Failed parsing YAML file `{}`: {e}", file.display()));

            for case in cases {
                if case.todo {
                    continue;
                }

                let opts = build_typing_options(&case.options);
                let script = Script::from_str(case.script.as_str()).unwrap_or_else(|e| {
                    panic!(
                        "invalid script {:?} in `{}` index {}: {e}",
                        case.script,
                        file.display(),
                        case.index
                    )
                });
                total_emulations += 1;
                let result = emulate_typing(&case.text, script, opts.clone());

                assert_eq!(
                    result,
                    case.output,
                    "Typing Mode failed in `{}` index {} (script {}): input {:?}",
                    file.display(),
                    case.index,
                    case.script,
                    case.text
                );

                if case.preserve_check {
                    preserve_checks += 1;
                    // Transliterate back to Normal with `all_to_normal:preserve_specific_chars`
                    let mut trans_options = crate::CustomOptions::default();
                    trans_options
                        .try_set("all_to_normal:preserve_specific_chars", true)
                        .unwrap();

                    let preserved =
                        crate::transliterate(&result, script, Script::Normal, Some(&trans_options));

                    assert_eq!(
                        preserved,
                        case.text,
                        "Preserve check failed in `{}` index {} (script {}): input {:?}",
                        file.display(),
                        case.index,
                        case.script,
                        case.text
                    );
                }
            }
        }

        let summary = format!(
            "Typing Mode: total_emulations={}, preserve_checks={}, passed={}",
            total_emulations, preserve_checks, total_emulations
        );
        println!("{}", summary);

        // Also write summary to a log file so it's visible even when tests succeed.
        let _ = std::fs::create_dir_all("test_log");
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open("test_log/typing_mode_log.txt")
        {
            let _ = writeln!(file, "{}", summary);
        }
    }

    #[test]
    fn empty_key_does_not_change_the_context() {
        let mut ctx = TypingContext::new(Script::Devanagari, None);
        assert_eq!(ctx.take_key_input("k").context_length, 1);
        ctx.update_include_inherent_vowel(true);
        // the option change applies to the next key, the empty key does not re-render
        assert_eq!(
            ctx.take_key_input(""),
            TypingDiff {
                to_delete_chars_count: 0,
                diff_add_text: String::new(),
                context_length: 1,
            }
        );
        let diff = ctx.take_key_input("a");
        assert_eq!(
            (diff.to_delete_chars_count, diff.diff_add_text.as_str()),
            (1, "")
        );
    }

    #[cfg(feature = "std")]
    #[test]
    fn auto_context_clear_time_zero_clears_after_any_pause() {
        let mut ctx = TypingContext::new(
            Script::Devanagari,
            Some(TypingContextOptions {
                auto_context_clear_time_ms: 0,
                ..Default::default()
            }),
        );
        ctx.take_key_input("k");
        std::thread::sleep(core::time::Duration::from_millis(2));
        let diff = ctx.take_key_input("a");
        assert_eq!(
            (diff.to_delete_chars_count, diff.diff_add_text.as_str()),
            (0, "अ")
        );
    }

    /// Typing a long text without a space keeps it all as context, the result has to be the
    /// same as typing it in shorter words
    #[test]
    fn long_text_without_context_break() {
        let mut ctx = TypingContext::new(Script::Devanagari, None);
        let mut result = String::new();
        let start = std::time::Instant::now();
        for ch in "ka".repeat(10_000).chars() {
            let diff = ctx.take_key_input_char(ch);
            for _ in 0..diff.to_delete_chars_count {
                result.pop();
            }
            result.push_str(&diff.diff_add_text);
        }
        assert_eq!(result, "क".repeat(10_000));
        // took ~4 s (release) when each key re-transliterated the whole run, now ~0.05 s
        let elapsed = start.elapsed();
        assert!(
            elapsed.as_secs_f64() < 2.0,
            "typing 20000 keys took {elapsed:?}"
        );
    }

    /// Words of consonants and vowels, in the keys of Normal. (Without two vowels in a row: `aa` is a
    /// key for आ when typing.)
    fn random_word(random: &mut impl FnMut(usize) -> usize, consonants: &[&str]) -> String {
        const VOWELS: [&str; 20] = [
            "", "", "a", "A", "i", "I", "u", "U", "R", "RR", "LR", "E", "ai", "O", "au", "aM",
            "aH", "AU", "AUM", "AUMM",
        ];
        let mut word = String::from(["", "a", "AUM", "E"][random(4)]);
        for _ in 0..1 + random(4) {
            word += consonants[random(consonants.len())];
            word += VOWELS[random(VOWELS.len())];
        }
        word
    }

    /// Typing a text gives what transliterating it gives. (Into the romanization schemes `lAUM` was
    /// typed as l + ॐ: the context is cleared after `l`, as no longer key starts with it (#267).)
    #[test]
    fn typed_words_match_their_transliteration() {
        let normal = get_script_data(ScriptListEnum::Normal);
        let consonants = &normal.krama_texts[52..=100];
        let mut random = crate::transliterate::transliterate::tests::random_numbers();
        for script in all_scripts() {
            let check = |text: &str| {
                let expected = crate::transliterate(text, Script::Normal, script, None);
                assert_eq!(
                    emulate_typing(text, script, None),
                    expected,
                    "{script} {text}"
                );
            };
            for consonant in consonants {
                for vowel in ["AUM", "AUMM", "AU", "aM"] {
                    check(&format!("{consonant}{vowel}"));
                }
            }
            for _ in 0..500 {
                let words = [(); 2].map(|_| random_word(&mut random, consonants));
                check(&words.join(" "));
            }
        }
    }

    /// A cleared context is not inside a word: the caret may be somewhere else
    #[test]
    fn om_is_read_after_the_context_is_cleared() {
        let mut ctx = TypingContext::new(Script::HarvardKyoto, None);
        let mut type_om = |clears: bool| -> String {
            ctx.clear_context();
            ctx.take_key_input_char('l');
            if clears {
                ctx.clear_context();
            }
            ctx.take_key_input_char('A');
            ctx.take_key_input_char('U');
            ctx.take_key_input_char('M').diff_add_text
        };
        assert_eq!(
            (type_om(false).as_str(), type_om(true).as_str()),
            ("M", "OM")
        );
    }

    /// With the inherent vowel, the start of a run of consonants (क्क्क) on its own lost its
    /// last halant (क्क), so the context was never committed and each key took longer
    #[test]
    fn long_consonant_run_with_inherent_vowel() {
        let mut ctx = TypingContext::new(
            Script::Devanagari,
            Some(TypingContextOptions {
                include_inherent_vowel: true,
                ..Default::default()
            }),
        );
        let mut result = String::new();
        let start = std::time::Instant::now();
        for _ in 0..20_000 {
            let diff = ctx.take_key_input_char('k');
            for _ in 0..diff.to_delete_chars_count {
                result.pop();
            }
            result.push_str(&diff.diff_add_text);
        }
        assert_eq!(result, "क्".repeat(19_999) + "क");
        // took ~6 s (release) when the context was never committed
        let elapsed = start.elapsed();
        assert!(
            elapsed.as_secs_f64() < 2.0,
            "typing 20000 keys took {elapsed:?}"
        );
    }

    #[test]
    fn test_get_script_typing_data_map_valid_script() {
        let data = get_script_typing_data_map(Script::Devanagari);

        assert!(!data.common_krama_map.is_empty());

        for (text, _list_type, _mappings) in &data.common_krama_map {
            assert!(!text.is_empty());
        }
    }

    #[test]
    fn typing_data_map_shows_keys_read_from_the_normal_krama() {
        let data = get_script_typing_data_map(Script::Devanagari);
        let keys_of = |text: &str| -> Vec<String> {
            data.common_krama_map
                .iter()
                .filter(|item| item.0 == text)
                .flat_map(|item| item.2.clone())
                .collect()
        };
        assert_eq!(keys_of("म"), ["m"]);
        assert_eq!(keys_of("ङ"), ["G"]);
        assert_eq!(keys_of("ः"), ["H"]);
        assert!(keys_of("श").contains(&"sh".to_string()));
        let v = keys_of("व");
        assert!(
            v.contains(&"v".to_string()) && v.contains(&"w".to_string()),
            "{v:?}"
        );
        let zero = keys_of("०");
        assert!(
            zero.contains(&"0".to_string()) && zero.contains(&".0".to_string()),
            "{zero:?}"
        );
        assert_eq!(keys_of("य़"), ["yz"]);
        assert_eq!(keys_of("ऍ"), ["aiI"]);
        assert_eq!(keys_of("ै"), [".ai"]);
    }

    /// `x` types क्ष (k, halant, Sh), it was not listed as only the keys of a single krama were (#186)
    #[test]
    fn typing_data_map_lists_the_x_conjunct() {
        // (all the letters of Romanized are `anya`)
        for (script, text, list_type) in [
            (Script::Devanagari, "क्ष", ListType::Vyanjana),
            (Script::Telugu, "క్ష", ListType::Vyanjana),
            (Script::Brahmi, "𑀓𑁆𑀱", ListType::Vyanjana),
            (Script::Romanized, "kṣ", ListType::Anya),
        ] {
            let data = get_script_typing_data_map(script);
            let item = data
                .common_krama_map
                .iter()
                .find(|item| item.2.iter().any(|key| key == "x"));
            assert_eq!(
                item,
                Some(&(text.to_string(), list_type, vec!["x".to_string()])),
                "{script:?}"
            );
        }
    }

    #[test]
    fn typing_data_map_has_no_item_without_text() {
        for script in [Script::Devanagari, Script::Tamil, Script::Romanized] {
            let data = get_script_typing_data_map(script);
            for item in data
                .common_krama_map
                .iter()
                .chain(&data.script_specific_krama_map)
            {
                assert!(!item.0.is_empty(), "{item:?}");
            }
        }
    }

    #[test]
    fn test_get_script_typing_data_map_normalized_names() {
        let _ = get_script_typing_data_map(Script::from_str("dev").unwrap());
    }

    #[test]
    fn test_get_script_typing_data_map_mappings_populated() {
        let data = get_script_typing_data_map(Script::Telugu);

        let has_mappings = data.common_krama_map.iter().any(|item| !item.2.is_empty());

        assert!(
            has_mappings,
            "Expected at least some characters to have typing mappings"
        );
    }

    /// Types `text` key by key into a context, and into one that transliterates all of its input on
    /// every key (its checkpoints are reset before each key), and checks that every key gives the
    /// same diff. With `toggle_options` the options are changed (in both) in the middle of words.
    fn check_typing_parity(
        script: Script,
        text: &str,
        opts: &TypingContextOptions,
        toggle_options: bool,
    ) {
        check_typing_parity_with(script, text, opts, |i| {
            (toggle_options && i % 7 == 3, toggle_options && i % 5 == 2)
        });
    }

    /// `toggles(i)`: whether to toggle (`use_native_numerals`, `include_inherent_vowel`) before
    /// key `i`
    fn check_typing_parity_with(
        script: Script,
        text: &str,
        opts: &TypingContextOptions,
        toggles: impl Fn(usize) -> (bool, bool),
    ) {
        let mut cp = TypingContext::new(script, Some(opts.clone()));
        let mut full = TypingContext::new(script, Some(opts.clone()));
        for (i, ch) in text.chars().enumerate() {
            let (toggle_numerals, toggle_inherent_vowel) = toggles(i);
            if toggle_numerals {
                let v = !cp.get_use_native_numerals();
                for ctx in [&mut cp, &mut full] {
                    ctx.update_use_native_numerals(v);
                }
            }
            if toggle_inherent_vowel {
                let v = !cp.get_include_inherent_vowel();
                for ctx in [&mut cp, &mut full] {
                    ctx.update_include_inherent_vowel(v);
                }
            }
            full.checkpoints = Checkpoints::default();
            let d_cp = cp.take_key_input_char(ch);
            let d_full = full.take_key_input_char(ch);
            let msg = || format!("{script:?} {opts:?} key {i} ({ch:?}) of {text:?}");
            assert_eq!(d_cp, d_full, "checkpointed vs full: {}", msg());
            assert_eq!(cp.curr_output, full.curr_output, "output: {}", msg());
            assert_eq!(cp.curr_input, full.curr_input, "input: {}", msg());
        }
    }

    fn all_scripts() -> Vec<Script> {
        (1..=u8::MAX).filter_map(Script::from_id).collect()
    }

    fn option_combos() -> Vec<TypingContextOptions> {
        let mut out = Vec::new();
        for use_native_numerals in [true, false] {
            for include_inherent_vowel in [false, true] {
                out.push(TypingContextOptions {
                    use_native_numerals,
                    include_inherent_vowel,
                    ..Default::default()
                });
            }
        }
        out
    }

    const PARITY_TEXTS: &[&str] = &[
        "namaskAraH kAUM k.h kqq kc k0 x #x ka\u{0069}\u{0304} k\u{0068}\u{0323} shhaShTha",
        "kakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakaka",
        "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk",
        "namaskAraM shrIkRShNa 12345 rAmaH sItA rRRi rR lRi",
        "namaskAraH shaGkhaH k.A1 123 AUM jAUM logoM",
        "namaskAraH AUM logoM kRShNa shh chh aiI .L 123 sh^ ~N ~a",
        "saMskRRitamsaMskRRitamsaMskRRitamsaMskRRitamsaMskRRitamsaMskRRitamsaMskRRitam",
        "kSh ksh kS ks k s h kaa kAA ka.a k.a a.a .. ... aa ii uu RR LL",
        "ab abc kAUMx AUMa AU AUM kau kai k_ k' k'' k_' gu~ chchh chhh",
        "jJN GY dny j~n ~n ~N Ng nG .n .m .h .N M H 0123456789",
    ];

    #[test]
    fn checkpointed_typing_matches_full_retransliteration_on_every_key() {
        for script in all_scripts() {
            for opts in option_combos() {
                for text in PARITY_TEXTS {
                    check_typing_parity(script, text, &opts, false);
                }
            }
            for text in PARITY_TEXTS {
                check_typing_parity(script, text, &TypingContextOptions::default(), true);
            }
        }
    }

    /// Random keys of the typing map of each script, and marks which change the letter before them
    #[test]
    fn checkpointed_typing_matches_full_retransliteration_on_random_keys() {
        let mut random = crate::transliterate::transliterate::tests::random_numbers();
        for script in all_scripts() {
            let map = &get_typing_map(get_script_data(script.into())).map;
            let mut keys: Vec<&str> = map.entries.iter().map(|entry| entry.text).collect();
            let others = [
                " ", "a", "k", "x", "1", "~", ".", "_", "'", "\u{0304}", "\u{0323}", "\u{0951}",
                "AUM", "é", "字",
            ];
            keys.extend(others.repeat(4));
            for opts in option_combos() {
                for i in 0..200 {
                    let len = 1 + random(12);
                    let text: String = (0..len).map(|_| keys[random(keys.len())]).collect();
                    check_typing_parity(script, &text, &opts, i % 4 == 0);
                }
            }
        }
    }

    /// The typing test data and the `Normal` transliteration test data, in its own script and
    /// in every script
    #[test]
    fn checkpointed_typing_matches_full_retransliteration_on_test_data() {
        use serde_yaml_ng as yaml;
        let scripts = all_scripts();
        let combos = option_combos();

        let mut typing_files = Vec::new();
        list_yaml_files_typing(&typing_test_data_root(), &mut typing_files).unwrap();
        let mut typing_texts = Vec::new();
        for file in typing_files {
            let cases: Vec<TypingTestCase> =
                yaml::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
            for case in cases {
                let script = Script::from_str(&case.script).unwrap();
                let opts = build_typing_options(&case.options).unwrap_or_default();
                check_typing_parity(script, &case.text, &opts, false);
                typing_texts.push(case.text);
            }
        }
        for text in &typing_texts {
            for &script in &scripts {
                for opts in &combos {
                    check_typing_parity(script, text, opts, false);
                }
            }
        }

        let root = transliteration_test_data_root();
        let mut count = 0usize;
        for folder in [
            root.join("auto-nor-brahmic"),
            root.join("auto-nor-other"),
            root.clone(),
        ] {
            for entry in fs::read_dir(&folder).unwrap() {
                let path = entry.unwrap().path();
                if path.extension().and_then(|e| e.to_str()) != Some("yaml") {
                    continue;
                }
                let cases: Vec<TransliterationTestCase> =
                    yaml::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
                for case in cases {
                    if case.from != "Normal" {
                        continue;
                    }
                    let to = Script::from_str(&case.to).unwrap();
                    for opts in &combos {
                        check_typing_parity(to, &case.input, opts, false);
                    }
                    check_typing_parity(to, &case.input, &TypingContextOptions::default(), true);
                    count += 1;
                }
            }
        }
        assert!(count > 1000, "only {count} cases");
    }

    /// An option changed before any one key of a word (the settled output was for the other
    /// option: `kca` + `k` is क्cअक without the inherent vowel, कcअक with it)
    #[test]
    fn checkpointed_typing_matches_after_an_option_change_at_any_key() {
        const TEXTS: &[&str] = &[
            "kcakcak kca1k",
            "k.k.ak.N k1k2 kkk",
            "namaskAraH kAUM k.h kqq",
            "rAmaHsItA12kRShNa",
            "shh sh^ chh aiI .L 123",
        ];
        for script in all_scripts() {
            for opts in option_combos() {
                for text in TEXTS {
                    for at in 0..text.chars().count() {
                        check_typing_parity_with(script, text, &opts, |i| (i == at, false));
                        check_typing_parity_with(script, text, &opts, |i| (false, i == at));
                    }
                }
            }
        }
    }
}
