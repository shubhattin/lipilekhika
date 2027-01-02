package scriptdata

const (
	blockBits = 7
	blockSize = 1 << blockBits

	// EmptyChar is the value of a character that is not in a CharIndexTable
	EmptyChar uint16 = 0xFFFF
	// SkipCharTag is a blank space or punctuation, copied as it is
	SkipCharTag uint16 = 0xFFFE
	// DirectKramaFlag is the tag bit (of a value below SkipCharTag): the low 15 bits are the index of
	// a krama text and not of an entry of the map
	DirectKramaFlag uint16 = 1 << 15
)

// CharIndexTable is a dense `rune -> uint16` lookup: a table each for ASCII and the block of the
// script (128 code points), the few other characters are searched.
type CharIndexTable struct {
	ascii, block [blockSize]uint16
	// `code point >> 7` of the block
	blockID uint32
	others  []charValue
}

type charValue struct {
	char  rune
	value uint16
}

// newCharIndexTable makes an empty table, `block` is the first code point of the block of the script
func newCharIndexTable(block uint32) *CharIndexTable {
	t := &CharIndexTable{blockID: block >> blockBits}
	for i := range blockSize {
		t.ascii[i], t.block[i] = EmptyChar, EmptyChar
	}
	return t
}

// add sets the value of `r`, the first one set is kept
func (t *CharIndexTable) add(r rune, value uint16) {
	if t.Get(r) != EmptyChar {
		return
	}
	switch c := uint32(r); c >> blockBits {
	case 0:
		t.ascii[c] = value
	case t.blockID:
		t.block[c%blockSize] = value
	default:
		t.others = append(t.others, charValue{r, value})
	}
}

// Get returns the value of `r`, EmptyChar if there is none
func (t *CharIndexTable) Get(r rune) uint16 {
	c := uint32(r)
	if c < blockSize {
		return t.ascii[c]
	}
	if c>>blockBits == t.blockID {
		return t.block[c%blockSize]
	}
	for _, other := range t.others {
		if other.char == r {
			return other.value
		}
	}
	return EmptyChar
}
