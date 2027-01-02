use crate::ScriptListEnum;
use crate::script_data::{ListKind, ScriptData};

/// Length of the common byte prefix of `a` and `b`, compared 8 bytes at a time.
pub(crate) fn common_prefix_len(a: &[u8], b: &[u8]) -> usize {
    let (a_words, b_words) = (a.as_chunks::<8>().0, b.as_chunks::<8>().0);
    let words = a_words
        .iter()
        .zip(b_words)
        .take_while(|(a, b)| a == b)
        .count()
        * 8;
    let rest = a[words..].iter().zip(&b[words..]);
    words + rest.take_while(|(a, b)| a == b).count()
}

const KIND_MASK: u16 = 0x7;
const VYANJANA: u16 = ListKind::Vyanjana as u16;
const NUQTA_BIT: u16 = 0x8;
const ITEM_BITS: u32 = 4;
const COUNT_SHIFT: u32 = 12;

/// Packed 16-bit history of the last (at most 3) items read, in one integer so that a `Checkpoint`
/// has room for it in its 8 bytes:
///
///   bits 12..14: count (0..=3) — typing clears external context when this is 0
///   bits  8..12: 3rd-most-recent item
///   bits  4.. 8: 2nd-most-recent item
///   bits  0.. 4: most-recent item
///
/// Each item encodes: `ListKind` in bits 0..=2 (`KIND_MASK`), and `NUQTA_BIT` in bit 3.
#[derive(Debug, Clone, Copy, Default)]
pub struct PrevItems(u16);

impl PrevItems {
    /// The number they are in, and back
    pub fn to_bits(self) -> u16 {
        self.0
    }

    pub fn from_bits(bits: u16) -> Self {
        PrevItems(bits)
    }

    /// How many there are. Typing: if this is 0, the external context can be cleared
    pub fn count(self) -> usize {
        usize::from(self.0 >> COUNT_SHIFT)
    }

    pub fn clear(&mut self) {
        self.0 = 0;
    }

    pub fn push(&mut self, kind: ListKind, is_nuqta: bool) {
        let item = kind as u16 | if is_nuqta { NUQTA_BIT } else { 0 };
        let count = (self.count() as u16 + 1).min(3);
        self.0 = count << COUNT_SHIFT | (self.0 << ITEM_BITS) & 0x0FFF | item;
    }

    pub fn last_is_vyanjana(self) -> bool {
        self.0 & KIND_MASK == VYANJANA
    }

    /// The last item is a vyanjana, or a vyanjana followed by a nuqta (e.g. क़ = क + ़).
    ///
    /// Contrast with `last_is_vyanjana`: a mAtrA attaches immediately after a bare vyanjana, while
    /// an inherent vowel (`Brahmic -> Other`) or delayed halant (`include_inherent_vowel`) still
    /// applies after `vyanjana + nuqta`.
    pub fn ends_with_vyanjana(self) -> bool {
        self.last_is_vyanjana()
            || self.0 & (KIND_MASK << ITEM_BITS | NUQTA_BIT) == VYANJANA << ITEM_BITS | NUQTA_BIT
    }

    /// Clears them if they are a vyanjana (+ nuqta) + mAtrA: the syllable is complete
    pub fn clear_if_syllable(&mut self) {
        let is_matra = self.0 & KIND_MASK == ListKind::Matra as u16;
        if is_matra && PrevItems(self.0 >> ITEM_BITS).ends_with_vyanjana() {
            self.clear();
        }
    }
}

/// A Tamil-Extended superscript number: ² ³ ⁴
pub fn is_superscript(c: Option<char>) -> bool {
    matches!(c, Some('²' | '³' | '⁴'))
}

/// ॒ ॑ ᳚ ᳛
pub fn is_vedic_svara(c: Option<char>) -> bool {
    matches!(c, Some('\u{0952}' | '\u{0951}' | '\u{1CDA}' | '\u{1CDB}'))
}

/// What a key is typed as: the keys of the Vedic svaras in Tamil-Extended.
///
/// `x` -> `kSh` (क्ष) is a key in the typing data of each script, so that its `k` does not join
/// the key before it. Normal has no typing data.
pub fn typing_alias(key: char, to: &ScriptData) -> Option<&'static str> {
    match (key, to.script) {
        ('x', ScriptListEnum::Normal) => Some("kSh"),
        ('_', ScriptListEnum::TamilExtended) => Some("↓"),
        ('\'', ScriptListEnum::TamilExtended) => Some("↑"),
        _ => None,
    }
}

/// ZERO WIDTH JOINER: asks for a conjunct / half form, eg. क्‍ष (shown as the half क्)
pub const ZWJ: char = '\u{200D}';
/// ZERO WIDTH NON-JOINER: asks for no conjunct, eg. क्‌ष (shown with the visible halant)
pub const ZWNJ: char = '\u{200C}';

/// A Combining Diacritical Mark (U+0300 - U+036F), the marks of decomposed Latin letters
/// (ā as a + U+0304, ḥ as h + U+0323)
pub fn is_latin_combining_mark(c: char) -> bool {
    ('\u{0300}'..='\u{036F}').contains(&c)
}

/// A character of a word: a letter (Unicode `Alphabetic`) or a Latin combining mark
pub fn is_in_word(c: char) -> bool {
    c.is_alphabetic() || is_latin_combining_mark(c)
}

/// The krama index of ॐ (`AUM`, the first krama key)
pub const OM_KRAMA_INDEX: i16 = 0;

/// Between two romanizations, one of them a standard scheme, ॐ is read only at the start of a
/// word (there is no vyanjana context to tell `logoṃ` लोगों from ॐ). Normal and Romanized are kept
/// as they were.
pub fn is_om_only_at_word_start(from: &ScriptData, to: &ScriptData) -> bool {
    use ScriptListEnum::{HarvardKyoto, Iast, Itrans, Slp1};
    let is_standard_scheme = |script_data: &ScriptData| {
        matches!(script_data.script, Slp1 | HarvardKyoto | Itrans | Iast)
    };
    !from.is_brahmic && !to.is_brahmic && (is_standard_scheme(from) || is_standard_scheme(to))
}
