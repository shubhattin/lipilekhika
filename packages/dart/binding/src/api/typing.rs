use flutter_rust_bridge::frb;

/// Default time in milliseconds after which the context will be cleared automatically.
#[frb(sync)]
pub fn default_auto_context_clear_time_ms() -> u64 {
    lipilekhika::typing::DEFAULT_AUTO_CONTEXT_CLEAR_TIME_MS
}

/// Default value for using native numerals while typing.
#[frb(sync)]
pub fn default_use_native_numerals() -> bool {
    lipilekhika::typing::DEFAULT_USE_NATIVE_NUMERALS
}

/// Default value for including inherent vowels while typing.
#[frb(sync)]
pub fn default_include_inherent_vowel() -> bool {
    lipilekhika::typing::DEFAULT_INCLUDE_INHERENT_VOWEL
}

/// Options for configuring a typing context (its functions are in `direct.rs`).
#[frb(dart_metadata = ("freezed"))]
pub struct TypingContextOptions {
    /// The time in milliseconds after which the context will be cleared automatically.
    pub auto_context_clear_time_ms: u64,
    /// Use native numerals in transliteration/typing.
    pub use_native_numerals: bool,
    /// Include inherent vowels (schwa character) in transliteration/typing.
    pub include_inherent_vowel: bool,
}

impl Default for TypingContextOptions {
    fn default() -> Self {
        Self {
            auto_context_clear_time_ms: lipilekhika::typing::DEFAULT_AUTO_CONTEXT_CLEAR_TIME_MS,
            use_native_numerals: lipilekhika::typing::DEFAULT_USE_NATIVE_NUMERALS,
            include_inherent_vowel: lipilekhika::typing::DEFAULT_INCLUDE_INHERENT_VOWEL,
        }
    }
}

/// Type of a character in a script's list.
#[frb(dart_metadata = ("freezed"))]
pub enum ListType {
    Anya,
    Vyanjana,
    Matra,
    Svara,
}

impl From<&lipilekhika::typing::ListType> for ListType {
    fn from(lt: &lipilekhika::typing::ListType) -> Self {
        match lt {
            lipilekhika::typing::ListType::Anya => ListType::Anya,
            lipilekhika::typing::ListType::Vyanjana => ListType::Vyanjana,
            lipilekhika::typing::ListType::Matra => ListType::Matra,
            lipilekhika::typing::ListType::Svara => ListType::Svara,
        }
    }
}

/// An item in the typing data map.
#[frb(dart_metadata = ("freezed"))]
pub struct TypingDataMapItem {
    /// The displayed character/text in the target script.
    pub text: String,
    /// Type of the character (anya, vyanjana, matra, svara).
    pub list_type: ListType,
    /// List of input key sequences that produce this character.
    pub mappings: Vec<String>,
}

/// Result containing typing data for a script.
#[frb(dart_metadata = ("freezed"))]
pub struct ScriptTypingDataMap {
    /// Mappings for common characters across scripts.
    pub common_krama_map: Vec<TypingDataMapItem>,
    /// Mappings for script-specific characters.
    pub script_specific_krama_map: Vec<TypingDataMapItem>,
}

/// Returns the typing data map for a script.
///
/// # Arguments
/// * `script` - The script/language name to get the typing data map for.
///
/// # Returns
/// The typing data map for the script.
///
/// # Errors
/// Returns an error if the script name is invalid or is 'Normal' (English).
#[frb(sync)]
pub fn get_script_typing_data_map(script: String) -> Result<ScriptTypingDataMap, String> {
    let script = super::parse_script("script", &script)?;
    let data = lipilekhika::typing::get_script_typing_data_map(script);

    Ok(ScriptTypingDataMap {
        common_krama_map: data
            .common_krama_map
            .into_iter()
            .map(|(text, list_type, mappings)| TypingDataMapItem {
                text,
                list_type: ListType::from(&list_type),
                mappings,
            })
            .collect(),
        script_specific_krama_map: data
            .script_specific_krama_map
            .into_iter()
            .map(|(text, list_type, mappings)| TypingDataMapItem {
                text,
                list_type: ListType::from(&list_type),
                mappings,
            })
            .collect(),
    })
}

/// An item in the krama data.
#[frb(dart_metadata = ("freezed"))]
pub struct KramaDataItem {
    /// The displayed character in the target script.
    pub character_text: String,
    /// Type of the character (anya, vyanjana, matra, svara).
    pub list_type: ListType,
}

/// Returns the krama data for a script (character + type pairs).
///
/// Used for comparing character sets between scripts. Each script's krama array
/// has a 1:1 correspondence at the same indices, making it useful for side-by-side
/// comparison of characters across Brahmic scripts.
///
/// # Arguments
/// * `script` - The script/language name to get krama data for.
///
/// # Returns
/// List of (character_text, list_type) items.
///
/// # Errors
/// Returns an error if the script name is invalid or is 'Normal' (English).
#[frb(sync)]
pub fn get_script_krama_data(script: String) -> Result<Vec<KramaDataItem>, String> {
    let script = super::parse_script("script", &script)?;
    let data = lipilekhika::typing::get_script_krama_data(script);

    Ok(data
        .into_iter()
        .map(|(text, list_type)| KramaDataItem {
            character_text: text,
            list_type: ListType::from(&list_type),
        })
        .collect())
}

/// Returns every text a script reads when converting from it, with the other spellings of its
/// characters (`R^i` beside `RRi` in ITRANS, `x` for क्ष).
///
/// The texts which are only a step towards a longer one are included too (`O` of ITRANS, on
/// the way to `OM`), so to get the other spellings of a text keep the ones which convert to the
/// same text as it.
///
/// # Errors
/// Returns an error if the script name is invalid.
#[frb(sync)]
pub fn get_script_input_texts(script: String) -> Result<Vec<String>, String> {
    let script = super::parse_script("script", &script)?;
    Ok(lipilekhika::typing::get_script_input_texts(script))
}
