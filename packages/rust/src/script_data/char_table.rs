const BLOCK_BITS: u32 = 7;
pub(super) const BLOCK_SIZE: usize = 1 << BLOCK_BITS;
const BLOCK_MASK: usize = BLOCK_SIZE - 1;
pub const EMPTY: u16 = u16::MAX;
#[cfg(not(feature = "compact-data"))]
pub const EMPTY_U8: u8 = u8::MAX;
/// Tag in `combined_char_lookup` for passthrough skip characters (`' '`, `'\n'`, `,`, etc.).
pub const SKIP_CHAR_TAG: u16 = u16::MAX - 1;
/// Tag bit in `combined_char_lookup`: when set (and value < `SKIP_CHAR_TAG`), the low 15 bits
/// are a direct `krama_text_arr` index (meaning the char is not in `text_to_krama_map`).
pub const DIRECT_KRAMA_FLAG: u16 = 1 << 15;

/// Lookup `c` in a sorted slice of codepoints (`extra_chars`), returning its index.
#[inline]
fn find_extra(chars: &[u32], c: u32) -> Option<usize> {
    let mut lo = 0usize;
    let mut hi = chars.len();
    while lo < hi {
        let mid = lo + ((hi - lo) >> 1);
        // SAFETY: `mid < hi <= chars.len()`.
        let v = unsafe { *chars.get_unchecked(mid) };
        if v < c {
            lo = mid + 1;
        } else if v > c {
            hi = mid;
        } else {
            return Some(mid);
        }
    }
    None
}

/// Dense `char -> u16` lookup, read in place from `lipi_data.bin` (built by
/// `lipi_data_bin.ts`, first index of a char wins).
///
/// Direct-indexed 128-codepoint tables handle ASCII and the script's most-populated
/// non-ASCII block; remaining sparse non-ASCII entries live in sorted parallel slices
/// (`extra_chars` / `extra_vals`).
#[derive(Debug, Clone, Copy)]
pub struct CharIndexTable {
    pub(super) ascii: &'static [u16; BLOCK_SIZE],
    pub(super) primary_block: &'static [u16; BLOCK_SIZE],
    pub(super) primary_block_id: u32,
    pub(super) extra_chars: &'static [u32],
    pub(super) extra_vals: &'static [u16],
}

impl CharIndexTable {
    #[inline(never)]
    fn get_extra(&self, c: u32) -> u16 {
        match find_extra(self.extra_chars, c) {
            Some(i) => self.extra_vals[i],
            None => EMPTY,
        }
    }

    #[inline(always)]
    pub fn get_raw(&self, ch: char) -> u16 {
        let c = ch as u32;
        if c < BLOCK_SIZE as u32 {
            self.ascii[c as usize]
        } else {
            self.get_raw_non_ascii(ch)
        }
    }

    /// The index of `ch` in a table of plain indexes
    #[cfg(feature = "compact-data")]
    #[inline(always)]
    pub fn get(&self, ch: char) -> Option<usize> {
        let v = self.get_raw(ch);
        (v != EMPTY).then_some(v as usize)
    }

    /// [`Self::get_raw`] of an ASCII char
    #[inline(always)]
    pub fn get_ascii(&self, byte: u8) -> u16 {
        self.ascii[byte as usize & BLOCK_MASK]
    }

    /// [`Self::get_raw`] of a char that is not ASCII
    #[inline(always)]
    pub fn get_raw_non_ascii(&self, ch: char) -> u16 {
        let c = ch as u32;
        if c >> BLOCK_BITS == self.primary_block_id {
            self.primary_block[c as usize & BLOCK_MASK]
        } else if self.extra_chars.is_empty() {
            EMPTY
        } else {
            self.get_extra(c)
        }
    }
}

/// Compact `char -> u8` lookup (`EMPTY_U8` = absent), used for `krama_chars` and
/// large trie overflow transition tables.
#[cfg(not(feature = "compact-data"))]
#[derive(Debug, Clone, Copy)]
pub struct CharIndexTableU8 {
    pub(super) ascii: &'static [u8; BLOCK_SIZE],
    pub(super) primary_block: &'static [u8; BLOCK_SIZE],
    pub(super) primary_block_id: u32,
    pub(super) extra_chars: &'static [u32],
    pub(super) extra_vals: &'static [u8],
}

#[cfg(not(feature = "compact-data"))]
impl CharIndexTableU8 {
    #[inline(never)]
    fn get_extra(&self, c: u32) -> u8 {
        match find_extra(self.extra_chars, c) {
            Some(i) => self.extra_vals[i],
            None => EMPTY_U8,
        }
    }

    #[inline(always)]
    pub fn get_raw(&self, ch: char) -> u8 {
        let c = ch as u32;
        if c < BLOCK_SIZE as u32 {
            self.ascii[c as usize]
        } else {
            let block_id = c >> BLOCK_BITS;
            if block_id == self.primary_block_id {
                self.primary_block[c as usize & BLOCK_MASK]
            } else if self.extra_chars.is_empty() {
                EMPTY_U8
            } else {
                self.get_extra(c)
            }
        }
    }

    #[inline(always)]
    pub fn get(&self, ch: char) -> Option<usize> {
        let v = self.get_raw(ch);
        if v == EMPTY_U8 {
            None
        } else {
            Some(v as usize)
        }
    }
}
