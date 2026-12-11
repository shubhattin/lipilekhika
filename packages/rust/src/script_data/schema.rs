use alloc::string::String;
use alloc::vec::Vec;
// indexmap is built with `default-features = false` for no_std; without `std` there is no
// default hasher, so `indexmap::IndexMap<K, V>` needs a third type param. foldhash matches
// hashbrown's default hasher in this crate.
use super::char_table::CharIndexTable;
use foldhash::fast::RandomState as IndexMapHasher;
use hashbrown::HashMap;
use indexmap::IndexMap as IndexMapImpl;
use serde::{Deserialize, Serialize};

type IndexMap<K, V> = IndexMapImpl<K, V, IndexMapHasher>;

/*
In this file in places there are ...Json version and non-json version
The reasons are :-
- Deserializing `json` and `bincode` has some differences
- Json part is used for reading from *.json files and non-Json for bincode serailize/deserialize
- The non-Json also contains the final structure used at runtime, runtime added fields `serde(skip)`
*/

/// Variant tag of a [`List`] item.
///
/// Stored as a 1-byte tag (with `Option<ListKind>` also 1 byte via niche optimization)
/// so hot-path code never chases `&List` or decodes its `Vec` fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ListKind {
    Anya = 1,
    Vyanjana = 2,
    Matra = 3,
    Svara = 4,
}

impl ListKind {
    #[inline(always)]
    pub fn of(list: &List) -> Self {
        match list {
            List::Anya { .. } => ListKind::Anya,
            List::Vyanjana { .. } => ListKind::Vyanjana,
            List::Matra { .. } => ListKind::Matra,
            List::Svara { .. } => ListKind::Svara,
        }
    }
    #[inline(always)]
    pub fn is_anya(self) -> bool {
        self == ListKind::Anya
    }
    #[inline(always)]
    pub fn is_vyanjana(self) -> bool {
        self == ListKind::Vyanjana
    }
    #[inline(always)]
    pub fn is_matra(self) -> bool {
        self == ListKind::Matra
    }
    #[inline(always)]
    pub fn is_svara(self) -> bool {
        self == ListKind::Svara
    }
}

/// Compact per-`list` metadata (4 bytes) for hot-path lookups without chasing `List`'s `Vec`s.
#[derive(Debug, Clone, Copy, Default)]
pub struct ListMeta {
    pub kind: Option<ListKind>,
    /// For `List::Svara`, the first entry of `matra_krama_ref`, else `-1`.
    pub matra_krama_idx: i16,
}

impl ListMeta {
    pub const EMPTY: Self = Self {
        kind: None,
        matra_krama_idx: -1,
    };
    pub const ANYA: Self = Self {
        kind: Some(ListKind::Anya),
        matra_krama_idx: -1,
    };
    pub fn of(list: &List) -> Self {
        match list {
            List::Svara {
                matra_krama_ref, ..
            } => Self {
                kind: Some(ListKind::Svara),
                matra_krama_idx: *matra_krama_ref.first().unwrap_or(&-1),
            },
            other => Self {
                kind: Some(ListKind::of(other)),
                matra_krama_idx: -1,
            },
        }
    }
}

pub const KRAMA_FLAG_HALANT: u16 = 1 << 0;
pub const KRAMA_FLAG_NUQTA: u16 = 1 << 1;

/// Compact per-krama metadata + slice coordinates into `krama_text_blob` (8 bytes).
#[derive(Debug, Clone, Copy, Default)]
pub struct KramaMeta {
    pub text_offset: u16,
    pub text_len: u8,
    pub kind: Option<ListKind>,
    /// For `List::Svara`, the first entry of `matra_krama_ref`, else `-1`.
    pub matra_krama_idx: i16,
    /// Bitflags (`KRAMA_FLAG_HALANT`, `KRAMA_FLAG_NUQTA`).
    pub flags: u16,
}

impl KramaMeta {
    #[inline(always)]
    pub fn list_meta(self) -> ListMeta {
        ListMeta {
            kind: self.kind,
            matra_krama_idx: self.matra_krama_idx,
        }
    }
}

/// Direct single-char trie transitions from a `TextToKramaMap` entry to the next entry index.
///
/// Replaces both linear scans over `next` and subsequent `HashMap<String, usize>` lookups
/// during longest-match scanning.
#[derive(Debug, Default)]
pub enum NextTransitions {
    #[default]
    Empty,
    /// Inline storage for up to 4 transitions (covers >99% of map entries with no pointer chase).
    Inline {
        chars: [char; 4],
        targets: [u16; 4],
        len: u8,
    },
    /// Direct-indexed lookup table for entries with >4 transitions (e.g. `.`, `#`, Gurumukhi `ੱ`).
    Table(alloc::boxed::Box<CharIndexTable>),
}

impl NextTransitions {
    pub fn from_entries(entries: &[(char, usize)]) -> Self {
        if entries.is_empty() {
            return NextTransitions::Empty;
        }
        if entries.len() <= 4 {
            let mut chars = ['\0'; 4];
            let mut targets = [0u16; 4];
            for (i, &(ch, idx)) in entries.iter().enumerate() {
                chars[i] = ch;
                targets[i] = u16::try_from(idx).expect("NextTransitions index must fit in u16");
            }
            return NextTransitions::Inline {
                chars,
                targets,
                len: entries.len() as u8,
            };
        }
        NextTransitions::Table(alloc::boxed::Box::new(CharIndexTable::from_entries(
            entries.iter().copied(),
        )))
    }

    #[inline(always)]
    pub fn is_empty(&self) -> bool {
        matches!(self, NextTransitions::Empty)
    }

    #[inline(always)]
    pub fn get(&self, ch: char) -> Option<usize> {
        match self {
            NextTransitions::Empty => None,
            NextTransitions::Inline {
                chars,
                targets,
                len,
            } => {
                let n = *len as usize;
                let mut i = 0;
                while i < n {
                    if chars[i] == ch {
                        return Some(targets[i] as usize);
                    }
                    i += 1;
                }
                None
            }
            NextTransitions::Table(table) => table.get(ch),
        }
    }

    #[inline(always)]
    pub fn contains(&self, ch: char) -> bool {
        self.get(ch).is_some()
    }
}

/// Compact 24-byte runtime entry mirroring `text_to_krama_map` / `typing_text_to_krama_map`
/// for L1-cache-resident trie walks and single-krama emission (~4.6 KB per script vs ~25 KB).
#[derive(Debug, Clone, Copy)]
pub struct CompactMapEntry {
    /// First two single-char trie transitions stored inline as Unicode scalar values
    /// (`u32::MAX` = unused slot, which can never match any valid `char`).
    /// Covers >99.9% of all transition checks with 2 register compares.
    pub t0_char: u32,
    pub t1_char: u32,
    pub t0_target: u16,
    pub t1_target: u16,
    /// Index into `overflow_transitions`, or `u16::MAX` if all transitions fit in `t0`/`t1`.
    pub overflow_idx: u16,
    /// Single non-negative krama index (`>= 0`), or `-1`.
    pub single_krama: i16,
    /// `fallback_list_ref` (`>= 0`), or `-1`.
    pub fallback_list_ref: i16,
    /// Precomputed `krama_text_arr` index for `KramaKind::None` entries, or `-1`.
    pub fallback_krama_idx: i16,
    /// `custom_back_ref` (`>= 0`), or `-1`.
    pub custom_back_ref: i16,
    pub krama_kind: KramaKind,
    /// Bit 0 = `has_next`, bit 1 = `has_transitions`.
    pub flags: u8,
}

impl CompactMapEntry {
    pub const NO_CHAR: u32 = u32::MAX;
    pub const FLAG_HAS_NEXT: u8 = 1 << 0;
    pub const FLAG_HAS_TRANS: u8 = 1 << 1;

    #[inline(always)]
    pub fn has_next(self) -> bool {
        (self.flags & Self::FLAG_HAS_NEXT) != 0
    }

    #[inline(always)]
    pub fn has_transitions(self) -> bool {
        (self.flags & Self::FLAG_HAS_TRANS) != 0
    }

    #[inline(always)]
    pub fn next_target(self, ch: char, overflow: &[NextTransitions]) -> Option<usize> {
        let c = ch as u32;
        if self.t0_char == c {
            Some(self.t0_target as usize)
        } else if self.t1_char == c {
            Some(self.t1_target as usize)
        } else if self.overflow_idx != u16::MAX {
            overflow[self.overflow_idx as usize].get(ch)
        } else {
            None
        }
    }
}

/// Precomputed classification of `TextToKramaMap::krama`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum KramaKind {
    #[default]
    None,
    /// Contains at least one non-negative krama index.
    HasOutput,
    /// Contains only `-1` entries (prefix-only key like `c` of `ch`).
    PrefixOnly,
}

/// This will be used both for transliteration and typing.
///
/// Common struct for both `text_to_krama_map` and `typing_text_to_krama_map`
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TextToKramaMap {
    pub next: Option<Vec<String>>,
    pub krama: Option<Vec<i16>>,
    pub fallback_list_ref: Option<i16>,
    /// only in `typing_text_to_krama_map`
    pub custom_back_ref: Option<i16>,
    /// Direct single-char trie transitions `(next_char -> next_map_index)`.
    #[serde(skip)]
    pub next_transitions: NextTransitions,
    /// Exact character count of this entry's key string.
    #[serde(skip)]
    pub char_len: u8,
    /// Precomputed classification of `krama` (`None`, `HasOutput`, or `PrefixOnly`).
    #[serde(skip)]
    pub krama_kind: KramaKind,
    /// When `krama` has exactly one non-negative entry, that index; otherwise `-1`.
    /// Avoids chasing `Option<Vec<i16>>` on ~95% of matches.
    #[serde(skip)]
    pub single_krama: i16,
    /// For `text_to_krama_map` entries with `KramaKind::None`: precomputed index of `key`
    /// in this script's `krama_text_arr`, or `-1` if absent. Eliminates `HashMap` fallback lookups.
    #[serde(skip)]
    pub fallback_krama_idx: i16,
    /// Whether `next` is non-empty (used by typing-mode context retention).
    #[serde(skip)]
    pub has_next: bool,
}

#[derive(Debug, Deserialize, Clone, PartialEq)]
#[serde(tag = "type")]
pub enum ListJson {
    #[serde(rename = "anya")]
    Anya { krama_ref: Vec<i16> },
    #[serde(rename = "vyanjana")]
    Vyanjana { krama_ref: Vec<i16> },
    #[serde(rename = "mAtrA")]
    Matra { krama_ref: Vec<i16> },
    #[serde(rename = "svara")]
    Svara {
        krama_ref: Vec<i16>,
        #[serde(rename = "mAtrA_krama_ref")]
        matra_krama_ref: Vec<i16>,
    },
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq)]
pub enum List {
    Anya {
        krama_ref: Vec<i16>,
    },
    Vyanjana {
        krama_ref: Vec<i16>,
    },
    Matra {
        krama_ref: Vec<i16>,
    },
    Svara {
        krama_ref: Vec<i16>,
        matra_krama_ref: Vec<i16>,
    },
}

impl From<ListJson> for List {
    fn from(value: ListJson) -> Self {
        match value {
            ListJson::Anya { krama_ref } => List::Anya { krama_ref },
            ListJson::Vyanjana { krama_ref } => List::Vyanjana { krama_ref },
            ListJson::Matra { krama_ref } => List::Matra { krama_ref },
            ListJson::Svara {
                krama_ref,
                matra_krama_ref,
            } => List::Svara {
                krama_ref,
                matra_krama_ref,
            },
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommonScriptAttrJson {
    #[allow(dead_code)]
    pub script_name: String,
    #[allow(dead_code)]
    pub script_id: u8,
    pub krama_text_arr: Vec<(String, Option<i16>)>,
    pub text_to_krama_map: Vec<(String, TextToKramaMap)>,
    pub typing_text_to_krama_map: Vec<(String, TextToKramaMap)>,
    pub custom_script_chars_arr: Vec<(String, Option<i16>, Option<i16>)>,
    pub list: Vec<ListJson>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CommonScriptAttr {
    #[allow(dead_code)]
    pub script_name: String,
    #[allow(dead_code)]
    pub script_id: u8,
    pub krama_text_arr: Vec<(String, Option<i16>)>,
    pub text_to_krama_map: Vec<(String, TextToKramaMap)>,
    pub typing_text_to_krama_map: Vec<(String, TextToKramaMap)>,
    pub custom_script_chars_arr: Vec<(String, Option<i16>, Option<i16>)>,
    pub list: Vec<List>,

    // Store the index with the string key for faster lookup under O(1) time
    #[serde(skip)]
    #[allow(dead_code)]
    pub krama_text_lookup: HashMap<String, usize>,
    #[serde(skip)]
    #[allow(dead_code)]
    pub krama_text_char_lookup: CharIndexTable,
    /// Combined single-char lookup for non-typing transliteration:
    /// - `0..DIRECT_KRAMA_FLAG`: index in `text_to_krama_map`
    /// - `DIRECT_KRAMA_FLAG..EMPTY`: direct index in `krama_text_arr` (low 15 bits)
    /// - `EMPTY`: not present in either table
    #[serde(skip)]
    pub combined_char_lookup: CharIndexTable,
    #[serde(skip)]
    #[allow(dead_code)]
    pub text_to_krama_lookup: HashMap<String, usize>,
    #[serde(skip)]
    #[allow(dead_code)]
    pub text_to_krama_char_lookup: CharIndexTable,
    #[serde(skip)]
    #[allow(dead_code)]
    pub typing_text_to_krama_lookup: HashMap<String, usize>,
    #[serde(skip)]
    #[allow(dead_code)]
    pub typing_text_to_krama_char_lookup: CharIndexTable,
    /// Combined single-char lookup for typing mode (`Normal -> self`):
    /// - `0..DIRECT_KRAMA_FLAG`: index in `typing_text_to_krama_map`
    /// - `DIRECT_KRAMA_FLAG..SKIP_CHAR_TAG`: direct index in `Normal`'s `krama_text_arr`
    /// - `SKIP_CHAR_TAG`: passthrough skip char
    /// - `EMPTY`: not present in either table
    #[serde(skip)]
    pub typing_combined_char_lookup: CharIndexTable,
    /// Compact 24-byte runtime table mirroring `text_to_krama_map`.
    #[serde(skip)]
    pub compact_map: alloc::boxed::Box<[CompactMapEntry]>,
    /// Compact 24-byte runtime table mirroring `typing_text_to_krama_map`.
    #[serde(skip)]
    pub compact_typing_map: alloc::boxed::Box<[CompactMapEntry]>,
    /// Overflow transitions for `CompactMapEntry` items with >2 outgoing transitions.
    #[serde(skip)]
    pub overflow_transitions: alloc::boxed::Box<[NextTransitions]>,
    #[serde(skip)]
    #[allow(dead_code)]
    pub custom_script_chars_lookup: HashMap<String, usize>,
    /// Index in `text_to_krama_map` of a sign written as a consonant + halant (the Tamil
    /// anusvAra ம்). Where the sign cannot be it is that consonant + halant.
    #[serde(skip)]
    pub dead_consonant_sign_index: Option<usize>,
    /// Contiguous UTF-8 storage for all `krama_text_arr` strings (L1-cache-resident).
    #[serde(skip)]
    pub krama_text_blob: alloc::boxed::Box<str>,
    /// Flat 8-byte metadata per krama entry (text offset/len, `ListKind`, svara matra ref, halant flag).
    #[serde(skip)]
    pub krama_meta: alloc::boxed::Box<[KramaMeta]>,
    /// Flat 4-byte metadata per `list` entry.
    #[serde(skip)]
    pub list_meta: alloc::boxed::Box<[ListMeta]>,
}

impl From<CommonScriptAttrJson> for CommonScriptAttr {
    fn from(value: CommonScriptAttrJson) -> Self {
        Self {
            script_name: value.script_name,
            script_id: value.script_id,
            krama_text_arr: value.krama_text_arr,
            text_to_krama_map: value.text_to_krama_map,
            typing_text_to_krama_map: value.typing_text_to_krama_map,
            custom_script_chars_arr: value.custom_script_chars_arr,
            list: value.list.into_iter().map(Into::into).collect(),
            krama_text_lookup: HashMap::new(),
            krama_text_char_lookup: CharIndexTable::default(),
            combined_char_lookup: CharIndexTable::default(),
            text_to_krama_lookup: HashMap::new(),
            text_to_krama_char_lookup: CharIndexTable::default(),
            typing_text_to_krama_lookup: HashMap::new(),
            typing_text_to_krama_char_lookup: CharIndexTable::default(),
            typing_combined_char_lookup: CharIndexTable::default(),
            compact_map: alloc::boxed::Box::new([]),
            compact_typing_map: alloc::boxed::Box::new([]),
            overflow_transitions: alloc::boxed::Box::new([]),
            custom_script_chars_lookup: HashMap::new(),
            dead_consonant_sign_index: None,
            krama_text_blob: alloc::boxed::Box::from(""),
            krama_meta: alloc::boxed::Box::new([]),
            list_meta: alloc::boxed::Box::new([]),
        }
    }
}

/// JSON representation (matches the on-disk `*.json` files).
///
/// `#[serde(flatten)]` provides a convenient shape for JSON but is not supported
/// by `bincode`, so we parse into `ScriptDataJson` and convert into `ScriptData`.
#[derive(Debug, Deserialize)]
#[serde(tag = "script_type")]
pub enum ScriptDataJson {
    #[serde(rename = "brahmic")]
    Brahmic {
        #[serde(flatten)]
        common_script_attr: CommonScriptAttrJson,
        #[allow(dead_code)]
        schwa_property: bool,
        halant: String,
        nuqta: Option<String>,
    },
    #[serde(rename = "other")]
    Other {
        #[serde(flatten)]
        common_script_attr: CommonScriptAttrJson,
        #[allow(dead_code)]
        schwa_character: String,
    },
}

#[derive(Debug, Deserialize, Serialize)]
pub enum ScriptData {
    Brahmic {
        common_script_attr: CommonScriptAttr,
        #[allow(dead_code)]
        schwa_property: bool,
        halant: String,
        nuqta: Option<String>,
    },
    Other {
        common_script_attr: CommonScriptAttr,
        #[allow(dead_code)]
        schwa_character: String,
    },
}

impl From<ScriptDataJson> for ScriptData {
    fn from(value: ScriptDataJson) -> Self {
        match value {
            ScriptDataJson::Brahmic {
                common_script_attr,
                schwa_property,
                halant,
                nuqta,
            } => ScriptData::Brahmic {
                common_script_attr: common_script_attr.into(),
                schwa_property,
                halant,
                nuqta,
            },
            ScriptDataJson::Other {
                common_script_attr,
                schwa_character,
            } => ScriptData::Other {
                common_script_attr: common_script_attr.into(),
                schwa_character,
            },
        }
    }
}

#[derive(Debug, Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CustomOptionScriptTypeEnum {
    Brahmic,
    Other,
    All,
}

#[derive(Debug, Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CheckInEnum {
    Input,
    Output,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
pub enum RuleJson {
    #[serde(rename = "replace_prev_krama_keys")]
    ReplacePrevKramaKeys {
        #[serde(default)]
        use_replace: Option<bool>,
        prev: Vec<i16>,
        following: Vec<i16>,
        replace_with: Vec<i16>,
        check_in: Option<CheckInEnum>,
    },
    #[serde(rename = "direct_replace")]
    DirectReplace {
        #[serde(default)]
        use_replace: Option<bool>,
        to_replace: Vec<Vec<i16>>,
        replace_with: Vec<i16>,
        replace_text: Option<String>,
        check_in: Option<CheckInEnum>,
    },
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub enum Rule {
    ReplacePrevKramaKeys {
        use_replace: Option<bool>,
        prev: Vec<i16>,
        following: Vec<i16>,
        replace_with: Vec<i16>,
        check_in: Option<CheckInEnum>,
    },
    DirectReplace {
        use_replace: Option<bool>,
        to_replace: Vec<Vec<i16>>,
        replace_with: Vec<i16>,
        replace_text: Option<String>,
        check_in: Option<CheckInEnum>,
    },
}

impl From<RuleJson> for Rule {
    fn from(value: RuleJson) -> Self {
        match value {
            RuleJson::ReplacePrevKramaKeys {
                use_replace,
                prev,
                following,
                replace_with,
                check_in,
            } => Rule::ReplacePrevKramaKeys {
                use_replace,
                prev,
                following,
                replace_with,
                check_in,
            },
            RuleJson::DirectReplace {
                use_replace,
                to_replace,
                replace_with,
                replace_text,
                check_in,
            } => Rule::DirectReplace {
                use_replace,
                to_replace,
                replace_with,
                replace_text,
                check_in,
            },
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CustomOptionsJson {
    pub from_script_name: Option<Vec<String>>,
    pub from_script_type: Option<CustomOptionScriptTypeEnum>,
    pub to_script_name: Option<Vec<String>>,
    pub to_script_type: Option<CustomOptionScriptTypeEnum>,
    #[allow(dead_code)]
    pub check_in: CheckInEnum,
    pub rules: Vec<RuleJson>,
}

impl From<CustomOptionsJson> for CustomOptions {
    fn from(value: CustomOptionsJson) -> Self {
        Self {
            from_script_name: value.from_script_name,
            from_script_type: value.from_script_type,
            to_script_name: value.to_script_name,
            to_script_type: value.to_script_type,
            check_in: value.check_in,
            rules: value.rules.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct CustomOptions {
    pub from_script_name: Option<Vec<String>>,
    pub from_script_type: Option<CustomOptionScriptTypeEnum>,
    pub to_script_name: Option<Vec<String>>,
    pub to_script_type: Option<CustomOptionScriptTypeEnum>,
    #[allow(dead_code)]
    pub check_in: CheckInEnum,
    pub rules: Vec<Rule>,
}

#[allow(dead_code)]
pub type CustomOptionMapJson = IndexMap<String, CustomOptionsJson>;
pub type CustomOptionMap = IndexMap<String, CustomOptions>;

/// Contents of the committed `src/generated/lipi_data.bin`, written by `lipilekhika-datagen`
/// with `bincode::config::standard()`.
///
/// Every serialized field is a `Vec` or an `IndexMap` (insertion ordered) and all `HashMap`s
/// are `#[serde(skip)]`, so the same input JSON always encodes to the same bytes.
#[derive(Debug, Deserialize, Serialize)]
pub struct LipiDataBlob {
    /// One entry per script, in `script_list.json` order (= `ScriptListEnum` discriminant).
    pub script_data: Vec<ScriptData>,
    /// Custom option rules in `custom_options.json` order.
    pub custom_options: CustomOptionMap,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptListDataJson {
    // IndexMap used to preserve order of keys
    pub scripts: IndexMap<String, u8>,
    pub langs: IndexMap<String, u8>,
    /// all langs are mapped to a script
    pub lang_script_map: IndexMap<String, String>,
    /// contains aliases which map to script
    pub script_alternates_map: IndexMap<String, String>,
}

#[derive(Serialize, Deserialize)]
pub struct ScriptListData {
    pub scripts: Vec<String>,
    pub langs: Vec<String>,
    pub lang_script_map: IndexMap<String, String>,
    pub script_alternates_map: IndexMap<String, String>,
}

impl From<ScriptListDataJson> for ScriptListData {
    fn from(value: ScriptListDataJson) -> Self {
        Self {
            scripts: value.scripts.iter().map(|k| k.0.clone()).collect(),
            langs: value.langs.iter().map(|k| k.0.clone()).collect(),
            lang_script_map: value.lang_script_map.clone(),
            script_alternates_map: value.script_alternates_map.clone(),
        }
    }
}
