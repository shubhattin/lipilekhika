//! The transliteration engine. The input is read once, from the start to the end, by two
//! functions:
//!
//! - [`Run::step`] reads the text at a position, whatever it is:
//!   1. A character that is copied as it is (space, punctuation, an ASCII digit when native
//!      numerals are off) or a preserved custom character.
//!   2. Step 1 (`matcher.rs`): the longest text of the text to krama map at this position.
//!   3. Step 2: a character without a match (or a match without a krama of its own) is the krama
//!      with the same text. An unknown character is copied.
//!
//!   Before an item is written [`Run::join`] looks at the last ones: between a brahmic and an
//!   `other` script the inherent vowel, the halant and the mAtrA form of a vowel depend on what
//!   came before. After it the custom rules of the enabled options are applied (`custom_rules.rs`).
//! - [`Run::read_usual`] is a loop for the usual characters, the ones that are read on their own (or
//!   as a text of them) and written as one krama. What to do with one is a number of the action
//!   table of the script (`usual_chars.rs`), and one check tells if the next character could make a
//!   longer text with it. Everything else is left to `step`: the loop only makes the usual case
//!   fast.
//!
//! Tamil-Extended has its own handling in Step 1 (`tamil_ext.rs`) and when writing.

use super::encoding::{Encoding, cold};
use super::helpers::{
    PrevItems, ZWJ, ZWNJ, is_latin_combining_mark, is_superscript, is_vedic_svara,
};
use crate::ScriptListEnum;
use crate::script_data::usual_chars as usual;
use crate::script_data::{
    CustomChar, DIRECT_KRAMA_FLAG, KRAMA_HALANT, KRAMA_SCHWA, Krama, ListKind, Map, NOT_USUAL,
    Rule, ScriptData, TEXT_UNITS, TypingMap, get_typing_map, one_krama,
};
use alloc::vec::Vec;

/// How the items read before are used, from the types of the two scripts
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    /// brahmic -> brahmic, or other -> other without typing: not at all
    None,
    /// the inherent vowel (schwa) is written after a vyanjana
    BrahmicToOther,
    /// a vowel after a vyanjana is its mAtrA, a vyanjana without a vowel takes the halant
    OtherToBrahmic,
    /// typing (`Normal`) into an `other` script: only the length of the context is used
    TypingToOther,
}

/// What a transliteration works with: the data of the two scripts, and the options resolved once.
///
/// `TYPING`: a text is typed (from `Normal`) key by key. It is known when compiling: typing has no
/// custom options and its source is not Tamil-Extended, so the code for these is not in it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Config<'a, E: Encoding, const TYPING: bool> {
    pub from: &'static ScriptData,
    pub to: &'static ScriptData,
    /// The brahmic script of the two (`to` if there is none), whose krama kinds are used
    pub(super) brahmic: &'static ScriptData,
    pub(super) mode: Mode,
    is_to_tamil_ext: bool,
    /// The map that is read: the keys of the target script (in typing mode, or with the
    /// `normal_to_all:use_typing_chars` option), else the one of the source script
    pub(super) map: &'static Map,
    /// The custom characters of the target script, if its keys are read
    pub(super) customs: Option<&'static [CustomChar]>,
    /// What joins the items: the halant (to a brahmic script), else the inherent vowel
    pub(super) joiner: Krama<E::Unit>,
    kramas: &'static [Krama<E::Unit>],
    pub use_native_numerals: bool,
    pub include_inherent_vowel: bool,
    /// The rules of the enabled custom options
    pub(super) custom_rules: &'a [Rule],
    /// the `all_to_normal:preserve_specific_chars` option: the typing map of the source script,
    /// whose keys are written for its custom characters
    pub(super) preserved_chars: Option<&'static TypingMap>,
}

impl<'a, E: Encoding, const TYPING: bool> Config<'a, E, TYPING> {
    /// Without custom options
    pub fn new(from: &'static ScriptData, to: &'static ScriptData) -> Self {
        let mode = match (from.is_brahmic, to.is_brahmic) {
            (true, false) => Mode::BrahmicToOther,
            (false, true) => Mode::OtherToBrahmic,
            _ if TYPING => Mode::TypingToOther,
            _ => Mode::None,
        };
        let kramas = E::kramas(to);
        let mut config = Config {
            from,
            to,
            brahmic: if mode == Mode::BrahmicToOther {
                from
            } else {
                to
            },
            mode,
            is_to_tamil_ext: to.script == ScriptListEnum::TamilExtended,
            map: &from.map,
            customs: None,
            joiner: kramas[if to.is_brahmic {
                KRAMA_HALANT
            } else {
                KRAMA_SCHWA
            } as usize],
            kramas,
            use_native_numerals: true,
            include_inherent_vowel: false,
            custom_rules: &[],
            preserved_chars: None,
        };
        config.check_joiner();
        if TYPING {
            config.read_typing_chars();
        }
        config
    }

    /// The joiner is written like a krama of at most `TEXT_UNITS`, without a check for it
    fn check_joiner(&self) {
        let len = usize::from(self.joiner.len);
        assert!(len <= TEXT_UNITS, "the joiner has {len} units");
    }

    /// The keys of the target script are read
    pub fn read_typing_chars(&mut self) {
        let typing_map = get_typing_map(self.to);
        self.map = &typing_map.map;
        self.customs = Some(&typing_map.customs);
    }

    /// The `all_to_sinhala:use_conjunct_enabling_halant` option
    pub fn join_with_zwj(&mut self) {
        self.joiner = E::krama_of(self.to.halant, "\u{200D}");
        self.check_joiner();
    }

    #[inline(always)]
    fn has_rules(&self) -> bool {
        !TYPING && !self.custom_rules.is_empty()
    }

    #[inline(always)]
    pub(super) fn is_from_tamil_ext(&self) -> bool {
        !TYPING && self.from.script == ScriptListEnum::TamilExtended
    }

    /// Whether [`Run::read_usual`] can read the text
    fn has_usual_loop(&self) -> bool {
        self.custom_rules.is_empty()
            && self.preserved_chars.is_none()
            && self.customs.is_none()
            && !self.is_from_tamil_ext()
            && !(self.mode == Mode::OtherToBrahmic && self.include_inherent_vowel)
    }
}

/// What is read at a position: a krama, or a text that is copied
#[derive(Debug, Clone, Copy, Default)]
struct Item<'a> {
    /// The text read
    text: &'a str,
    /// Its kind in the brahmic script of the pair
    kind: ListKind,
    is_halant: bool,
    /// Typing: longer keys start with this one, the context is kept while they can follow
    has_next: bool,
    /// Nothing before it matters for what comes after it
    ends_context: bool,
    /// What is written for it: the text, if it has no kramas
    output: &'a str,
    kramas: &'a [i16],
}

/// Where typing can resume: a place between two tokens of the input.
///
/// In one integer, as the next key reads what this one wrote: the CPU has to wait when it reads at
/// once what was written in parts.
///
///   bits 40..64: position in the input
///   bits 16..40: length of the output for the input before it, which is settled
///   bits  0..16: the context there (`PrevItems`)
#[derive(Debug, Clone, Copy, Default)]
struct Checkpoint(u64);

/// The input of a typing context can not be longer, so that a [`Checkpoint`] has room for it. (Its
/// start is committed long before.)
pub(crate) const MAX_TYPED_LEN: usize = 1 << 20;

impl Checkpoint {
    fn new(in_pos: usize, out_len: usize, prev: PrevItems) -> Self {
        debug_assert!(in_pos < 1 << 24 && out_len < 1 << 24);
        Checkpoint((in_pos as u64) << 40 | (out_len as u64) << 16 | u64::from(prev.to_bits()))
    }

    fn in_pos(self) -> usize {
        (self.0 >> 40) as usize
    }

    fn out_len(self) -> usize {
        (self.0 >> 16 & 0xff_ffff) as usize
    }

    fn prev(self) -> PrevItems {
        PrevItems::from_bits(self.0 as u16)
    }
}

/// The two places where the next key can resume in O(1) per keystroke.
///
/// Example (typing into Devanagari):
/// - After `k` -> `क्`: `before_last` is at `0` (before `k`), `end` is at `1` (after `k`),
///   `last_entry = entry("k")`.
/// - Next key `h`: `entry("k").next('h')` exists (`kh`), so we resume at `before_last` (`0`) and
///   re-read `kh` as a single token (`ख्`).
/// - Next key `a`: `entry("k").next('a')` does NOT exist, so we resume at `end` (`1`), keeping
///   `k` settled and only reading `a` with `prev = Vyanjana` (turning `क्` into `क`).
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Checkpoints {
    /// before the last token
    before_last: Checkpoint,
    /// after it, or the same as `before_last` if every key can change it
    end: Checkpoint,
    /// The entry of the map of the last token
    last_entry: Option<usize>,
}

impl Checkpoints {
    /// The one for `text`, which goes on after `end`. The last token is only read again if the
    /// next character continues it, or is a combining mark (which can split it, see
    /// `split_before_mark`).
    fn resume<E: Encoding>(&self, config: &Config<E, true>, text: &E::Text) -> Checkpoint {
        let entry = self.last_entry.map(|index| &config.map.entries[index]);
        let is_changed_by = |key: char| {
            is_latin_combining_mark(key) || entry.is_some_and(|entry| entry.next(key).is_some())
        };
        match E::char_at(text, self.end.in_pos()) {
            Some(key) if !is_changed_by(key) => self.end,
            _ => self.before_last,
        }
    }
}

/// A pass over an input
pub(crate) struct Run<'a, E: Encoding, const TYPING: bool> {
    pub(super) config: &'a Config<'a, E, TYPING>,
    pub(super) text: &'a E::Text,
    /// The unit of `text` that is read next
    pub(super) pos: usize,
    pub(super) out: Vec<E::Unit>,
    /// Where each text written starts, only kept when there are custom rules (which replace the
    /// last ones)
    pub(super) pieces: Vec<usize>,
    /// The last items read. The kinds are the ones of the brahmic script of the pair (in both
    /// directions), the texts were the ones of the input.
    pub(super) prev: PrevItems,
    /// The entry of the map that was read last, `None` for a character without one
    last_entry: Option<usize>,
    /// Typing: the text starts inside a word, whose start is not in the context any more
    pub(super) starts_in_word: bool,
    /// Typing: ॐ at the end of the text was split (`split_om`)
    pub(super) is_om_split_at_end: bool,
    /// From Tamil-Extended: the superscript that was read with the match before it (the halant,
    /// mAtrA or Vedic svaras in between are read next), it is skipped
    pub(super) skipped_superscript: Option<usize>,
}

impl<'a, E: Encoding> Run<'a, E, false> {
    pub fn transliterate(config: &'a Config<'a, E, false>, text: &'a E::Text) -> Vec<E::Unit> {
        let len = E::units(text).len();
        let out = Vec::with_capacity(E::capacity_for(len, config.from, config.to) + ROOM);
        let mut run = Run::new(config, text, out);
        let has_usual_loop = config.has_usual_loop();
        while run.pos < len {
            if has_usual_loop && !run.is_after_superscript() {
                run.read_usual();
            }
            run.step();
        }
        run.finish();
        run.out
    }
}

impl<'a, E: Encoding> Run<'a, E, true> {
    /// Typing (`Normal`) into a script: all of `text`, which goes on after the text of
    /// `checkpoints`. They are set to where the next key can resume. Only what is new is written (in
    /// the allocation of `out`).
    ///
    /// `starts_in_word`: the character typed before `text` belongs to the same word.
    ///
    /// Gives the length of the output before that, which did not change, the new output, and the
    /// length of the context (`0` if it can be cleared).
    pub fn type_text(
        config: &'a Config<'a, E, true>,
        text: &'a E::Text,
        starts_in_word: bool,
        checkpoints: &mut Checkpoints,
        mut out: Vec<E::Unit>,
    ) -> (usize, Vec<E::Unit>, usize) {
        let start = checkpoints.resume(config, text);
        out.clear();
        let mut run = Run::new(config, text, out);
        run.starts_in_word = starts_in_word;
        run.pos = start.in_pos();
        run.prev = start.prev();
        let settled = start.out_len();
        let mut before_last = start;
        while run.pos < E::units(text).len() {
            if let Some(checkpoint) = run.checkpoint(settled) {
                before_last = checkpoint;
            }
            run.step();
        }
        checkpoints.end = run.checkpoint(settled).unwrap_or(before_last);
        checkpoints.before_last = before_last;
        checkpoints.last_entry = run.last_entry;
        run.prev.clear_if_syllable();
        run.finish();
        (settled, run.out, run.prev.count())
    }
}

impl<'a, E: Encoding, const TYPING: bool> Run<'a, E, TYPING> {
    fn new(config: &'a Config<'a, E, TYPING>, text: &'a E::Text, out: Vec<E::Unit>) -> Self {
        Run {
            config,
            text,
            pos: 0,
            out,
            pieces: Vec::new(),
            prev: PrevItems::default(),
            last_entry: None,
            starts_in_word: false,
            is_om_split_at_end: false,
            skipped_superscript: None,
        }
    }

    /// The checkpoint at `pos`. A token is read only from the text from its start, so the next key
    /// changes only the last one. There is none where that is not so:
    /// - ॐ inside a word is split after the longest match, which can change when the next key
    ///   extends it: after one at the end of the text.
    /// - Tamil-Extended: a mAtrA goes before a superscript that is already written: after one.
    fn checkpoint(&self, settled_len: usize) -> Option<Checkpoint> {
        (!self.is_om_split_at_end && !self.is_after_superscript())
            .then(|| Checkpoint::new(self.pos, settled_len + self.out.len(), self.prev))
    }

    fn start_piece(&mut self) {
        if self.config.has_rules() {
            self.pieces.push(self.out.len());
        }
    }

    pub(super) fn put_text(&mut self, text: &str) {
        if !text.is_empty() {
            self.start_piece();
            self.out.extend(E::encode(text));
        }
    }

    #[inline(always)]
    fn put(&mut self, krama: &Krama<E::Unit>) {
        debug_assert!(usize::from(krama.len) <= TEXT_UNITS);
        if krama.len > 0 {
            self.start_piece();
        }
        self.out.reserve(TEXT_UNITS);
        // SAFETY: there is room for `TEXT_UNITS` units, the first `len` of them are the text.
        unsafe {
            let len = self.out.len();
            put_units(self.out.as_mut_ptr().add(len), krama.units);
            self.out.set_len(len + usize::from(krama.len));
        }
    }

    /// The text of the krama `index` of the target script, nothing if there is none (`-1`)
    #[inline(always)]
    pub(super) fn put_krama(&mut self, index: i16) {
        match self.config.kramas.get(index as usize) {
            Some(krama) if usize::from(krama.len) <= TEXT_UNITS => self.put(krama),
            _ => self.put_text(self.config.to.krama_text(index)),
        }
    }

    /// The output ends with a Tamil-Extended superscript: a mAtrA, halant or Vedic svara written
    /// next goes before it
    #[inline(always)]
    fn is_after_superscript(&self) -> bool {
        self.config.is_to_tamil_ext && is_superscript(E::last_char(&self.out))
    }

    /// To Tamil-Extended, after an item was written from `start` on: if a superscript is before it,
    /// a mAtrA / halant or a Vedic svara goes before the superscript, and of a mAtrA which starts
    /// with the halant (்ரு²) only that.
    #[inline(never)]
    fn move_before_superscript(&mut self, start: usize, kind: ListKind) {
        let (before, item) = self.out.split_at(start);
        let superscript = E::last_char(before);
        if !is_superscript(superscript) {
            return;
        }
        let superscript_at = start - superscript.map_or(0, E::char_len);
        let halant = &self.config.joiner.units[..usize::from(self.config.joiner.len)];
        let is_matra = kind == ListKind::Matra;
        let moved = if item.starts_with(halant) && (is_matra || item.len() == halant.len()) {
            halant.len()
        } else if is_matra || is_vedic_svara(E::last_char(item)) {
            item.len()
        } else {
            0
        };
        self.out[superscript_at..start + moved].rotate_left(start - superscript_at);
    }

    /// Whether the last item is a vyanjana that still needs the inherent vowel or halant
    fn needs_joiner(&self) -> bool {
        match self.config.mode {
            Mode::BrahmicToOther => self.prev.ends_with_vyanjana(),
            Mode::OtherToBrahmic => self.prev.last_is_vyanjana(),
            Mode::TypingToOther | Mode::None => false,
        }
    }

    /// Called before an item is written: writes what the vyanjana before it still needs (the
    /// inherent vowel, the halant, or the item itself as its mAtrA), then adds the item to the
    /// context.
    ///
    /// Returns `true` when the item itself was already written here (in `Other -> Brahmic`, a
    /// vowel/mAtrA following a vyanjana is emitted as its mAtrA form here, so `write()` skips
    /// emitting the standalone vowel).
    #[inline(always)]
    fn join(&mut self, item: &Item) -> bool {
        let config = self.config;
        if config.mode == Mode::None {
            return false;
        }
        let kind = match config.mode {
            Mode::TypingToOther => ListKind::None,
            _ => item.kind,
        };
        // the syllable is complete, an `anya` after it starts with an empty context
        if kind == ListKind::Anya {
            self.prev.clear_if_syllable();
        }
        let is_nuqta = item.text == config.brahmic.nuqta;
        let mut is_written = false;
        if config.mode == Mode::BrahmicToOther {
            if kind != ListKind::Matra && !item.is_halant && !is_nuqta && self.needs_joiner() {
                self.put(&config.joiner);
            }
        } else if config.mode == Mode::OtherToBrahmic {
            let start = self.out.len();
            let after_vyanjana = self.prev.last_is_vyanjana();
            let owes_halant = if config.include_inherent_vowel {
                // the skipped halant is added when a vyanjana follows
                kind == ListKind::Vyanjana && self.prev.ends_with_vyanjana()
            } else {
                // default transliteration behavior (without schwa deletion)
                after_vyanjana && !item.is_halant
            };
            is_written = after_vyanjana && matches!(kind, ListKind::Svara | ListKind::Matra);
            if is_written && kind == ListKind::Svara {
                let svara = item.kramas.first().map_or(-1, |&krama| krama);
                if let Ok(svara) = usize::try_from(svara) {
                    let matra = config.kramas[usual::AFTER_VYANJANA + svara].written;
                    self.put_krama(matra.into());
                }
            } else if is_written {
                self.put_text(item.text);
            } else if owes_halant {
                self.put(&config.joiner);
            }
            if config.is_to_tamil_ext {
                self.move_before_superscript(start, ListKind::Matra);
            }
        }
        // Typing: the context is also kept after a superscript, so that a Vedic svara typed next
        // goes before it (eg `RR` -> `ரூ²`)
        let last = item
            .kramas
            .last()
            .and_then(|&krama| config.kramas.get(krama as usize));
        if TYPING
            && !item.has_next
            && kind != ListKind::Vyanjana
            && !last.is_some_and(|krama| krama.ends_with_superscript)
            && !self.is_after_superscript()
        {
            self.prev.clear();
        } else {
            self.prev.push(kind, is_nuqta);
        }
        is_written
    }

    /// Writes an item, which was read from `start` on
    fn write(&mut self, item: &Item, start: usize) {
        let has_rules = self.config.has_rules();
        if !self.join(item) {
            let item_start = self.out.len();
            self.put_text(item.output);
            for (i, &krama) in item.kramas.iter().enumerate() {
                self.put_krama(krama);
                // The rules see every piece of a match, not only the last: Romanized sh (स्ह) ->
                // ස්‍හ with the Sinhala conjunct ZWJ, Sinhala ඟ (ङ्ग) -> nga, or -> ंग with the
                // anusvAra option
                if has_rules && let Some(&next) = item.kramas.get(i + 1) {
                    self.apply_custom_rules(start, &item.kramas[..=i], Some(next));
                }
            }
            if self.config.is_to_tamil_ext
                && let Some(&last) = item.kramas.last()
            {
                self.move_before_superscript(item_start, self.config.to.krama_kind(last));
            }
        }
        if item.ends_context {
            self.prev.clear();
        }
        if has_rules && !item.kramas.is_empty() {
            self.apply_custom_rules(start, item.kramas, None);
        }
    }

    /// The key of `c`, if that is a custom character of the source script whose key is written
    /// (unless it starts a longer text, the Sinhala ZWJ + al-lakuna `‍්` is a halant)
    fn preserved_char(&self, c: char) -> Option<Item<'static>> {
        let TypingMap { map, customs } = self.config.preserved_chars?;
        let is_char = |custom: &&CustomChar| custom.text.chars().eq([c]);
        let custom = customs.iter().rfind(is_char)?;
        (!self.is_only_read_in_longer_text(c)).then(|| Item {
            text: custom.text,
            kind: custom.kind,
            output: custom.key.map_or("", |key| map.entries[key].text),
            ..Item::default()
        })
    }

    /// Reads the text at `pos`: one character or the longest text of the map there
    fn step(&mut self) {
        let start = self.pos;
        if let Some(item) = self.read(&mut [0; 4]) {
            self.write(&item, start);
        }
    }

    /// The item at `pos`, `None` if nothing is written for it. (`utf8` holds the text of an unknown
    /// character.)
    #[inline(always)]
    fn read<'t>(&mut self, utf8: &'t mut [u8; 4]) -> Option<Item<'t>> {
        let config = self.config;
        let (from, map) = (config.from, config.map);
        let start = self.pos;
        let c = E::char_at(self.text, start)?;
        self.pos += E::char_len(c);
        if config.is_from_tamil_ext()
            && let Some(skipped) = self.skipped_superscript.filter(|&skipped| start >= skipped)
        {
            // a Tamil-Extended superscript that was read with a match before it (and is not
            // inside another)
            self.skipped_superscript = None;
            if start == skipped {
                return None;
            }
        }
        if !TYPING && let Some(item) = self.preserved_char(c) {
            return Some(item);
        }

        // Step 1: Search for the character in the text to krama map
        let first_index = map.chars.get(c);
        let is_kept_digit = !config.use_native_numerals && c.is_ascii_digit();
        let index = match first_index {
            0..DIRECT_KRAMA_FLAG if !is_kept_digit => {
                self.match_text_to_krama(usize::from(first_index), start)
            }
            _ => None,
        };
        self.last_entry = index;
        let item = if let Some(index) = index {
            let entry = &map.entries[index];
            let has_next = !entry.next.is_empty();
            if let (Some(customs), Some(custom)) = (config.customs, entry.custom) {
                // A key that is a custom script character of the target script
                let custom = &customs[usize::from(custom)];
                return Some(Item {
                    text: entry.text,
                    kind: custom.kind,
                    has_next,
                    output: custom.text,
                    ..Item::default()
                });
            }
            Item {
                text: entry.text,
                kind: entry.kind,
                // (a Tamil-Extended mAtrA can start with the halant: ்ரு²)
                is_halant: matches!(entry.krama, [KRAMA_HALANT])
                    || (config.is_from_tamil_ext() && entry.text.starts_with(from.halant)),
                // (to a brahmic script only one with a krama of its own keeps the context)
                has_next: has_next && (entry.has_krama || config.mode != Mode::OtherToBrahmic),
                kramas: entry.krama,
                ..Item::default()
            }
        } else {
            // Step 2: Search for it in the krama texts
            let krama = match first_index {
                _ if is_kept_digit => -1,
                0..DIRECT_KRAMA_FLAG => from.krama_of_char(c),
                _ => (first_index & !DIRECT_KRAMA_FLAG) as i16,
            };
            Item {
                text: c.encode_utf8(utf8),
                kind: ListKind::of_krama(krama),
                is_halant: krama == KRAMA_HALANT,
                kramas: one_krama(krama),
                ..Item::default()
            }
        };
        if !matches!(item.kramas, [] | [-1]) {
            return Some(item);
        }

        // Not read as any krama: written as it is. A ZWJ / ZWNJ only changes how a Brahmic text is
        // shown (a conjunct, half form or the eyelash ra र‍्), it is not written in Normal /
        // Romanized and does not end the syllable: क्‍ष and क‍्ष are kSha (were k‍Sha and ka‍Sha)
        if config.mode == Mode::BrahmicToOther && (c == ZWJ || c == ZWNJ) {
            return None;
        }
        // (the start of longer keys keeps the context in typing, like `c` of `ch`)
        let is_prefix = !item.kramas.is_empty();
        Some(Item {
            text: item.text,
            is_halant: item.text == config.brahmic.halant,
            has_next: item.has_next && is_prefix,
            ends_context: !(is_kept_digit || (is_prefix && TYPING)),
            output: item.text,
            ..Item::default()
        })
    }

    /// The inherent vowel / halant that a last vyanjana still needs
    #[inline(always)]
    fn finish(&mut self) {
        let config = self.config;
        let is_kept = config.mode == Mode::OtherToBrahmic && config.include_inherent_vowel;
        if self.needs_joiner() && !is_kept {
            let start = self.out.len();
            self.put(&config.joiner);
            if config.is_to_tamil_ext {
                self.move_before_superscript(start, ListKind::Matra);
            }
        }
    }

    /// The text at `pos` starts with a usual character that the next one seems to continue: follows
    /// the map to the longest text.
    ///
    /// Returns its item and its end. `None` if it is left to [`Self::step`].
    fn follow_usual(
        table: &usual::UsualChars,
        units: &[E::Unit],
        pos: usize,
    ) -> Option<(usual::Item, usize)> {
        let first = E::usual_char(units, pos, table.block);
        // (the item of a character has also what it is as a next one, or that it is a digit)
        let mut item = table.items[first.index];
        let mut entry = &table.entry_items[usize::from(table.entries[first.index])];
        let mut end = pos + first.len;
        loop {
            let next = E::usual_char(units, end, table.block);
            let longer = match next.index {
                // (`0` is "no character" in `next`)
                0 => return None,
                // one without an index can continue it, or be a combining mark that splits it (see
                // `split_before_mark`)
                usual::NO_INDEX if end < units.len() => return None,
                index if index == usize::from(entry.next[0]) => entry.longer[0],
                index if index == usize::from(entry.next[1]) => entry.longer[1],
                _ => return Some((item, end)),
            };
            entry = &table.entry_items[usize::from(longer)];
            item = entry.item;
            end += next.len;
        }
    }

    /// Reads the usual characters from `pos` on, up to one that is left to [`Self::step`].
    ///
    /// Why this is fast:
    /// - `self.out` is temporarily moved into local raw pointers `(at, limit)` so the hot loop
    ///   keeps the write cursor in registers instead of spilling `&mut Vec` to memory.
    /// - Each step guarantees `ROOM` spare units ahead, so what is written for a character is one
    ///   fixed unaligned store (`put_units`) with no per-byte bounds checks.
    /// - Of the context only `state` is kept: whether a vyanjana needs its joiner. With it the krama
    ///   is read from the other half of the table, where the joiner is before it (see
    ///   `ScriptData::make_kramas`), without a branch. Every case needing deeper history (e.g.
    ///   `nuqta`, custom rules, typing context length) either disables this loop or has the `SLOW`
    ///   bit set in `UsualChars`.
    #[inline(never)]
    fn read_usual(&mut self) {
        let config = self.config;
        let kramas = config.kramas;
        assert!(kramas.len() == 2 * usual::AFTER_VYANJANA);
        let table = config.from.usual_chars();
        let block = table.block;
        let mut slow_bits = usual::SLOW;
        if !config.use_native_numerals {
            slow_bits |= usual::IS_ASCII_DIGIT;
        }
        let state_mask = if config.mode == Mode::None {
            0
        } else {
            usual::AFTER_VYANJANA
        };
        let state_after = |item: usual::Item| (item >> usual::KRAMA_SHIFT) as usize & state_mask;
        let mut state = if self.needs_joiner() {
            usual::AFTER_VYANJANA
        } else {
            0
        };
        let units = E::units(self.text);
        let mut buffer = core::mem::take(&mut self.out);
        let (mut at, mut limit) = make_room(&mut buffer);
        // the character or text that is read, from `pos` to `end`
        let mut pos = self.pos;
        let first = E::usual_char(units, pos, block);
        let mut end = pos + first.len;
        // SAFETY: at the start of a step `ROOM` units are free, it stores at most two texts of
        // `TEXT_UNITS`. A `UsualChar::index` is at most `NO_INDEX`, and the index of a krama is
        // below `2 * AFTER_VYANJANA` (8 bits and that of the state), which is their number.
        unsafe {
            let mut item = *table.items.get_unchecked(first.index);
            loop {
                let mut next = E::usual_char(units, end, block);
                let mut next_item = *table.items.get_unchecked(next.index);
                if item & (next_item >> usual::CLASS_SHIFT | slow_bits) != 0 {
                    cold();
                    // (only a character that the next one seems to continue is in the map, and a
                    // digit that is kept does not start a longer text)
                    let is_continued = item & (next_item >> usual::CLASS_SHIFT) != 0;
                    if !is_continued || item & slow_bits & usual::IS_ASCII_DIGIT != 0 {
                        break;
                    }
                    let Some(longest) = Self::follow_usual(table, units, pos) else {
                        break;
                    };
                    (item, end) = longest;
                    if item & slow_bits != 0 {
                        break;
                    }
                    next = E::usual_char(units, end, block);
                    next_item = *table.items.get_unchecked(next.index);
                }
                let index = (item >> usual::KRAMA_SHIFT) as usize & 0xff;
                let krama = kramas.get_unchecked(state | index);
                if at > limit {
                    cold();
                    buffer.set_len(at.offset_from(buffer.as_ptr()) as usize);
                    (at, limit) = make_room(&mut buffer);
                }
                if krama.usual_len == NOT_USUAL {
                    cold();
                    let after_vyanjana = state != 0;
                    let written = &kramas[if after_vyanjana {
                        krama.written.into()
                    } else {
                        index
                    }];
                    if usize::from(written.len) > TEXT_UNITS {
                        break;
                    }
                    if after_vyanjana && krama.has_joiner {
                        put_units(at, config.joiner.units);
                        at = at.add(config.joiner.len.into());
                    }
                    put_units(at, written.units);
                    at = at.add(written.len.into());
                    // A Tamil-Extended superscript was just written: the next char (if a
                    // halant/mAtrA/Vedic svara) goes through `step`, which rotates it before this
                    // superscript via `move_before_superscript`.
                    if written.ends_with_superscript {
                        state = state_after(item);
                        pos = end;
                        break;
                    }
                } else {
                    put_units(at, krama.units);
                    at = at.add(krama.usual_len.into());
                }
                state = state_after(item);
                pos = end;
                end += next.len;
                item = next_item;
            }
            buffer.set_len(at.offset_from(buffer.as_ptr()) as usize);
        }
        self.out = buffer;
        // Re-sync `self.prev` from `state` only if this loop actually consumed input (otherwise
        // preserve whatever richer state, such as `vyanjana + nuqta`, `step` left).
        if pos != self.pos {
            self.pos = pos;
            self.prev.clear();
            if state != 0 {
                self.prev.push(ListKind::Vyanjana, false);
            }
        }
    }
}

/// Units that are free in the output at the start of a step of [`Run::read_usual`]
const ROOM: usize = 32;

/// Where the next unit of `out` goes, and the last place that has `ROOM` free units
#[cold]
#[inline(never)]
fn make_room<U>(out: &mut Vec<U>) -> (*mut U, *mut U) {
    out.reserve(ROOM);
    let free = out.spare_capacity_mut();
    let at = free.as_mut_ptr().cast::<U>();
    // SAFETY: inside of the free units, there are at least `ROOM`.
    (at, unsafe { at.add(free.len() - ROOM) })
}

/// Stores all of the units of a text of at most [`TEXT_UNITS`] (which is faster than its length)
///
/// # Safety
/// `TEXT_UNITS` units are free at `at`.
#[inline(always)]
unsafe fn put_units<U: Copy>(at: *mut U, units: [U; TEXT_UNITS]) {
    // SAFETY: the caller's contract.
    unsafe { at.cast::<[U; TEXT_UNITS]>().write_unaligned(units) }
}
