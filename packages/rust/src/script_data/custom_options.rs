use super::blob::{CustomOptionInfo, get_lipi_data};

/// The custom options (their scripts and rules), in `custom_options.json` order (=
/// `CustomOptions::KEYS` order).
#[inline]
pub fn get_custom_options() -> &'static [CustomOptionInfo] {
    &get_lipi_data().custom_options
}

/// The custom option with the `category:option` key `key`.
#[allow(dead_code)]
pub fn get_custom_option(key: &str) -> Option<&'static CustomOptionInfo> {
    get_custom_options().iter().find(|o| o.key == key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec::Vec;

    #[test]
    fn custom_option_keys_match_custom_options_struct() {
        let keys: Vec<&str> = get_custom_options().iter().map(|o| o.key).collect();
        assert_eq!(keys, crate::CustomOptions::KEYS);
    }
}
