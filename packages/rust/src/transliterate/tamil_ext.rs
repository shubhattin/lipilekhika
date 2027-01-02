//! From Tamil-Extended: an aspirated / voiced consonant is the Tamil consonant + a superscript
//! number (க² is ख), and the writer puts the halant, the mAtrA and the Vedic svaras **before** the
//! superscript (க்² is ख्, கி⁴ is घि). So the superscript is read with the consonant before these.
//! (Going to it these are written before the superscript, see `move_before_superscript`.)

use super::encoding::Encoding;
use super::engine::Run;
use super::helpers::{is_superscript, is_vedic_svara};
use crate::script_data::ListKind;
use alloc::string::String;

impl<E: Encoding, const TYPING: bool> Run<'_, E, TYPING> {
    /// The character at `pos` if it is one that `is` tells, `pos` is then moved after it
    fn take_char(&self, pos: &mut usize, is: impl Fn(char) -> bool) -> Option<char> {
        let c = E::char_at(self.text, *pos).filter(|&c| is(c))?;
        *pos += E::char_len(c);
        Some(c)
    }

    /// The superscript at `pos` or after the Vedic svaras there. `pos` is moved to it.
    fn superscript_after_svaras(&self, pos: &mut usize) -> Option<char> {
        while self.take_char(pos, |c| is_vedic_svara(Some(c))).is_some() {}
        E::char_at(self.text, *pos).filter(|&c| is_superscript(Some(c)))
    }

    /// Peeks ahead past an intervening halant/mAtrA and Vedic svaras to find a trailing superscript
    /// belonging to the match `index` (which currently ends at `self.pos`):
    ///   `[halant | mAtrA | mAtrA mAtrA]? svara* superscript`
    ///
    /// Examples: க்² (ख्), கி⁴ (घि), கொ⁴ (घो as ெ + ா), க॒॑⁴ (घ॒॑), க்॒² (ख्॒), கி॒⁴ (घि॒), ரு॒॑² (ऋ॒॑).
    ///
    /// Key trick: `self.pos` is **not** advanced past the halant/mAtrA/svaras! Only the superscript's
    /// position is recorded in `self.skipped_superscript`, so the consonant+superscript is emitted
    /// now, the next iteration reads the halant/mAtrA/svaras normally, and when `read()` or
    /// `ta_ext_walk()` reaches `skipped_superscript`, it skips that already-consumed superscript.
    ///
    /// Returns the index in the map of the match with the superscript.
    fn match_with_later_superscript(&mut self, index: usize) -> Option<usize> {
        let from = self.config.from;
        let mut pos = self.pos;
        if self.take_char(&mut pos, |c| from.is_halant(c)).is_none() {
            // Up to 2 mAtrA code points for split/two-part vowel signs (e.g. கொ⁴ = க + ெ + ா + ⁴)
            let is_matra = |c: char| from.krama_kind(from.krama_of_char(c)) == ListKind::Matra;
            for _ in 0..2 {
                self.take_char(&mut pos, is_matra);
            }
        }
        let has_sign = pos > self.pos;
        let superscript = self.superscript_after_svaras(&mut pos)?;
        // Why `can_skip` allows overwriting `skipped_superscript` when `!has_sign && skipped < self.pos`:
        // in `க்²ரு॑²` (`खृ॑`), `க்²` first set `skipped_superscript` to the first `²`. On the next
        // token (`்ரு²`), `ta_ext_walk` already stepped past that first `²` (`skipped < self.pos`),
        // matched `்ரு`, and now only the Vedic svara `॑` (`!has_sign`) separates it from the
        // second `²`. Since the first `²` is already behind `self.pos`, it is safe to overwrite.
        let can_skip = match self.skipped_superscript {
            Some(skipped) => !has_sign && skipped < self.pos,
            None => true,
        };
        if pos == self.pos || !can_skip {
            return None;
        }
        let with_superscript = from.map.entries[index].next(superscript)?;
        self.skipped_superscript = Some(pos);
        Some(with_superscript)
    }

    /// The match `index` ends with a halant, or a halant + a letter, that cannot be continued (ல் and
    /// ல்ர are the start of ல்ரி² ல்ரீ² (ऌ ॡ)), but the halant starts a mAtrA ending in a superscript
    /// (்ரு² ்ரூ² ்ல்ரி² ்ல்ரீ²): stop the match before the halant, so ல்ரு² is read as ல + ்ரு²
    /// (लृ) and ல்ல்ரி² as ல + ்ல்ரி² (लॢ, like க்ல்ரி² कॢ)
    ///
    /// Returns the index in the map of the text before the halant, `pos` is then moved there
    fn split_before_halant_matra(&mut self, index: usize) -> Option<usize> {
        let from = self.config.from;
        let text = from.map.entries[index].text;
        // the halant is the last char of the match, or the one before it
        let mut last_two = text.char_indices().rev().take(2);
        let (tail_start, _) = last_two.find(|&(_, c)| from.is_halant(c))?;
        let (head, tail) = text.split_at(tail_start);
        let before = self.chars_before(self.pos).take(tail.chars().count());
        if head.is_empty() || !before.eq(tail.chars().rev()) {
            return None;
        }
        // the longest text from the halant up to the superscript (after Vedic svaras)
        let mut tail_text = String::from(tail);
        let mut pos = self.pos;
        while let Some(c) = E::char_at(self.text, pos).filter(|&c| !is_superscript(Some(c))) {
            tail_text.push(c);
            if from.map.index_of(&tail_text).is_none() {
                tail_text.pop();
                break;
            }
            pos += E::char_len(c);
        }
        tail_text.push(self.superscript_after_svaras(&mut pos)?);
        let matra = &from.map.entries[from.map.index_of(&tail_text)?];
        let is_matra = matches!(matra.krama, &[k] if from.krama_kind(k) == ListKind::Matra);
        let head = from.map.index_of(head).filter(|_| is_matra)?;
        self.pos -= tail.chars().map(E::char_len).sum::<usize>();
        Some(head)
    }

    /// Follows the map from its text `index` to the longest text, and moves `pos` with it.
    ///
    /// A superscript that was already consumed by the previous token (`skipped_superscript`) is
    /// skipped mid-walk so compound signs written across it still match: e.g. in `க்⁴ரு²` (`ghR`),
    /// `க⁴` consumed `⁴`, and this walk reads `்` + (skips `⁴`) + `ரு²` as the mAtrA `்ரு²` (`ृ`).
    pub(super) fn ta_ext_walk(&mut self, mut index: usize) -> Option<usize> {
        let entries = &self.config.map.entries;
        loop {
            let mut next = E::char_at(self.text, self.pos);
            if self.skipped_superscript.is_some()
                && let Some(superscript) = next.filter(|&c| is_superscript(Some(c)))
            {
                // If this is the exact superscript already consumed earlier, ignore it; if it is a
                // different superscript (e.g. the ending `²` of `்ரு²`), advance the trie with it.
                if self.skipped_superscript != Some(self.pos) {
                    index = entries[index].next(superscript)?;
                }
                self.pos += E::char_len(superscript);
                next = E::char_at(self.text, self.pos);
            }
            if entries[index].next.is_empty() {
                return Some(index);
            }
            if let Some(with_superscript) = self.match_with_later_superscript(index) {
                return Some(with_superscript);
            }
            let Some(c) = next else {
                return Some(index);
            };
            match entries[index].next(c) {
                Some(longer) => index = longer,
                None => return self.split_before_halant_matra(index).or(Some(index)),
            }
            self.pos += E::char_len(c);
        }
    }
}
