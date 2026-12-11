package scriptdata

import (
	"fmt"
	"slices"
	"unicode/utf8"
)

const (
	charTableBlockBits = 7
	charTableBlockSize = 1 << charTableBlockBits
	charTableBlockMask = charTableBlockSize - 1
	charTableNoBlock   = ^uint32(0)

	// Combined-table raw value encoding (0 = empty, preserving Go's zero-value invariant):
	//   - 0: not present
	//   - 1 .. 0x7FFF: text_to_krama_map index + 1
	//   - 0x8000 .. 0xFFFE: direct krama index | DirectKramaFlag
	//   - 0xFFFF: passthrough skip character (SkipCharTag)
	DirectKramaFlag uint16 = 1 << 15
	SkipCharTag     uint16 = 0xFFFF
)

// charTableBlock is the 128-slot table of one Unicode block (`r >> 7`).
// Slots store a non-zero raw value (`index + 1` for plain tables, or tagged raw values
// for combined tables), so the zero value means "not present".
type charTableBlock struct {
	id    uint32
	table [charTableBlockSize]uint16
}

// CharIndexTable is a dense `rune -> uint16` lookup.
//
// Each script's single-character keys live in ASCII plus a handful of 128-codepoint
// Unicode blocks (its own block, shared Devanagari punctuation, Vedic marks, ...), so
// a direct-indexed table per block replaces string building + hashing with one or two
// array loads. The most-populated non-ASCII block is stored inline to avoid a slice
// loop on the common Brahmic path; any remaining blocks are ordered by population.
//
// Mirrors `CharIndexTable` in the rust package (`script_data/char_table.rs`).
// The zero value is an empty table (note `primaryBlockID` is 0, which equals the
// ASCII block id and is never queried in the `c >= 128` branch).
type CharIndexTable struct {
	ascii          [charTableBlockSize]uint16
	primaryBlockID uint32
	primaryBlock   [charTableBlockSize]uint16
	extraBlocks    []charTableBlock
}

type charTableEntry struct {
	r   rune
	raw uint16
}

// newRawCharIndexTable builds the table keeping the first non-zero raw value seen for each rune.
func newRawCharIndexTable(entries []charTableEntry) CharIndexTable {
	t := CharIndexTable{primaryBlockID: charTableNoBlock}
	var blocks []charTableBlock
	var counts []int
	for _, e := range entries {
		if e.raw == 0 {
			continue
		}
		var slot *uint16
		c := uint32(e.r)
		if c < charTableBlockSize {
			slot = &t.ascii[c]
		} else {
			id := c >> charTableBlockBits
			pos := slices.IndexFunc(blocks, func(b charTableBlock) bool { return b.id == id })
			if pos < 0 {
				blocks = append(blocks, charTableBlock{id: id})
				counts = append(counts, 0)
				pos = len(blocks) - 1
			}
			counts[pos]++
			slot = &blocks[pos].table[c&charTableBlockMask]
		}
		if *slot == 0 {
			*slot = e.raw
		}
	}

	if len(blocks) > 0 {
		// most populated block first (stable, so equal counts keep insertion order)
		order := make([]int, len(blocks))
		for i := range order {
			order[i] = i
		}
		slices.SortStableFunc(order, func(a, b int) int { return counts[b] - counts[a] })
		t.primaryBlockID = blocks[order[0]].id
		t.primaryBlock = blocks[order[0]].table
		if len(order) > 1 {
			t.extraBlocks = make([]charTableBlock, len(order)-1)
			for i := 1; i < len(order); i++ {
				t.extraBlocks[i-1] = blocks[order[i]]
			}
		}
	}
	return t
}

// newCharIndexTable builds a plain `rune -> index` table keeping the first index seen.
func newCharIndexTable(entries []struct {
	r     rune
	index int
}) CharIndexTable {
	rawEntries := make([]charTableEntry, 0, len(entries))
	for _, e := range entries {
		if e.index < 0 || e.index >= 0xffff {
			panic(fmt.Sprintf("CharIndexTable index must fit in u16: %d", e.index))
		}
		rawEntries = append(rawEntries, charTableEntry{r: e.r, raw: uint16(e.index + 1)})
	}
	return newRawCharIndexTable(rawEntries)
}

// newCharIndexTableFromKeys builds the table from the single-rune keys among
// `key(0..n)` (index = position); multi-rune keys are skipped.
func newCharIndexTableFromKeys(n int, key func(i int) string) CharIndexTable {
	entries := make([]charTableEntry, 0, n)
	for i := 0; i < n; i++ {
		if r, ok := singleRune(key(i)); ok {
			if i >= 0xffff {
				panic(fmt.Sprintf("CharIndexTable index must fit in u16: %d", i))
			}
			entries = append(entries, charTableEntry{r: r, raw: uint16(i + 1)})
		}
	}
	return newRawCharIndexTable(entries)
}

func (t *CharIndexTable) getExtra(id uint32, slot uint32) uint16 {
	for i := range t.extraBlocks {
		if t.extraBlocks[i].id == id {
			return t.extraBlocks[i].table[slot]
		}
	}
	return 0
}

// GetRaw returns the raw stored uint16 for `r` (0 if not present).
func (t *CharIndexTable) GetRaw(r rune) uint16 {
	c := uint32(r)
	if c < charTableBlockSize {
		return t.ascii[c]
	}
	id := c >> charTableBlockBits
	if id == t.primaryBlockID {
		return t.primaryBlock[c&charTableBlockMask]
	}
	return t.getExtra(id, c&charTableBlockMask)
}

// Get returns the index stored for `r`, or -1 if not present.
func (t *CharIndexTable) Get(r rune) int {
	return int(t.GetRaw(r)) - 1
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
