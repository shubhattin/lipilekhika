package scriptdata

import (
	"encoding/binary"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

// ListKind is what an item is. A krama has a kind in the brahmic scripts only.
type ListKind uint8

const (
	ListKindNone ListKind = iota
	ListKindAnya
	ListKindVyanjana
	ListKindMatra
	ListKindSvara
)

// The krama indexes with a meaning of their own, the same in every script (checked by the generator
// of the script data)
const (
	KramaOm     = 0
	KramaSchwa  = 1
	KramaHalant = 49
	kramaNuqta  = 50
)

// KindOfKrama is the kind of a krama in every brahmic script, ListKindNone if there is none (-1)
func KindOfKrama(krama int16) ListKind {
	switch {
	// (a svara, then its mAtrA)
	case krama >= 1 && krama <= 44:
		if krama%2 == 1 {
			return ListKindSvara
		}
		return ListKindMatra
	case krama >= 52 && krama <= 100:
		return ListKindVyanjana
	}
	return ListKindNone
}

// Entry is a text of a Map and what it is read as.
type Entry struct {
	Text string
	// Krama are its kramas, -1 in it: only the start of longer texts
	Krama []int16
	// HasKrama: Krama is of this text. Else it is the krama with the same text, or empty if there is
	// none.
	HasKrama bool
	// Kind of the text: the one of its kramas, if the data has no other one
	Kind ListKind
	// In a typing map: the index in Customs of the character only this script has, -1 if none
	Custom int
	// Usual is the item of the text for the loop of the usual characters, without the characters that
	// continue it (see usual_chars.go)
	Usual uint32
	// The characters that continue the text to a longer one, and the index of that one
	next []charValue
}

// HasNext reports that longer texts start with this one.
func (e *Entry) HasNext() bool { return len(e.next) > 0 }

// Next is the index of the entry that `r` continues this one to, -1 if there is none
func (e *Entry) Next(r rune) int {
	for _, next := range e.next {
		if next.char == r {
			return int(next.value)
		}
	}
	return -1
}

// HasOutput reports that the text is read as some krama, it is not only the start of longer texts
// (`c` of `ch`).
func (e *Entry) HasOutput() bool {
	return len(e.Krama) > 1 || (len(e.Krama) == 1 && e.Krama[0] != -1)
}

// IsFullyRead is HasOutput, and no part of the text is only the start of a longer one.
func (e *Entry) IsFullyRead() bool {
	for _, krama := range e.Krama {
		if krama == -1 {
			return false
		}
	}
	return e.HasKrama && len(e.Krama) > 0
}

// SingleKrama is the krama of a text which is read as exactly one, else -1
func (e *Entry) SingleKrama() int16 {
	if len(e.Krama) == 1 {
		return e.Krama[0]
	}
	return -1
}

// Map holds texts and the krama they are read as: the texts of a script which are not a krama text of
// one character, or the keys of a typing map. The longest text is found from the first character on
// by following Entry.Next.
type Map struct {
	// Entries in the order of their texts
	Entries []Entry
	// Chars is what a character starts: an entry, a krama text of one character (DirectKramaFlag), or
	// it is copied
	Chars *CharIndexTable
}

// IndexOf is the index of the entry of `text`, -1 if there is none
func (m *Map) IndexOf(text string) int {
	i, found := sort.Find(len(m.Entries), func(i int) int { return strings.Compare(text, m.Entries[i].Text) })
	if !found {
		return -1
	}
	return i
}

// CustomChar is a character that only one script has, or that is typed with a key of its own.
type CustomChar struct {
	Text string
	Kind ListKind
	// Key is the index of its key in the map, -1 if none
	Key int
}

// TypingMap has the keys of typing. It is shared by the scripts with the same ones.
type TypingMap struct {
	Map     Map
	Customs []CustomChar
}

// Krama is a krama as it is written. (Also the text that joins the items.)
type Krama struct {
	// Word is the text (little-endian), then zeros: it is written with one store of 8 bytes. Only the
	// start of a longer text.
	Word uint64
	// Len is the length of the text
	Len uint8
	// AfterVyanjana is the krama that is written after a vyanjana (to a brahmic script): of a svara its
	// mAtrA
	AfterVyanjana uint8
	// EndsWithSuperscript: the text ends with a Tamil-Extended superscript
	EndsWithSuperscript bool
}

// WordLen is the length of the texts that a Krama has in its Word
const WordLen = 8

// NewKrama makes the krama of a text, which is not a svara
func NewKrama(text string) Krama {
	var word [WordLen]byte
	copy(word[:], text)
	last, _ := utf8.DecodeLastRuneInString(text)
	return Krama{
		Word:                binary.LittleEndian.Uint64(word[:]),
		Len:                 uint8(len(text)),
		EndsWithSuperscript: IsSuperscript(last),
	}
}

// IsSuperscript reports a Tamil-Extended superscript number.
func IsSuperscript(r rune) bool { return r == '²' || r == '³' || r == '⁴' }

// ScriptData is the data of a script, with the tables used to look things up in it.
type ScriptData struct {
	ScriptName string
	IsBrahmic  bool
	IsTamilExt bool
	Halant     string // empty if it is not a brahmic script
	Nuqta      string // empty if it has none
	Map        Map
	// DeadConsonantSign is the index in Map of a sign written as a consonant + halant (the Tamil
	// anusvAra ம்), -1 if none. Where the sign cannot be it is that consonant + halant.
	DeadConsonantSign int
	// KramaTexts is the text of each krama. The same index is the same letter in every script.
	KramaTexts []string
	// Kramas are the kramas as they are written. (Its length is a power of two: no bounds check for
	// `krama % KramasLen`. The one of -1 is empty.)
	Kramas *[KramasLen]Krama

	kramaChars *CharIndexTable
	// the line of its typing map, -1 for Normal
	typingMap int

	usualOnce  sync.Once
	usualChars *UsualChars
}

// KramasLen is the length of ScriptData.Kramas
const KramasLen = 128

// KramaText is the text of a krama, empty if there is none (-1)
func (s *ScriptData) KramaText(krama int16) string {
	if krama < 0 || int(krama) >= len(s.KramaTexts) {
		return ""
	}
	return s.KramaTexts[krama]
}

// KramaKind is the kind of a krama, ListKindNone if there is none (-1) or this is not a brahmic script
func (s *ScriptData) KramaKind(krama int16) ListKind {
	if !s.IsBrahmic {
		return ListKindNone
	}
	return KindOfKrama(krama)
}

// KramaOfChar is the first krama with the text `r`, -1 if none
func (s *ScriptData) KramaOfChar(r rune) int16 {
	return int16(s.kramaChars.Get(r)) // (EmptyChar is -1 as well)
}

// UsualChars is the action table of the usual characters when reading this script (not for typing).
func (s *ScriptData) UsualChars() *UsualChars {
	s.usualOnce.Do(func() { s.usualChars = newUsualChars(s) })
	return s.usualChars
}
