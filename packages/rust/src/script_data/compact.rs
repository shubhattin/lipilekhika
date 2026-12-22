//! The script data of the `compact-data` feature: `src/generated/script_data.txt`, the compact
//! encoded text that the JS package embeds too (written by `bun run make-script-data`, the format
//! is described at `write_js_script_data` of `make_output_script_data.ts`).
//!
//! It is a fifth of the size of `lipi_data.bin` (`blob.rs`), for a build whose size matters more
//! than its first call: the WASM one. A script is decoded and its lookup tables are built on its
//! first use, into memory that is never freed (a few KB per script). Everything here is derived
//! from the text the same way as the generator derives `lipi_data.bin`, so there is nothing to
//! check at load.
//!
//! The code is written to be small: the lists are short, so they are searched, not hashed.

use alloc::boxed::Box;
use alloc::string::String;
use alloc::vec::Vec;
use once_cell::race::OnceBox;

use super::char_table::{BLOCK_SIZE, CharIndexTable, DIRECT_KRAMA_FLAG, EMPTY, SKIP_CHAR_TAG};
use super::schema::{
    CheckInEnum, CompactMapEntry, CustomOptionScriptTypeEnum, KRAMA_FLAG_HALANT, KRAMA_FLAG_NUQTA,
    KramaKind, KramaMeta, ListKind, MapTable, ShortText,
};
use super::script_data::{CommonScriptAttr, ScriptData};
use crate::custom_options::CustomOptions;
use crate::scripts::{SCRIPTS, ScriptListEnum};

const DATA: &str = include_str!("../generated/script_data.txt");

const FIRST_SCRIPT_LINE: usize = 2;
const FIRST_TYPING_MAP_LINE: usize = FIRST_SCRIPT_LINE + SCRIPTS.len();
const TYPING_MAPS: usize = 7;
const FIRST_OPTION_LINE: usize = FIRST_TYPING_MAP_LINE + TYPING_MAPS;

// The krama indexes the text relies on (checked by the generator)
const KRAMA_SCHWA: usize = 1;
const KRAMA_VOWELS: core::ops::RangeInclusive<usize> = 1..=44;
const KRAMA_HALANT: usize = 49;
const KRAMA_NUQTA: usize = 50;
const KRAMA_VYANJANAS: core::ops::RangeInclusive<usize> = 52..=100;

fn line(index: usize) -> &'static str {
    DATA.split('\n').nth(index).unwrap_or_default()
}

fn number(text: &str) -> i16 {
    text.bytes().fold(0, |n, b| match b {
        b'-' => -1, // the only negative number is -1
        _ if n < 0 => n,
        _ => n * 10 + i16::from(b - b'0'),
    })
}

/// The items of a list, none for an empty text
fn list(text: &'static str, separator: char) -> impl Iterator<Item = &'static str> {
    text.split(separator).filter(move |_| !text.is_empty())
}

fn numbers(text: &'static str) -> &'static [i16] {
    list(text, '/').map(number).collect::<Vec<_>>().leak()
}

fn kind_of(text: &str) -> Option<ListKind> {
    match text {
        "1" => Some(ListKind::Anya),
        "2" => Some(ListKind::Vyanjana),
        "3" => Some(ListKind::Matra),
        "4" => Some(ListKind::Svara),
        _ => None,
    }
}

fn single_char(text: &str) -> Option<char> {
    let mut chars = text.chars();
    let c = chars.next()?;
    chars.as_str().is_empty().then_some(c)
}

/// `text` without its last character, and that character
fn split_last_char(text: &str) -> (&str, char) {
    let mut chars = text.chars();
    let last = chars.next_back().unwrap_or_default();
    (chars.as_str(), last)
}

/// The `position`th character of a script block that `c` stands for: the encoded characters are
/// printable ASCII without `"',/:\`` + `~`, in order
fn alphabet_position(c: char) -> Option<usize> {
    let skipped = "\"',/:\\`~";
    (('!'..='~').contains(&c) && !skipped.contains(c))
        .then(|| ('!'..c).filter(|&x| !skipped.contains(x)).count())
}

/// Appends the decoded `text` (of a script whose block starts at `block`, `0`: not encoded)
fn decode(text: &str, block: u32, out: &mut String) {
    let of_block = |offsets: usize, c: char| {
        let offset = alphabet_position(c).and_then(|i| list(line(offsets), ',').nth(i));
        offset.and_then(|o| char::from_u32(block + number(o) as u32))
    };
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        out.extend(match c {
            _ if block == 0 => Some(c),
            '`' => chars.next(),
            '~' => chars.next().and_then(|c| of_block(1, c)),
            _ => of_block(0, c).or(Some(c)),
        });
    }
}

/// The transitions of the map entries that are not in `CompactMapEntry`, by its `overflow_idx`
#[derive(Debug, Clone, Copy)]
pub struct Overflow(&'static [&'static [(char, u8)]]);

impl Overflow {
    /// The target of `ch` in the overflow transitions `idx`
    #[inline(never)]
    pub fn get(&self, idx: usize, ch: char) -> Option<usize> {
        let (_, target) = self.0[idx].iter().find(|(c, _)| *c == ch)?;
        Some(usize::from(*target))
    }
}

/// The key and the `krama` list of the entries of a map
#[derive(Debug, Clone, Copy)]
pub struct Columns(&'static [Entry]);

impl Columns {
    #[inline(always)]
    pub fn text(&self, i: usize) -> &'static str {
        self.0[i].text
    }

    #[inline(always)]
    pub fn krama(&self, i: usize) -> Option<&'static [i16]> {
        self.0[i].krama
    }
}

/// text -> first index: the texts are searched
#[derive(Debug, Clone, Copy)]
pub struct TextIndex;

impl TextIndex {
    #[inline(never)]
    pub fn find(
        &self,
        text: &str,
        len: usize,
        key: impl Fn(usize) -> &'static str,
    ) -> Option<usize> {
        (0..len).find(|&i| key(i) == text)
    }
}

/// The lookup of the single character kramas
pub type KramaChars = CharIndexTable;

/// `custom_script_chars_arr` of a script: `(text, kind, back_ref)`
#[derive(Debug, Clone, Copy)]
pub struct CustomChars(&'static [(&'static str, Option<ListKind>, Option<i16>)]);

impl CustomChars {
    #[inline]
    pub fn len(&self) -> usize {
        self.0.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    #[inline]
    pub fn text(&self, i: usize) -> &'static str {
        self.0[i].0
    }

    /// Item `i` (panics if out of bounds)
    #[inline]
    pub fn at(&self, i: usize) -> (&'static str, Option<ListKind>, Option<i16>) {
        self.0[i]
    }

    pub fn iter(&self) -> impl Iterator<Item = (&'static str, Option<ListKind>, Option<i16>)> + '_ {
        self.0.iter().copied()
    }
}

/// An entry of a map
#[derive(Debug, Clone, Copy)]
struct Entry {
    text: &'static str,
    krama: Option<&'static [i16]>,
    kind: Option<ListKind>,
    custom_back_ref: i8,
}

/// Adds `entry` to the sorted `entries`, `true` if there was none with its text (else it takes the
/// place of that one)
fn insert(entries: &mut Vec<Entry>, entry: Entry) -> bool {
    match entries.binary_search_by_key(&entry.text, |e| e.text) {
        Ok(i) => {
            entries[i] = entry;
            false
        }
        Err(i) => {
            entries.insert(i, entry);
            true
        }
    }
}

/// `text:krama/krama:kind:custom_back_ref`, the parts after the text may be missing or empty
fn read_entries(entries: &mut Vec<Entry>, text: &'static str, block: u32) {
    for item in list(text, ',') {
        let mut parts = item.split(':');
        let mut part = || parts.next().unwrap_or_default();
        let mut key = String::new();
        decode(part(), block, &mut key);
        let (krama, kind, custom) = (part(), part(), part());
        let entry = Entry {
            text: key.leak(),
            krama: (!krama.is_empty()).then(|| numbers(krama)),
            kind: kind_of(kind),
            custom_back_ref: if custom.is_empty() {
                -1
            } else {
                number(custom) as i8
            },
        };
        insert(entries, entry);
    }
}

/// The map of the sorted `entries`: its transitions are the entries with one more character.
/// `krama_index`: the first krama with a text, for the entries without one of their own.
fn map_table(entries: Vec<Entry>, krama_index: impl Fn(&str) -> Option<usize>) -> MapTable {
    let mut overflow: Vec<&'static [(char, u8)]> = Vec::new();
    let mut compact = Vec::with_capacity(entries.len());
    for entry in &entries {
        let mut next = entries.iter().enumerate().filter_map(|(i, e)| {
            let (head, last) = split_last_char(e.text);
            (head == entry.text && !e.text.is_empty()).then_some((last, i as u8))
        });
        let mut slots = [(CompactMapEntry::NO_CHAR, 0u8); 2];
        let mut used = 0;
        let mut rest = Vec::new();
        for (c, target) in &mut next {
            match u16::try_from(u32::from(c)) {
                Ok(c) if used < slots.len() => {
                    slots[used] = (c, target);
                    used += 1;
                }
                _ => rest.push((c, target)),
            }
        }
        let has_next = used > 0 || !rest.is_empty();
        let krama = entry.krama.unwrap_or_default();
        let kind = if krama.iter().any(|&k| k >= 0) {
            KramaKind::HasOutput
        } else if krama.is_empty() {
            KramaKind::None
        } else {
            KramaKind::PrefixOnly
        };
        compact.push(CompactMapEntry {
            t0_char: slots[0].0,
            t1_char: slots[1].0,
            t0_target: slots[0].1,
            t1_target: slots[1].1,
            overflow_idx: if rest.is_empty() {
                u8::MAX
            } else {
                overflow.push(rest.leak());
                overflow.len() as u8 - 1
            },
            single_krama: match krama {
                &[k] => k as i8,
                _ => -1,
            },
            fallback_krama_idx: match kind {
                KramaKind::None => krama_index(entry.text).map_or(-1, |i| i as i8),
                _ => -1,
            },
            custom_back_ref: entry.custom_back_ref,
            fallback_list_kind: entry.kind,
            flags: kind as u8
                | if has_next {
                    CompactMapEntry::FLAG_HAS_NEXT | CompactMapEntry::FLAG_HAS_TRANS
                } else {
                    0
                }
                | (entry.text.chars().count() as u8) << 4,
        });
    }
    MapTable {
        compact: compact.leak(),
        columns: Columns(entries.leak()),
        overflow: Overflow(overflow.leak()),
    }
}

/// A table of `items`, the first value of a character is kept
fn char_table(block: u32, items: impl Iterator<Item = (Option<char>, u16)>) -> CharIndexTable {
    let mut ascii = Box::new([EMPTY; BLOCK_SIZE]);
    let mut primary_block = Box::new([EMPTY; BLOCK_SIZE]);
    let (mut extra_chars, mut extra_vals) = (Vec::new(), Vec::new());
    for (c, value) in items {
        let Some(c) = c.map(u32::from) else { continue };
        let slot = match c >> 7 {
            0 => &mut ascii[c as usize],
            b if b == block >> 7 => &mut primary_block[c as usize & (BLOCK_SIZE - 1)],
            _ => {
                if let Err(i) = extra_chars.binary_search(&c) {
                    extra_chars.insert(i, c);
                    extra_vals.insert(i, value);
                }
                continue;
            }
        };
        if *slot == EMPTY {
            *slot = value;
        }
    }
    CharIndexTable {
        ascii: Box::leak(ascii),
        primary_block: Box::leak(primary_block),
        primary_block_id: block >> 7,
        extra_chars: extra_chars.leak(),
        extra_vals: extra_vals.leak(),
    }
}

/// The table of the texts of one character of a map and of kramas (`char_table.rs`)
fn combined_chars(
    block: u32,
    map: &MapTable,
    kramas: impl Iterator<Item = &'static str>,
) -> CharIndexTable {
    let skipped = |chars: &'static str| chars.chars().map(|c| (Some(c), SKIP_CHAR_TAG));
    char_table(
        block,
        skipped(" \n\r\t,!@?%")
            .chain((0..map.len()).map(|i| (single_char(map.text(i)), i as u16)))
            .chain(
                kramas
                    .enumerate()
                    .map(|(i, t)| (single_char(t), i as u16 | DIRECT_KRAMA_FLAG)),
            )
            // (`~` is a text of some scripts)
            .chain(skipped("~")),
    )
}

/// The typing map of a script and its characters. Shared by the scripts with the same one, built
/// on its first use (only typing and the options with the typing characters read it).
#[derive(Debug)]
pub struct Typing {
    pub map: MapTable,
    pub chars: CharIndexTable,
}

/// The typing map of a script by its line, none for `Normal`
#[derive(Debug, Clone, Copy)]
pub struct TypingRef(Option<usize>);

impl TypingRef {
    pub fn get(self) -> &'static Typing {
        static TYPING: [OnceBox<Typing>; TYPING_MAPS + 1] =
            [const { OnceBox::new() }; TYPING_MAPS + 1];
        TYPING[self.0.unwrap_or(TYPING_MAPS)].get_or_init(|| {
            let mut entries = Vec::new();
            if let Some(index) = self.0 {
                read_typing_entries(&mut entries, index);
            }
            let normal = get_script_data(ScriptListEnum::Normal as usize);
            let map = map_table(entries, |text| normal.krama_index_of_text(text));
            let chars = combined_chars(DEFAULT_BLOCK, &map, normal.krama_texts().map(|(t, _)| t));
            Box::new(Typing { map, chars })
        })
    }
}

/// `parent entries customs`: the entries are the ones that differ from the typing map `parent`
fn read_typing_entries(entries: &mut Vec<Entry>, index: usize) {
    let mut parts = line(FIRST_TYPING_MAP_LINE + index).split(' ');
    if let Some(parent) = parts.next().filter(|p| !p.is_empty()) {
        read_typing_entries(entries, number(parent) as usize);
    }
    read_entries(entries, parts.next().unwrap_or_default(), 0);
}

fn read_customs(index: usize) -> CustomChars {
    let customs = line(FIRST_TYPING_MAP_LINE + index).split(' ').nth(2);
    CustomChars(
        list(customs.unwrap_or_default(), ',')
            .map(|item| {
                let mut parts = item.split(':');
                let mut part = || parts.next().unwrap_or_default();
                let (text, back_ref) = (part(), part());
                let back_ref = (!back_ref.is_empty()).then(|| number(back_ref));
                (text, kind_of(part()), back_ref)
            })
            .collect::<Vec<_>>()
            .leak(),
    )
}

/// The primary block of the characters of a script without one of its own: Latin Extended
/// Additional, of the romanizations (ṛ ṭ ḍ ṇ ṣ ...)
const DEFAULT_BLOCK: u32 = 0x1e00;

/// `flags block typing_map kramas entries`
fn read_script(index: usize) -> ScriptData {
    let mut parts = line(FIRST_SCRIPT_LINE + index).splitn(5, ' ');
    let mut part = || parts.next().unwrap_or_default();
    let (flags, block, typing, kramas, map) = (part(), part(), part(), part(), part());
    let is_brahmic = flags != "0";
    let block = u32::from_str_radix(block, 16).unwrap_or(0);
    let typing = (!typing.is_empty()).then(|| number(typing) as usize);

    // the krama texts (`KramaMeta` needs them in one text with 8 more bytes after it)
    let mut joined = String::new();
    decode(kramas, block, &mut joined);
    let mut texts: Vec<&str> = joined.split(',').collect();
    let text_of = |i: usize| texts.get(i).copied().unwrap_or_default();
    let (halant, nuqta) = (text_of(KRAMA_HALANT), text_of(KRAMA_NUQTA));
    let mut blob = String::new();
    let mut krama_meta = Vec::with_capacity(texts.len());
    for (i, text) in texts.iter().enumerate() {
        let (mut kind, mut matra, mut krama_flags) = (0, -1, 0);
        if is_brahmic {
            if KRAMA_VOWELS.contains(&i) {
                // a svara, then its mAtrA
                kind = ListKind::Matra as u32;
                if i % 2 == 1 {
                    kind = ListKind::Svara as u32;
                    let is_repeated = i >= 3 && *text == texts[i - 2];
                    matra = if is_repeated {
                        i as i32 - 1
                    } else {
                        i as i32 + 1
                    };
                }
            } else if KRAMA_VYANJANAS.contains(&i) {
                kind = ListKind::Vyanjana as u32;
            }
            if *text == halant {
                krama_flags |= KRAMA_FLAG_HALANT;
            }
            if !nuqta.is_empty() && *text == nuqta {
                krama_flags |= KRAMA_FLAG_NUQTA;
            }
        }
        krama_meta.push(KramaMeta(
            blob.len() as u32
                | (text.len() as u32) << 14
                | kind << 19
                | ((matra + 1) as u32) << 22
                | krama_flags,
        ));
        blob.push_str(text);
    }
    blob.push_str("\0\0\0\0\0\0\0\0");
    let blob: &'static str = blob.leak();
    let krama_meta: &'static [KramaMeta] = krama_meta.leak();
    let text = |i: usize| -> &'static str {
        let km = krama_meta[i];
        &blob[km.text_offset()..km.text_offset() + km.text_len()]
    };
    texts.clear();
    let kramas = || (0..krama_meta.len()).map(text);
    let krama_index = |t: &str| kramas().position(|k| k == t);

    let mut entries = Vec::new();
    read_entries(&mut entries, map, block);
    // The entries on the way to a longer text which are what their text is in the krama texts are
    // left out: here they are added again.
    let mut i = 0;
    while i < entries.len() {
        let (head, _) = split_last_char(entries[i].text);
        if !head.is_empty() && entries.binary_search_by_key(&head, |e| e.text).is_err() {
            let entry = Entry {
                text: head,
                krama: krama_index(head).map(|k| &*Vec::leak(Vec::from([k as i16]))),
                kind: None,
                custom_back_ref: -1,
            };
            // (it goes before this one, which is read again for the ones on the way to it)
            insert(&mut entries, entry);
            i = 0;
            continue;
        }
        i += 1;
    }

    let table_block = if block == 0 { DEFAULT_BLOCK } else { block };
    let map = map_table(entries, krama_index);
    let is_vyanjana = |text: &str| {
        let i = krama_index(text);
        i.is_some_and(|i| krama_meta[i].kind() == Some(ListKind::Vyanjana))
    };
    let (halant, nuqta) = if is_brahmic {
        (text(KRAMA_HALANT), Some(text(KRAMA_NUQTA)))
    } else {
        ("", None)
    };
    let nuqta = nuqta.filter(|n| !n.is_empty());
    let schwa_character = text(KRAMA_SCHWA);
    let char_code = |text: &str| single_char(text).map_or(u32::MAX, u32::from);
    let common_script_attr = CommonScriptAttr {
        script_name: SCRIPTS[index].0,
        script_id: SCRIPTS[index].1,
        text_to_krama_map: map,
        typing: TypingRef(typing),
        custom_script_chars_arr: typing.map_or(CustomChars(&[]), read_customs),
        krama_text_char_lookup: char_table(
            table_block,
            kramas()
                .enumerate()
                .map(|(i, t)| (single_char(t), i as u16)),
        ),
        combined_char_lookup: combined_chars(table_block, &map, kramas()),
        krama_index: TextIndex,
        map_index: TextIndex,
        typing_index: TextIndex,
        custom_index: TextIndex,
        // a sign that is written as a vyanjana + halant but is not one
        dead_consonant_sign_index: (0..map.len()).find(|&i| {
            let single = map.entry(i).single_krama;
            is_brahmic
                && single >= 0
                && krama_meta[single as usize].kind() != Some(ListKind::Vyanjana)
                && map
                    .text(i)
                    .strip_suffix(halant)
                    .is_some_and(|head| single_char(head).is_some() && is_vyanjana(head))
        }),
        krama_text_blob: blob,
        krama_meta,
        joiner: ShortText::of(if is_brahmic { halant } else { schwa_character })
            .unwrap_or_default(),
        halant_char: char_code(halant),
        nuqta_char: char_code(nuqta.unwrap_or_default()),
        usual_chars: OnceBox::new(),
    };
    if is_brahmic {
        ScriptData::Brahmic {
            common_script_attr,
            schwa_property: flags == "2",
            halant,
            nuqta,
        }
    } else {
        ScriptData::Other {
            common_script_attr,
            schwa_character,
        }
    }
}

/// The data of the script `index` (in script list order), decoded on its first use
pub(crate) fn get_script_data(index: usize) -> &'static ScriptData {
    static SCRIPT_DATA: [OnceBox<ScriptData>; SCRIPTS.len()] =
        [const { OnceBox::new() }; SCRIPTS.len()];
    SCRIPT_DATA[index].get_or_init(|| Box::new(read_script(index)))
}

/// A list of texts (eg. the script names of a custom option)
#[derive(Clone, Copy, Debug)]
pub struct TextList(&'static str);

impl TextList {
    pub fn iter(&self) -> impl Iterator<Item = &'static str> + '_ {
        list(self.0, '/')
    }
}

/// The `to_replace` groups of a `direct_replace` rule (lists of krama indexes)
#[derive(Clone, Copy, Debug)]
pub struct ToReplace(&'static [&'static [i16]]);

impl ToReplace {
    pub fn iter(&self) -> impl Iterator<Item = &'static [i16]> + '_ {
        self.0.iter().copied()
    }
}

/// A custom transliteration rule
#[derive(Debug, Clone, Copy)]
pub enum Rule {
    ReplacePrevKramaKeys {
        use_replace: Option<bool>,
        prev: &'static [i16],
        following: &'static [i16],
        replace_with: &'static [i16],
        check_in: Option<CheckInEnum>,
    },
    DirectReplace {
        use_replace: Option<bool>,
        to_replace: ToReplace,
        replace_with: &'static [i16],
        replace_text: Option<&'static str>,
        check_in: Option<CheckInEnum>,
    },
}

/// A custom option: the scripts it applies to and its rules
#[derive(Debug, Clone, Copy)]
pub struct CustomOptionInfo {
    #[allow(dead_code)]
    pub key: &'static str,
    pub from_script_name: Option<TextList>,
    pub from_script_type: Option<CustomOptionScriptTypeEnum>,
    pub to_script_name: Option<TextList>,
    pub to_script_type: Option<CustomOptionScriptTypeEnum>,
    rules: &'static [Rule],
}

impl CustomOptionInfo {
    /// The rules of the option
    pub fn rules(&self) -> impl Iterator<Item = Rule> + '_ {
        self.rules.iter().copied()
    }
}

/// `kind:use_replace:check_in:prev:following:replace_with:to_replace:replace_text`
fn read_rule(text: &'static str) -> Rule {
    let mut parts = text.split(':');
    let mut part = || parts.next().unwrap_or_default();
    let is_direct = part() == "1";
    let use_replace = match part() {
        "1" => Some(false),
        "2" => Some(true),
        _ => None,
    };
    let check_in = match part() {
        "1" => Some(CheckInEnum::Input),
        "2" => Some(CheckInEnum::Output),
        _ => None,
    };
    let (prev, following, replace_with) = (numbers(part()), numbers(part()), numbers(part()));
    if is_direct {
        Rule::DirectReplace {
            use_replace,
            to_replace: ToReplace(list(part(), ',').map(numbers).collect::<Vec<_>>().leak()),
            replace_with,
            replace_text: Some(part()).filter(|t| !t.is_empty()),
            check_in,
        }
    } else {
        Rule::ReplacePrevKramaKeys {
            use_replace,
            prev,
            following,
            replace_with,
            check_in,
        }
    }
}

/// `type:names`
fn read_scripts(text: &'static str) -> (Option<CustomOptionScriptTypeEnum>, Option<TextList>) {
    let (kind, names) = text.split_once(':').unwrap_or_default();
    let kind = match kind {
        "1" => Some(CustomOptionScriptTypeEnum::Brahmic),
        "2" => Some(CustomOptionScriptTypeEnum::Other),
        "3" => Some(CustomOptionScriptTypeEnum::All),
        _ => None,
    };
    (kind, (!names.is_empty()).then_some(TextList(names)))
}

/// In `CustomOptions::KEYS` order, read on the first use (`from to rules`)
pub(crate) fn get_custom_options() -> &'static [CustomOptionInfo] {
    static OPTIONS: OnceBox<Vec<CustomOptionInfo>> = OnceBox::new();
    OPTIONS.get_or_init(|| {
        let options = CustomOptions::KEYS.iter().enumerate().map(|(i, key)| {
            let mut parts = line(FIRST_OPTION_LINE + i).splitn(3, ' ');
            let mut part = || parts.next().unwrap_or_default();
            let (from_script_type, from_script_name) = read_scripts(part());
            let (to_script_type, to_script_name) = read_scripts(part());
            CustomOptionInfo {
                key,
                from_script_name,
                from_script_type,
                to_script_name,
                to_script_type,
                rules: list(part(), ';').map(read_rule).collect::<Vec<_>>().leak(),
            }
        });
        Box::new(options.collect())
    })
}
