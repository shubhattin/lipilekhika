use crate::ScriptListEnum;
use crate::script_data::{KramaMeta, ListKind, ScriptData};
use alloc::borrow::Cow;
use alloc::string::String;
use alloc::vec::Vec;

impl ScriptData {
    /// Whether this is the data of `script`
    pub fn is(&self, script: ScriptListEnum) -> bool {
        ScriptListEnum::from_id(self.script_id) == Some(script)
    }

    /// The text of a krama, empty if there is none (`-1`)
    #[inline(always)]
    pub fn krama_text_or_empty(&self, idx: i16) -> &'static str {
        let Some(meta) = self.krama_meta.get(idx as usize) else {
            return "";
        };
        let start = meta.text_offset();
        let blob: &'static str = self.krama_text_blob;
        // SAFETY: `krama_meta` and `krama_text_blob` come from one `lipi_data.bin`, whose load
        // checked every krama text to be in bounds and on char boundaries.
        unsafe { blob.get_unchecked(start..start + meta.text_len()) }
    }

    /// The metadata of a krama, of an empty text if there is none (`-1`)
    #[inline(always)]
    pub fn krama_meta_of(&self, idx: i16) -> KramaMeta {
        self.krama_meta
            .get(idx as usize)
            .copied()
            .unwrap_or_default()
    }

    #[inline(always)]
    pub fn krama_kind(&self, idx: i16) -> Option<ListKind> {
        self.krama_meta_of(idx).kind()
    }

    /// Whether the character is a mAtrA (vowel sign) of the script
    pub fn is_matra_char(&self, c: char) -> bool {
        self.krama_index_of_char(c)
            .is_some_and(|i| self.krama_kind(i as i16) == Some(ListKind::Matra))
    }
}

/// Fast unchecked UTF-8 single-character decoder returning `(ch, byte_len)`.
///
/// # Safety
/// `pos < bytes.len()` and `bytes[pos..]` must start at a valid UTF-8 character boundary
/// within a valid UTF-8 `&str`.
#[inline(always)]
pub(crate) unsafe fn decode_utf8_unchecked(bytes: &[u8], pos: usize) -> (char, usize) {
    let b0 = unsafe { *bytes.get_unchecked(pos) };
    if b0 < 0x80 {
        (b0 as char, 1)
    } else if b0 < 0xE0 {
        let b1 = unsafe { *bytes.get_unchecked(pos + 1) };
        let cp = (((b0 & 0x1F) as u32) << 6) | ((b1 & 0x3F) as u32);
        (unsafe { char::from_u32_unchecked(cp) }, 2)
    } else if b0 < 0xF0 {
        let b1 = unsafe { *bytes.get_unchecked(pos + 1) };
        let b2 = unsafe { *bytes.get_unchecked(pos + 2) };
        let cp = (((b0 & 0x0F) as u32) << 12) | (((b1 & 0x3F) as u32) << 6) | ((b2 & 0x3F) as u32);
        (unsafe { char::from_u32_unchecked(cp) }, 3)
    } else {
        let b1 = unsafe { *bytes.get_unchecked(pos + 1) };
        let b2 = unsafe { *bytes.get_unchecked(pos + 2) };
        let b3 = unsafe { *bytes.get_unchecked(pos + 3) };
        let cp = (((b0 & 0x07) as u32) << 18)
            | (((b1 & 0x3F) as u32) << 12)
            | (((b2 & 0x3F) as u32) << 6)
            | ((b3 & 0x3F) as u32);
        (unsafe { char::from_u32_unchecked(cp) }, 4)
    }
}

/// [`decode_utf8_unchecked`] for Brahmic input: the 3-byte `0xE0` lead (U+0800..=U+0FFF, the
/// blocks of Devanagari, Bengali, Gurmukhi, Gujarati, Odia, Tamil, Telugu, Kannada, Malayalam
/// and Sinhala) is checked first.
///
/// # Safety
/// Same contract as [`decode_utf8_unchecked`].
#[inline(always)]
pub(crate) unsafe fn decode_utf8_brahmic_unchecked(bytes: &[u8], pos: usize) -> (char, usize) {
    let b0 = unsafe { *bytes.get_unchecked(pos) };
    if b0 == 0xE0 {
        // valid UTF-8: `0xE0` starts a 3-byte sequence of U+0800..=U+0FFF
        let b1 = unsafe { *bytes.get_unchecked(pos + 1) };
        let b2 = unsafe { *bytes.get_unchecked(pos + 2) };
        let cp = (((b1 & 0x3F) as u32) << 6) | ((b2 & 0x3F) as u32);
        return (unsafe { char::from_u32_unchecked(cp) }, 3);
    }
    unsafe { decode_utf8_unchecked(bytes, pos) }
}

/// Length of the common byte prefix of `a` and `b`, compared 8 bytes at a time.
#[inline]
pub(crate) fn common_prefix_len(a: &[u8], b: &[u8]) -> usize {
    let n = a.len().min(b.len());
    let mut i = 0;
    while i + 8 <= n {
        // (little-endian load: the lowest differing byte is the first one in memory)
        let x = u64::from_le_bytes(a[i..i + 8].try_into().unwrap());
        let y = u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
        let diff = x ^ y;
        if diff != 0 {
            return i + (diff.trailing_zeros() >> 3) as usize;
        }
        i += 8;
    }
    while i < n && a[i] == b[i] {
        i += 1;
    }
    i
}

/// The output of the generic path, in the pieces it was written in: the custom rules look at the
/// last ones and replace them.
pub struct Pieces {
    text: String,
    /// where each piece starts in `text`
    starts: Vec<usize>,
}

impl Pieces {
    /// For an input of `input_len` bytes
    pub fn new(input_len: usize) -> Pieces {
        Pieces {
            text: String::with_capacity(input_len * 2),
            starts: Vec::with_capacity(input_len / 2 + 4),
        }
    }

    pub fn into_string(self) -> String {
        self.text
    }

    /// Adds a piece, if it is not empty
    pub fn emit(&mut self, piece: &str) {
        if !piece.is_empty() {
            self.starts.push(self.text.len());
            self.text.push_str(piece);
        }
    }

    pub fn emit_char(&mut self, c: char) {
        self.emit(c.encode_utf8(&mut [0; 4]));
    }

    pub fn last_char(&self) -> Option<char> {
        self.text.chars().next_back()
    }

    pub fn pop_char(&mut self) -> Option<char> {
        let c = self.text.pop();
        if self.starts.last() == Some(&self.text.len()) {
            self.starts.pop();
        }
        c
    }

    /// Makes the last piece longer
    pub fn append(&mut self, c: char) {
        self.text.push(c);
    }

    /// The piece `index` from the end (`0`: the last one)
    pub fn nth_last(&self, index: usize) -> Option<&str> {
        let i = self.starts.len().checked_sub(index + 1)?;
        let end = self.starts.get(i + 1).copied().unwrap_or(self.text.len());
        self.text.get(self.starts[i]..end)
    }

    /// Removes the last `count` pieces (which are there)
    pub fn remove_last(&mut self, count: usize) {
        let kept = self.starts.len().saturating_sub(count);
        if let Some(&start) = self.starts.get(kept) {
            self.text.truncate(start);
            self.starts.truncate(kept);
        }
    }
}

pub const PREV_CONTEXT_MAX_LEN: usize = 3;

const KIND_MASK: u32 = 0x0F;
const VYANJANA_TAG: u32 = ListKind::Vyanjana as u32;
const MATRA_TAG: u32 = ListKind::Matra as u32;
const NUQTA_BIT: u32 = 0x10;

/// Fixed-size sliding window over the last `PREV_CONTEXT_MAX_LEN` context items,
/// packed into a 3-byte shift register (`state`: lowest byte = -1, byte 1 = -2, byte 2 = -3).
///
/// Each byte holds:
/// - bits 0..3: `ListKind` tag (0 = None, 1 = Anya, 2 = Vyanjana, 3 = Matra, 4 = Svara)
/// - bit 4 (`NUQTA_BIT`): whether the item's text equaled `brahmic_nuqta`
#[derive(Debug, Clone, Copy, Default)]
pub struct PrevContextBuilder {
    state: u32,
    len: u8,
}

impl PrevContextBuilder {
    #[inline(always)]
    pub fn new() -> PrevContextBuilder {
        PrevContextBuilder { state: 0, len: 0 }
    }

    #[inline(always)]
    pub fn clear(&mut self) {
        self.state = 0;
        self.len = 0;
    }

    #[inline(always)]
    pub fn length(&self) -> usize {
        self.len as usize
    }

    /// The kinds of the last items (one byte each, the last one in the lowest)
    #[inline(always)]
    pub fn kinds(&self) -> u32 {
        self.state
    }

    /// The context after items of these [`Self::kinds`]. It has no length, which is only for typing.
    #[inline(always)]
    pub fn of_kinds(kinds: u32) -> PrevContextBuilder {
        PrevContextBuilder {
            state: kinds & 0x00FF_FFFF,
            len: 0,
        }
    }

    /// True if `-1` is `Vyanjana`.
    #[inline(always)]
    pub fn last_is_vyanjana(&self) -> bool {
        (self.state & KIND_MASK) == VYANJANA_TAG
    }

    /// True if `-1` is `Vyanjana`, OR (`-2` is `Vyanjana` and `-1` is `nuqta`).
    #[inline(always)]
    pub fn ends_with_vyanjana(&self) -> bool {
        let s = self.state;
        (s & KIND_MASK) == VYANJANA_TAG
            || (s & ((KIND_MASK << 8) | NUQTA_BIT)) == ((VYANJANA_TAG << 8) | NUQTA_BIT)
    }

    /// Clears the context if it ends with `Vyanjana + Matra` or `Vyanjana + Nuqta + Matra`.
    #[inline(always)]
    pub fn clear_if_vyanjana_matra(&mut self) {
        let s = self.state;
        if (s & ((KIND_MASK << 8) | KIND_MASK)) == ((VYANJANA_TAG << 8) | MATRA_TAG)
            || (s & ((KIND_MASK << 16) | (NUQTA_BIT << 8) | KIND_MASK))
                == ((VYANJANA_TAG << 16) | (NUQTA_BIT << 8) | MATRA_TAG)
        {
            self.clear();
        }
    }

    /// Adds an item, of the ones before it the last two are kept
    #[inline(always)]
    pub fn push_item(&mut self, kind: Option<ListKind>, is_nuqta: bool) {
        self.push_tag(kind.map_or(0u32, |k| k as u32), is_nuqta);
    }

    /// [`Self::push_item`] with the kind as its number (`KramaMeta::kind_tag`)
    #[inline(always)]
    pub fn push_tag(&mut self, kind: u32, is_nuqta: bool) {
        let tag = kind | ((is_nuqta as u32) << 4);
        self.state = ((self.state << 8) & 0x00FF_FFFF) | tag;
        if (self.len as usize) < PREV_CONTEXT_MAX_LEN {
            self.len += 1;
        }
    }
}

/// A Tamil-Extended superscript number: ² ³ ⁴
#[inline]
pub fn is_superscript(c: Option<char>) -> bool {
    matches!(c, Some('²' | '³' | '⁴'))
}

/// ॒ ॑ ᳚ ᳛
#[inline]
pub fn is_vedic_svara(c: Option<char>) -> bool {
    matches!(c, Some('\u{0952}' | '\u{0951}' | '\u{1CDA}' | '\u{1CDB}'))
}

/// Typing alias rules: what a key is typed as. Vedic svara input in Tamil-Extended.
///
/// `x` -> `kSh` (क्ष) is a key in the typing data of each script, so that its `k` does not join
/// the key before it. Normal has no typing data, there it is replaced in the input.
pub fn typing_alias(key: char, to: &ScriptData) -> Option<&'static str> {
    match key {
        'x' if to.is(ScriptListEnum::Normal) => Some("kSh"),
        '_' if to.is(ScriptListEnum::TamilExtended) => Some("↓"),
        '\'' if to.is(ScriptListEnum::TamilExtended) => Some("↑"),
        _ => None,
    }
}

/// `text` with the [`typing_alias`]es
pub fn apply_typing_input_aliases<'a>(text: &'a str, to: &ScriptData) -> Cow<'a, str> {
    if !text.chars().any(|c| typing_alias(c, to).is_some()) {
        return Cow::Borrowed(text);
    }
    let mut typed = String::with_capacity(text.len() + 8);
    for c in text.chars() {
        match typing_alias(c, to) {
            Some(alias) => typed.push_str(alias),
            None => typed.push(c),
        }
    }
    Cow::Owned(typed)
}

/// ZERO WIDTH JOINER: asks for a conjunct / half form, eg. क्‍ष (shown as the half क्)
pub const ZWJ: char = '\u{200D}';
/// ZERO WIDTH NON-JOINER: asks for no conjunct, eg. क्‌ष (shown with the visible halant)
pub const ZWNJ: char = '\u{200C}';

/// A Combining Diacritical Mark (U+0300 - U+036F), the marks of decomposed Latin letters
/// (ā as a + U+0304, ḥ as h + U+0323)
#[inline]
pub fn is_latin_combining_mark(c: char) -> bool {
    ('\u{0300}'..='\u{036F}').contains(&c)
}

/// A char of a word: a letter (Unicode `Alphabetic`) or a Latin combining mark
pub fn is_word_char(c: char) -> bool {
    c.is_alphabetic() || is_latin_combining_mark(c)
}

/// The krama index of ॐ (`AUM`, the first krama key)
pub const OM_KRAMA_INDEX: i16 = 0;

/// Between two romanizations, one of them a standard scheme, ॐ is read only at the start of a
/// word (there is no vyanjana context to tell `logoṃ` लोगों from ॐ). Normal and Romanized are kept
/// as they were.
pub fn is_om_only_at_word_start(from: &ScriptData, to: &ScriptData) -> bool {
    let is_standard_scheme = |script_data: &ScriptData| {
        matches!(
            ScriptListEnum::from_id(script_data.script_id),
            Some(
                ScriptListEnum::Slp1
                    | ScriptListEnum::HarvardKyoto
                    | ScriptListEnum::Itrans
                    | ScriptListEnum::Iast
            )
        )
    };
    !from.is_brahmic() && !to.is_brahmic() && (is_standard_scheme(from) || is_standard_scheme(to))
}

/// The char at the byte `pos` of `text`
#[inline]
pub fn char_at(text: &str, pos: usize) -> Option<char> {
    text.get(pos..)?.chars().next()
}
