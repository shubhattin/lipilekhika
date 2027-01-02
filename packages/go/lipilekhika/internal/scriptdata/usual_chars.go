package scriptdata

import "unicode/utf8"

// The action table of the usual characters of a script, for the loop of engine.go.
//
// Most of a text is characters which are read on their own and written as one krama. Whether that is
// so for a character depends on its combined lookup, the entry of the map it starts and the character
// after it. Here all of it is one uint32 per character, so the loop needs one load and one (well
// predicted) branch. A character the table can not describe has the UsualSlow bit: the loop then
// leaves it to the general step, which is always right (the table only makes the usual case fast).
const (
	// UsualNoIndex is the index of a character without one in UsualChars.Items
	UsualNoIndex = 256

	// Bits 0..8 and 8..16 of an item: the indexes of two characters that continue it (a longer text of
	// the map), 0 none. (0 is the index of NUL, which is always UsualSlow.)
	UsualNext0Mask  = 0xff
	UsualNext1Shift = 8
	// Bits 16..24: the krama to write (0..116, or FirstCopied + ASCII code for copied ASCII)
	UsualKramaShift = 16
	// Bit 24: this item is a vyanjana (shifted right by UsualKramaShift, yields AfterVyanjana)
	UsualIsVyanjana = AfterVyanjana << UsualKramaShift
	// A character without an index can continue this one. The bit is UsualNoIndex << 18.
	UsualNextNoIndex = 1 << 26
	// An ASCII digit (kept as it is when native numerals are off)
	UsualIsASCIIDigit = 1 << 27
	// Everything else
	UsualSlow = 1 << 30

	// UsualBlockMask is the bits which are the same in a block of 128 characters of 3 bytes (of the
	// UTF-8 read as a little-endian uint32). A string can have invalid UTF-8: they are all the bits
	// that tell it.
	UsualBlockMask = 0xc0feff
)

type UsualChars struct {
	// Items by index: an ASCII character is its code, one of the block of the script is 128 + its place
	// in it, every other one is UsualNoIndex. (The length is a power of two: no bounds check for `index
	// % UsualItemsLen`.)
	Items [UsualItemsLen]uint32
	// Block is `utf8 & UsualBlockMask` of the characters of the block of the script, 0 (no character)
	// if they are not in the table
	Block uint32
}

const UsualItemsLen = 2 * UsualNoIndex

func newUsualChars(s *ScriptData) *UsualChars {
	chars := s.Map.Chars
	u := &UsualChars{}
	block := rune(chars.blockID << blockBits)
	hasBlock := s.IsBrahmic && block >= 0x800 && block < 0xD800
	if hasBlock {
		// the UTF-8 of the first character of the block
		first := string(block)
		u.Block = (uint32(first[0]) | uint32(first[1])<<8 | uint32(first[2])<<16) & UsualBlockMask
	}
	indexOf := func(r rune) uint32 {
		switch {
		case r < blockSize:
			return uint32(r)
		case hasBlock && r>>blockBits == block>>blockBits:
			return blockSize | uint32(r)%blockSize
		}
		return UsualNoIndex
	}
	for i := range s.Map.Entries {
		entry := &s.Map.Entries[i]
		krama := entry.SingleKrama()
		// (ॐ after a vyanjana or inside a word is not read as ॐ)
		isOm := krama == KramaOm && utf8.RuneCountInString(entry.Text) > 1
		entry.Usual = UsualSlow
		if krama >= 0 && !isOm && i != s.DeadConsonantSign && entry.Kind == KindOfKrama(krama) {
			entry.Usual = s.usualKrama(krama)
		}
	}
	itemOf := func(raw uint16) uint32 {
		if raw >= DirectKramaFlag {
			return s.usualKrama(int16(raw &^ DirectKramaFlag))
		}
		entry := &s.Map.Entries[raw]
		item, shift := entry.Usual, 0
		for _, next := range entry.next {
			if index := indexOf(next.char); index == UsualNoIndex {
				item |= UsualNextNoIndex
			} else if shift <= UsualNext1Shift {
				item |= index << shift
				shift += UsualNext1Shift
			} else {
				return UsualSlow
			}
		}
		return item
	}
	for i := range u.Items {
		u.Items[i] = UsualSlow
		switch {
		case i == 0: // (NUL, 0 is no character in an item)
		case i < blockSize:
			if raw := chars.ascii[i]; raw >= SkipCharTag {
				u.Items[i] = uint32(FirstCopied+i) << UsualKramaShift
			} else {
				u.Items[i] = itemOf(raw)
			}
			if i >= '0' && i <= '9' {
				u.Items[i] |= UsualIsASCIIDigit
			}
		case i < UsualNoIndex && hasBlock:
			if raw := chars.block[i%blockSize]; raw < SkipCharTag {
				u.Items[i] = itemOf(raw)
			}
		}
	}
	return u
}

// usualKrama is the item of a character which is read as `krama`
func (s *ScriptData) usualKrama(krama int16) uint32 {
	text := s.KramaTexts[krama]
	kind := KindOfKrama(krama)
	if s.IsBrahmic {
		// Only KramaHalant is written without a joiner (see makeKramas).
		if len(text) > 0 && (text == s.Nuqta || (krama != KramaHalant && text == s.Halant)) {
			return UsualSlow
		}
	} else if kind == ListKindMatra || krama == KramaHalant {
		return UsualSlow
	}
	item := uint32(krama) << UsualKramaShift
	if kind == ListKindVyanjana {
		item |= UsualIsVyanjana
	}
	return item
}
