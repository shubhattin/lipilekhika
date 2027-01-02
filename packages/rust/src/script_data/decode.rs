//! Reading the script data: `src/generated/script_data.txt`, written by `bun run make-script-data`
//! (`write_js_script_data` of `make_output_script_data.ts`) in the encoding that the JS package
//! embeds too.
//!
//! A script is decoded and its lookup tables are built on its first use, and never freed (a few KB
//! per script). The lines are, in this order: the alphabet and its two lists of offsets, a script
//! each, a typing map each and a custom option each.

use alloc::boxed::Box;
use alloc::string::String;
use alloc::vec::Vec;
use once_cell::race::OnceBox;

use super::char_table::{CharIndexTable, DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG};
use super::script_data::{
    CustomChar, Entry, KRAMA_HALANT, KRAMA_NUQTA, KRAMA_SCHWA, KRAMAS, ListKind, Map, ScriptData,
    TypingMap,
};
use crate::custom_options::CustomOptions;
use crate::scripts::{SCRIPTS, ScriptListEnum};

const DATA: &str = include_str!("../generated/script_data.txt");

const FIRST_SCRIPT: usize = 3;
const FIRST_TYPING_MAP: usize = FIRST_SCRIPT + SCRIPTS.len();
const TYPING_MAPS: usize = 7;
const FIRST_OPTION: usize = FIRST_TYPING_MAP + TYPING_MAPS;

fn line(index: usize) -> &'static str {
    static LINES: OnceBox<Vec<&'static str>> = OnceBox::new();
    let lines = LINES.get_or_init(|| Box::new(DATA.split('\n').collect()));
    lines.get(index).copied().unwrap_or_default()
}

/// The items of a list, none for an empty text
fn items(text: &'static str, separator: char) -> impl Iterator<Item = &'static str> {
    text.split(separator).filter(move |_| !text.is_empty())
}

/// The fields of a record (at most 5), a missing one is empty
fn fields(text: &'static str, separator: char) -> [&'static str; 5] {
    let mut fields = text.split(separator);
    [(); 5].map(|_| fields.next().unwrap_or_default())
}

/// The list of one krama, empty if there is none (`-1`)
pub fn one_krama(krama: i16) -> &'static [i16] {
    static ONE_KRAMA: [i16; 0x80] = {
        let mut kramas = [0; 0x80];
        let mut i = 0;
        while i < 0x80 {
            kramas[i] = i as i16;
            i += 1;
        }
        kramas
    };
    let i = krama as usize;
    ONE_KRAMA.get(i..).map_or(&[], |rest| &rest[..1])
}

/// A list of kramas
fn kramas(text: &'static str) -> &'static [i16] {
    let mut kramas = items(text, '/').map(|k| k.parse().unwrap_or(-1));
    match (kramas.next(), kramas.next()) {
        (None, _) => &[],
        (Some(-1), None) => &[-1],
        (Some(krama), None) => one_krama(krama),
        (Some(first), Some(second)) => {
            Vec::leak([first, second].into_iter().chain(kramas).collect())
        }
    }
}

fn kind_of(text: &str) -> ListKind {
    match text {
        "1" => ListKind::Anya,
        "2" => ListKind::Vyanjana,
        "3" => ListKind::Matra,
        "4" => ListKind::Svara,
        _ => ListKind::None,
    }
}

/// The kind of a text which is read as `kramas`
fn kind_of_kramas(kramas: &[i16]) -> ListKind {
    let read = kramas.iter().filter(|&&krama| krama != -1);
    let mut kinds = read.map(|&krama| ListKind::of_krama(krama));
    let has = |kind| kinds.clone().any(|k| k == kind);
    match () {
        _ if has(ListKind::Matra) && has(ListKind::Vyanjana) => ListKind::Anya,
        _ if has(ListKind::None) => kinds.next_back().unwrap_or_default(),
        _ => kinds.next().unwrap_or_default(),
    }
}

fn single_char(text: &str) -> Option<char> {
    let (head, last) = split_last_char(text)?;
    head.is_empty().then_some(last)
}

/// `text` without its last character, and that character
fn split_last_char(text: &str) -> Option<(&str, char)> {
    let mut chars = text.chars();
    let last = chars.next_back()?;
    Some((chars.as_str(), last))
}

/// A text of a script whose block starts at `block` (`0`: it is not encoded): a character of the
/// block is one of the alphabet, or `~` and one, and `` ` `` is before a character which is not
fn decode(text: &'static str, block: u32) -> &'static str {
    static OFFSETS: OnceBox<[[u8; 0x80]; 2]> = OnceBox::new();
    if block == 0 {
        return text;
    }
    let [common, others] = OFFSETS.get_or_init(|| {
        // (`0xff`: not in the alphabet)
        let mut offsets = [[0xff; 0x80]; 2];
        for (offsets, list) in offsets.iter_mut().zip([1, 2]) {
            for (c, offset) in line(0).bytes().zip(items(line(list), ',')) {
                offsets[usize::from(c)] = offset.parse().unwrap_or(0xff);
            }
        }
        Box::new(offsets)
    });
    let of_block = |offsets: &[u8; 0x80], c: char| match offsets.get(c as usize) {
        Some(&offset) if offset != 0xff => char::from_u32(block + u32::from(offset)).unwrap_or(c),
        _ => c,
    };
    let mut decoded = String::with_capacity(text.len() * 3);
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        decoded.push(match c {
            '`' => chars.next().unwrap_or(c),
            '~' => of_block(others, chars.next().unwrap_or(c)),
            _ => of_block(common, c),
        });
    }
    decoded.leak()
}

/// The entries of a map in the order of their texts
type Entries = Vec<Entry>;

/// Adds an entry, it takes the place of one with the same text
fn insert(entries: &mut Entries, entry: Entry) {
    match entries.binary_search_by(|e| e.text.cmp(entry.text)) {
        Ok(i) => entries[i] = entry,
        Err(i) => entries.insert(i, entry),
    }
}

fn has(entries: &Entries, text: &str) -> bool {
    entries.binary_search_by(|e| e.text.cmp(text)).is_ok()
}

/// Adds `text:krama/krama:kind:custom,...`, the parts after the text may be missing or empty
fn read_entries(entries: &mut Entries, text: &'static str, block: u32) {
    for item in items(text, ',') {
        let [text, krama, kind, custom, _] = fields(item, ':');
        let entry = Entry {
            text: decode(text, block),
            krama: kramas(krama),
            has_krama: !krama.is_empty(),
            kind: kind_of(kind),
            next: Vec::new(),
            custom: custom.parse().ok(),
        };
        insert(entries, entry);
    }
}

/// The kramas of a script by their texts
struct KramaIndex<'a>(Vec<(&'a str, i16)>);

impl<'a> KramaIndex<'a> {
    /// (first index wins)
    fn of(krama_texts: &[&'a str]) -> KramaIndex<'a> {
        let mut index: Vec<(&str, i16)> = Vec::with_capacity(krama_texts.len());
        for (i, &text) in krama_texts.iter().enumerate() {
            if let Err(at) = index.binary_search_by(|(t, _)| (*t).cmp(text)) {
                index.insert(at, (text, i as i16));
            }
        }
        KramaIndex(index)
    }

    fn get(&self, text: &str) -> Option<i16> {
        let at = self.0.binary_search_by(|(t, _)| (*t).cmp(text)).ok()?;
        Some(self.0[at].1)
    }
}

/// - `krama_texts`: of the script the texts are in (`Normal` for the keys of a typing map)
fn build_map(mut entries: Entries, krama_texts: &[&'static str], block: u32) -> Map {
    let krama_index = KramaIndex::of(krama_texts);
    let mut chars = CharIndexTable::new(block);
    // blank spaces and punctuation
    for c in " \n\r\t,!@?%".chars() {
        chars.add(c, SKIP_CHAR_TAG);
    }
    // Reconstruct trie transitions (`entry.next`) in a single O(n) pass over the sorted entries.
    // `path` is a monotonic stack of open ancestor prefixes: popping until `entries[parent].text`
    // equals `head` (entry text minus its last char) directly links each entry to its immediate
    // parent without hash lookups, since lexicographic order guarantees a prefix always precedes
    // all of its extensions.
    let mut path: Vec<usize> = Vec::new();
    for i in 0..entries.len() {
        let text = entries[i].text;
        let Some((head, last)) = split_last_char(text) else {
            continue;
        };
        if !entries[i].has_krama {
            entries[i].krama = krama_index.get(text).map_or(&[], one_krama);
        }
        if entries[i].kind == ListKind::None {
            entries[i].kind = kind_of_kramas(entries[i].krama);
        }
        if head.is_empty() {
            chars.add(last, i as u16);
        }
        while let Some(&parent) = path.last() {
            if entries[parent].text == head {
                entries[parent].next.push((last, i as u16));
                break;
            }
            path.pop();
        }
        path.push(i);
    }
    for (i, c) in krama_texts.iter().map(|text| single_char(text)).enumerate() {
        if let Some(c) = c {
            chars.add(c, i as u16 | DIRECT_KRAMA_FLAG);
        }
    }
    // (a letter in some romanization schemes)
    chars.add('~', SKIP_CHAR_TAG);
    Map { entries, chars }
}

/// The block of the characters of a script without one of its own: Latin Extended Additional, of
/// the romanizations (ṛ ṭ ḍ ṇ ṣ ...)
const DEFAULT_BLOCK: u32 = 0x1e00;
/// The vocalic r and l
const KRAMA_VOCALIC: core::ops::RangeInclusive<usize> = 37..=44;

/// `flags block typing_map kramas entries` (flags: `0` not a brahmic script, `1`, `2` with the
/// schwa property, `3` and `4` the same without letters for the vocalic r and l)
fn read_script(index: usize) -> ScriptData {
    let [flags, block, typing_map, krama_texts, map] = fields(line(FIRST_SCRIPT + index), ' ');
    let is_brahmic = flags != "0";
    let block = u32::from_str_radix(block, 16).unwrap_or(0);
    let krama_texts: Vec<&'static str> = decode(krama_texts, block).split(',').collect();
    let brahmic_text = |krama: i16| {
        if is_brahmic {
            krama_texts[krama as usize]
        } else {
            ""
        }
    };
    let halant = brahmic_text(KRAMA_HALANT);

    let krama_index = KramaIndex::of(&krama_texts);
    let mut entries = Entries::new();
    read_entries(&mut entries, map, block);
    // To keep `script_data.txt` small (~15 KB), the generator omits two kinds of entries that can
    // be reconstructed losslessly here:
    // 1. Multi-character krama texts (e.g. `kh`, `ai`) whose map entry simply points to their own
    //    krama index — except vocalic r/l (`KRAMA_VOCALIC`) on scripts with flags `3`/`4` (like
    //    Tamil, where ரு is two separate letters ர + ு, not vocalic ऋ).
    // 2. Intermediate ancestor prefixes of longer entries (e.g. `a` before `ai`, or `kS` before
    //    `kSh`), needed so the character-by-character trie walk can reach the longer entry.
    let add = |entries: &mut Entries, text: &'static str| {
        let krama = krama_index.get(text);
        let entry = Entry {
            text,
            krama: krama.map_or(&[], one_krama),
            has_krama: krama.is_some(),
            kind: ListKind::None,
            next: Vec::new(),
            custom: None,
        };
        insert(entries, entry);
    };
    for (i, &text) in krama_texts.iter().enumerate() {
        // (Tamil ரு is ர + ு, not the vocalic r)
        let is_read = matches!(flags, "0" | "1" | "2") || !KRAMA_VOCALIC.contains(&i);
        if is_read && text.chars().nth(1).is_some() && !has(&entries, text) {
            add(&mut entries, text);
        }
    }
    // ...and the starts of longer texts
    let texts: Vec<&'static str> = entries.iter().map(|e| e.text).collect();
    for mut text in texts {
        while let Some((head, _)) = split_last_char(text)
            && !head.is_empty()
            && !has(&entries, head)
        {
            add(&mut entries, head);
            text = head;
        }
    }

    let block = if block == 0 { DEFAULT_BLOCK } else { block };
    let map = build_map(entries, &krama_texts, block);
    // (`read_usual` does not check the krama indexes)
    let is_krama = |&krama: &i16| krama == -1 || (0..KRAMAS as i16).contains(&krama);
    assert!(
        krama_texts.len() == KRAMAS && map.entries.iter().all(|e| e.krama.iter().all(is_krama)),
        "{}: a krama index is out of range",
        SCRIPTS[index].0
    );
    let mut krama_chars = CharIndexTable::new(block);
    for (i, text) in krama_texts.iter().enumerate() {
        if let Some(c) = single_char(text) {
            krama_chars.add(c, i as u16);
        }
    }
    let is_vyanjana = |krama: i16| ListKind::of_krama(krama) == ListKind::Vyanjana;
    let is_dead_consonant_sign = |e: &Entry| {
        let consonant = e.text.strip_suffix(halant).and_then(single_char);
        matches!(e.krama, &[krama] if e.has_krama && !is_vyanjana(krama))
            && consonant.is_some_and(|c| is_vyanjana(krama_chars.get(c) as i16))
    };
    ScriptData {
        script_name: SCRIPTS[index].0,
        script: ScriptListEnum::from_id(SCRIPTS[index].1).expect("a script of the list"),
        is_brahmic,
        schwa_property: matches!(flags, "2" | "4"),
        halant,
        nuqta: brahmic_text(KRAMA_NUQTA),
        joiner: if is_brahmic {
            halant
        } else {
            krama_texts[KRAMA_SCHWA as usize]
        },
        dead_consonant_sign: map
            .entries
            .iter()
            .position(is_dead_consonant_sign)
            .filter(|_| is_brahmic),
        map,
        krama_texts,
        krama_chars,
        typing_map: typing_map.parse().ok(),
        usual_chars: OnceBox::new(),
        utf8_kramas: OnceBox::new(),
        utf16_kramas: OnceBox::new(),
    }
}

/// The data of a script, decoded on its first use
#[inline]
pub fn get_script_data(script: ScriptListEnum) -> &'static ScriptData {
    static SCRIPT_DATA: [OnceBox<ScriptData>; SCRIPTS.len()] =
        [const { OnceBox::new() }; SCRIPTS.len()];
    let index = script as usize;
    SCRIPT_DATA[index].get_or_init(|| Box::new(read_script(index)))
}

/// `parent entries customs`: the entries are the ones that differ from the typing map `parent`
fn read_typing_entries(entries: &mut Entries, index: usize) {
    let [parent, own, ..] = fields(line(FIRST_TYPING_MAP + index), ' ');
    if let Ok(parent) = parent.parse() {
        read_typing_entries(entries, parent);
    }
    read_entries(entries, own, 0);
}

/// The typing map of a script (with no keys for `Normal`), built on its first use: only typing and
/// the options with the typing characters read it
pub fn get_typing_map(script_data: &ScriptData) -> &'static TypingMap {
    static TYPING_MAP_DATA: [OnceBox<TypingMap>; TYPING_MAPS + 1] =
        [const { OnceBox::new() }; TYPING_MAPS + 1];
    let index = script_data.typing_map;
    TYPING_MAP_DATA[index.unwrap_or(TYPING_MAPS)].get_or_init(|| {
        let mut entries = Entries::new();
        let mut customs = Vec::new();
        if let Some(index) = index {
            read_typing_entries(&mut entries, index);
            let [_, _, custom_chars, ..] = fields(line(FIRST_TYPING_MAP + index), ' ');
            for item in items(custom_chars, ',') {
                let [text, key, kind, ..] = fields(item, ':');
                customs.push(CustomChar {
                    text,
                    kind: kind_of(kind),
                    key: key.parse().ok(),
                });
            }
        }
        let normal = get_script_data(ScriptListEnum::Normal);
        let map = build_map(entries, &normal.krama_texts, DEFAULT_BLOCK);
        Box::new(TypingMap { map, customs })
    })
}

/// A rule of a custom option, on kramas
#[derive(Debug, Clone, Copy)]
pub enum Rule {
    /// Checked in the input: `prev` that comes before any one of `following`
    ReplacePrevKramaKeys {
        prev: &'static [i16],
        following: &'static [i16],
        replace_with: &'static [i16],
    },
    /// Checked in the output, after every krama that is written: any one of `to_replace`.
    /// `replace_text` (if it is not empty) is written instead of `replace_with`.
    DirectReplace {
        to_replace: &'static [i16],
        replace_with: &'static [i16],
        replace_text: &'static str,
    },
}

/// A custom option: the scripts it applies to and its rules
#[derive(Debug)]
pub struct CustomOptionInfo {
    from: &'static str,
    to: &'static str,
    pub rules: Vec<Rule>,
}

impl CustomOptionInfo {
    pub fn is_for(&self, from: &ScriptData, to: &ScriptData) -> bool {
        // script names and types
        let is_for_script = |list: &'static str, script_data: &ScriptData| {
            let script_type = if script_data.is_brahmic {
                "brahmic"
            } else {
                "other"
            };
            let mut names = items(list, '/');
            names.any(|name| [script_data.script_name, script_type, "all"].contains(&name))
        };
        is_for_script(self.from, from) && is_for_script(self.to, to)
    }
}

/// The custom options, in `CustomOptions::KEYS` order: `from to rules`
pub fn get_custom_options() -> &'static [CustomOptionInfo] {
    static OPTIONS: OnceBox<Vec<CustomOptionInfo>> = OnceBox::new();
    OPTIONS.get_or_init(|| {
        let options = (0..CustomOptions::KEYS.len()).map(|i| {
            let [from, to, rules, ..] = fields(line(FIRST_OPTION + i), ' ');
            let rules = items(rules, ';').map(|rule| match fields(rule, ':') {
                ["prev", prev, following, replace_with, _] => Rule::ReplacePrevKramaKeys {
                    prev: kramas(prev),
                    following: kramas(following),
                    replace_with: kramas(replace_with),
                },
                [_, to_replace, replace_with, replace_text, _] => Rule::DirectReplace {
                    to_replace: kramas(to_replace),
                    replace_with: kramas(replace_with),
                    replace_text,
                },
            });
            CustomOptionInfo {
                from,
                to,
                rules: rules.collect(),
            }
        });
        Box::new(options.collect())
    })
}
