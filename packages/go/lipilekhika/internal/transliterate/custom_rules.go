package transliterate

import (
	"slices"
	"strings"
	"unicode/utf8"
)

// afterMatch is the `nextInMatch` of applyCustomRules after a match
const afterMatch = -2

// applyCustomRules applies the custom rules after a match (`nextInMatch` is afterMatch), or between two
// pieces of one match, `nextInMatch` then is the krama of the next piece.
//
//   - matchStart: the first character of the match in the input, `pos` is after it
//   - matchKrama: the krama of the match read so far (all of it after the match)
func (r *Run) applyCustomRules(matchStart int, matchKrama []int16, nextInMatch int16) {
	nextKrama, nextIsJoiner := nextInMatch, false
	if nextInMatch == afterMatch {
		ch, _ := decodeRune(r.text, r.pos)
		nextKrama, nextIsJoiner = r.Config.from.KramaOfChar(ch), ch == zwj || ch == zwnj
	}
	for i := range r.Config.customRules {
		rule := &r.Config.customRules[i]
		if len(rule.Prev) > 0 {
			// `Prev` was read before, a `Following` comes next
			if slices.Contains(rule.Following, nextKrama) && r.wasRead(rule.Prev, matchKrama, matchStart) {
				r.replaceLastPieces(len(rule.Prev), rule.ReplaceWith)
			}
			continue
		}
		// a joiner is not added next to one already in the text (the Sinhala conjunct ZWJ before a ZWJ, or
		// before a ZWNJ asking for no conjunct)
		if nextIsJoiner && strings.HasSuffix(rule.ReplaceText, string(zwj)) {
			continue
		}
		if slices.ContainsFunc(rule.ToReplace, r.lastPieceIs) {
			r.replaceLastPieces(1, rule.ReplaceWith)
			// (a text is not krama specific for a certain script)
			r.putText(rule.ReplaceText)
		}
	}
}

// lastPieceIs reports that the text that was written last is `krama` (the first one with its text)
func (r *Run) lastPieceIs(krama int16) bool {
	to := r.Config.to
	text := to.KramaText(krama)
	return text != "" && len(r.pieces) > 0 && string(r.out[r.pieces[len(r.pieces)-1]:]) == text &&
		slices.Index(to.KramaTexts, text) == int(krama)
}

// replaceLastPieces writes the texts of `kramas` in place of the last `count` pieces of the output
func (r *Run) replaceLastPieces(count int, kramas []int16) {
	if kept := max(len(r.pieces)-count, 0); kept < len(r.pieces) {
		r.out = r.out[:r.pieces[kept]]
		r.pieces = r.pieces[:kept]
	}
	for _, krama := range kramas {
		r.putKrama(krama)
	}
}

// wasRead: whether `prev` (krama indexes) is what was read before the end of the match.
//
// The letters read, not the input characters: the end of `prev` is compared with the krama of this match
// (a Tamil-Extended ்ரு² (ृ) starts with the halant character but is no halant, a Sinhala ඟ is ङ्ग), the
// rest with the characters before the match
func (r *Run) wasRead(prev, matchKrama []int16, matchStart int) bool {
	before := r.text[:matchStart]
	i := len(prev) - 1
	for m := len(matchKrama) - 1; m >= 0 && i >= 0; m-- {
		if matchKrama[m] < 0 {
			continue
		}
		if matchKrama[m] != prev[i] {
			return false
		}
		i--
	}
	for ; i >= 0; i-- {
		ch, size := utf8.DecodeLastRuneInString(before)
		if size == 0 || r.Config.from.KramaOfChar(ch) != prev[i] {
			return false
		}
		before = before[:len(before)-size]
	}
	return true
}
