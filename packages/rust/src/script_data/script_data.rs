use core::ops::Deref;
use hashbrown::HashMap;

use crate::scripts::ScriptListEnum;
use alloc::string::String;

use super::char_table::{CharIndexTable, DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG};
use super::data_blob::get_lipi_data;
use super::schema::{
    CommonScriptAttr, CompactMapEntry, KRAMA_FLAG_HALANT, KRAMA_FLAG_NUQTA, KramaKind, KramaMeta,
    ListMeta, NextTransitions, ScriptData, TextToKramaMap,
};

impl Deref for ScriptData {
    type Target = CommonScriptAttr;
    /// Acts as a trick to access the common attributes as the compiles performs
    /// auto deref, eg :- data.script_id -> (*data).deref().script_id.
    ///
    /// avoids calling the `self.get_common_attr`. Acts as a shorthand.
    /// Does not seem to have any performance issues so keeping it.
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

impl ScriptData {
    #[allow(dead_code)]
    pub fn get_common_attr(&self) -> &CommonScriptAttr {
        match self {
            ScriptData::Brahmic {
                common_script_attr, ..
            }
            | ScriptData::Other {
                common_script_attr, ..
            } => common_script_attr,
        }
    }

    pub fn get_common_attr_mut(&mut self) -> &mut CommonScriptAttr {
        match self {
            ScriptData::Brahmic {
                common_script_attr, ..
            }
            | ScriptData::Other {
                common_script_attr, ..
            } => common_script_attr,
        }
    }

    pub fn init_lookups(&mut self) {
        fn single_char(text: &str) -> Option<char> {
            let mut chars = text.chars();
            let ch = chars.next()?;
            chars.next().is_none().then_some(ch)
        }
        fn char_table<'a>(keys: impl Iterator<Item = &'a String>) -> CharIndexTable {
            CharIndexTable::from_entries(
                keys.enumerate()
                    .filter_map(|(i, text)| single_char(text).map(|ch| (ch, i))),
            )
        }

        let (halant, nuqta) = match self {
            ScriptData::Brahmic { halant, nuqta, .. } => (Some(halant.clone()), nuqta.clone()),
            _ => (None, None),
        };
        let attr = self.get_common_attr_mut();

        // a sign written as a consonant + halant (the Tamil anusvAra ம்)
        attr.dead_consonant_sign_index = halant.as_deref().and_then(|halant| {
            let list_item = |krama_index: Option<usize>| {
                krama_index
                    .and_then(|i| attr.krama_text_arr.get(i))
                    .and_then(|(_, li)| *li)
                    .and_then(|li| attr.list.get(li as usize))
            };
            attr.text_to_krama_map.iter().position(|(text, map)| {
                let Some(&[sign]) = map.krama.as_deref() else {
                    return false;
                };
                if list_item(usize::try_from(sign).ok()).is_some_and(|k| k.is_vyanjana()) {
                    return false;
                }
                text.strip_suffix(halant).is_some_and(|consonant| {
                    single_char(consonant).is_some()
                        && list_item(attr.krama_text_arr.iter().position(|(t, _)| t == consonant))
                            .is_some_and(|k| k.is_vyanjana())
                })
            })
        });

        let list_meta: alloc::vec::Vec<ListMeta> = attr.list.iter().map(ListMeta::of).collect();
        let total_krama_bytes: usize = attr.krama_text_arr.iter().map(|(t, _)| t.len()).sum();
        // Reserve 8 trailing NUL bytes so `push_krama_meta_fast` can safely perform a single
        // unaligned 8-byte read for any krama entry with `text_len <= 8`.
        let mut blob = String::with_capacity(total_krama_bytes + 8);
        let mut krama_meta = alloc::vec::Vec::with_capacity(attr.krama_text_arr.len());
        let halant_ref = halant.as_deref();
        let nuqta_ref = nuqta.as_deref();
        for (text, list_ref) in &attr.krama_text_arr {
            let text_offset =
                u16::try_from(blob.len()).expect("krama_text_blob offset must fit in u16");
            let text_len = u8::try_from(text.len()).expect("krama text length must fit in u8");
            blob.push_str(text);
            let lm = list_ref
                .and_then(|li| list_meta.get(li as usize).copied())
                .unwrap_or(ListMeta::EMPTY);
            let mut flags = 0u16;
            if halant_ref == Some(text.as_str()) {
                flags |= KRAMA_FLAG_HALANT;
            }
            if nuqta_ref == Some(text.as_str()) {
                flags |= KRAMA_FLAG_NUQTA;
            }
            krama_meta.push(KramaMeta {
                text_offset,
                text_len,
                kind: lm.kind,
                matra_krama_idx: lm.matra_krama_idx,
                flags,
            });
        }
        blob.push_str("\0\0\0\0\0\0\0\0");
        attr.list_meta = list_meta.into_boxed_slice();
        attr.krama_text_blob = blob.into_boxed_str();
        attr.krama_meta = krama_meta.into_boxed_slice();

        let mut krama_text_lookup = HashMap::with_capacity(attr.krama_text_arr.len());
        for (i, (text, _)) in attr.krama_text_arr.iter().enumerate() {
            krama_text_lookup.entry(text.clone()).or_insert(i);
        }
        attr.krama_text_lookup = krama_text_lookup;
        attr.krama_text_char_lookup = char_table(attr.krama_text_arr.iter().map(|(t, _)| t));

        let mut text_to_krama_lookup = HashMap::with_capacity(attr.text_to_krama_map.len());
        for (i, (text, _)) in attr.text_to_krama_map.iter().enumerate() {
            text_to_krama_lookup.entry(text.clone()).or_insert(i);
        }
        attr.text_to_krama_lookup = text_to_krama_lookup;
        attr.text_to_krama_char_lookup = char_table(attr.text_to_krama_map.iter().map(|(t, _)| t));
        // Combined table: unconditional skip chars win first, then text_to_krama_map entries,
        // then tagged direct krama indices, and finally `~` as a skip char if not in either map.
        const ALWAYS_SKIP_CHARS: [char; 9] = [' ', '\n', '\r', '\t', ',', '!', '@', '?', '%'];
        attr.combined_char_lookup = CharIndexTable::from_entries(
            ALWAYS_SKIP_CHARS
                .into_iter()
                .map(|ch| (ch, SKIP_CHAR_TAG as usize))
                .chain(
                    attr.text_to_krama_map
                        .iter()
                        .enumerate()
                        .filter_map(|(i, (t, _))| single_char(t).map(|ch| (ch, i))),
                )
                .chain(
                    attr.krama_text_arr
                        .iter()
                        .enumerate()
                        .filter_map(|(i, (t, _))| {
                            single_char(t).map(|ch| (ch, i | DIRECT_KRAMA_FLAG as usize))
                        }),
                )
                .chain(core::iter::once(('~', SKIP_CHAR_TAG as usize))),
        );

        let mut typing_text_to_krama_lookup =
            HashMap::with_capacity(attr.typing_text_to_krama_map.len());
        for (i, (text, _)) in attr.typing_text_to_krama_map.iter().enumerate() {
            typing_text_to_krama_lookup.entry(text.clone()).or_insert(i);
        }
        attr.typing_text_to_krama_lookup = typing_text_to_krama_lookup;
        attr.typing_text_to_krama_char_lookup =
            char_table(attr.typing_text_to_krama_map.iter().map(|(t, _)| t));

        fn init_map_entries(
            entries: &mut [(String, TextToKramaMap)],
            lookup: &HashMap<String, usize>,
            krama_lookup: Option<&HashMap<String, usize>>,
            overflow_transitions: &mut alloc::vec::Vec<NextTransitions>,
        ) -> alloc::boxed::Box<[CompactMapEntry]> {
            let mut key_buf = String::new();
            let mut trans_buf: alloc::vec::Vec<(char, usize)> = alloc::vec::Vec::new();
            let mut compact = alloc::vec::Vec::with_capacity(entries.len());
            for (text, map) in entries.iter_mut() {
                map.char_len = text.chars().count() as u8;
                map.has_next = map.next.as_ref().is_some_and(|n| !n.is_empty());
                map.single_krama = match map.krama.as_deref() {
                    Some(&[k]) if k >= 0 => k,
                    _ => -1,
                };
                map.krama_kind = match map.krama.as_deref() {
                    None => KramaKind::None,
                    Some(krama) if krama.iter().any(|&k| k != -1) => KramaKind::HasOutput,
                    Some(krama) if krama.contains(&-1) => KramaKind::PrefixOnly,
                    Some(_) => KramaKind::None,
                };
                map.fallback_krama_idx = if map.krama_kind == KramaKind::None {
                    krama_lookup
                        .and_then(|kl| kl.get(text.as_str()).copied())
                        .map_or(-1, |idx| idx as i16)
                } else {
                    -1
                };
                trans_buf.clear();
                for next_s in map.next.iter().flatten() {
                    if let Some(ch) = single_char(next_s) {
                        key_buf.clear();
                        key_buf.push_str(text);
                        key_buf.push(ch);
                        if let Some(&next_idx) = lookup.get(key_buf.as_str()) {
                            trans_buf.push((ch, next_idx));
                        }
                    }
                }
                let (t0_char, t0_target) = trans_buf
                    .first()
                    .map_or((CompactMapEntry::NO_CHAR, 0), |&(c, idx)| {
                        (c as u32, idx as u16)
                    });
                let (t1_char, t1_target) = trans_buf
                    .get(1)
                    .map_or((CompactMapEntry::NO_CHAR, 0), |&(c, idx)| {
                        (c as u32, idx as u16)
                    });
                let overflow_idx = if trans_buf.len() > 2 {
                    let idx = u16::try_from(overflow_transitions.len())
                        .expect("overflow_transitions index must fit in u16");
                    overflow_transitions.push(NextTransitions::from_entries(&trans_buf[2..]));
                    idx
                } else {
                    u16::MAX
                };
                let mut flags = 0u8;
                if map.has_next {
                    flags |= CompactMapEntry::FLAG_HAS_NEXT;
                }
                if !trans_buf.is_empty() {
                    flags |= CompactMapEntry::FLAG_HAS_TRANS;
                }
                compact.push(CompactMapEntry {
                    t0_char,
                    t1_char,
                    t0_target,
                    t1_target,
                    overflow_idx,
                    single_krama: map.single_krama,
                    fallback_list_ref: map.fallback_list_ref.unwrap_or(-1),
                    fallback_krama_idx: map.fallback_krama_idx,
                    custom_back_ref: map.custom_back_ref.unwrap_or(-1),
                    krama_kind: map.krama_kind,
                    flags,
                });
                map.next_transitions = NextTransitions::from_entries(&trans_buf);
            }
            compact.into_boxed_slice()
        }
        let mut overflow_transitions = alloc::vec::Vec::new();
        attr.compact_map = init_map_entries(
            &mut attr.text_to_krama_map,
            &attr.text_to_krama_lookup,
            Some(&attr.krama_text_lookup),
            &mut overflow_transitions,
        );
        attr.compact_typing_map = init_map_entries(
            &mut attr.typing_text_to_krama_map,
            &attr.typing_text_to_krama_lookup,
            None,
            &mut overflow_transitions,
        );
        attr.overflow_transitions = overflow_transitions.into_boxed_slice();

        let mut custom_script_chars_lookup =
            HashMap::with_capacity(attr.custom_script_chars_arr.len());
        for (i, (text, _, _)) in attr.custom_script_chars_arr.iter().enumerate() {
            custom_script_chars_lookup.entry(text.clone()).or_insert(i);
        }
        attr.custom_script_chars_lookup = custom_script_chars_lookup;
    }

    /// Completes typing-mode lookups that depend on `Normal`'s krama table (`typing_combined_char_lookup`
    /// and `fallback_krama_idx` on `typing_text_to_krama_map` / `compact_typing_map`).
    pub fn init_typing_lookups(
        &mut self,
        normal_krama_text_arr: &[(String, Option<i16>)],
        normal_krama_lookup: &HashMap<String, usize>,
    ) {
        fn single_char(text: &str) -> Option<char> {
            let mut chars = text.chars();
            let ch = chars.next()?;
            chars.next().is_none().then_some(ch)
        }
        const ALWAYS_SKIP_CHARS: [char; 9] = [' ', '\n', '\r', '\t', ',', '!', '@', '?', '%'];
        let attr = self.get_common_attr_mut();

        attr.typing_combined_char_lookup = CharIndexTable::from_entries(
            ALWAYS_SKIP_CHARS
                .into_iter()
                .map(|ch| (ch, SKIP_CHAR_TAG as usize))
                .chain(
                    attr.typing_text_to_krama_map
                        .iter()
                        .enumerate()
                        .filter_map(|(i, (t, _))| single_char(t).map(|ch| (ch, i))),
                )
                .chain(
                    normal_krama_text_arr
                        .iter()
                        .enumerate()
                        .filter_map(|(i, (t, _))| {
                            single_char(t).map(|ch| (ch, i | DIRECT_KRAMA_FLAG as usize))
                        }),
                )
                .chain(core::iter::once(('~', SKIP_CHAR_TAG as usize))),
        );

        for ((text, map), compact) in attr
            .typing_text_to_krama_map
            .iter_mut()
            .zip(attr.compact_typing_map.iter_mut())
        {
            if map.krama_kind == KramaKind::None {
                let idx = normal_krama_lookup
                    .get(text.as_str())
                    .copied()
                    .map_or(-1, |i| i as i16);
                map.fallback_krama_idx = idx;
                compact.fallback_krama_idx = idx;
            }
        }
    }
}

impl ScriptData {
    /// Returns the (lazily decoded) data of `script`.
    ///
    /// All scripts are decoded together from the embedded blob on first use.
    #[inline]
    pub fn get_script_data(script: &ScriptListEnum) -> &'static ScriptData {
        &get_lipi_data().script_data[*script as usize]
    }

    pub fn text_to_krama_map_index(&self, text: &str, use_typing_map: bool) -> Option<usize> {
        if use_typing_map {
            self.typing_text_to_krama_lookup.get(text).copied()
        } else {
            self.text_to_krama_lookup.get(text).copied()
        }
    }

    #[inline]
    pub fn text_to_krama_map_char_index(&self, ch: char, use_typing_map: bool) -> Option<usize> {
        if use_typing_map {
            self.typing_text_to_krama_char_lookup.get(ch)
        } else {
            self.text_to_krama_char_lookup.get(ch)
        }
    }

    pub fn custom_script_char_index_of_text(&self, text: &str) -> Option<usize> {
        self.custom_script_chars_lookup.get(text).copied()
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
}
