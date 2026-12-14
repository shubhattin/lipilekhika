package scriptdata

import "unicode/utf8"

const (
	charTableBlockBits = 7
	charTableBlockSize = 1 << charTableBlockBits
	charTableBlockMask = charTableBlockSize - 1
	charTableNoBlock   = ^uint32(0)

	// Combined-table raw value encoding (matches lipi_data.bin):
	//   - 0x0000 .. 0x7FFF: text_to_krama_map index
	//   - 0x8000 .. 0xFFFD: direct krama index | DirectKramaFlag
	//   - 0xFFFE: passthrough skip character (SkipCharTag)
	//   - 0xFFFF: not present (EmptyChar)
	DirectKramaFlag uint16 = 1 << 15
	SkipCharTag     uint16 = 0xFFFE
	EmptyChar       uint16 = 0xFFFF

	// EmptyU8 marks an empty slot in a u8 char table.
	EmptyU8 uint8 = 0xFF
)

// CharIndexTable is a dense `rune -> uint16` lookup backed by shared pools from lipi_data.bin.
//
// ASCII (0..127) and the most-populated non-ASCII 128-codepoint block are direct array loads;
// any remaining sparse codepoints are stored in sorted `(extraChars, extraVals)` slices.
type CharIndexTable struct {
	ascii          *[charTableBlockSize]uint16
	primaryBlock   *[charTableBlockSize]uint16
	primaryBlockID uint32
	extraChars     []uint32
	extraVals      []uint16
}

func (t *CharIndexTable) getExtra(c uint32) uint16 {
	chars := t.extraChars
	n := len(chars)
	if n == 0 {
		return EmptyChar
	}
	lo, hi := 0, n
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if chars[mid] < c {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo < n && chars[lo] == c {
		return t.extraVals[lo]
	}
	return EmptyChar
}

// GetRaw returns the raw stored uint16 for `r` (EmptyChar if not present).
func (t *CharIndexTable) GetRaw(r rune) uint16 {
	c := uint32(r)
	if c < charTableBlockSize {
		return t.ascii[c]
	}
	if (c >> charTableBlockBits) == t.primaryBlockID {
		return t.primaryBlock[c&charTableBlockMask]
	}
	return t.getExtra(c)
}

// GetMapIndex returns the map entry index for `r` (ignoring direct krama & skip tags), or -1.
func (t *CharIndexTable) GetMapIndex(r rune) int {
	v := t.GetRaw(r)
	if v < DirectKramaFlag {
		return int(v)
	}
	return -1
}

// CharIndexTableU8 is a dense `rune -> uint8` lookup backed by shared pools from lipi_data.bin.
type CharIndexTableU8 struct {
	ascii          *[charTableBlockSize]uint8
	primaryBlock   *[charTableBlockSize]uint8
	primaryBlockID uint32
	extraChars     []uint32
	extraVals      []uint8
}

func (t *CharIndexTableU8) getExtra(c uint32) uint8 {
	chars := t.extraChars
	n := len(chars)
	if n == 0 {
		return EmptyU8
	}
	lo, hi := 0, n
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if chars[mid] < c {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo < n && chars[lo] == c {
		return t.extraVals[lo]
	}
	return EmptyU8
}

// Get returns the index stored for `r`, or -1 if not present.
func (t *CharIndexTableU8) Get(r rune) int {
	c := uint32(r)
	var v uint8
	if c < charTableBlockSize {
		v = t.ascii[c]
	} else if (c >> charTableBlockBits) == t.primaryBlockID {
		v = t.primaryBlock[c&charTableBlockMask]
	} else {
		v = t.getExtra(c)
	}
	if v == EmptyU8 {
		return -1
	}
	return int(v)
}

// singleRune returns the rune if `text` is exactly one (valid) rune.
func singleRune(text string) (rune, bool) {
	if text == "" {
		return 0, false
	}
	r, size := utf8.DecodeRuneInString(text)
	if r == utf8.RuneError || size != len(text) {
		return 0, false
	}
	return r, true
}
