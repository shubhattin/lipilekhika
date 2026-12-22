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
/// The vocalic r and l
const KRAMA_VOCALIC: core::ops::RangeInclusive<usize> = 37..=44;

/// The items of a list, separated by one ASCII character. It is an iterator, of its own type and
/// not generic so that there is one copy of its code: no item for an empty text, and `field` (an
/// empty text after the last one) for the parts of a record.
#[derive(Clone, Copy)]
struct Items {
    rest: Option<&'static str>,
    separator: u8,
}

fn items(text: &'static str, separator: u8) -> Items {
    Items {
        rest: Some(text).filter(|t| !t.is_empty()),
        separator,
    }
}

impl Iterator for Items {
    type Item = &'static str;

    #[inline(never)]
    fn next(&mut self) -> Option<&'static str> {
        let text = self.rest?;
        let end = text.bytes().position(|b| b == self.separator);
        let (item, rest) = match end {
            // SAFETY: the byte at `i` is ASCII (every separator is): a character of its own.
            Some(i) => unsafe { (text.get_unchecked(..i), Some(text.get_unchecked(i + 1..))) },
            None => (text, None),
        };
        self.rest = rest;
        Some(item)
    }
}

impl Items {
    fn field(&mut self) -> &'static str {
        self.next().unwrap_or_default()
    }

    /// The text after the items read so far
    fn remaining(self) -> &'static str {
        self.rest.unwrap_or_default()
    }

    /// Item `index`, an empty text if there is none
    fn at(mut self, index: usize) -> &'static str {
        for _ in 0..index {
            self.next();
        }
        self.field()
    }
}

fn line(index: usize) -> &'static str {
    items(DATA, b'\n').at(index)
}

fn number(text: &str) -> i16 {
    text.bytes().fold(0, |n, b| match b {
        b'-' => -1, // the only negative number is -1
        _ if n < 0 => n,
        _ => n * 10 + i16::from(b - b'0'),
    })
}

#[inline(never)]
fn numbers(text: &'static str) -> &'static [i16] {
    let mut numbers = Vec::new();
    for item in items(text, b'/') {
        numbers.push(number(item));
    }
    numbers.leak()
}

/// `0` for an empty text (none)
fn digit(text: &str) -> u8 {
    text.bytes().next().map_or(0, |b| b - b'0')
}

fn kind_of(text: &str) -> Option<ListKind> {
    match digit(text) {
        1 => Some(ListKind::Anya),
        2 => Some(ListKind::Vyanjana),
        3 => Some(ListKind::Matra),
        4 => Some(ListKind::Svara),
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

/// Appends the decoded `text` (of a script whose block starts at `block`, `0`: not encoded)
///
/// A character of the block is a printable ASCII one, without `",'/:\` and the two that start
/// something longer: `~` + one of the characters that are not as common, and `` ` `` + a
/// character that is not of the block. The first two lines are the places in the block of these
/// characters, in order.
fn decode(text: &str, block: u32, out: &mut String) {
    let is_place = |c: &u8| !b"\"',/:\\`~".iter().any(|n| n == c);
    let of_block = |offsets: usize, c: char| {
        let Some(c) = u8::try_from(c)
            .ok()
            .filter(|c| c.is_ascii_graphic() && is_place(c))
        else {
            return c;
        };
        let place = (b'!'..c).filter(is_place).count();
        let offset = number(items(line(offsets), b',').at(place));
        char::from_u32(block + offset as u32).unwrap_or_default()
    };
    let mut chars = text.chars();
    while let Some(mut c) = chars.next() {
        if block != 0 {
            c = match c {
                '`' => chars.next().unwrap_or(c),
                '~' => of_block(1, chars.next().unwrap_or(c)),
                _ => of_block(0, c),
            };
        }
        out.push(c);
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
    for item in items(text, b',') {
        let mut parts = items(item, b':');
        let mut key = String::new();
        decode(parts.field(), block, &mut key);
        let (krama, kind, custom) = (parts.field(), parts.field(), parts.field());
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
                | (entry.text.chars().fold(0, |n, _| n + 1)) << 4,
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
    let mut parts = items(line(FIRST_TYPING_MAP_LINE + index), b' ');
    let parent = parts.field();
    if !parent.is_empty() {
        read_typing_entries(entries, digit(parent) as usize);
    }
    read_entries(entries, parts.field(), 0);
}

fn read_customs(index: usize) -> CustomChars {
    let mut customs = Vec::new();
    for item in items(items(line(FIRST_TYPING_MAP_LINE + index), b' ').at(2), b',') {
        let mut parts = items(item, b':');
        let (text, back_ref) = (parts.field(), parts.field());
        let back_ref = (!back_ref.is_empty()).then(|| number(back_ref));
        customs.push((text, kind_of(parts.field()), back_ref));
    }
    CustomChars(customs.leak())
}

/// The primary block of the characters of a script without one of its own: Latin Extended
/// Additional, of the romanizations (ṛ ṭ ḍ ṇ ṣ ...)
const DEFAULT_BLOCK: u32 = 0x1e00;

/// `flags block typing_map kramas entries` (flags: `0` not a brahmic script, `1`, `2` with the schwa
/// property, `3` and `4` the same without letters for the vocalic r and l)
fn read_script(index: usize) -> ScriptData {
    let mut parts = items(line(FIRST_SCRIPT_LINE + index), b' ');
    let (flags, block, typing) = (digit(parts.field()), parts.field(), parts.field());
    let is_brahmic = flags != 0;
    let block = u32::from_str_radix(block, 16).unwrap_or(0);
    let typing = (!typing.is_empty()).then(|| digit(typing) as usize);

    // The texts of the kramas, in one text with 8 more bytes after them (for `krama_text_blob`)
    let mut blob = String::new();
    let mut krama_meta = Vec::new();
    for text in items(parts.field(), b',') {
        let start = blob.len();
        decode(text, block, &mut blob);
        krama_meta.push(KramaMeta(
            start as u32 | ((blob.len() - start) as u32) << 14,
        ));
    }
    blob.push_str("\0\0\0\0\0\0\0\0");
    let blob: &'static str = blob.leak();
    let text_of = |km: KramaMeta| -> &'static str {
        &blob[km.text_offset()..km.text_offset() + km.text_len()]
    };
    let text = |krama_meta: &[KramaMeta], i: usize| text_of(krama_meta[i]);
    let (halant, nuqta, schwa_character) = (
        text(&krama_meta, KRAMA_HALANT),
        text(&krama_meta, KRAMA_NUQTA),
        text(&krama_meta, KRAMA_SCHWA),
    );
    let halant = if is_brahmic { halant } else { "" };
    let nuqta = Some(nuqta).filter(|n| is_brahmic && !n.is_empty());
    if is_brahmic {
        for i in 0..krama_meta.len() {
            let text_i = text(&krama_meta, i);
            // (a svara, then its mAtrA)
            let is_svara = i % 2 == 1;
            let (kind, matra) = if KRAMA_VYANJANAS.contains(&i) {
                (ListKind::Vyanjana as u32, 0)
            } else if !KRAMA_VOWELS.contains(&i) {
                (0, 0)
            } else if !is_svara {
                (ListKind::Matra as u32, 0)
            } else if i >= 3 && text_i == text(&krama_meta, i - 2) {
                // the same svara again: it has the first mAtrA
                (ListKind::Svara as u32, i as u32)
            } else {
                (ListKind::Svara as u32, i as u32 + 2)
            };
            let mut bits = kind << 19 | matra << 22;
            if text_i == halant {
                bits |= KRAMA_FLAG_HALANT;
            }
            if Some(text_i) == nuqta {
                bits |= KRAMA_FLAG_NUQTA;
            }
            krama_meta[i].0 |= bits;
        }
    }
    let krama_meta: &'static [KramaMeta] = krama_meta.leak();
    let kramas = || krama_meta.iter().map(|&km| text_of(km));
    let krama_index = |t: &str| kramas().position(|k| k == t);

    let mut entries = Vec::new();
    read_entries(&mut entries, parts.remaining(), block);
    // The entries which are what their text is in the krama texts are left out: here they are added
    // again. These are the kramas of more than one character...
    let add = |entries: &mut Vec<Entry>, text: &'static str| {
        let is_new = entries.binary_search_by_key(&text, |e| e.text).is_err();
        if is_new {
            let entry = Entry {
                text,
                krama: krama_index(text).map(|k| &*Vec::leak(Vec::from([k as i16]))),
                kind: None,
                custom_back_ref: -1,
            };
            insert(entries, entry);
        }
        is_new
    };
    for (i, text) in kramas().enumerate() {
        // (Tamil ரு is ர + ு, not the vocalic r)
        let is_read = flags <= 2 || !KRAMA_VOCALIC.contains(&i);
        if is_read && !split_last_char(text).0.is_empty() {
            add(&mut entries, text);
        }
    }
    // ...and the starts of longer texts
    let mut i = 0;
    while i < entries.len() {
        let (head, _) = split_last_char(entries[i].text);
        // (a new one goes before this one, which is read again for the ones on the way to it)
        i = if !head.is_empty() && add(&mut entries, head) {
            0
        } else {
            i + 1
        };
    }

    let table_block = if block == 0 { DEFAULT_BLOCK } else { block };
    let map = map_table(entries, krama_index);
    let is_vyanjana = |text: &str| {
        let i = krama_index(text);
        i.is_some_and(|i| krama_meta[i].kind() == Some(ListKind::Vyanjana))
    };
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
        utf8_kramas: OnceBox::new(),
        utf16_kramas: OnceBox::new(),
    };
    if is_brahmic {
        ScriptData::Brahmic {
            common_script_attr,
            schwa_property: flags % 2 == 0,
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
        items(self.0, b'/')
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
    let mut parts = items(text, b':');
    let is_direct = digit(parts.field()) == 1;
    let use_replace = match digit(parts.field()) {
        0 => None,
        n => Some(n == 2),
    };
    let check_in = match digit(parts.field()) {
        1 => Some(CheckInEnum::Input),
        2 => Some(CheckInEnum::Output),
        _ => None,
    };
    let prev = numbers(parts.field());
    let following = numbers(parts.field());
    let replace_with = numbers(parts.field());
    if is_direct {
        let mut to_replace = Vec::new();
        for group in items(parts.field(), b',') {
            to_replace.push(numbers(group));
        }
        Rule::DirectReplace {
            use_replace,
            to_replace: ToReplace(to_replace.leak()),
            replace_with,
            replace_text: Some(parts.field()).filter(|t| !t.is_empty()),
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
    let mut parts = items(text, b':');
    let kind = match digit(parts.field()) {
        1 => Some(CustomOptionScriptTypeEnum::Brahmic),
        2 => Some(CustomOptionScriptTypeEnum::Other),
        3 => Some(CustomOptionScriptTypeEnum::All),
        _ => None,
    };
    let names = parts.field();
    (kind, (!names.is_empty()).then_some(TextList(names)))
}

/// In `CustomOptions::KEYS` order, read on the first use (`from to rules`)
pub(crate) fn get_custom_options() -> &'static [CustomOptionInfo] {
    static OPTIONS: OnceBox<Vec<CustomOptionInfo>> = OnceBox::new();
    OPTIONS.get_or_init(|| {
        let mut options = Vec::new();
        for (i, key) in CustomOptions::KEYS.iter().enumerate() {
            let mut parts = items(line(FIRST_OPTION_LINE + i), b' ');
            let (from_script_type, from_script_name) = read_scripts(parts.field());
            let (to_script_type, to_script_name) = read_scripts(parts.field());
            let mut rules = Vec::new();
            for rule in items(parts.remaining(), b';') {
                rules.push(read_rule(rule));
            }
            options.push(CustomOptionInfo {
                key,
                from_script_name,
                from_script_type,
                to_script_name,
                to_script_type,
                rules: rules.leak(),
            });
        }
        Box::new(options)
    })
}
