use super::context::TransliterateCtx;
use super::helpers::{ZWJ, ZWNJ, char_at};
use crate::script_data::{CheckInEnum, Rule, ScriptData};
use alloc::borrow::Cow;
use alloc::string::String;

/// The texts of the kramas
fn texts_of<'a>(krama: &'a [i16], script_data: &'a ScriptData) -> impl Iterator<Item = &'a str> {
    krama.iter().map(|&k| script_data.krama_text_or_empty(k))
}

fn text_of(krama: &[i16], script_data: &ScriptData) -> String {
    let mut text = String::new();
    for piece in texts_of(krama, script_data) {
        text.push_str(piece);
    }
    text
}

/// Replaces every `from` in `text` (nothing is replaced if it is empty)
fn replace_all(text: &mut Cow<str>, from: &str, to: &str) {
    let Some(&first) = from.as_bytes().first() else {
        return;
    };
    let mut replaced = String::new();
    // `text` is replaced up to `done`
    let (mut done, mut pos) = (0, 0);
    while pos < text.len() {
        if text.as_bytes()[pos] == first && text.as_bytes()[pos..].starts_with(from.as_bytes()) {
            replaced.push_str(text.get(done..pos).unwrap_or_default());
            replaced.push_str(to);
            pos += from.len();
            done = pos;
        } else {
            pos += 1;
        }
    }
    if done > 0 {
        replaced.push_str(text.get(done..).unwrap_or_default());
        *text = Cow::Owned(replaced);
    }
}

/// Applies the rules that are a plain replace on the text (`use_replace`)
pub(super) fn apply_custom_replace_rules<'a>(
    text: Cow<'a, str>,
    script_data: &ScriptData,
    rules: &[Rule],
    side: CheckInEnum,
) -> Cow<'a, str> {
    let mut text = text;
    for rule in rules {
        match *rule {
            Rule::ReplacePrevKramaKeys {
                use_replace: Some(true),
                check_in,
                prev,
                following,
                replace_with,
            } if check_in == Some(side) => {
                let mut from = text_of(prev, script_data);
                let mut to = text_of(replace_with, script_data);
                let (from_len, to_len) = (from.len(), to.len());
                for following in texts_of(following, script_data).filter(|t| !t.is_empty()) {
                    from.push_str(following);
                    to.push_str(following);
                    replace_all(&mut text, &from, &to);
                    from.truncate(from_len);
                    to.truncate(to_len);
                }
            }
            Rule::DirectReplace {
                use_replace: Some(true),
                check_in,
                to_replace,
                replace_with,
                replace_text,
            } if check_in == Some(side) => {
                let replaced = text_of(replace_with, script_data);
                for group in to_replace.iter() {
                    let from = text_of(group, script_data);
                    replace_all(&mut text, &from, replace_text.unwrap_or(&replaced));
                }
            }
            _ => {}
        }
    }
    text
}

impl TransliterateCtx<'_> {
    /// Applies the custom rules after a match (`next_in_match` is `None`), or between two pieces
    /// of one match (only the rules that can apply there: `direct_replace` and the input side
    /// `replace_prev_krama_keys`), `next_in_match` then is the krama of the next piece.
    ///
    /// - `match_start`: the byte of the first character of the match in the input
    /// - `match_krama`: the krama of the match read so far (all of it after the match, `pos` is
    ///   after it)
    pub(super) fn apply_custom_trans_rules(
        &mut self,
        match_start: usize,
        match_krama: &[i16],
        next_in_match: Option<i16>,
    ) {
        if self.custom_rules.is_empty() {
            return;
        }
        let next_char = char_at(self.text, self.pos);
        for rule in self.custom_rules {
            match *rule {
                Rule::ReplacePrevKramaKeys {
                    use_replace,
                    prev,
                    following,
                    replace_with,
                    check_in,
                } if use_replace != Some(true) => {
                    // `prev` was read (or written) before, a `following` comes next
                    let is_following =
                        |k: Option<usize>| k.is_some_and(|k| following.contains(&(k as i16)));
                    if check_in != Some(CheckInEnum::Output) {
                        let next = match next_in_match {
                            Some(k) => usize::try_from(k).ok(),
                            None => next_char.and_then(|c| self.from.krama_index_of_char(c)),
                        };
                        if is_following(next)
                            && self.prev_krama_matches_input(prev, match_krama, match_start)
                        {
                            self.rewrite_last(prev.len(), replace_with, self.to);
                        }
                    } else if next_in_match.is_none()
                        // the output side rule sees whole matches only, not the pieces of one: the
                        // last one is the `following`
                        && let Some(last) = self.result.nth_last(0)
                        && let last = self.to.krama_index_of_text(last)
                        && is_following(last)
                        && self.result_ends_with_krama(prev, self.to, 1)
                    {
                        self.rewrite_last(prev.len() + 1, replace_with, self.to);
                        let last = last.map_or(-1, |k| k as i16);
                        self.result.emit(self.to.krama_text_or_empty(last));
                    }
                }
                Rule::DirectReplace {
                    use_replace,
                    to_replace,
                    replace_with,
                    replace_text,
                    check_in,
                } if use_replace != Some(true) => {
                    // a joiner is not added next to one already in the text (the Sinhala
                    // conjunct ZWJ before a ZWJ, or before a ZWNJ asking for no conjunct)
                    if next_in_match.is_none()
                        && matches!(next_char, Some(ZWJ | ZWNJ))
                        && replace_text.is_some_and(|t| t.ends_with(ZWJ))
                    {
                        continue;
                    }
                    let script_data = match check_in {
                        Some(CheckInEnum::Output) => self.to,
                        _ => self.from,
                    };
                    let mut groups = to_replace.iter();
                    if let Some(group) =
                        groups.find(|group| self.result_ends_with_krama(group, script_data, 0))
                    {
                        if let Some(text) = replace_text {
                            // (a text is not krama specific for a certain script)
                            self.result.remove_last(group.len());
                            self.result.emit(text);
                        } else {
                            self.rewrite_last(group.len(), replace_with, script_data);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    /// Writes the texts of `krama` in place of the last `count` pieces of the result
    fn rewrite_last(&mut self, count: usize, krama: &[i16], script_data: &ScriptData) {
        self.result.remove_last(count);
        for piece in texts_of(krama, script_data) {
            self.result.emit(piece);
        }
    }

    /// Whether the pieces of the result before the last `skipped` ones are the texts of `krama`
    fn result_ends_with_krama(
        &self,
        krama: &[i16],
        script_data: &ScriptData,
        skipped: usize,
    ) -> bool {
        krama.iter().rev().enumerate().all(|(i, &k)| {
            let piece = self.result.nth_last(i + skipped);
            piece.and_then(|t| script_data.krama_index_of_text(t)) == usize::try_from(k).ok()
        })
    }

    /// Whether `prev` (krama indexes) is what was read before the end of the match.
    ///
    /// The letters read, not the input characters: the end of `prev` is compared with the krama
    /// of this match (a Tamil-Extended ்ரு² (ृ) starts with the halant character but is no halant,
    /// a Sinhala ඟ is ङ्ग), the rest with the characters before the match
    fn prev_krama_matches_input(
        &self,
        prev: &[i16],
        match_krama: &[i16],
        match_start: usize,
    ) -> bool {
        let mut match_krama = match_krama.iter().rev().filter(|&&k| k >= 0);
        let mut chars_before = self.text.get(..match_start).unwrap_or_default().chars();
        prev.iter().rev().all(|&expected| {
            let got = match match_krama.next() {
                Some(&k) => usize::try_from(k).ok(),
                None => chars_before
                    .next_back()
                    .and_then(|c| self.from.krama_index_of_char(c)),
            };
            got.is_some() && got == usize::try_from(expected).ok()
        })
    }
}
