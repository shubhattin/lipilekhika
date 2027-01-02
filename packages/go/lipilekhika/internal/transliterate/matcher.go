package transliterate

// Step 1 of the transliteration: the entry of the text to krama map to read at a position.
//
// The map holds the texts of more than one character (and the ones that do not map to a single krama
// entry). Every entry has the characters that can continue it, matchTextToKrama follows them to the
// longest text. It does not back out of a longer text, the few cases where the longest text is not the
// one to read are handled here by name.

import (
	"unicode/utf8"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

// entryOf is the entry of `text` in the map, nil if there is none
func entryOf(m *scriptdata.Map, text string) *scriptdata.Entry {
	if i := m.IndexOf(text); i >= 0 {
		return &m.Entries[i]
	}
	return nil
}

// splitBeforeMark: decomposed (NFD) text, a letter is its base + combining marks (ī is i + U+0304), and
// the base can continue the letter before it (a + i is ai, k + h is kh). When the match `text` cannot
// take the `mark` after it but its last letter can, the match stops before that letter: kaī is k a ī
// (कई), not kai + U+0304
//
// It returns the entry of the match without its last letter, nil if it is not so.
func splitBeforeMark(m *scriptdata.Map, text string, mark rune) *scriptdata.Entry {
	_, size := utf8.DecodeLastRuneInString(text)
	head := entryOf(m, text[:len(text)-size])
	last := entryOf(m, text[len(text)-size:])
	if head == nil || !head.IsFullyRead() || last == nil || last.Next(mark) < 0 {
		return nil
	}
	return head
}

// splitOm: ॐ inside a word (after a letter) is read as the letters of its text, the longest part of it
// which is read: IAST logoṃ is लोगों, SLP1 jAUM जाऊं (to a brahmic script the same is done after a
// vyanjana)
func splitOm(m *scriptdata.Map, om string) *scriptdata.Entry {
	for len(om) > 0 {
		_, size := utf8.DecodeLastRuneInString(om)
		om = om[:len(om)-size]
		if part := entryOf(m, om); part != nil && part.IsFullyRead() {
			return part
		}
	}
	return nil
}

// signHasBase: whether the text before `start` is a syllable that a sign written as a dead consonant (the
// Tamil anusvAra ம், see ScriptData.DeadConsonantSign) can go with: a vyanjana (with its inherent vowel),
// a svara or a mAtrA, looking past Vedic svaras. Else (the start of a word, after a halant, a digit or a
// sign) it is the consonant + halant (ஸாத்ம்ய -> सात्म्य, not सात्ंय).
func (r *Run) signHasBase(start int) bool {
	from, before := r.Config.from, r.text[:start]
	last, size := utf8.DecodeLastRuneInString(before)
	for isVedicSvara(last) {
		before = before[:len(before)-size]
		last, size = utf8.DecodeLastRuneInString(before)
	}
	if size == 0 {
		return false
	}
	krama := from.KramaOfChar(last)
	if krama == -1 {
		// a vowel sign or vowel written as its parts (ௌ as ெ + ௗ): the text of the last two
		_, firstSize := utf8.DecodeLastRuneInString(before[:len(before)-size])
		parts := entryOf(&from.Map, before[len(before)-size-firstSize:])
		if parts != nil && len(parts.Krama) > 0 {
			krama = parts.Krama[len(parts.Krama)-1]
		}
	}
	kind := from.KramaKind(krama)
	return kind != kindNone && kind != kindAnya
}

// retractToVowel: after a vyanjana, a match that starts with a vowel and then becomes something else
// (`kAUM`: `A` `AU` `AUM` = ॐ) is read only up to that vowel. nil if it is not so.
//
// Only for a match without a single krama, or ॐ: no other one is past a vowel and something else
// (TestRetractedMatchesHaveNoSingleKrama).
func (r *Run) retractToVowel(match string) *scriptdata.Entry {
	m := r.Config.readMap
	var entry, vowel *scriptdata.Entry
	for _, ch := range match {
		if entry == nil {
			entry = &m.Entries[m.Chars.Get(ch)]
		} else {
			entry = &m.Entries[entry.Next(ch)]
		}
		kind := scriptdata.KindOfKrama(entry.SingleKrama())
		if entry.HasKrama && (kind == kindSvara || kind == kindMatra) {
			vowel = entry
		} else if entry.HasKrama && vowel != nil {
			return vowel
		}
	}
	return nil
}

// shortenMatch (from an `other` script) is the entry to read when the longest match `entry` from `start`
// on, of several characters, is not the one. nil if it is.
func (r *Run) shortenMatch(entry *scriptdata.Entry, start int) *scriptdata.Entry {
	m := r.Config.readMap
	krama := int16(-1)
	if entry.HasKrama {
		krama = entry.SingleKrama()
	}
	if krama <= 0 && r.Config.mode == modeOtherToBrahmic && r.prev.endsWithVyanjana() {
		if vowel := r.retractToVowel(entry.Text); vowel != nil {
			return vowel
		}
	}
	next, nextSize := decodeRune(r.text, r.pos)
	if isLatinCombiningMark(next) {
		if head := splitBeforeMark(m, entry.Text, next); head != nil {
			return head
		}
	}
	if krama == scriptdata.KramaOm && isOmOnlyAtWordStart(r.Config.from, r.Config.to) {
		if (start == 0 && r.startsInWord) || endsInWord(r.text[:start]) {
			// (the next key can change where it is split, see canResume)
			r.isOmSplitAtEnd = nextSize == 0
			return splitOm(m, entry.Text)
		}
	}
	return nil
}

// matchTextToKrama is Step 1: the entry of the map to read, `pos` is moved to the end of its text.
//
//   - first: the entry of the first character, which starts at `start` (`pos` is after it)
//
// It returns nil if only the first character is read (in Step 2).
func (r *Run) matchTextToKrama(first *scriptdata.Entry, start int) *scriptdata.Entry {
	m, from := r.Config.readMap, r.Config.from
	firstEnd, entry := r.pos, first
	if from.IsTamilExt {
		entry = r.taExtWalk(first)
	} else {
		for entry.HasNext() {
			ch, size := decodeRune(r.text, r.pos)
			next := entry.Next(ch)
			if next < 0 {
				break
			}
			entry = &m.Entries[next]
			r.pos += size
		}
	}
	if from.IsBrahmic {
		// (a sign written as a dead consonant (Tamil anusvAra ம்) with no syllable to go with, at the start
		// of a word or after a halant: only the consonant is read, the halant next)
		sign := from.DeadConsonantSign
		isSign := sign >= 0 && entry == &from.Map.Entries[sign]
		if entry == nil || (isSign && !r.signHasBase(start)) {
			r.pos = firstEnd
			return nil
		}
	} else if r.pos != firstEnd {
		if shorter := r.shortenMatch(entry, start); shorter != nil {
			r.pos = start + len(shorter.Text)
			return shorter
		}
	}
	return entry
}

// isOnlyReadInLongerText: whether the character `ch`, which was just read, is not read by itself but
// starts a longer text that is. The Sinhala ZWJ + al-lakuna `‍්` is a halant, while the ZWJ by itself is
// a custom script character.
func (r *Run) isOnlyReadInLongerText(ch rune) bool {
	from := r.Config.from
	if from.KramaOfChar(ch) != -1 {
		return false
	}
	pos := r.pos
	for i := from.Map.IndexOf(string(ch)); i >= 0; {
		entry := &from.Map.Entries[i]
		if entry.HasKrama && entry.HasOutput() {
			return pos != r.pos
		}
		next, size := decodeRune(r.text, pos)
		i = entry.Next(next)
		pos += size
	}
	return false
}
