use alloc::boxed::Box;
use alloc::vec::Vec;

const BLOCK_BITS: u32 = 7;
const BLOCK_SIZE: usize = 1 << BLOCK_BITS;
const BLOCK_MASK: usize = BLOCK_SIZE - 1;
pub const EMPTY: u16 = u16::MAX;
/// Tag in `combined_char_lookup` for passthrough skip characters (`' '`, `'\n'`, `,`, etc.).
pub const SKIP_CHAR_TAG: u16 = u16::MAX - 1;
/// Tag bit in `combined_char_lookup`: when set (and value < `SKIP_CHAR_TAG`), the low 15 bits
/// are a direct `krama_text_arr` index (meaning the char is not in `text_to_krama_map`).
pub const DIRECT_KRAMA_FLAG: u16 = 1 << 15;
const NO_BLOCK: u32 = u32::MAX;

/// Dense `char -> index` lookup.
///
/// Each script's single-character keys live in ASCII plus a handful of 128-codepoint
/// Unicode blocks (its own block, shared Devanagari punctuation, Vedic marks, ...), so
/// a direct-indexed table per block replaces hashing with one or two array loads.
/// The most-populated non-ASCII block is stored inline to avoid a pointer chase and loop
/// on the common Brahmic path; any remaining blocks are ordered by population.
#[derive(Debug)]
pub struct CharIndexTable {
    ascii: [u16; BLOCK_SIZE], // chars 0..127 always present
    primary_block_id: u32,
    primary_block: [u16; BLOCK_SIZE],
    extra_blocks: Box<[(u32, [u16; BLOCK_SIZE])]>,
}

impl Default for CharIndexTable {
    fn default() -> Self {
        Self {
            ascii: [EMPTY; BLOCK_SIZE],
            primary_block_id: NO_BLOCK,
            primary_block: [EMPTY; BLOCK_SIZE],
            extra_blocks: Box::new([]),
        }
    }
}

impl CharIndexTable {
    /// Builds the table keeping the first index seen for each char.
    pub fn from_entries(entries: impl IntoIterator<Item = (char, usize)>) -> Self {
        let mut ascii = [EMPTY; BLOCK_SIZE];
        let mut blocks: Vec<(u32, [u16; BLOCK_SIZE], usize)> = Vec::new();

        for (ch, idx) in entries {
            let idx = u16::try_from(idx)
                .ok()
                .filter(|&v| v != EMPTY)
                .expect("CharIndexTable index must fit in u16");
            let c = ch as u32;
            let slot = if c < BLOCK_SIZE as u32 {
                &mut ascii[c as usize]
            } else {
                // left over part from mask
                let block_id = c >> BLOCK_BITS;
                let pos = match blocks.iter().position(|(id, _, _)| *id == block_id) {
                    Some(pos) => pos,
                    None => {
                        blocks.push((block_id, [EMPTY; BLOCK_SIZE], 0));
                        blocks.len() - 1
                    }
                };
                let block = &mut blocks[pos];
                block.2 += 1;
                &mut block.1[c as usize & BLOCK_MASK]
            };
            if *slot == EMPTY {
                *slot = idx;
            }
        }

        blocks.sort_by_key(|b| core::cmp::Reverse(b.2));
        let mut iter = blocks.into_iter().map(|(id, table, _)| (id, table));
        let (primary_block_id, primary_block) =
            iter.next().unwrap_or((NO_BLOCK, [EMPTY; BLOCK_SIZE]));
        Self {
            ascii,
            primary_block_id,
            primary_block,
            extra_blocks: iter.collect(),
        }
    }

    #[inline(never)]
    fn get_extra(&self, block_id: u32, slot: usize) -> u16 {
        for (id, table) in &self.extra_blocks {
            if *id == block_id {
                return table[slot];
            }
        }
        EMPTY
    }

    #[inline(always)]
    pub fn get_raw(&self, ch: char) -> u16 {
        let c = ch as u32;
        if c < BLOCK_SIZE as u32 {
            self.ascii[c as usize]
        } else {
            let block_id = c >> BLOCK_BITS;
            if block_id == self.primary_block_id {
                self.primary_block[c as usize & BLOCK_MASK]
            } else {
                self.get_extra(block_id, c as usize & BLOCK_MASK)
            }
        }
    }

    #[inline(always)]
    pub fn get(&self, ch: char) -> Option<usize> {
        let v = self.get_raw(ch);
        if v == EMPTY { None } else { Some(v as usize) }
    }
}

#[cfg(test)]
mod tests {
    use super::CharIndexTable;
    use alloc::vec;

    #[test]
    fn keeps_first_index_and_rejects_missing_chars() {
        let table = CharIndexTable::from_entries(vec![
            ('a', 0),
            ('क', 1),
            ('a', 2),
            ('𑀓', 3),
            ('।', 4),
            ('क', 5),
        ]);
        assert_eq!(table.get('a'), Some(0));
        assert_eq!(table.get('क'), Some(1));
        assert_eq!(table.get('𑀓'), Some(3));
        assert_eq!(table.get('।'), Some(4));
        assert_eq!(table.get('b'), None);
        assert_eq!(table.get('ख'), None);
        assert_eq!(table.get('অ'), None);
        assert_eq!(CharIndexTable::default().get('a'), None);
    }
}
