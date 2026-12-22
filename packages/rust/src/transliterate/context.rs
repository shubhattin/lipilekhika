use super::helpers::{Pieces, PrevContextBuilder, ZWJ, is_om_only_at_word_start, is_superscript};
use super::transliterate::TransliterationFnOptions;
use crate::custom_options::CustomOptions;
use crate::script_data::{
    CharIndexTable, CheckInEnum, KramaMeta, ListKind, MapTable, Rule, ScriptData,
};
use crate::scripts::ScriptListEnum;

/// How the items read before (`prev`) are used, from the types of the two scripts.
/// They are in use in every mode but [`ContextMode::None`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ContextMode {
    /// brahmic -> brahmic, or other -> other without typing: no context
    None,
    /// the inherent vowel (schwa) is written after a vyanjana
    BrahmicToOther,
    /// a vowel after a vyanjana is its mAtrA, a vyanjana without a vowel takes the halant
    OtherToBrahmic,
    /// typing (`Normal`) into an `other` script: only the length of the context is used
    TypingToOther,
}

/// An item of the output (or a text that is copied), for the context
#[derive(Clone, Copy, Default)]
pub(super) struct Item<'a> {
    /// The text read
    pub(super) text: &'a str,
    /// Its kind in the brahmic script of the pair
    pub(super) kind: Option<ListKind>,
    /// For a svara: the krama of its mAtrA, `-1` if none
    pub(super) matra: i16,
    /// Typing: longer keys start with this one (the context is kept while more keys can follow)
    pub(super) has_next: bool,
    /// Typing: what is written for it ends with a Tamil-Extended superscript, eg `RR` -> `ரூ²`.
    /// Like when the superscript is already the last character, the context is kept so that a
    /// Vedic svara typed next goes before it.
    pub(super) ends_with_superscript: bool,
}

impl<'a> Item<'a> {
    /// A text without a krama of the brahmic script
    pub(super) fn of_text(text: &'a str) -> Self {
        Item {
            text,
            ..Item::default()
        }
    }

    pub(super) fn of_krama(text: &'a str, krama: KramaMeta) -> Self {
        Item {
            text,
            kind: krama.kind(),
            matra: i16::from(krama.matra_krama_idx()),
            ..Item::default()
        }
    }
}

/// Everything a transliteration call works with: the data, the options resolved once, and the
/// state of the pass over the input
pub(super) struct TransliterateCtx<'a> {
    pub(super) from: &'a ScriptData,
    pub(super) to: &'a ScriptData,
    /// the prepared input (typing aliases and the input replace rules applied)
    pub(super) text: &'a str,
    /// The byte in `text` of the next char to read
    pub(super) pos: usize,
    pub(super) result: Pieces,
    pub(super) custom_rules: &'a [Rule],
    pub(super) mode: ContextMode,
    /// The last items read
    pub(super) prev: PrevContextBuilder,
    /// halant of the brahmic script of the pair, empty if there is none
    pub(super) halant: &'a str,
    /// halant of the target script, `None` if it is not a brahmic one
    pub(super) to_halant: Option<&'a str>,
    /// nuqta of the brahmic script of the pair, `None` if it has none (or no brahmic side)
    pub(super) nuqta: Option<&'a str>,
    pub(super) typing_mode: bool,
    pub(super) include_inherent_vowel: bool,
    pub(super) use_native_numerals: bool,
    pub(super) is_from_tamil_ext: bool,
    pub(super) is_to_tamil_ext: bool,
    /// The keys of the target script are read: in typing mode, or with the
    /// `normal_to_all:use_typing_chars` option
    pub(super) reads_typing_map: bool,
    /// The map that is read, and its chars
    pub(super) map: &'a MapTable,
    pub(super) chars: &'a CharIndexTable,
    pub(super) om_only_at_word_start: bool,
    /// the `all_to_normal:preserve_specific_chars` option, to `Normal`
    pub(super) preserve_specific_chars: bool,
    /// `direct_replace` and input side `replace_prev_krama_keys` rules are applied after every
    /// piece of a match
    pub(super) has_in_match_rules: bool,
    /// the `all_to_sinhala:use_conjunct_enabling_halant` option, to `Sinhala`
    pub(super) sinhala_conjunct_halant: bool,
    /// The byte of a Tamil-Extended superscript that was read with the match before it (a halant,
    /// a mAtrA or Vedic svaras are written in between), to be skipped when the loop gets there.
    /// Used when converting from Tamil-Extended. Only the main loop writes it (from the result
    /// of Step 1), the matcher reads it.
    pub(super) skipped_superscript: Option<usize>,
}

impl<'a> TransliterateCtx<'a> {
    /// `opts` with the custom options that turn them on already applied
    pub(super) fn new(
        text: &'a str,
        from: &'a ScriptData,
        to: &'a ScriptData,
        trans_options: &CustomOptions,
        custom_rules: &'a [Rule],
        opts: TransliterationFnOptions,
    ) -> Self {
        let (mode, halant, nuqta) = match (from, to) {
            (ScriptData::Brahmic { halant, nuqta, .. }, ScriptData::Other { .. }) => {
                (ContextMode::BrahmicToOther, *halant, *nuqta)
            }
            (ScriptData::Other { .. }, ScriptData::Brahmic { halant, nuqta, .. }) => {
                (ContextMode::OtherToBrahmic, *halant, *nuqta)
            }
            (_, ScriptData::Other { .. }) if opts.typing_mode => {
                (ContextMode::TypingToOther, "", None)
            }
            _ => (ContextMode::None, "", None),
        };
        let reads_typing_map = opts.typing_mode || trans_options.normal_to_all_use_typing_chars;
        let (map, chars) = if reads_typing_map {
            (to.typing_map(), to.typing_chars())
        } else {
            (&from.text_to_krama_map, &from.combined_char_lookup)
        };
        let has_in_match_rules = custom_rules.iter().any(|rule| match rule {
            Rule::DirectReplace { use_replace, .. } => *use_replace != Some(true),
            Rule::ReplacePrevKramaKeys {
                use_replace,
                check_in,
                ..
            } => *use_replace != Some(true) && *check_in != Some(CheckInEnum::Output),
        });

        TransliterateCtx {
            from,
            to,
            text,
            pos: 0,
            result: Pieces::new(text.len()),
            custom_rules,
            mode,
            prev: PrevContextBuilder::new(),
            halant,
            to_halant: match to {
                ScriptData::Brahmic { halant, .. } => Some(*halant),
                ScriptData::Other { .. } => None,
            },
            nuqta,
            typing_mode: opts.typing_mode,
            include_inherent_vowel: opts.include_inherent_vowel,
            use_native_numerals: opts.use_native_numerals,
            is_from_tamil_ext: from.is(ScriptListEnum::TamilExtended),
            is_to_tamil_ext: to.is(ScriptListEnum::TamilExtended),
            reads_typing_map,
            map,
            chars,
            om_only_at_word_start: is_om_only_at_word_start(from, to),
            preserve_specific_chars: trans_options.all_to_normal_preserve_specific_chars
                && to.is(ScriptListEnum::Normal),
            has_in_match_rules,
            sinhala_conjunct_halant: trans_options.all_to_sinhala_use_conjunct_enabling_halant
                && to.is(ScriptListEnum::Sinhala),
            skipped_superscript: None,
        }
    }

    /// The result ends with a Tamil-Extended superscript (a mAtrA, halant or Vedic svara written
    /// next goes before it)
    pub(super) fn result_ends_with_superscript(&self) -> bool {
        self.is_to_tamil_ext && is_superscript(self.result.last_char())
    }

    /// Adds the pieces before the superscript that the result ends with. Of a mAtrA that starts
    /// with the halant (்ரு²) only the halant goes before it.
    pub(super) fn emit_before_superscript(&mut self, pieces: &[&str]) {
        let superscript = self.result.pop_char().unwrap_or_default();
        let mut is_after = false;
        for piece in pieces {
            let mut piece = *piece;
            if !is_after
                && let Some(halant) = self.to_halant
                && let Some(rest) = piece.strip_prefix(halant)
            {
                self.result.emit(halant);
                self.result.emit_char(superscript);
                is_after = true;
                piece = rest;
            }
            self.result.emit(piece);
        }
        if !is_after {
            self.result.emit_char(superscript);
        }
    }

    /// A halant or a mAtrA on its own
    fn emit_vowel_sign(&mut self, sign: &str) {
        if self.result_ends_with_superscript() {
            self.emit_before_superscript(&[sign]);
        } else {
            self.result.emit(sign);
        }
    }

    /// brahmic -> other: the inherent vowel of the vyanjana before the item, when the item is
    /// not its mAtrA or halant
    fn emit_pending_schwa(&mut self, item: Item<'a>) {
        if let ScriptData::Other {
            schwa_character, ..
        } = self.to
            && item.kind != Some(ListKind::Matra)
            // vyanjana or vyanjana + nuqta
            && self.prev.ends_with_vyanjana()
            && item.text != self.halant
            && Some(item.text) != self.nuqta
            && !(self.is_from_tamil_ext && item.text.starts_with(self.halant))
        {
            self.result.emit(schwa_character);
        }
    }

    /// other -> brahmic: a vowel after a vyanjana is written as its mAtrA, else the vyanjana
    /// takes the halant.
    ///
    /// Returns `true` when the item (the mAtrA) was written to the result here
    fn join_to_prev_vyanjana(&mut self, item: Item<'a>) -> bool {
        let after_vyanjana = self.prev.last_is_vyanjana();
        match item.kind {
            Some(ListKind::Svara) if after_vyanjana => {
                self.emit_vowel_sign(self.to.krama_text_or_empty(item.matra));
                return true;
            }
            Some(ListKind::Matra) if after_vyanjana => {
                self.emit_vowel_sign(item.text);
                return true;
            }
            _ => {}
        }
        let owes_halant = if self.include_inherent_vowel {
            // the skipped halant is added when a vyanjana follows
            item.kind == Some(ListKind::Vyanjana) && self.prev.ends_with_vyanjana()
        } else {
            // default transliteration behavior (without schwa deletion)
            after_vyanjana && item.text != self.halant
        };
        if owes_halant {
            self.emit_vowel_sign(self.halant);
            if self.sinhala_conjunct_halant {
                self.result.append(ZWJ);
            }
        }
        false
    }

    /// Called before an item is written: writes what the context still owes (the inherent vowel,
    /// the halant, or the item itself as a mAtrA), then adds the item to the context.
    ///
    /// Returns `true` when the item was written here
    pub(super) fn prev_context_cleanup(&mut self, item: Item<'a>) -> bool {
        // the syllable is complete, an `anya` after it starts with an empty context
        if item.kind == Some(ListKind::Anya) {
            self.prev.clear_if_vyanjana_matra();
        }
        let mut is_written = false;
        match self.mode {
            ContextMode::BrahmicToOther => self.emit_pending_schwa(item),
            ContextMode::OtherToBrahmic => is_written = self.join_to_prev_vyanjana(item),
            ContextMode::TypingToOther | ContextMode::None => {}
        }
        if
        // custom typing mode context clear logic
        self.typing_mode
            // only clear context if there are no next characters
            && !item.has_next
            // the case below is to enable typing of _, ' (Vedic svara chihnas too)
            && !(self.is_to_tamil_ext
                && (item.ends_with_superscript || self.result_ends_with_superscript()))
            // do not clear the context only if case where the current added element is a vyanjana
            && item.kind != Some(ListKind::Vyanjana)
        {
            self.prev.clear();
        } else if !item.text.is_empty() {
            self.prev
                .push_item(item.kind, Some(item.text) == self.nuqta);
        }
        is_written
    }

    /// Before a text that is copied: what the context still owes, then it is empty (`kca` ->
    /// क्cअ)
    pub(super) fn end_context(&mut self, text: &'a str) {
        if self.mode != ContextMode::None {
            self.prev_context_cleanup(Item::of_text(text));
            self.prev.clear();
        }
    }

    /// After the last character: the inherent vowel / halant still owed to a trailing vyanjana.
    /// Nothing is added to the context.
    pub(super) fn flush_prev_context(&mut self) {
        // (the JS version does not clear the context here)
        self.prev.clear_if_vyanjana_matra();
        match self.mode {
            ContextMode::BrahmicToOther => self.emit_pending_schwa(Item::default()),
            ContextMode::OtherToBrahmic => {
                self.join_to_prev_vyanjana(Item::default());
            }
            ContextMode::TypingToOther | ContextMode::None => {}
        }
    }
}
