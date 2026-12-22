# Changelog

## rust-lib@2.0.0 (Unreleased)

- Transliteration in half the time (criterion: `11.8` → `5.4 ms`, multi-thread `2.95` → `1.47 ms`) and faster typing (`26.3` → `20.9 ms`, into Tamil-Extended about 2.7×): one table per script with everything the loop has to know about each usual character, output written through registers with 8-byte stores and no branch on what the item before was, and fast paths for Tamil-Extended as the target
- New `transliterate_utf16(&[u16], ...)`: reads and writes UTF-16 directly, for languages whose strings are UTF-16 (the JavaScript, Kotlin, Python and Dart bindings use it: a conversion to UTF-8 and back took longer than the transliteration). For typing there are `TypingContext::take_key_input_char_utf16`, which counts what to delete in UTF-16 units, and `last_diff_text`
- `Other → Other` (between Normal, Romanized, IAST, ITRANS, Harvard-Kyoto and SLP1) in less than half the time
- New feature `compact-data`: embeds the script data as compact text (15 KB instead of the 84 KB of `lipi_data.bin`) and builds the tables of a script on its first use, for builds whose size matters more than their first call. The WASM module of the npm package is built with it. The behaviour is the same
- The generic path (custom rules, from Tamil-Extended, the options with the typing characters) is about half the code it was
- Smaller `lipi_data.bin` (v4, `225.8 → 81.8 KiB`, −64%): shared typing maps, compact SoA map columns, inline single-krama encoding, dropped `list_meta`, and WASM size reductions (`lipilekhika.wasm` `365 → 188 KB` raw, `96.6 → 74.0 KB` gzip) with no steady-state performance regression
- New `typing::get_script_input_texts(script)`: returns every input token a script recognizes, including alternate spellings (e.g., ITRANS `R^i` for `RRi`)
- Faster transliteration (~2.1×, 25.3 → 11.9 ms; multi-thread 5.7 → 2.8 ms) and typing (~2.0×, 112 → 56.8 ms) via combined char tables, inline compact trie, flat krama metadata, packed 3-byte context, and zero-cursor streaming fast paths ([#247](https://github.com/shubhattin/lipilekhika/pull/247))
- Script data is read in place: `lipi_data.bin` now holds every lookup table in the layout the engine uses, so loading a script decodes nothing and builds no tables (first call 24,960 allocations / 1.72 MB → 5 / 17 KB, ~2.4 → ~0.1 ms; WASM gzip 108 → 96 KB). `bincode` is no longer a dependency
- **Breaking:** `ScriptData` (returned by `preload_script_data`) no longer implements `Serialize` / `Deserialize`, and its fields are now views into the embedded data (`Vec` fields `krama_text_arr`, `list`, and `text_to_krama_map` have been removed, and `String` fields are now `&'static str`). Use it only to preload a script
- **Breaking:** big-endian targets are no longer supported (embedded data is read in place as little-endian; big-endian builds fail at compile time)
- Faster typing (~2.2×, 57.3 → 25.6 ms): `TypingContext` resumes from a checkpoint before the last unsettled token instead of transliterating the whole word again on every key, and diffs the output 8 bytes at a time. Faster transliteration (~6%, 11.9 → 11.2 ms): a streaming `Other → Other` fast path (IAST / ITRANS / HK / SLP1 / Normal pairs), Brahmic-first char lookup and a 3-byte UTF-8 fast path for the Indic blocks ([#252](https://github.com/shubhattin/lipilekhika/pull/252))

## rust-lib@1.2.0

- New scripts: the standard romanization schemes **IAST** (`iast`), **ITRANS** (`itrans`), **Harvard-Kyoto** (`hk`) and **SLP1** (`slp1`, `slp`) ([#135](https://github.com/shubhattin/lipilekhika/issues/135)). They follow the tables of [vidyut-lipi](https://github.com/ambuda-org/vidyut): `e` / `o` are the long ए / ओ (the short ones of other languages are written `e` / `o` too), nuqta letters in its forms (IAST `q` क़, ITRANS `.D` ड़, HK `z2` ज़, SLP1 `k0` क़). IAST reads capital letters (`Kṛṣṇa`, `RĀMA`) and the ISO 15919 forms (`ṁ`, `r̥`); ITRANS reads its alternate spellings (`aa`, `R^i`, `chh`, `x`, `GY`, ...). IAST `oṁ` is ॐ like `oṃ`. Between two romanizations, one of them a standard scheme, ॐ is read only at the start of a word: IAST `logoṃ` (लोगों) is SLP1 `logoM`, SLP1 `jAUM` (जाऊं) is IAST `jāūṃ`
- `~` in the input is read where the input script has it as a letter (Harvard-Kyoto / SLP1 candrabindu, ITRANS `~N`), it was always passed through
- Faster: transliteration by about 7%, typing by 1 to 4% (`cargo bench`). Internal: the transliteration core is split into smaller functions and modules, no behaviour change

## rust-lib@1.1.3

- New custom transliteration options `normal_to_brahmic:include_inherent_vowel` (`kamal` -> `कमल`, default `कमल्`) and `normal_to_brahmic:keep_ascii_numerals` (`2025` stays `2025`, default `२०२५`), from Normal / Romanized to Brahmic scripts: the `include_inherent_vowel` and `use_native_numerals: false` typing options, now for transliteration too
- The generated script data is now committed (`src/generated/lipi_data.bin`, `src/scripts.rs`, `src/custom_options.rs`): no build script anymore, the crate can be installed directly from GitHub (`tag = "rust-lib@v<version>"`) and is published without `--no-verify --allow-dirty` (#141)
- All script data and custom option rules are embedded as a single bincode blob, the script list is compiled in as constants
- No more `[build-dependencies]` (`serde_json`, `syn`, `quote`, `prettyplease`): code generation moved to the unpublished `lipilekhika-datagen` crate
- Performance Improvements in #140
- Typing: standalone mAtrA keys (`.A`, `.LR`, ... and intermediate states like `.L`) no longer attach to the previous vyanjana or emit the raw input: `k.L` -> `क्ळ`, `k.LR` -> `क्ॢ` (`कळ`, `कॢ` with inherent vowel)
- Fix: Tamil-Extended superscripts moved after a following independent vowel: `ghaA` -> `க⁴ஆ` (was `கஆ⁴`) ([#150](https://github.com/shubhattin/lipilekhika/pull/150))
- Fix: halant of a consonant placed after the next character for custom script characters, prefix-only keys and ASCII digits: `kqq` -> `क्q` (was `कq्`), `kc` -> `क्c`, `k0` -> `क्0` (with `useNativeNumerals: false`); typing `k.h` -> `क्` (was `क््`) ([#156](https://github.com/shubhattin/lipilekhika/pull/156))
- Fix: Tamil-Extended Vedic svara + superscript without a mAtrA read back correctly: `க॒²` -> `ख॒` (was `क॒²`), `க்²ரு॑²` -> `खृ॑` (was `ख्रु॑²`); typing a svara after `RR` / `LRR` / `MM` goes before the superscript: `RR'` -> `ரூ॑²` ([#156](https://github.com/shubhattin/lipilekhika/pull/156))
- Fix: Romanized `sh` (not followed by `h`) is `s` + `h`: `sha` -> `स्ह` (was `shअ`); typing into Romanized: `shh`, `chh`, `sh^` at the start of a word (`shhaShTha` -> `ṣaṣṭha`), `aiI` / `auU` -> `aiī` / `auū` (was `aaa`), `.ai` / `.L` while typed -> `ai` / `ḷ` (was `aaa` / `aḷ`) ([#156](https://github.com/shubhattin/lipilekhika/pull/156))
- Fix: Gurumukhi `ੜ੍` (prefix of `ੜ੍ਹ`) no longer gets an inherent vowel going to Normal / Romanized: `ੜ੍ਕ` -> `r̤ka` (was `r̤aka`) ([#154](https://github.com/shubhattin/lipilekhika/issues/154))
- Fix: Sharada A1 / u1 / U1 mAtrAs (`𑇋𑆳` `𑇋𑆶` `𑇋𑆷`) are read back as A1 / u1 / U1: Sharada `𑆑𑇋𑆳` -> Purna-Devanagari `कऻ` (was `का`), Brahmi `𑀓𑀹`. Scripts without a distinct form are unchanged (`का`) ([#154](https://github.com/shubhattin/lipilekhika/issues/154))
- Fix: alternate keys fall back to the plain key where a script has no own form: Gujarati writes `D1` (ॾ) as `ડ` (was `ડ઼`, which reads back as `ड़`) ([#154](https://github.com/shubhattin/lipilekhika/issues/154))
- Fix: Sinhala `ඥ` is `ज्ञ` (was `ञ्ज`) and `ඟ` (ṅga) is mapped to `ङ्ग` (was passed through) ([#154](https://github.com/shubhattin/lipilekhika/issues/154))
- Fix: Sinhala conjunct with al-lakuna + ZWJ (`ක්‍ෂ`) keeps its halant going to Normal / Romanized: `kSha` (was `kaSha`) ([#161](https://github.com/shubhattin/lipilekhika/issues/161))
- Typing: Brahmi `.A1` (Bhattiprolu AA) after a vyanjana: `k.A1` -> `𑀓𑁆𑀹` (was `𑀓𑁆𑀸𑁧`) ([#154](https://github.com/shubhattin/lipilekhika/issues/154))
- Fix: Brahmi Bhattiprolu AA (`𑀹`) after a consonant is read as a mAtrA going to Normal / Romanized: `𑀓𑀹` -> `kA` (was `kaA`) ([#154](https://github.com/shubhattin/lipilekhika/issues/154))
- Typing: `.a1` types the a1 mAtrA: Purna-Devanagari `k.a1` -> `क्ऺ`, Sharada `k.a1` -> `𑆑𑇀𑇋` (was `क्१`, `𑆑𑇀𑇑`). Scripts without an a1 mAtrA type it as `.a` ([#163](https://github.com/shubhattin/lipilekhika/issues/163))
- Fix: Sinhala touching letters (ZWJ + al-lakuna, `ක‍්ව`) are read as a halant: `ක‍්ව` -> `kva` / `क्व` (was `ka‍va` / `क‍्व`, with an inherent vowel and the ZWJ copied) ([#164](https://github.com/shubhattin/lipilekhika/issues/164))
- Typing data map (`getScriptTypingDataMap` / `get_script_typing_data_map`): keys whose character a script lacks (empty text) are no longer listed, eg. `.a1` in Devanagari and `.h` in Romanized ([#163](https://github.com/shubhattin/lipilekhika/issues/163))
- Fix: Tamil-Extended read back with more than one Vedic svara, or a halant + svara, before the superscript: `க॒॑⁴` -> `घ॒॑` (was `क॒॑⁴`), `க்॒²` -> `ख्॒` (was `क्॒²`), `ரு॒॑²` -> `ऋ॒॑` ([#158](https://github.com/shubhattin/lipilekhika/issues/158))
- Fix: Tamil-Extended `ல்ரு²` / `ல்ரூ²` read back as `लृ` / `लॄ` (was `ल्रु²` / `ल्रू²`), also after a consonant (`க்ல்ரு²` -> `क्लृ`) and with a Vedic svara ([#159](https://github.com/shubhattin/lipilekhika/issues/159))
- Fix: Malayalam chillu letters (`ൿ ൺ ൻ ർ ൽ ൾ`) are dead consonants: Malayalam -> Normal `കൻ` -> `kan` (was `kana`), -> Devanagari `कन्` (was `कन`); typing takes no virama and no vowel sign after them: `.n` -> `ൻ` (was `ൻ്`), `k.n` -> `ക്ൻ` (was `ക്ൻ്`), `.ke` -> `ൿഎ` (was `ൿെ`), so the chillu keys are `.k .N .n .r .l .L` (`.na` is now `ൻഅ`). A virama typed after a chillu is kept: `ൻ്റ` is `.n.hrz` (`.nrz` gives `ൻറ`, `nrz` gives `ന്റ`). The typing data map lists the chillus as `anya` (was `vyanjana`) ([#160](https://github.com/shubhattin/lipilekhika/issues/160))
- Fix: typing an empty key changes nothing and returns the current `context_length` (was 0), typing a long run of letters without a space takes linear time (each key re-transliterated the whole run: 20k keys took ~30 s, now ~0.1 s) ([#171](https://github.com/shubhattin/lipilekhika/pull/171))
- Fix: native characters that were wrong or not read: Sinhala candrabindu is `ඁ` (was the Gujarati `ઁ`), the Granth / Modi abbreviation signs were swapped (Granth `॰`, Modi `𑙃`); now read: Bengali / Assamese khanda ta `ৎ` (`উৎসব` -> `उत्सब`), Bengali ZWJ + hasanta (`র‍্যাব` -> `ryAba`), Malayalam dot reph `ൎ`, old style chillus (virama + ZWJ, `അവന്‍` -> `avan`) and `ൔ ൕ ൖ`, Sinhala `ඦ` (`ञ्ज`), Gurumukhi `ਲ਼` (U+0A33), Devanagari `ॲ`, Telugu / Kannada nakaara pollu `ౝ ೝ`; Brahmi writes its own dandas `𑁇 𑁈` (was `।` `॥`, still read); text written by earlier versions with the old Sinhala / Granth characters is still read ([#172](https://github.com/shubhattin/lipilekhika/pull/172))
- Fix: decomposed (NFD / NFC) text is read like the precomposed characters: two-part vowel signs as their parts (Malayalam `കൊ` as ക + െ + ാ -> `को`, was `केा`; also Odia, Telugu, Sinhala, Tamil `ஔ`, Siddham), Gurumukhi `ਸ਼` as ਸ + ਼ (`शाम`, was `स़ाम`), Romanized letters with combining marks (`a` + U+0304 -> `आ`); Romanized reads IAST `ṃ` and `ḹ`: `saṃskṛtam` -> `संस्कृतम्` ([#173](https://github.com/shubhattin/lipilekhika/pull/173))
- Fix: Tamil `ம்` is the anusvAra only after a consonant, vowel or vowel sign, elsewhere (start of a word, after a halant, digit or sign) `म्`: `ஸாத்ம்ய` -> `सात्म्य` (was `सात्ंय`); Tamil-Extended `ல்ல்ரி²` -> `लॢ` (was `ल्ऌ`); Sinhala touching letters with `all_to_normal:preserve_specific_chars`: `ක‍්ව` -> `kva` (was `ka.qva`); output options apply inside one match: Romanized `sha` -> `ස්‍හ` with `all_to_sinhala:use_conjunct_enabling_halant` (was `ස්හ`), Sinhala `ඟ ඦ` -> `nga nja` with `all_to_normal:replace_pancham_varga_varna_with_n` (was `Gga Jja`) ([#173](https://github.com/shubhattin/lipilekhika/pull/173))
- Typing: `yz` types य़ / য় and य़ is `yz` in Normal / Romanized (was `y`, read back as य / য: `সময়` -> `samayza`); `aiI` / `auU` type ऍ ऑ (Devanagari, Purna-Devanagari, Gujarati, Sinhala); `.ai` / `.au` type ै ौ (input was dropped); `x` is a key of its own: `#x` -> `#क्ष्` (was `꣬ष्`) ([#174](https://github.com/shubhattin/lipilekhika/pull/174))
- `get_all_options` is empty for a same-script pair (`Hindi` -> `Sanskrit`); `get_script_typing_data_map` lists the keys read from the Normal krama (`m` म, `sh` श, `0` ०) and has no empty `q` item ([#174](https://github.com/shubhattin/lipilekhika/pull/174))
- Fix: the `brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra` option works on the letters read, not on single input characters: Tamil-Extended `ந்ரு²த்ய` stays `नृत्य` (was `ंत्य`, the ृ written `்ரு²` starts with the halant character), and a nasal + halant + vyanjana written as one letter (Sinhala `ඟ` `ඳ`) or with the ZWJ before the al-lakuna (`ඞ‍්ග`) is replaced like the spelled out one: `ඳ` -> `ंद` (was `न्द`); `all_to_sinhala:use_conjunct_enabling_halant` adds no ZWJ next to a ZWJ / ZWNJ already in the text (`क्‍ष` -> `ක්‍ෂ`, was a double ZWJ) ([#181](https://github.com/shubhattin/lipilekhika/issues/181))
- Fix: typing a long run of consonants with `include_inherent_vowel` takes linear time (each key re-transliterated the whole run: 16k keys took ~20 s in JS) ([#181](https://github.com/shubhattin/lipilekhika/issues/181))
- Fix: decomposed (NFD) Romanized is read like the precomposed letters also where the base of a letter could continue the letter before it: `kaī` (`i` + U+0304) -> `कई` (was `कै` + a stray U+0304), `kḥ` (`h` + U+0323) -> `क्ः` (was `ख्` + U+0323); a ZWJ / ZWNJ is not written in Normal / Romanized and does not end the syllable: `क्‍ष`, `क‍्ष`, `र‍्य` -> `kSha`, `kSha`, `rya` (were `k‍Sha`, `ka‍Sha`, `ra‍ya`), in every script (only Bengali `র‍্য` was read) ([#182](https://github.com/shubhattin/lipilekhika/issues/182))
- Fix: characters that were not read: Gurumukhi tippi `ੰ` is the anusvAra (`ਪੰਜਾਬੀ` -> `पंजाबी` / `paMjAbI`, was `पੰजाबी`) and addak `ੱ` doubles the vyanjana after it (`ਪੱਤਰ` -> `पत्तर`, `ਮੱਖਣ` -> `मक्खण`, was `पੱतर`), Tamil `ஂ` is the anusvAra (`அஂ` -> `अं`), the Telugu nukta `఼` (`క఼` -> `क़`), the historic Telugu tsa / dza `ౘ` `ౙ` as `చ` `జ` and Malayalam TTTA `ഺ` (alveolar ṯa) as `ത`. All are only read: the anusvAra is written as bindi `ਂ` / `ம்`, a doubled vyanjana with the halant, a Telugu vyanjana with the nukta as the plain one ([#183](https://github.com/shubhattin/lipilekhika/issues/183))
- `CustomOptions` is `#[non_exhaustive]`: new options can be added without breaking code. Outside the crate it is built with `CustomOptionsBuilder`, `CustomOptions::default()` and setting fields, or `CustomOptions::try_from_pairs` (a struct literal no longer compiles)
- `UnknownCustomOptionKey` implements `Display` and `core::error::Error` (works with `?` into `Box<dyn Error>`) ([#185](https://github.com/shubhattin/lipilekhika/issues/185))
- `rust-version` is 1.88 (was 1.85, the crate uses let chains, stable since 1.88) ([#180](https://github.com/shubhattin/lipilekhika/issues/180))
- Normal: the candra vowels ऍ ऑ (and their mAtrAs ॅ ॉ) are `aiI` / `auU`, the typing keys (were `ai` / `au`, the same as ऐ औ): `हॉटल` -> `hauUTala` -> `हॉटल` (was `hauTala` -> `हौटल`). Sinhala ඇ ඈ are the same vowels, `ඇයි` -> `aiIyi` (was `aiyi`, which reads back as `ඓයි`). In a script without them Normal `aiI` is ai (ঐ, was ঐঈ), typing too; typing `kaiI` into Romanized shows `kê` (was `kaiī`) ([#186](https://github.com/shubhattin/lipilekhika/issues/186))
- Odia `ଯ` is read as the plain ya: `ଯାତ୍ରା` -> `यात्रा` / `yAtrA` (was `य़ात्रा` / `yzAtrA`). Written as before: `य` -> `ୟ`, `य़` -> `ଯ` ([#186](https://github.com/shubhattin/lipilekhika/issues/186))
- Typing data map (`get_script_typing_data_map`): lists every key, also the ones that type several characters: `x` -> `क्ष` ([#186](https://github.com/shubhattin/lipilekhika/issues/186))

## rust-lib@v1.1.2

- Add `no_std` support
- Now the `typing` module has `std` feature which can be enabled to have automatic context clear logic.
- Now 9x faster over the JS version (previosuly 7x, ~63ms -> ~51ms)
- The wasm build is also smaller (as no `std` bloat)
- **Major Change** :- Now Custom Options are accepted via a struct (CustomOptions) instead of of a HashMap.

## rust-lib@1.1.0

- Performance improvements (60%)
- Instroduces a major **Breaking Change**
- `get_normalised_script` function removed.

### Script enums

- The input script/language/alias are now a enum
- This also means that now we dont return the `Result` as the only error that was there was about script parsing.

## rust-lib@1.0.8

- Performance improvements in transliteration and typing emulation

## rust-lib@v1.0.7

- Use `HashMap` for faster Performance instead of Sorted array + Binary Search lookup

## rust-lib@v1.0.6

- Added normal capital letters for Romanized to allow capital letter typing
- Add **Major Performance Improvements** in rust version

## rust-lib@v1.0.5

- Added more typing alternatives for Romanized Capital letter forms like aa^ besides A^

## rust-lib@v1.0.4

- Added `get_script_krama_data`
- Added `context_length` to `TypingDiff`
- Replaced `HashMap<String, u8>` with `Vec<String>` in `ScriptListData` for `scripts` and `langs`
- Preserve `custom_options.json` order by filtering in that key order in `get_all_options`

## rust-lib@v1.0.3

- added a new function `get_schwa_status_for_script` to get the schwa deletion characteristic of the script provided.
- added
  - `get_use_native_numerals`
  - `get_include_inherent_vowel`
  - `get_normalized_script`

## rust-lib@v1.0.2

- _New Mappings_ for Romanized
- ऋ -> ṛ
- ढ़ ड़ -> r̤ha r̤a
