package transliterate

import (
	"unicode"
	"unicode/utf8"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

const (
	// ZERO WIDTH JOINER: asks for a conjunct / half form, eg. क्‍ष (shown as the half क्)
	zwj = '\u200D'
	// ZERO WIDTH NON-JOINER: asks for no conjunct, eg. क्‌ष (shown with the visible halant)
	zwnj = '\u200C'
)

// prevItems is the last (at most 3) items read, a byte each, the last one the lowest: its kind and
// whether it is a nuqta. What is written for an item between a brahmic and an `other` script depends on
// them. The highest byte is how many they are.
type prevItems uint32

const (
	kindMask   = 0x0F
	nuqtaBit   = 0x10
	countShift = 24
)

// count is how many there are. Typing: if this is 0, the external context can be cleared
func (p prevItems) count() int { return int(p >> countShift) }

func (p *prevItems) clear() { *p = 0 }

func (p *prevItems) push(kind scriptdata.ListKind, isNuqta bool) {
	item := prevItems(kind)
	if isNuqta {
		item |= nuqtaBit
	}
	*p = min(*p>>countShift+1, 3)<<countShift | *p<<8&0xFFFFFF | item
}

func (p prevItems) lastIsVyanjana() bool { return p&kindMask == prevItems(kindVyanjana) }

// endsWithVyanjana reports that the last item is a vyanjana, or the nuqta of one
func (p prevItems) endsWithVyanjana() bool {
	return p.lastIsVyanjana() || (p&nuqtaBit != 0 && (p >> 8).lastIsVyanjana())
}

// clearIfSyllable clears them if they are a vyanjana (+ nuqta) + mAtrA: the syllable is complete
func (p *prevItems) clearIfSyllable() {
	if *p&kindMask == prevItems(kindMatra) && (*p >> 8).endsWithVyanjana() {
		p.clear()
	}
}

// decodeRune decodes the character at `pos`, its length is 0 at the end of the text
func decodeRune(text string, pos int) (rune, int) {
	if pos >= len(text) {
		return -1, 0
	}
	if b := text[pos]; b < utf8.RuneSelf {
		return rune(b), 1
	}
	return utf8.DecodeRuneInString(text[pos:])
}

// isVedicSvara is one of ॒ ॑ ᳚ ᳛
func isVedicSvara(r rune) bool {
	return r == '\u0952' || r == '\u0951' || r == '\u1CDA' || r == '\u1CDB'
}

// isLatinCombiningMark is a Combining Diacritical Mark (U+0300 - U+036F), the marks of decomposed Latin
// letters (ā as a + U+0304, ḥ as h + U+0323)
func isLatinCombiningMark(r rune) bool { return r >= '\u0300' && r <= '\u036F' }

// isInWord: a character of a word is a letter (Unicode Alphabetic) or a Latin combining mark
func isInWord(r rune) bool {
	return unicode.IsLetter(r) || unicode.Is(unicode.Nl, r) || unicode.Is(unicode.Other_Alphabetic, r) ||
		isLatinCombiningMark(r)
}

// endsInWord reports whether what comes after `text` goes on in a word
func endsInWord(text string) bool {
	last, size := utf8.DecodeLastRuneInString(text)
	return size > 0 && isInWord(last)
}

// TypingAlias is what a key is typed as: the keys of the Vedic svaras in Tamil-Extended.
//
// `x` -> `kSh` (क्ष) is a key in the typing data of each script, so that its `k` does not join the key
// before it. Normal has no typing data.
func TypingAlias(key rune, to *scriptdata.ScriptData) string {
	switch {
	case key == 'x' && to.ScriptName == "Normal":
		return "kSh"
	case key == '_' && to.IsTamilExt:
		return "↓"
	case key == '\'' && to.IsTamilExt:
		return "↑"
	}
	return string(key)
}

// isOmOnlyAtWordStart: between two romanizations, one of them a standard scheme, ॐ is read only at the
// start of a word (there is no vyanjana context to tell `logoṃ` लोगों from ॐ). Normal and Romanized are
// kept as they were.
func isOmOnlyAtWordStart(from, to *scriptdata.ScriptData) bool {
	isStandardScheme := func(s *scriptdata.ScriptData) bool {
		switch s.ScriptName {
		case "SLP1", "Harvard-Kyoto", "ITRANS", "IAST":
			return true
		}
		return false
	}
	return !from.IsBrahmic && !to.IsBrahmic && (isStandardScheme(from) || isStandardScheme(to))
}
