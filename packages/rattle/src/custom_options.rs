// The options of the generated `packages/rust/src/custom_options.rs`. Rattle has no procedural macros,
// so the builder that `derive_builder` writes there is written out here.

use alloc::string::{String, ToString};
/// Custom transliteration options struct
///
/// Use [`CustomOptionsBuilder::default`] and `<category>_<option>(bool)` setters, or
/// [`CustomOptions::default`] for all options disabled.
///
/// For a list of supported options visit [Custom Options](https://lipilekhika.in/reference/custom_trans_options/).
///
/// New options can be added in a minor release (`#[non_exhaustive]`): outside this crate it
/// is not built with a struct literal, but with [`CustomOptionsBuilder`],
/// [`CustomOptions::default`] and setting fields, or [`CustomOptions::try_from_pairs`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[allow(non_snake_case)]
#[non_exhaustive]
pub struct CustomOptions {
    ///`all_to_normal:replace_pancham_varga_varna_with_n`
    pub all_to_normal_replace_pancham_varga_varna_with_n: bool,
    ///`brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra`
    pub brahmic_to_brahmic_replace_pancham_varga_varna_with_anusvAra: bool,
    ///`all_to_sinhala:use_conjunct_enabling_halant`
    pub all_to_sinhala_use_conjunct_enabling_halant: bool,
    ///`all_to_normal:remove_virAma_and_double_virAma`
    pub all_to_normal_remove_virAma_and_double_virAma: bool,
    ///`all_to_normal:replace_avagraha_with_a`
    pub all_to_normal_replace_avagraha_with_a: bool,
    ///`normal_to_all:use_typing_chars`
    pub normal_to_all_use_typing_chars: bool,
    ///`all_to_normal:preserve_specific_chars`
    pub all_to_normal_preserve_specific_chars: bool,
    ///`normal_to_brahmic:include_inherent_vowel`
    pub normal_to_brahmic_include_inherent_vowel: bool,
    ///`normal_to_brahmic:keep_ascii_numerals`
    pub normal_to_brahmic_keep_ascii_numerals: bool,
}
/// Returned when [`CustomOptions::try_set`] or [`CustomOptions::get`] is called with an unknown option key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnknownCustomOptionKey;
impl core::fmt::Display for UnknownCustomOptionKey {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("unknown custom transliteration option key")
    }
}
impl core::error::Error for UnknownCustomOptionKey {}
impl CustomOptions {
    /// Number of supported custom options.
    pub const ENTRY_COUNT: usize = 9;
    /// Canonical keys in `custom_options.json` insertion order.
    pub const KEYS: &'static [&'static str] = &[
        "all_to_normal:replace_pancham_varga_varna_with_n",
        "brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra",
        "all_to_sinhala:use_conjunct_enabling_halant",
        "all_to_normal:remove_virAma_and_double_virAma",
        "all_to_normal:replace_avagraha_with_a",
        "normal_to_all:use_typing_chars",
        "all_to_normal:preserve_specific_chars",
        "normal_to_brahmic:include_inherent_vowel",
        "normal_to_brahmic:keep_ascii_numerals",
    ];
    /// Every option enabled (no runtime key lookup).
    #[inline]
    pub const fn all_enabled() -> Self {
        Self {
            all_to_normal_replace_pancham_varga_varna_with_n: true,
            brahmic_to_brahmic_replace_pancham_varga_varna_with_anusvAra: true,
            all_to_sinhala_use_conjunct_enabling_halant: true,
            all_to_normal_remove_virAma_and_double_virAma: true,
            all_to_normal_replace_avagraha_with_a: true,
            normal_to_all_use_typing_chars: true,
            all_to_normal_preserve_specific_chars: true,
            normal_to_brahmic_include_inherent_vowel: true,
            normal_to_brahmic_keep_ascii_numerals: true,
        }
    }
    /// Builds [`CustomOptions`] from a bitmask indexed by [`Self::KEYS`].
    #[inline]
    pub const fn from_bitmask(mask: u32) -> Self {
        Self {
            all_to_normal_replace_pancham_varga_varna_with_n: (mask & 1) != 0,
            brahmic_to_brahmic_replace_pancham_varga_varna_with_anusvAra: (mask & 2) != 0,
            all_to_sinhala_use_conjunct_enabling_halant: (mask & 4) != 0,
            all_to_normal_remove_virAma_and_double_virAma: (mask & 8) != 0,
            all_to_normal_replace_avagraha_with_a: (mask & 16) != 0,
            normal_to_all_use_typing_chars: (mask & 32) != 0,
            all_to_normal_preserve_specific_chars: (mask & 64) != 0,
            normal_to_brahmic_include_inherent_vowel: (mask & 128) != 0,
            normal_to_brahmic_keep_ascii_numerals: (mask & 256) != 0,
        }
    }
    /// Packs enabled options into a bitmask indexed by [`Self::KEYS`].
    #[inline]
    pub const fn as_bitmask(&self) -> u32 {
        let mut mask = 0u32;
        if self.all_to_normal_replace_pancham_varga_varna_with_n {
            mask |= 1;
        }
        if self.brahmic_to_brahmic_replace_pancham_varga_varna_with_anusvAra {
            mask |= 2;
        }
        if self.all_to_sinhala_use_conjunct_enabling_halant {
            mask |= 4;
        }
        if self.all_to_normal_remove_virAma_and_double_virAma {
            mask |= 8;
        }
        if self.all_to_normal_replace_avagraha_with_a {
            mask |= 16;
        }
        if self.normal_to_all_use_typing_chars {
            mask |= 32;
        }
        if self.all_to_normal_preserve_specific_chars {
            mask |= 64;
        }
        if self.normal_to_brahmic_include_inherent_vowel {
            mask |= 128;
        }
        if self.normal_to_brahmic_keep_ascii_numerals {
            mask |= 256;
        }
        mask
    }
    /// Sets an option by its canonical `category:option` key.
    #[inline]
    pub fn try_set(&mut self, key: &str, value: bool) -> Result<(), UnknownCustomOptionKey> {
        match key {
            "all_to_normal:replace_pancham_varga_varna_with_n" => {
                self.all_to_normal_replace_pancham_varga_varna_with_n = value;
                Ok(())
            }
            "brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra" => {
                self.brahmic_to_brahmic_replace_pancham_varga_varna_with_anusvAra = value;
                Ok(())
            }
            "all_to_sinhala:use_conjunct_enabling_halant" => {
                self.all_to_sinhala_use_conjunct_enabling_halant = value;
                Ok(())
            }
            "all_to_normal:remove_virAma_and_double_virAma" => {
                self.all_to_normal_remove_virAma_and_double_virAma = value;
                Ok(())
            }
            "all_to_normal:replace_avagraha_with_a" => {
                self.all_to_normal_replace_avagraha_with_a = value;
                Ok(())
            }
            "normal_to_all:use_typing_chars" => {
                self.normal_to_all_use_typing_chars = value;
                Ok(())
            }
            "all_to_normal:preserve_specific_chars" => {
                self.all_to_normal_preserve_specific_chars = value;
                Ok(())
            }
            "normal_to_brahmic:include_inherent_vowel" => {
                self.normal_to_brahmic_include_inherent_vowel = value;
                Ok(())
            }
            "normal_to_brahmic:keep_ascii_numerals" => {
                self.normal_to_brahmic_keep_ascii_numerals = value;
                Ok(())
            }
            _ => Err(UnknownCustomOptionKey),
        }
    }
    /// Reads an option by its canonical `category:option` key.
    #[inline]
    pub fn get(&self, key: &str) -> Result<bool, UnknownCustomOptionKey> {
        match key {
            "all_to_normal:replace_pancham_varga_varna_with_n" => {
                Ok(self.all_to_normal_replace_pancham_varga_varna_with_n)
            }
            "brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra" => {
                Ok(self.brahmic_to_brahmic_replace_pancham_varga_varna_with_anusvAra)
            }
            "all_to_sinhala:use_conjunct_enabling_halant" => {
                Ok(self.all_to_sinhala_use_conjunct_enabling_halant)
            }
            "all_to_normal:remove_virAma_and_double_virAma" => {
                Ok(self.all_to_normal_remove_virAma_and_double_virAma)
            }
            "all_to_normal:replace_avagraha_with_a" => {
                Ok(self.all_to_normal_replace_avagraha_with_a)
            }
            "normal_to_all:use_typing_chars" => Ok(self.normal_to_all_use_typing_chars),
            "all_to_normal:preserve_specific_chars" => {
                Ok(self.all_to_normal_preserve_specific_chars)
            }
            "normal_to_brahmic:include_inherent_vowel" => {
                Ok(self.normal_to_brahmic_include_inherent_vowel)
            }
            "normal_to_brahmic:keep_ascii_numerals" => {
                Ok(self.normal_to_brahmic_keep_ascii_numerals)
            }
            _ => Err(UnknownCustomOptionKey),
        }
    }
    /// Fixed-size array of canonical key/value pairs (`&opts.as_entries()` for a slice).
    #[inline]
    pub fn as_entries(&self) -> [(&'static str, bool); Self::ENTRY_COUNT] {
        [
            (
                "all_to_normal:replace_pancham_varga_varna_with_n",
                self.all_to_normal_replace_pancham_varga_varna_with_n,
            ),
            (
                "brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra",
                self.brahmic_to_brahmic_replace_pancham_varga_varna_with_anusvAra,
            ),
            (
                "all_to_sinhala:use_conjunct_enabling_halant",
                self.all_to_sinhala_use_conjunct_enabling_halant,
            ),
            (
                "all_to_normal:remove_virAma_and_double_virAma",
                self.all_to_normal_remove_virAma_and_double_virAma,
            ),
            (
                "all_to_normal:replace_avagraha_with_a",
                self.all_to_normal_replace_avagraha_with_a,
            ),
            (
                "normal_to_all:use_typing_chars",
                self.normal_to_all_use_typing_chars,
            ),
            (
                "all_to_normal:preserve_specific_chars",
                self.all_to_normal_preserve_specific_chars,
            ),
            (
                "normal_to_brahmic:include_inherent_vowel",
                self.normal_to_brahmic_include_inherent_vowel,
            ),
            (
                "normal_to_brahmic:keep_ascii_numerals",
                self.normal_to_brahmic_keep_ascii_numerals,
            ),
        ]
    }
    /// Builds a hash map from canonical option keys (supports any `FromIterator<(String, bool)>` map, e.g. hashbrown or std).
    #[inline]
    pub fn to_options_map<M>(&self) -> M
    where
        M: FromIterator<(String, bool)>,
    {
        self.as_entries()
            .iter()
            .copied()
            .map(|(key, enabled)| (key.to_string(), enabled))
            .collect()
    }
    /// Builds [`CustomOptions`] from any map-like `(key, enabled)` source.
    ///
    /// Accepts `hashbrown::HashMap`, `std::collections::HashMap`,
    /// iterators of pairs, and other collections via [`IntoIterator`].
    pub fn try_from_map<M, K, V>(map: M) -> Result<Self, UnknownCustomOptionKey>
    where
        M: IntoIterator<Item = (K, V)>,
        K: AsRef<str>,
        V: core::borrow::Borrow<bool>,
    {
        let mut options = Self::default();
        for (key, enabled) in map {
            options.try_set(key.as_ref(), *enabled.borrow())?;
        }
        Ok(options)
    }
    /// Builds [`CustomOptions`] from a list of `(key, enabled)` pairs.
    #[inline]
    pub fn try_from_pairs<I, S>(pairs: I) -> Result<Self, UnknownCustomOptionKey>
    where
        I: IntoIterator<Item = (S, bool)>,
        S: AsRef<str>,
    {
        Self::try_from_map(pairs)
    }
    /// Builds [`CustomOptions`] from an optional map-like source.
    #[inline]
    pub fn try_from_optional_map<M, K, V>(
        map: Option<M>,
    ) -> Result<Option<Self>, UnknownCustomOptionKey>
    where
        M: IntoIterator<Item = (K, V)>,
        K: AsRef<str>,
        V: core::borrow::Borrow<bool>,
    {
        map.map(Self::try_from_map).transpose()
    }
}
/// Builds [`CustomOptions`], an option that is not set is off.
#[derive(Debug, Clone, Copy, Default)]
pub struct CustomOptionsBuilder(CustomOptions);

impl CustomOptionsBuilder {
    /// `all_to_normal:replace_pancham_varga_varna_with_n`
    pub fn all_to_normal_replace_pancham_varga_varna_with_n(mut self, value: bool) -> Self {
        self.0.all_to_normal_replace_pancham_varga_varna_with_n = value;
        self
    }

    /// `brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra`
    pub fn brahmic_to_brahmic_replace_pancham_varga_varna_with_anusvAra(mut self, value: bool) -> Self {
        self.0.brahmic_to_brahmic_replace_pancham_varga_varna_with_anusvAra = value;
        self
    }

    /// `all_to_sinhala:use_conjunct_enabling_halant`
    pub fn all_to_sinhala_use_conjunct_enabling_halant(mut self, value: bool) -> Self {
        self.0.all_to_sinhala_use_conjunct_enabling_halant = value;
        self
    }

    /// `all_to_normal:remove_virAma_and_double_virAma`
    pub fn all_to_normal_remove_virAma_and_double_virAma(mut self, value: bool) -> Self {
        self.0.all_to_normal_remove_virAma_and_double_virAma = value;
        self
    }

    /// `all_to_normal:replace_avagraha_with_a`
    pub fn all_to_normal_replace_avagraha_with_a(mut self, value: bool) -> Self {
        self.0.all_to_normal_replace_avagraha_with_a = value;
        self
    }

    /// `normal_to_all:use_typing_chars`
    pub fn normal_to_all_use_typing_chars(mut self, value: bool) -> Self {
        self.0.normal_to_all_use_typing_chars = value;
        self
    }

    /// `all_to_normal:preserve_specific_chars`
    pub fn all_to_normal_preserve_specific_chars(mut self, value: bool) -> Self {
        self.0.all_to_normal_preserve_specific_chars = value;
        self
    }

    /// `normal_to_brahmic:include_inherent_vowel`
    pub fn normal_to_brahmic_include_inherent_vowel(mut self, value: bool) -> Self {
        self.0.normal_to_brahmic_include_inherent_vowel = value;
        self
    }

    /// `normal_to_brahmic:keep_ascii_numerals`
    pub fn normal_to_brahmic_keep_ascii_numerals(mut self, value: bool) -> Self {
        self.0.normal_to_brahmic_keep_ascii_numerals = value;
        self
    }

    pub fn build(self) -> CustomOptions {
        self.0
    }
}
