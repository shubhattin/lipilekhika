//! The scripts, languages and their aliases. The lists are the ones of the generated
//! `packages/rust/src/scripts.rs`. Rattle has no procedural macros, so [`names`] writes what `strum`
//! derives there.

use core::fmt;
use core::str::FromStr;

/// No script, language or alias has the name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnknownScript;

impl fmt::Display for UnknownScript {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("unknown script or language")
    }
}

impl core::error::Error for UnknownScript {}

/// An enum whose variants have a name: `as_ref` and `Display` give it, `from_str` reads it (the
/// first one that matches, in any ASCII case).
macro_rules! names {
    ($(#[$meta:meta])* pub enum $name:ident { $($variant:ident = $text:literal,)* }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum $name {
            $($variant,)*
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                match self {
                    $($name::$variant => $text,)*
                }
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.pad(self.as_ref())
            }
        }

        impl FromStr for $name {
            type Err = UnknownScript;

            fn from_str(name: &str) -> Result<$name, UnknownScript> {
                $(if name.eq_ignore_ascii_case($text) {
                    return Ok($name::$variant);
                })*
                Err(UnknownScript)
            }
        }
    };
}

names! {
    /// The list of all supported scripts (internal resolved type)
    pub enum ScriptListEnum {
        Devanagari = "Devanagari",
        Telugu = "Telugu",
        Tamil = "Tamil",
        TamilExtended = "Tamil-Extended",
        Bengali = "Bengali",
        Kannada = "Kannada",
        Gujarati = "Gujarati",
        Malayalam = "Malayalam",
        Odia = "Odia",
        Sinhala = "Sinhala",
        Normal = "Normal",
        Romanized = "Romanized",
        Gurumukhi = "Gurumukhi",
        Assamese = "Assamese",
        PurnaDevanagari = "Purna-Devanagari",
        Brahmi = "Brahmi",
        Granth = "Granth",
        Modi = "Modi",
        Sharada = "Sharada",
        Siddham = "Siddham",
        Slp1 = "SLP1",
        HarvardKyoto = "Harvard-Kyoto",
        Itrans = "ITRANS",
        Iast = "IAST",
    }
}
impl ScriptListEnum {
    /// Resolves a canonical `script_list.json` script id to the internal script enum.
    #[inline]
    pub const fn from_id(id: u8) -> Option<Self> {
        match id {
            1 => Some(Self::Devanagari),
            2 => Some(Self::Telugu),
            3 => Some(Self::Tamil),
            4 => Some(Self::TamilExtended),
            5 => Some(Self::Bengali),
            6 => Some(Self::Kannada),
            7 => Some(Self::Gujarati),
            8 => Some(Self::Malayalam),
            9 => Some(Self::Odia),
            10 => Some(Self::Sinhala),
            11 => Some(Self::Normal),
            12 => Some(Self::Romanized),
            13 => Some(Self::Gurumukhi),
            14 => Some(Self::Assamese),
            15 => Some(Self::PurnaDevanagari),
            16 => Some(Self::Brahmi),
            17 => Some(Self::Granth),
            18 => Some(Self::Modi),
            20 => Some(Self::Sharada),
            21 => Some(Self::Siddham),
            22 => Some(Self::Slp1),
            23 => Some(Self::HarvardKyoto),
            24 => Some(Self::Itrans),
            25 => Some(Self::Iast),
            _ => None,
        }
    }
}
names! {
    /// List of all supported scripts, languages and their aliases
    pub enum Script {
        Devanagari = "Devanagari",
        Telugu = "Telugu",
        Tamil = "Tamil",
        TamilExtended = "Tamil-Extended",
        Bengali = "Bengali",
        Kannada = "Kannada",
        Gujarati = "Gujarati",
        Malayalam = "Malayalam",
        Odia = "Odia",
        Sinhala = "Sinhala",
        Normal = "Normal",
        Romanized = "Romanized",
        Gurumukhi = "Gurumukhi",
        Assamese = "Assamese",
        PurnaDevanagari = "Purna-Devanagari",
        Brahmi = "Brahmi",
        Granth = "Granth",
        Modi = "Modi",
        Sharada = "Sharada",
        Siddham = "Siddham",
        Slp1 = "SLP1",
        HarvardKyoto = "Harvard-Kyoto",
        Itrans = "ITRANS",
        Iast = "IAST",
        English = "English",
        Sanskrit = "Sanskrit",
        Hindi = "Hindi",
        Marathi = "Marathi",
        Nepali = "Nepali",
        Punjabi = "Punjabi",
        De = "de",
        Dev = "dev",
        Te = "te",
        Tel = "tel",
        Tam = "tam",
        TamExt = "tam-ext",
        TaExt = "ta-ext",
        Ben = "ben",
        Be = "be",
        Ka = "ka",
        Kan = "kan",
        Gu = "gu",
        Guj = "guj",
        Mal = "mal",
        Or = "or",
        Od = "od",
        Oriya = "oriya",
        Si = "si",
        Sinh = "sinh",
        Sin = "sin",
        En = "en",
        Eng = "eng",
        La = "la",
        Lat = "lat",
        Nor = "nor",
        Norm = "norm",
        Rom = "rom",
        Gur = "gur",
        As_ = "as",
        Slp12 = "slp1",
        Slp = "slp",
        Hk = "hk",
        Itrans2 = "itrans",
        Iast2 = "iast",
        Sa = "sa",
        San = "san",
        Hin = "hin",
        Hi = "hi",
        Mar = "mar",
        Ne = "ne",
        Nep = "nep",
        Pun = "pun",
    }
}
impl Script {
    /// Resolves a canonical `script_list.json` script id to the canonical script variant.
    #[inline]
    pub const fn from_id(id: u8) -> Option<Self> {
        match id {
            1 => Some(Self::Devanagari),
            2 => Some(Self::Telugu),
            3 => Some(Self::Tamil),
            4 => Some(Self::TamilExtended),
            5 => Some(Self::Bengali),
            6 => Some(Self::Kannada),
            7 => Some(Self::Gujarati),
            8 => Some(Self::Malayalam),
            9 => Some(Self::Odia),
            10 => Some(Self::Sinhala),
            11 => Some(Self::Normal),
            12 => Some(Self::Romanized),
            13 => Some(Self::Gurumukhi),
            14 => Some(Self::Assamese),
            15 => Some(Self::PurnaDevanagari),
            16 => Some(Self::Brahmi),
            17 => Some(Self::Granth),
            18 => Some(Self::Modi),
            20 => Some(Self::Sharada),
            21 => Some(Self::Siddham),
            22 => Some(Self::Slp1),
            23 => Some(Self::HarvardKyoto),
            24 => Some(Self::Itrans),
            25 => Some(Self::Iast),
            _ => None,
        }
    }
}
impl From<Script> for ScriptListEnum {
    fn from(lang: Script) -> Self {
        match lang {
            Script::Devanagari => ScriptListEnum::Devanagari,
            Script::Telugu => ScriptListEnum::Telugu,
            Script::Tamil => ScriptListEnum::Tamil,
            Script::TamilExtended => ScriptListEnum::TamilExtended,
            Script::Bengali => ScriptListEnum::Bengali,
            Script::Kannada => ScriptListEnum::Kannada,
            Script::Gujarati => ScriptListEnum::Gujarati,
            Script::Malayalam => ScriptListEnum::Malayalam,
            Script::Odia => ScriptListEnum::Odia,
            Script::Sinhala => ScriptListEnum::Sinhala,
            Script::Normal => ScriptListEnum::Normal,
            Script::Romanized => ScriptListEnum::Romanized,
            Script::Gurumukhi => ScriptListEnum::Gurumukhi,
            Script::Assamese => ScriptListEnum::Assamese,
            Script::PurnaDevanagari => ScriptListEnum::PurnaDevanagari,
            Script::Brahmi => ScriptListEnum::Brahmi,
            Script::Granth => ScriptListEnum::Granth,
            Script::Modi => ScriptListEnum::Modi,
            Script::Sharada => ScriptListEnum::Sharada,
            Script::Siddham => ScriptListEnum::Siddham,
            Script::Slp1 => ScriptListEnum::Slp1,
            Script::HarvardKyoto => ScriptListEnum::HarvardKyoto,
            Script::Itrans => ScriptListEnum::Itrans,
            Script::Iast => ScriptListEnum::Iast,
            Script::English => ScriptListEnum::Normal,
            Script::Sanskrit => ScriptListEnum::Devanagari,
            Script::Hindi => ScriptListEnum::Devanagari,
            Script::Marathi => ScriptListEnum::Devanagari,
            Script::Nepali => ScriptListEnum::Devanagari,
            Script::Punjabi => ScriptListEnum::Gurumukhi,
            Script::De => ScriptListEnum::Devanagari,
            Script::Dev => ScriptListEnum::Devanagari,
            Script::Te => ScriptListEnum::Telugu,
            Script::Tel => ScriptListEnum::Telugu,
            Script::Tam => ScriptListEnum::Tamil,
            Script::TamExt => ScriptListEnum::TamilExtended,
            Script::TaExt => ScriptListEnum::TamilExtended,
            Script::Ben => ScriptListEnum::Bengali,
            Script::Be => ScriptListEnum::Bengali,
            Script::Ka => ScriptListEnum::Kannada,
            Script::Kan => ScriptListEnum::Kannada,
            Script::Gu => ScriptListEnum::Gujarati,
            Script::Guj => ScriptListEnum::Gujarati,
            Script::Mal => ScriptListEnum::Malayalam,
            Script::Or => ScriptListEnum::Odia,
            Script::Od => ScriptListEnum::Odia,
            Script::Oriya => ScriptListEnum::Odia,
            Script::Si => ScriptListEnum::Sinhala,
            Script::Sinh => ScriptListEnum::Sinhala,
            Script::Sin => ScriptListEnum::Sinhala,
            Script::En => ScriptListEnum::Normal,
            Script::Eng => ScriptListEnum::Normal,
            Script::La => ScriptListEnum::Normal,
            Script::Lat => ScriptListEnum::Normal,
            Script::Nor => ScriptListEnum::Normal,
            Script::Norm => ScriptListEnum::Normal,
            Script::Rom => ScriptListEnum::Romanized,
            Script::Gur => ScriptListEnum::Gurumukhi,
            Script::As_ => ScriptListEnum::Assamese,
            Script::Slp12 => ScriptListEnum::Slp1,
            Script::Slp => ScriptListEnum::Slp1,
            Script::Hk => ScriptListEnum::HarvardKyoto,
            Script::Itrans2 => ScriptListEnum::Itrans,
            Script::Iast2 => ScriptListEnum::Iast,
            Script::Sa => ScriptListEnum::Devanagari,
            Script::San => ScriptListEnum::Devanagari,
            Script::Hin => ScriptListEnum::Devanagari,
            Script::Hi => ScriptListEnum::Devanagari,
            Script::Mar => ScriptListEnum::Devanagari,
            Script::Ne => ScriptListEnum::Devanagari,
            Script::Nep => ScriptListEnum::Devanagari,
            Script::Pun => ScriptListEnum::Gurumukhi,
        }
    }
}
/// `(script name, script id)` in `script_list.json` order (= `ScriptListEnum` order).
pub(crate) const SCRIPTS: &[(&str, u8)] = &[
    ("Devanagari", 1),
    ("Telugu", 2),
    ("Tamil", 3),
    ("Tamil-Extended", 4),
    ("Bengali", 5),
    ("Kannada", 6),
    ("Gujarati", 7),
    ("Malayalam", 8),
    ("Odia", 9),
    ("Sinhala", 10),
    ("Normal", 11),
    ("Romanized", 12),
    ("Gurumukhi", 13),
    ("Assamese", 14),
    ("Purna-Devanagari", 15),
    ("Brahmi", 16),
    ("Granth", 17),
    ("Modi", 18),
    ("Sharada", 20),
    ("Siddham", 21),
    ("SLP1", 22),
    ("Harvard-Kyoto", 23),
    ("ITRANS", 24),
    ("IAST", 25),
];
/// `(language name, language id)` in `script_list.json` order.
pub(crate) const LANGS: &[(&str, u8)] = &[
    ("English", 1),
    ("Sanskrit", 2),
    ("Hindi", 3),
    ("Telugu", 4),
    ("Tamil", 5),
    ("Bengali", 6),
    ("Kannada", 7),
    ("Gujarati", 8),
    ("Malayalam", 9),
    ("Odia", 10),
    ("Sinhala", 11),
    ("Marathi", 12),
    ("Nepali", 13),
    ("Punjabi", 14),
    ("Assamese", 15),
];
/// `(language name, script name)` pairs.
pub(crate) const LANG_SCRIPT_MAP: &[(&str, &str)] = &[
    ("Bengali", "Bengali"),
    ("Gujarati", "Gujarati"),
    ("Hindi", "Devanagari"),
    ("Kannada", "Kannada"),
    ("Malayalam", "Malayalam"),
    ("Odia", "Odia"),
    ("Sinhala", "Sinhala"),
    ("Tamil", "Tamil"),
    ("Telugu", "Telugu"),
    ("English", "Normal"),
    ("Sanskrit", "Devanagari"),
    ("Marathi", "Devanagari"),
    ("Nepali", "Devanagari"),
    ("Punjabi", "Gurumukhi"),
    ("Assamese", "Assamese"),
];
/// `(alias, script name)` pairs.
pub(crate) const SCRIPT_ALTERNATES_MAP: &[(&str, &str)] = &[
    ("de", "Devanagari"),
    ("dev", "Devanagari"),
    ("te", "Telugu"),
    ("tel", "Telugu"),
    ("tam", "Tamil"),
    ("tam-ext", "Tamil-Extended"),
    ("ta-ext", "Tamil-Extended"),
    ("ben", "Bengali"),
    ("be", "Bengali"),
    ("ka", "Kannada"),
    ("kan", "Kannada"),
    ("gu", "Gujarati"),
    ("guj", "Gujarati"),
    ("mal", "Malayalam"),
    ("or", "Odia"),
    ("od", "Odia"),
    ("oriya", "Odia"),
    ("si", "Sinhala"),
    ("sinh", "Sinhala"),
    ("sin", "Sinhala"),
    ("en", "Normal"),
    ("eng", "Normal"),
    ("la", "Normal"),
    ("lat", "Normal"),
    ("nor", "Normal"),
    ("norm", "Normal"),
    ("rom", "Romanized"),
    ("gur", "Gurumukhi"),
    ("as", "Assamese"),
    ("slp1", "SLP1"),
    ("slp", "SLP1"),
    ("hk", "Harvard-Kyoto"),
    ("itrans", "ITRANS"),
    ("iast", "IAST"),
    ("sa", "Devanagari"),
    ("san", "Devanagari"),
    ("hin", "Devanagari"),
    ("hi", "Devanagari"),
    ("mar", "Devanagari"),
    ("ne", "Devanagari"),
    ("nep", "Devanagari"),
    ("pun", "Gurumukhi"),
];
