use alloc::boxed::Box;
use core::ops::Deref;

use once_cell::race::OnceBox;

use crate::scripts::ScriptListEnum;

use super::char_table::{CharIndexTable, DIRECT_KRAMA_FLAG};
use super::schema::{KramaMeta, KramaTexts, ListKind, MapTable, ShortText};
use super::store::{self, CustomChars, KramaChars, TextIndex, TypingRef};
use super::usual_chars::UsualChars;

/// The data of a script: every field is a view of the embedded `lipi_data.bin`, the lookup tables
/// included (see `blob.rs`), or of the memory it was decoded into on the first use of the script
/// (`compact.rs`, with the `compact-data` feature).
#[derive(Debug)]
pub struct CommonScriptAttr {
    pub script_name: &'static str,
    pub script_id: u8,
    pub text_to_krama_map: MapTable,
    /// `typing_text_to_krama_map` and its characters, see [`ScriptData::typing_map`]
    pub(super) typing: TypingRef,
    pub custom_script_chars_arr: CustomChars,

    pub krama_text_char_lookup: KramaChars,
    /// Combined single-char lookup for non-typing transliteration (also serves map-only lookups):
    /// - `0..DIRECT_KRAMA_FLAG`: index in `text_to_krama_map`
    /// - `DIRECT_KRAMA_FLAG..SKIP_CHAR_TAG`: direct index in `krama_text_arr` (low 15 bits)
    /// - `SKIP_CHAR_TAG`: passthrough skip char
    /// - `EMPTY`: not present in either table
    pub combined_char_lookup: CharIndexTable,
    /// text -> first index, of the texts of more than one character (or none): one character
    /// is looked up in the char tables
    pub(super) krama_index: TextIndex,
    pub(super) map_index: TextIndex,
    pub(super) typing_index: TextIndex,
    /// text -> first index, of all the texts
    pub(super) custom_index: TextIndex,

    /// Index in `text_to_krama_map` of a sign written as a consonant + halant (the Tamil
    /// anusvAra ம்). Where the sign cannot be it is that consonant + halant.
    pub dead_consonant_sign_index: Option<usize>,
    /// The UTF-8 texts of the file (`krama_meta` points into them), ending with 8 NUL bytes
    pub krama_text_blob: &'static str,
    /// Per krama entry: its text, `ListKind`, svara mAtrA, halant flag (`krama_text_arr`)
    pub krama_meta: &'static [KramaMeta],
    /// What joins the items when writing this script: the halant (brahmic), else the inherent
    /// vowel (`schwa_character`)
    pub joiner: ShortText,
    /// The halant and the nuqta (each is one character), `u32::MAX` if there is none
    pub halant_char: u32,
    pub nuqta_char: u32,
    /// Built on first use (1 KB), see [`ScriptData::usual_chars`]
    pub(super) usual_chars: OnceBox<UsualChars>,
    /// Built on first use (2 or 3 KB), see [`ScriptData::utf8_kramas`]
    pub(super) utf8_kramas: OnceBox<KramaTexts<u8>>,
    pub(super) utf16_kramas: OnceBox<KramaTexts<u16>>,
}

#[derive(Debug)]
pub enum ScriptData {
    Brahmic {
        common_script_attr: CommonScriptAttr,
        schwa_property: bool,
        halant: &'static str,
        nuqta: Option<&'static str>,
    },
    Other {
        common_script_attr: CommonScriptAttr,
        schwa_character: &'static str,
    },
}

impl Deref for ScriptData {
    type Target = CommonScriptAttr;
    /// Acts as a trick to access the common attributes as the compiles performs
    /// auto deref, eg :- data.script_id -> (*data).deref().script_id.
    #[inline(always)]
    fn deref(&self) -> &Self::Target {
        match &self {
            ScriptData::Brahmic {
                common_script_attr, ..
            }
            | ScriptData::Other {
                common_script_attr, ..
            } => common_script_attr,
        }
    }
}

/// The character of a text of exactly one character
#[inline(always)]
fn single_char(text: &str) -> Option<char> {
    let mut chars = text.chars();
    let ch = chars.next()?;
    chars.as_str().is_empty().then_some(ch)
}

impl ScriptData {
    /// Returns the data of `script` (made ready on its first use).
    #[inline]
    pub fn get_script_data(script: &ScriptListEnum) -> &'static ScriptData {
        store::get_script_data(*script as usize)
    }

    #[inline]
    pub fn is_brahmic(&self) -> bool {
        matches!(self, ScriptData::Brahmic { .. })
    }

    /// `typing_text_to_krama_map`: the keys typed for this script
    #[inline(always)]
    pub fn typing_map(&self) -> &MapTable {
        &self.typing.get().map
    }

    /// Combined single-char lookup for typing mode (`Normal -> self`):
    /// - `0..DIRECT_KRAMA_FLAG`: index in `typing_text_to_krama_map`
    /// - `DIRECT_KRAMA_FLAG..SKIP_CHAR_TAG`: direct index in `Normal`'s `krama_text_arr`
    /// - `SKIP_CHAR_TAG`: passthrough skip char
    /// - `EMPTY`: not present in either table
    #[inline(always)]
    pub fn typing_chars(&self) -> &CharIndexTable {
        &self.typing.get().chars
    }

    /// The action table of the usual characters when reading this script (not for typing)
    #[inline]
    pub fn usual_chars(&self) -> &UsualChars {
        self.usual_chars.get_or_init(|| {
            UsualChars::of(
                &self.combined_char_lookup,
                &self.text_to_krama_map,
                self.krama_meta,
                self.is_brahmic(),
            )
        })
    }

    /// The kramas of this script for the fast paths which write UTF-8
    #[inline]
    pub fn utf8_kramas(&self) -> &KramaTexts<u8> {
        self.utf8_kramas.get_or_init(|| {
            let texts = KramaTexts::<u8>::of(self.krama_meta, self.krama_text_blob, self.joiner);
            Box::new(texts)
        })
    }

    /// The kramas of this script for the fast paths which write UTF-16
    #[inline]
    pub fn utf16_kramas(&self) -> &KramaTexts<u16> {
        self.utf16_kramas.get_or_init(|| {
            let texts = KramaTexts::<u16>::of(self.krama_meta, self.krama_text_blob, self.joiner);
            Box::new(texts)
        })
    }

    /// The texts of `krama_text_arr` with the kind of their list item
    pub fn krama_texts(&self) -> impl Iterator<Item = (&'static str, Option<ListKind>)> + '_ {
        (0..self.krama_meta.len()).map(|i| {
            let m = self.krama_meta[i];
            let start = m.text_offset();
            (&self.krama_text_blob[start..start + m.text_len()], m.kind())
        })
    }

    /// The first index of `text` in the (typing) text to krama map
    #[inline]
    pub fn text_to_krama_map_index(&self, text: &str, use_typing_map: bool) -> Option<usize> {
        match single_char(text) {
            Some(ch) => self.text_to_krama_map_char_index(ch, use_typing_map),
            None => {
                let (map, index) = if use_typing_map {
                    (self.typing_map(), self.typing_index)
                } else {
                    (&self.text_to_krama_map, self.map_index)
                };
                index.find(text, map.len(), |i| map.text(i))
            }
        }
    }

    #[inline]
    pub fn text_to_krama_map_char_index(&self, ch: char, use_typing_map: bool) -> Option<usize> {
        let v = if use_typing_map {
            self.typing_chars().get_raw(ch)
        } else {
            self.combined_char_lookup.get_raw(ch)
        };
        (v < DIRECT_KRAMA_FLAG).then_some(v as usize)
    }

    pub fn custom_script_char_index_of_text(&self, text: &str) -> Option<usize> {
        let customs = self.custom_script_chars_arr;
        self.custom_index
            .find(text, customs.len(), |i| customs.text(i))
    }

    /// The first index of `text` in `krama_text_arr`
    #[inline]
    pub fn krama_index_of_text(&self, text: &str) -> Option<usize> {
        match single_char(text) {
            Some(ch) => self.krama_text_char_lookup.get(ch),
            None => self
                .krama_index
                .find(text, self.krama_meta.len(), |i| self.krama_text_static(i)),
        }
    }

    #[inline]
    pub fn krama_index_of_char(&self, ch: char) -> Option<usize> {
        self.krama_text_char_lookup.get(ch)
    }

    /// The text of krama `idx` (which must be in bounds)
    #[inline(always)]
    fn krama_text_static(&self, idx: usize) -> &'static str {
        let meta = self.krama_meta[idx];
        let start = meta.text_offset();
        let blob: &'static str = self.krama_text_blob;
        // SAFETY: checked at load (`blob::check_texts`): in bounds, on char boundaries.
        unsafe { blob.get_unchecked(start..start + meta.text_len()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scripts::SCRIPTS;
    use core::str::FromStr;

    #[test]
    fn all_scripts_have_data() {
        for (name, id) in SCRIPTS {
            let script = ScriptListEnum::from_str(name).unwrap();
            assert_eq!(ScriptListEnum::from_id(*id), Some(script));
            let data = ScriptData::get_script_data(&script);
            assert_eq!(data.script_name, *name);
            assert_eq!(data.script_id, *id);
        }
    }

    #[test]
    fn krama_texts_are_the_same_in_both_encodings() {
        for (name, _) in SCRIPTS {
            let data = ScriptData::get_script_data(&ScriptListEnum::from_str(name).unwrap());
            let (utf8, utf16) = (data.utf8_kramas(), data.utf16_kramas());
            assert_eq!(utf8.texts.len(), data.krama_meta.len() + 1);
            assert_eq!(utf16.texts.len(), data.krama_meta.len() + 1);
            assert_eq!(utf8.texts[0].meta.text_len(), 0);
            assert_eq!(utf16.texts[0].meta.text_len(), 0);
            for (i, (text, kind)) in data.krama_texts().enumerate() {
                let (a, b) = (&utf8.texts[i + 1], &utf16.texts[i + 1]);
                assert_eq!((a.meta.kind(), b.meta.kind()), (kind, kind));
                assert_eq!(a.meta.matra_krama_idx(), b.meta.matra_krama_idx());
                let units: alloc::vec::Vec<u16> = text.encode_utf16().collect();
                let (a_len, b_len) = (a.meta.text_len(), b.meta.text_len());
                assert_eq!(&utf8.blob[a.meta.text_offset()..][..a_len], text.as_bytes());
                assert_eq!(utf16.blob[b.meta.text_offset()..][..b_len], units);
                assert_eq!(a.units[..a_len.min(8)], text.as_bytes()[..a_len.min(8)]);
                assert_eq!(b.units[..b_len.min(8)], units[..b_len.min(8)]);
            }
            let joiner = match data {
                ScriptData::Brahmic { halant, .. } => halant,
                ScriptData::Other {
                    schwa_character, ..
                } => schwa_character,
            };
            let units = (0..utf16.joiner.len).map(|i| (utf16.joiner.word >> (16 * i)) as u16);
            assert!(joiner.encode_utf16().eq(units), "{name}");
        }
    }

    /// The lookups agree with a scan of the texts (first index wins), for every key
    #[test]
    fn lookups_find_the_first_index_of_every_text() {
        for (name, _) in SCRIPTS {
            let data = ScriptData::get_script_data(&ScriptListEnum::from_str(name).unwrap());
            let kramas: alloc::vec::Vec<&str> = data.krama_texts().map(|(t, _)| t).collect();
            for (i, t) in kramas.iter().enumerate() {
                let first = kramas.iter().position(|x| x == t).unwrap();
                assert_eq!(
                    data.krama_index_of_text(t),
                    Some(first),
                    "{name} krama {i} {t:?}"
                );
            }
            for typing in [false, true] {
                let map = if typing {
                    *data.typing_map()
                } else {
                    data.text_to_krama_map
                };
                let texts: alloc::vec::Vec<&str> = map.iter().map(|m| m.text).collect();
                for t in &texts {
                    let first = texts.iter().position(|x| x == t).unwrap();
                    assert_eq!(
                        data.text_to_krama_map_index(t, typing),
                        Some(first),
                        "{name} typing={typing} {t:?}"
                    );
                }
            }
            let customs = data.custom_script_chars_arr;
            for i in 0..customs.len() {
                let t = customs.text(i);
                let first = (0..customs.len()).find(|&j| customs.text(j) == t);
                assert_eq!(
                    data.custom_script_char_index_of_text(t),
                    first,
                    "{name} {t:?}"
                );
            }
            assert_eq!(data.krama_index_of_text("\u{10FFFF}xyz"), None);
        }
    }
}
