package scriptdata

import (
	"encoding/binary"
	"sync"
	"unicode/utf8"
)

// FastKrama is a krama as the streaming fast paths read it: 16 bytes with everything they need, its
// text (if it is not a long one) is written with a single 8-byte store.
type FastKrama struct {
	// Word is the first 8 bytes of the text (little-endian), then zeros
	Word uint64
	// from the low bits: the length of the text, the kind, the krama of the mAtrA of a svara (8 bits
	// each) and the flags
	meta uint32
}

const (
	// NoKrama is a krama without a text (a place of FastKramas that is not used)
	NoKrama = 255

	fastKramaKindShift  = 8
	fastKramaMatraShift = 16

	fastKramaMaxLen = 8

	// The flags, as bits of Flags
	FastKramaIsHalant   = 1 << 0
	FastKramaIsNuqta    = 1 << 1
	FastKramaIsVyanjana = 1 << 2
	FastKramaIsSvara    = 1 << 3
	FastKramaIsMatra    = 1 << 4
	// The text (of a svara also the one of its mAtrA) is not all in Word
	FastKramaIsLong = 1 << 5

	fastKramaFlagsShift = 24
)

func fastKramaOf(km KramaMeta, all []KramaMeta) FastKrama {
	k := fastText(km.Text)
	flags, matra := uint32(0), uint32(NoKrama)
	if km.MatraKramaIdx >= 0 {
		matra = uint32(km.MatraKramaIdx)
		if len(all[matra].Text) > fastKramaMaxLen {
			flags |= FastKramaIsLong
		}
	}
	if len(km.Text) > fastKramaMaxLen {
		flags |= FastKramaIsLong
	}
	if km.Flags&KramaFlagHalant != 0 {
		flags |= FastKramaIsHalant
	}
	if km.Flags&KramaFlagNuqta != 0 {
		flags |= FastKramaIsNuqta
	}
	switch km.Kind {
	case ListKindVyanjana:
		flags |= FastKramaIsVyanjana
	case ListKindSvara:
		flags |= FastKramaIsSvara
	case ListKindMatra:
		flags |= FastKramaIsMatra
	}
	k.meta |= uint32(km.Kind)<<fastKramaKindShift | matra<<fastKramaMatraShift | flags<<fastKramaFlagsShift
	return k
}

// fastText is a text without a kind
func fastText(text string) FastKrama {
	var word [8]byte
	copy(word[:], text)
	return FastKrama{Word: binary.LittleEndian.Uint64(word[:]), meta: uint32(len(text))}
}

// Len is the length of the text in bytes
func (k FastKrama) Len() int { return int(k.meta & 0xff) }

func (k FastKrama) Kind() ListKind { return ListKind(k.meta >> fastKramaKindShift & 0xff) }

// MatraIdx is the krama of the mAtrA of a svara, NoKrama if none
func (k FastKrama) MatraIdx() int { return int(k.meta >> fastKramaMatraShift & 0xff) }

// Flags has the FastKramaIs... bits
func (k FastKrama) Flags() uint32 { return k.meta >> fastKramaFlagsShift }

func (k FastKrama) IsHalant() bool { return k.Flags()&FastKramaIsHalant != 0 }

func (k FastKrama) IsNuqta() bool { return k.Flags()&FastKramaIsNuqta != 0 }

func (k FastKrama) IsHalantOrNuqta() bool {
	return k.Flags()&(FastKramaIsHalant|FastKramaIsNuqta) != 0
}

// The action table of the usual characters: most of a text is characters which are read on their own
// and written as one krama. Whether that is so for a character depends on its combined lookup, the
// entry of the map it starts and the character after it. All of it is one uint32 per character, so a
// loop needs one load and one (well predicted) branch. A character the table can not describe has
// the UsualSlow bit: the loop then takes the general step, which is always right.
const (
	// UsualNoIndex is the index of a character without one: an ASCII character has its code, one of
	// the block of the script 128 + its place in it
	UsualNoIndex = 256

	// The indexes of two characters that continue this one (a longer text of the map), 0 none.
	// (0 is the index of NUL: after it a text just takes the general step.)
	UsualNext0Mask  = 0xff
	UsualNext1Shift = 8
	// The krama that is written
	UsualKramaShift = 16
	// Not a mAtrA or halant: a vyanjana before it keeps its inherent vowel
	UsualEndsSyllable = 1 << 24
	UsualIsVyanjana   = 1 << 25
	// A character without an index can continue this one. The bit is UsualNoIndex << 18.
	UsualNextNoIndex = 1 << 26
	// An ASCII digit (kept as it is when the native numerals are off)
	UsualIsASCIIDigit = 1 << 27
	// Copied as it is, there is no krama
	UsualCopy = 1 << 28
	// Everything else
	UsualSlow = 1 << 29

	// UsualBlockMask is the bits which are the same in a block of 128 characters of 3 bytes (of the
	// UTF-8 read as a little-endian uint32). A string can have invalid UTF-8: they are all the bits
	// that tell it.
	UsualBlockMask = 0xc0feff
)

// UsualItems is the action table. Its length is a power of two: no bounds check for `index %
// UsualItemsLen`.
type UsualItems [UsualItemsLen]uint32

const UsualItemsLen = 2 * UsualNoIndex

type FastKramas [256]FastKrama

// FastData is what the streaming fast paths read of a script. See ScriptData.Fast.
type FastData struct {
	// Kramas is ScriptData.KramaMeta. (As long as an index of the tables can be: no bounds check.)
	Kramas FastKramas
	// Joiner is what joins the items when writing this script: the halant (brahmic), else the
	// inherent vowel (its text and length only)
	Joiner FastKrama
	// The halant and the nuqta (each is one character), -1 if there is none
	Halant, Nuqta rune
	// Usual is the action table of the script's own characters (not for typing)
	Usual UsualItems
	// UsualBlock is `utf8 & UsualBlockMask` of the characters of the block of the script, 0 (no
	// character) if they are not in the table
	UsualBlock uint32
}

type lazyFastData struct {
	once sync.Once
	data *FastData
}

// Fast returns the data of the streaming fast paths, made on the first use of the script (6 KB)
func (s *ScriptData) Fast() *FastData {
	s.fast.once.Do(func() { s.fast.data = newFastData(s) })
	return s.fast.data
}

func newFastData(s *ScriptData) *FastData {
	f := &FastData{Halant: -1, Nuqta: -1}
	for i, km := range s.KramaMeta {
		f.Kramas[i] = fastKramaOf(km, s.KramaMeta)
	}
	for i := len(s.KramaMeta); i < len(f.Kramas); i++ {
		f.Kramas[i] = fastKramaOf(KramaMeta{MatraKramaIdx: -1}, nil)
	}
	isBrahmic := s.ScriptType == ScriptTypeBrahmic
	if isBrahmic {
		f.Joiner = fastText(s.Halant)
		f.Halant, _ = utf8.DecodeRuneInString(s.Halant)
		if s.Nuqta != nil {
			f.Nuqta, _ = utf8.DecodeRuneInString(*s.Nuqta)
		}
	} else {
		f.Joiner = fastText(s.SchwaCharacter)
	}

	chars := &s.CombinedCharLookup
	block := chars.primaryBlockID << charTableBlockBits
	withBlock := isBrahmic && chars.primaryBlockID != charTableNoBlock && block >= 0x800 && block < 0xD800
	indexOf := func(r rune) int {
		switch c := uint32(r); {
		case c < charTableBlockSize:
			return int(c)
		case withBlock && c>>charTableBlockBits == chars.primaryBlockID:
			return charTableBlockSize | int(c&charTableBlockMask)
		}
		return UsualNoIndex
	}
	for i := range f.Usual {
		switch {
		case i < charTableBlockSize:
			f.Usual[i] = f.usualItem(chars.ascii[i], s.TextToKramaMap, indexOf)
			if i >= '0' && i <= '9' {
				f.Usual[i] |= UsualIsASCIIDigit
			}
		case i < UsualNoIndex && withBlock:
			raw := chars.primaryBlock[i&charTableBlockMask]
			f.Usual[i] = f.usualItem(raw, s.TextToKramaMap, indexOf)
		default:
			f.Usual[i] = UsualSlow
		}
	}
	if withBlock {
		// the UTF-8 of the first character of the block
		first := string(rune(block))
		f.UsualBlock = (uint32(first[0]) | uint32(first[1])<<8 | uint32(first[2])<<16) & UsualBlockMask
	}
	return f
}

// usualItem is the item of a character whose combined lookup is `raw`
func (f *FastData) usualItem(raw uint16, m MapTable, indexOf func(rune) int) uint32 {
	if raw >= SkipCharTag {
		return UsualCopy | UsualEndsSyllable
	}
	item := uint32(0)
	krama := int(raw &^ DirectKramaFlag)
	if raw < DirectKramaFlag {
		entry := m.Compact[raw]
		krama = entry.KramaOfEntry()
		if krama < 0 || entry.FallbackKind != ListKindNone || entry.OverflowIdx != CompactNoOverflow {
			return UsualSlow
		}
		for shift, next := range [2]rune{entry.T0Rune, entry.T1Rune} {
			if next == CompactNoRune {
				continue
			}
			if index := indexOf(next); index == UsualNoIndex {
				item |= UsualNextNoIndex
			} else {
				item |= uint32(index) << (shift * UsualNext1Shift)
			}
		}
	}
	if f.Kramas[krama].IsNuqta() {
		return UsualSlow
	}
	km := f.Kramas[krama]
	if km.Kind() != ListKindMatra && !km.IsHalant() {
		item |= UsualEndsSyllable
	}
	if km.Kind() == ListKindVyanjana {
		item |= UsualIsVyanjana
	}
	return item | uint32(krama)<<UsualKramaShift
}
