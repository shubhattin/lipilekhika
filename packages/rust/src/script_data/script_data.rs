use alloc::boxed::Box;
use alloc::vec;
use alloc::vec::Vec;
use once_cell::race::OnceBox;

use super::char_table::{CharIndexTable, EMPTY};
use super::usual_chars::{AFTER_VYANJANA, FIRST_COPIED, UsualChars};
use crate::scripts::ScriptListEnum;
use crate::transliterate::encoding::Encoding;

/// What an item is. A krama has a kind in the brahmic scripts only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ListKind {
    #[default]
    None,
    Anya,
    Vyanjana,
    Matra,
    Svara,
}

// The krama indexes with a meaning of their own, the same in every script (checked by the
// generator of the script data)
pub const KRAMA_SCHWA: i16 = 1;
pub const KRAMA_HALANT: i16 = 49;
pub(super) const KRAMA_NUQTA: i16 = 50;
/// The number of kramas of every script
pub(super) const KRAMAS: usize = 117;

impl ListKind {
    /// The kind of a krama in every brahmic script, `None` if there is none (`-1`)
    pub fn of_krama(krama: i16) -> ListKind {
        match krama {
            // (a svara, then its mAtrA)
            1..=44 if krama % 2 == 1 => ListKind::Svara,
            1..=44 => ListKind::Matra,
            52..=100 => ListKind::Vyanjana,
            _ => ListKind::None,
        }
    }
}

/// A text of a [`Map`] and what it is read as
#[derive(Debug)]
pub struct Entry {
    pub text: &'static str,
    /// The kramas, `-1` in it: only the start of longer texts
    pub krama: &'static [i16],
    /// `krama` is of this text. Else it is the krama with the same text, or empty if there is none.
    pub has_krama: bool,
    /// The kind of the text: the one of its kramas, if the data has no other one
    pub kind: ListKind,
    /// The characters that continue the text to a longer one, and the index of that one
    pub next: Vec<(char, u16)>,
    /// In a typing map: the index in `customs` of the character only this script has
    pub custom: Option<u8>,
}

impl Entry {
    /// The text is read as some krama, it is not only the start of longer texts (`c` of `ch`)
    pub fn has_output(&self) -> bool {
        !matches!(self.krama, [] | [-1])
    }

    /// Like [`Self::has_output`], and no part of it is only the start of a longer text
    pub fn is_fully_read(&self) -> bool {
        self.has_krama && !self.krama.is_empty() && !self.krama.contains(&-1)
    }

    /// The entry that `c` continues this one to
    #[inline]
    pub fn next(&self, c: char) -> Option<usize> {
        let found = self.next.iter().find(|&&(next, _)| next == c);
        found.map(|&(_, index)| usize::from(index))
    }
}

/// Texts and the krama they are read as: the texts of a script which are not a krama text of one
/// character, or the keys of a typing map. The longest text is found from the first character on
/// by following `next`.
#[derive(Debug)]
pub struct Map {
    /// In the order of their texts
    pub entries: Vec<Entry>,
    /// What a character starts: an entry, a krama text of one character
    /// (`DIRECT_KRAMA_FLAG`), or it is copied
    pub chars: CharIndexTable,
}

impl Map {
    pub fn index_of(&self, text: &str) -> Option<usize> {
        self.entries.binary_search_by(|e| e.text.cmp(text)).ok()
    }
}

/// A character that only one script has, or that is typed with a key of its own
#[derive(Debug)]
pub struct CustomChar {
    pub text: &'static str,
    pub kind: ListKind,
    /// The index of its key in the map
    pub key: Option<usize>,
}

/// The keys of typing. Shared by the scripts with the same ones.
#[derive(Debug)]
pub struct TypingMap {
    pub map: Map,
    pub customs: Vec<CustomChar>,
}

/// The units of a text that are stored in place (and written with one store)
pub const TEXT_UNITS: usize = 8;

/// Krama encoded for fast emission (inline up to [`TEXT_UNITS`], plus post-vyanjana metadata)
#[derive(Debug, Clone, Copy)]
#[repr(C, align(8))]
pub struct Krama<U> {
    pub units: [U; TEXT_UNITS],
    /// Output length in units (`> TEXT_UNITS` means read from `ScriptData::krama_texts` instead)
    pub len: u8,
    /// `len`, or [`NOT_USUAL`] when `read_usual` must take the fallback path (`len > TEXT_UNITS`
    /// or `ends_with_superscript`)
    pub usual_len: u8,
    pub ends_with_superscript: bool,
    /// Base krama index emitted (alone: its own index; after a Brahmic vyanjana: a svara's mAtrA)
    pub written: u8,
    /// Whether the joiner precedes `written` (always `false` in the `alone` half)
    pub has_joiner: bool,
}

pub const NOT_USUAL: u8 = u8::MAX;

/// The data of a script, with the tables used to look things up in it
#[derive(Debug)]
pub struct ScriptData {
    pub script_name: &'static str,
    pub script: ScriptListEnum,
    pub is_brahmic: bool,
    /// The inherent vowel is not read at the end of a word (brahmic)
    pub schwa_property: bool,
    /// Empty if it is not a brahmic script (or has no nuqta)
    pub halant: &'static str,
    pub nuqta: &'static str,
    /// What joins the items when writing this script: the halant (brahmic), else the inherent
    /// vowel
    pub joiner: &'static str,
    pub map: Map,
    /// Index in `map` of a sign written as a consonant + halant (the Tamil anusvAra ம்). Where the
    /// sign cannot be it is that consonant + halant.
    pub dead_consonant_sign: Option<usize>,
    /// The text of each krama. The same index is the same letter in every script.
    pub krama_texts: Vec<&'static str>,
    /// The first krama with a text of one character
    pub(super) krama_chars: CharIndexTable,
    /// The line of its typing map, `None` for `Normal`
    pub(super) typing_map: Option<usize>,
    pub(super) usual_chars: OnceBox<UsualChars>,
    /// The kramas as the engine writes them, per encoding
    pub(crate) utf8_kramas: OnceBox<Vec<Krama<u8>>>,
    pub(crate) utf16_kramas: OnceBox<Vec<Krama<u16>>>,
}

impl ScriptData {
    /// The text of a krama, empty if there is none (`-1`)
    pub fn krama_text(&self, index: i16) -> &'static str {
        self.krama_texts
            .get(index as usize)
            .copied()
            .unwrap_or_default()
    }

    /// The kind of a krama, `None` if there is none (`-1`) or this is not a brahmic script
    pub fn krama_kind(&self, index: i16) -> ListKind {
        if self.is_brahmic {
            ListKind::of_krama(index)
        } else {
            ListKind::None
        }
    }

    /// The first krama with the text `c`, `-1` if none
    pub fn krama_of_char(&self, c: char) -> i16 {
        // (`EMPTY` is -1 as well)
        const _: () = assert!(EMPTY as i16 == -1);
        self.krama_chars.get(c) as i16
    }

    pub fn is_halant(&self, c: char) -> bool {
        self.krama_of_char(c) == KRAMA_HALANT
    }

    /// The action table of the usual characters when reading this script (not for typing)
    pub fn usual_chars(&self) -> &UsualChars {
        self.usual_chars
            .get_or_init(|| Box::new(UsualChars::of(self)))
    }

    /// The kramas in the encoding `E`: on their own, and from [`AFTER_VYANJANA`] on as they are
    /// written after a vyanjana that still needs its joiner (the inherent vowel from a brahmic
    /// script, the halant to one): the joiner and the krama, or of a vowel its mAtrA. So what is
    /// written for a character is always one of them, and the loop of the usual characters only
    /// chooses the half. Both start with the kramas, and have the ASCII characters as they are
    /// copied from [`FIRST_COPIED`] on.
    ///
    /// In the canonical krama layout (`1..=44`), every svara sits at an odd index `i` and its
    /// corresponding mAtrA sits at `i + 1`. When a script writes a short and long vowel identically
    /// (so `krama_texts[i] == krama_texts[i - 2]`, e.g. Devanagari short `e`/`o` reusing `E`/`O`),
    /// it is the earlier mAtrA at `i - 1`.
    pub(crate) fn make_kramas<E: Encoding>(&self) -> Vec<Krama<E::Unit>> {
        let mut ascii = [0; 0x80];
        for (c, byte) in (0..).zip(&mut ascii) {
            *byte = c;
        }
        let ascii = core::str::from_utf8(&ascii).unwrap_or_default();
        // (the places without a krama are never read)
        let mut kramas = vec![E::krama_of("", ""); 2 * AFTER_VYANJANA];
        let (alone, after) = kramas.split_at_mut(AFTER_VYANJANA);
        for (i, &text) in self.krama_texts.iter().enumerate() {
            alone[i] = Krama {
                written: i as u8,
                ..E::krama_of("", text)
            };
            let kind = ListKind::of_krama(i as i16);
            let (written, has_joiner) = match kind {
                ListKind::Svara if self.is_brahmic => {
                    let is_same = i >= 3 && text == self.krama_texts[i - 2];
                    (if is_same { i - 1 } else { i + 1 }, false)
                }
                // Neither a mAtrA nor the halant takes a joiner before it (in `Other -> Brahmic`,
                // `usual_chars::krama_item` also marks them `SLOW` so `Run::step` handles them).
                ListKind::Matra => (i, false),
                _ => (i, i != KRAMA_HALANT as usize),
            };
            let joiner = if has_joiner { self.joiner } else { "" };
            after[i] = Krama {
                written: written as u8,
                has_joiner,
                ..E::krama_of(joiner, self.krama_texts[written])
            };
        }
        for i in 0..ascii.len() {
            let at = FIRST_COPIED + i;
            alone[at] = Krama {
                written: at as u8,
                ..E::krama_of("", &ascii[i..=i])
            };
            after[at] = Krama {
                written: at as u8,
                has_joiner: true,
                ..E::krama_of(self.joiner, &ascii[i..=i])
            };
        }
        kramas
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::script_data::{get_script_data, get_typing_map};
    use crate::scripts::SCRIPTS;
    use core::str::FromStr;

    fn all_scripts() -> impl Iterator<Item = &'static ScriptData> {
        SCRIPTS
            .iter()
            .map(|(name, _)| get_script_data(ScriptListEnum::from_str(name).unwrap()))
    }

    #[test]
    fn all_scripts_have_data() {
        for (data, (name, id)) in all_scripts().zip(SCRIPTS) {
            assert_eq!(ScriptListEnum::from_id(*id), Some(data.script));
            assert_eq!(data.script_name, *name);
            assert_eq!(data.krama_texts.len(), KRAMAS, "{name}");
        }
    }

    /// The lookups agree with a scan of the texts (first index wins), for every key
    #[test]
    fn lookups_find_the_first_index_of_every_text() {
        for data in all_scripts() {
            for text in &data.krama_texts {
                let mut chars = text.chars();
                if let (Some(c), None) = (chars.next(), chars.next()) {
                    let first = data.krama_texts.iter().position(|t| t == text).unwrap();
                    assert_eq!(data.krama_of_char(c), first as i16);
                }
            }
            for map in [&data.map, &get_typing_map(data).map] {
                for (i, entry) in map.entries.iter().enumerate() {
                    assert_eq!(map.index_of(entry.text), Some(i));
                    for &(c, target) in &entry.next {
                        let longer = map.entries[usize::from(target)].text;
                        assert_eq!(
                            longer.strip_prefix(entry.text),
                            Some(c.encode_utf8(&mut [0; 4]) as &str)
                        );
                    }
                }
            }
        }
    }
}
