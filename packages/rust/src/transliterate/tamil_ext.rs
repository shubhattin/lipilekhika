//! Tamil-Extended: an aspirated / voiced consonant is the Tamil consonant + a superscript number
//! (க² is ख), and the writer puts the halant, the mAtrA and the Vedic svaras **before** the
//! superscript (க்² is ख्, கி⁴ is घि). So going from it the superscript is read with the
//! consonant before these, and going to it these are written before the superscript already in
//! the result.

use super::context::TransliterateCtx;
use super::helpers::{char_at, is_superscript, is_vedic_svara};
use super::matcher::TextMatch;
use crate::script_data::{CompactMapEntry, ListKind, ScriptData};
use alloc::string::String;
use alloc::vec::Vec;

/// A Tamil-Extended superscript read in Step 1 with the match before it, which is not next to it
/// in the input (a halant, a mAtrA or Vedic svaras are written in between)
#[derive(Debug, Clone, Copy)]
pub(super) struct TaExtSuperscript {
    /// The byte of the superscript in the input: it is skipped when the loop gets there
    /// (`skipped_superscript`)
    pub(super) pos: usize,
    /// Only Vedic svaras are in between, and no superscript was being skipped: the superscript
    /// is not advanced over with the match
    pub(super) detached: bool,
}

/// The byte after the Vedic svaras at `pos`
fn skip_vedic_svaras(text: &str, mut pos: usize) -> usize {
    while let Some(c) = char_at(text, pos).filter(|&c| is_vedic_svara(Some(c))) {
        pos += c.len_utf8();
    }
    pos
}

impl TransliterateCtx<'_> {
    /// Step 1, from Tamil-Extended: the match followed by a superscript that comes after a
    /// halant or a mAtrA and Vedic svaras, as the writer puts them before it:
    ///   `[halant | mAtrA | mAtrA mAtrA]? svara* superscript`
    ///
    /// eg. க்² (ख्), கி⁴ (घि), கொ⁴ (घो as ெ + ா), க॒॑⁴ (घ॒॑), க்॒² (ख्॒), கி॒⁴ (घि॒), ரு॒॑² (ऋ॒॑).
    ///
    /// In the match the superscript takes the place of these, which are read next.
    ///
    /// - `entry`: the current match, `end` is the byte after it
    ///
    /// Returns the match with the superscript
    pub(super) fn ta_ext_match_with_superscript(
        &self,
        entry: &CompactMapEntry,
        end: usize,
    ) -> Option<TextMatch> {
        let (from, text) = (self.from, self.text);
        let ScriptData::Brahmic { halant, .. } = from else {
            return None;
        };
        let mut pos = end;
        let mut has_sign = false;
        if text.get(pos..).is_some_and(|rest| rest.starts_with(halant)) {
            has_sign = true;
            pos += halant.len();
        } else {
            // (twice: mAtrA duplicates like O = E + A in gEA (or gO as visible when))
            for _ in 0..2 {
                let Some(c) = char_at(text, pos).filter(|&c| from.is_matra_char(c)) else {
                    break;
                };
                has_sign = true;
                pos += c.len_utf8();
            }
        }
        let svaras_start = pos;
        pos = skip_vedic_svaras(text, pos);
        let superscript = char_at(text, pos).filter(|&c| is_superscript(Some(c)))?;
        let is_skipping = self.skipped_superscript.is_some();
        if !(has_sign || pos > svaras_start)
            // no superscript is being skipped, or (with only svaras in between)
            // the skipped one is inside this match: the ² of க்² in க்²ரு॑² (खृ॑)
            || (is_skipping && (has_sign || self.skipped_superscript >= Some(end)))
        {
            return None;
        }
        Some(TextMatch {
            index: Some(entry.next_target(superscript, &self.map.overflow)?),
            // With only svaras in between, a superscript already skipped inside
            // this match (the ² of க்² in க்²ரு॑²) makes up for the one after the
            // svaras in the match length, so the whole match is advanced over.
            superscript: Some(TaExtSuperscript {
                pos,
                detached: !has_sign && !is_skipping,
            }),
        })
    }

    /// Step 1, from Tamil-Extended: the match ends with a halant, or a halant + a letter, that
    /// cannot be continued (ல் and ல்ர are the start of ல்ரி² ல்ரீ² (ऌ ॡ)), but the halant
    /// starts a mAtrA ending in a superscript (்ரு² ்ரூ² ்ல்ரி² ்ல்ரீ²): stop the
    /// match before the halant, so ல்ரு² is read as ல + ்ரு² (लृ) and ல்ல்ரி²
    /// as ல + ்ல்ரி² (लॢ, like க்ல்ரி² कॢ)
    ///
    /// - `matched_text`: the text of the current match, which the char at `end` (the byte after
    ///   it) does not continue
    ///
    /// Returns the index in the map of the text before the halant
    pub(super) fn ta_ext_split_before_halant_matra(
        &self,
        matched_text: &str,
        end: usize,
    ) -> Option<usize> {
        let (from, text) = (self.from, self.text);
        let ScriptData::Brahmic { halant, .. } = from else {
            return None;
        };
        // the halant is the last char of the match, or the one before it
        let (tail_start, _) = matched_text
            .char_indices()
            .rev()
            .take(2)
            .find(|&(i, _)| matched_text[i..].starts_with(halant))?;
        let (head, tail) = matched_text.split_at(tail_start);
        if head.is_empty() || !text.get(..end)?.ends_with(tail) {
            return None;
        }
        let map_index = |text: &str| from.text_to_krama_map_index(text, false);
        // the longest text from the halant up to the superscript (after Vedic svaras)
        let mut tail = String::from(tail);
        let mut pos = end;
        while let Some(c) = char_at(text, pos).filter(|&c| !is_superscript(Some(c))) {
            tail.push(c);
            if map_index(&tail).is_none() {
                tail.pop();
                break;
            }
            pos += c.len_utf8();
        }
        let superscript = char_at(text, skip_vedic_svaras(text, pos));
        tail.push(superscript.filter(|&c| is_superscript(Some(c)))?);
        let tail_krama = from.text_to_krama_map.krama(map_index(&tail)?)?;
        match tail_krama {
            &[k] if from.krama_kind(k) == Some(ListKind::Matra) => map_index(head),
            _ => None,
        }
    }

    /// Whether the last character of the match, a superscript, is not advanced over: it is not
    /// next to the rest of it in the input (it is skipped later, see `skipped_superscript`).
    pub(super) fn ta_ext_superscript_is_later(
        &self,
        superscript: Option<TaExtSuperscript>,
        matched_text: &str,
        krama: Option<&[i16]>,
    ) -> bool {
        let mut chars = matched_text.chars();
        superscript.is_some_and(|s| s.detached)
            || (self.skipped_superscript.is_some()
                && is_superscript(chars.next_back())
                && chars.next().is_some()
                && krama
                    .and_then(|k| k.first())
                    .is_some_and(|&k| self.from.krama_kind(k) == Some(ListKind::Vyanjana)))
    }

    /// To Tamil-Extended, the result ends with a superscript: emits the texts of `krama`, a
    /// mAtrA / halant or a Vedic svara goes before the superscript.
    pub(super) fn emit_krama_after_superscript(&mut self, krama: &[i16]) {
        let to = self.to;
        let mut pieces: Vec<&str> = Vec::new();
        for &k in krama.iter().filter(|&&k| k >= 0) {
            pieces.push(to.krama_text_or_empty(k));
        }
        let is_matra = krama
            .last()
            .is_some_and(|&k| to.krama_kind(k) == Some(ListKind::Matra));
        if is_matra || (pieces.len() == 1 && Some(pieces[0]) == self.to_halant) {
            self.emit_before_superscript(&pieces);
            return;
        }
        let is_svara = pieces
            .last()
            .is_some_and(|piece| is_vedic_svara(piece.chars().next_back()));
        let superscript = if is_svara {
            self.result.pop_char()
        } else {
            None
        };
        for piece in pieces {
            self.result.emit(piece);
        }
        if let Some(superscript) = superscript {
            self.result.emit_char(superscript);
        }
    }
}
