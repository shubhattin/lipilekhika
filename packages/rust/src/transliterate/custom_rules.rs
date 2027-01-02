use super::encoding::Encoding;
use super::engine::Run;
use super::helpers::{ZWJ, ZWNJ};
use crate::script_data::Rule;

impl<E: Encoding, const TYPING: bool> Run<'_, E, TYPING> {
    /// Applies the custom rules after a match (`next_in_match` is `None`), or between two pieces
    /// of one match, `next_in_match` then is the krama of the next piece.
    ///
    /// - `match_start`: the first character of the match in the input, `pos` is after it
    /// - `match_krama`: the krama of the match read so far (all of it after the match)
    pub(super) fn apply_custom_rules(
        &mut self,
        match_start: usize,
        match_krama: &[i16],
        next_in_match: Option<i16>,
    ) {
        let from = self.config.from;
        let next_char = match next_in_match {
            Some(_) => None,
            None => E::char_at(self.text, self.pos),
        };
        let next_krama = next_in_match.or(next_char.map(|c| from.krama_of_char(c)));
        for rule in self.config.custom_rules {
            match *rule {
                // `prev` was read before, a `following` comes next
                Rule::ReplacePrevKramaKeys {
                    prev,
                    following,
                    replace_with,
                } => {
                    if next_krama.is_some_and(|k| following.contains(&k))
                        && self.was_read(prev, match_krama, match_start)
                    {
                        self.replace_last_pieces(prev.len(), replace_with);
                    }
                }
                Rule::DirectReplace {
                    to_replace,
                    replace_with,
                    replace_text,
                } => {
                    // a joiner is not added next to one already in the text (the Sinhala
                    // conjunct ZWJ before a ZWJ, or before a ZWNJ asking for no conjunct)
                    if replace_text.ends_with(ZWJ) && matches!(next_char, Some(ZWJ | ZWNJ)) {
                        continue;
                    }
                    if to_replace.iter().any(|&krama| self.last_piece_is(krama)) {
                        self.replace_last_pieces(1, replace_with);
                        // (a text is not krama specific for a certain script)
                        self.put_text(replace_text);
                    }
                }
            }
        }
    }

    /// Whether the text that was written last is `krama`.
    ///
    /// Checks `first_with_text() == Some(krama)` because multiple kramas can share the same output
    /// text in a script (e.g. short/long `e` in Devanagari), and `DirectReplace` rules identify
    /// pieces by the canonical first krama index for that text.
    fn last_piece_is(&self, krama: i16) -> bool {
        let to = self.config.to;
        let text = to.krama_text(krama);
        let first_with_text = || to.krama_texts.iter().position(|&t| t == text);
        self.pieces.last().is_some_and(|&start| {
            !text.is_empty() && E::encode(text).eq(self.out[start..].iter().copied())
        }) && first_with_text() == Some(krama as usize)
    }

    /// Truncates the last `count` emitted pieces from `self.out` and writes `krama` in their place.
    /// (`self.pieces` stores the starting unit offset of every emitted piece so rollback works
    /// regardless of each piece's UTF-8/UTF-16 length.)
    fn replace_last_pieces(&mut self, count: usize, krama: &[i16]) {
        let kept = self.pieces.len().saturating_sub(count);
        if let Some(&start) = self.pieces.get(kept) {
            self.out.truncate(start);
            self.pieces.truncate(kept);
        }
        for &k in krama {
            self.put_krama(k);
        }
    }

    /// Whether `prev` (krama indexes) is what was read before the end of the match.
    ///
    /// The letters read, not the input characters: the end of `prev` is compared with the krama
    /// of this match (a Tamil-Extended ்ரு² (ृ) starts with the halant character but is no halant,
    /// a Sinhala ඟ is ङ्ग), the rest with the characters before the match
    fn was_read(&self, prev: &[i16], match_krama: &[i16], match_start: usize) -> bool {
        let from = self.config.from;
        let of_match = match_krama.iter().rev().copied().filter(|&k| k >= 0);
        let before = self
            .chars_before(match_start)
            .map(|c| from.krama_of_char(c));
        let mut read = of_match.chain(before);
        prev.iter().rev().all(|&krama| read.next() == Some(krama))
    }
}
