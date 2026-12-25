use alloc::vec::Vec;

const BLOCK_BITS: u32 = 7;
const BLOCK_SIZE: usize = 1 << BLOCK_BITS;

/// Not present in a [`CharIndexTable`]
pub const EMPTY: u16 = u16::MAX;
/// A blank space or punctuation, copied as it is
pub const SKIP_CHAR_TAG: u16 = u16::MAX - 1;
/// Tag bit (of a value below [`SKIP_CHAR_TAG`]): the low 15 bits are the index of a krama text
/// and not of an entry of the map
pub const DIRECT_KRAMA_FLAG: u16 = 1 << 15;

/// Dense `char -> u16` lookup: a table each for ASCII and the block of the script (128 code
/// points), the few other characters are searched.
#[derive(Debug)]
pub struct CharIndexTable {
    ascii: [u16; BLOCK_SIZE],
    block: [u16; BLOCK_SIZE],
    /// `code point >> 7` of the block, `0` if the script has none
    pub(super) block_id: u32,
    others: Vec<(char, u16)>,
}

impl CharIndexTable {
    /// `block`: the first code point of the block of the script
    pub(super) fn new(block: u32) -> CharIndexTable {
        CharIndexTable {
            ascii: [EMPTY; BLOCK_SIZE],
            block: [EMPTY; BLOCK_SIZE],
            block_id: block >> BLOCK_BITS,
            others: Vec::new(),
        }
    }

    /// Sets the value of `c`, the first one set is kept
    pub(super) fn add(&mut self, c: char, value: u16) {
        let code = c as u32;
        let slot = match code >> BLOCK_BITS {
            0 => &mut self.ascii[code as usize],
            id if id == self.block_id => &mut self.block[code as usize % BLOCK_SIZE],
            _ => {
                if self.get(c) == EMPTY {
                    self.others.push((c, value));
                }
                return;
            }
        };
        if *slot == EMPTY {
            *slot = value;
        }
    }

    #[inline]
    pub fn get(&self, c: char) -> u16 {
        let code = c as u32;
        match code >> BLOCK_BITS {
            0 => self.ascii[code as usize],
            id if id == self.block_id => self.block[code as usize % BLOCK_SIZE],
            _ => {
                let found = self.others.iter().find(|&&(other, _)| other == c);
                found.map_or(EMPTY, |&(_, value)| value)
            }
        }
    }
}
