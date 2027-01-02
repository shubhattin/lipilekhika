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

// Krama encodes a krama's output bytes for fast emission (inline up to WordLen = 8 bytes).
type Krama struct {
	Word uint64 // little-endian output bytes (zero-padded)
	Len  uint8  // byte length, capped at 255
	// UsualLen is Len, or NotUsual when readUsual must take the fallback path (Len > WordLen
	// or EndsWithSuperscript).
	UsualLen uint8
	// Written is the base krama index emitted (alone: own index; after a Brahmic vyanjana: a
	// svara's mAtrA index). HasJoiner is always false in the alone half.
	Written             uint8
	HasJoiner           bool
	EndsWithSuperscript bool
}

const (
	WordLen  = 8
	NotUsual = 0xff
)

// NewKrama encodes joiner+text into a Krama entry.
func NewKrama(joiner, text string) Krama {
	return makeKrama(joiner, text, 0, false)
}

func makeKrama(joiner, text string, written uint8, hasJoiner bool) Krama {
	var word [WordLen]byte
	n := copy(word[:], joiner)
	copy(word[n:], text)
	total := len(joiner) + len(text)
	last, _ := utf8.DecodeLastRuneInString(text)
	endsWithSup := IsSuperscript(last)
	usualLen := uint8(total)
	if total > WordLen || endsWithSup {
		usualLen = NotUsual
	}
	return Krama{
		Word:                binary.LittleEndian.Uint64(word[:]),
		Len:                 uint8(min(total, 255)),
		UsualLen:            usualLen,
		Written:             written,
		HasJoiner:           hasJoiner,
		EndsWithSuperscript: endsWithSup,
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
	// Joiner is what joins items when writing this script: Halant (Brahmic) or inherent vowel (other)
	Joiner string
	Map    Map
	// DeadConsonantSign is the index in Map of a sign written as a consonant + halant (the Tamil
	// anusvAra ம்), -1 if none. Where the sign cannot be it is that consonant + halant.
	DeadConsonantSign int
	// KramaTexts is the text of each krama. The same index is the same letter in every script.
	KramaTexts []string

	kramaChars *CharIndexTable
	// the line of its typing map, -1 for Normal
	typingMap int

	kramasOnce sync.Once
	kramas     *[KramasLen]Krama

	usualOnce  sync.Once
	usualChars *UsualChars
}

const (
	FirstCopied   = 0x80 // copied ASCII slots in Kramas (`0x80 + byte`)
	AfterVyanjana = 0x100
	KramasLen     = 2 * AfterVyanjana // power of two for mask/mod in readUsual
)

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

// Kramas returns the precomputed krama output table (built on first use): `[0..AfterVyanjana)`
// standalone and `[AfterVyanjana..2*AfterVyanjana)` after a vyanjana needing its joiner.
func (s *ScriptData) Kramas() *[KramasLen]Krama {
	s.kramasOnce.Do(func() { s.kramas = s.makeKramas() })
	return s.kramas
}

// makeKramas populates standalone and post-vyanjana kramas (plus copied ASCII at FirstCopied+).
//
// In the canonical krama layout (`1..=44`), every svara sits at an odd index `i` and its mAtrA
// sits at `i + 1`. When a script writes a short and long vowel identically (`KramaTexts[i] ==
// KramaTexts[i-2]`, e.g. Devanagari short e/o), the earlier mAtrA at `i - 1` is used.
func (s *ScriptData) makeKramas() *[KramasLen]Krama {
	kramas := &[KramasLen]Krama{}
	for i, text := range s.KramaTexts {
		kramas[i] = makeKrama("", text, uint8(i), false)
		written, hasJoiner := i, i != KramaHalant
		switch KindOfKrama(int16(i)) {
		case ListKindSvara:
			if s.IsBrahmic {
				written, hasJoiner = i+1, false
				if i >= 3 && text == s.KramaTexts[i-2] {
					written = i - 1
				}
			}
		case ListKindMatra:
			// Neither a mAtrA nor the halant takes a joiner before it (in Other -> Brahmic,
			// usualKrama also marks them UsualSlow so step handles them).
			hasJoiner = false
		}
		joiner := ""
		if hasJoiner {
			joiner = s.Joiner
		}
		kramas[AfterVyanjana+i] = makeKrama(joiner, s.KramaTexts[written], uint8(written), hasJoiner)
	}
	for i := range 0x80 {
		ch, at := string(byte(i)), FirstCopied+i
		kramas[at] = makeKrama("", ch, uint8(at), false)
		kramas[AfterVyanjana+at] = makeKrama(s.Joiner, ch, uint8(at), true)
	}
	return kramas
}

// UsualChars is the action table of the usual characters when reading this script (not for typing).
func (s *ScriptData) UsualChars() *UsualChars {
	s.usualOnce.Do(func() { s.usualChars = newUsualChars(s) })
	return s.usualChars
}
