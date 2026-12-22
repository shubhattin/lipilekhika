package scriptdata

type ScriptType string

const (
	ScriptTypeBrahmic ScriptType = "brahmic"
	ScriptTypeOther   ScriptType = "other"
	ScriptTypeAll     ScriptType = "all"
)

type CheckIn string

const (
	CheckInInput  CheckIn = "input"
	CheckInOutput CheckIn = "output"
)

// ListKind is the character kind tag in Brahmic scripts (matches lipi_data.bin).
type ListKind uint8

const (
	ListKindNone ListKind = iota
	ListKindAnya
	ListKindVyanjana
	ListKindMatra
	ListKindSvara
)

// ListMeta holds value-type character metadata (kind + svara linked matra krama index).
type ListMeta struct {
	Kind          ListKind
	MatraKramaIdx int16
}

// ListMetaEmpty represents a missing list metadata value.
var ListMetaEmpty = ListMeta{Kind: ListKindNone, MatraKramaIdx: -1}

// ListMetaAnya represents a synthetic `anya` list metadata value.
var ListMetaAnya = ListMeta{Kind: ListKindAnya, MatraKramaIdx: -1}

// ListMetaOfKind constructs a ListMeta with the given kind and no linked matra.
func ListMetaOfKind(kind ListKind) ListMeta {
	return ListMeta{Kind: kind, MatraKramaIdx: -1}
}

const (
	KramaFlagHalant uint8 = 1 << 0
	KramaFlagNuqta  uint8 = 1 << 1
)

// KramaKind classifies a map entry's Krama list (stored in bits 0..2 of CompactMapEntry.Flags).
type KramaKind uint8

const (
	KramaKindNone KramaKind = iota
	KramaKindHasOutput
	KramaKindPrefixOnly
)

// KramaMeta holds flat per-krama metadata for L1-friendly hot-path lookups.
type KramaMeta struct {
	Text          string
	Kind          ListKind
	Flags         uint8
	MatraKramaIdx int16
}

// CustomScriptCharItem holds one entry of `custom_script_chars_arr`.
type CustomScriptCharItem struct {
	Text    string
	BackRef int16 // -1 if none
	Kind    ListKind
}

const (
	CompactNoRune      rune  = -1
	CompactNoOverflow  uint8 = 0xFF
	CompactFlagHasNext uint8 = 1 << 2
	CompactFlagHasTran uint8 = 1 << 3
)

// CompactMapEntry is a 16-byte value-type trie/map record mirroring lipi_data.bin's compact_maps.
// Inline 2 transitions cover >99.9% of transition checks.
type CompactMapEntry struct {
	T0Rune           rune
	T1Rune           rune
	T0Target         uint8
	T1Target         uint8
	OverflowIdx      uint8
	SingleKrama      int8
	FallbackKramaIdx int8
	CustomBackRef    int8
	FallbackKind     ListKind
	Flags            uint8 // bits0..2 KramaKind, bit2 HasNext, bit3 HasTrans, bits4..8 charLen
}

// KramaKind returns the entry's KramaKind (bits 0..2 of Flags).
func (e CompactMapEntry) KramaKind() KramaKind {
	return KramaKind(e.Flags & 3)
}

// HasNext reports whether the entry has any continuation keys.
func (e CompactMapEntry) HasNext() bool {
	return (e.Flags & CompactFlagHasNext) != 0
}

// HasTrans reports whether the entry has at least one trie transition.
func (e CompactMapEntry) HasTrans() bool {
	return (e.Flags & CompactFlagHasTran) != 0
}

// KramaOfEntry is the index of the krama that the entry stands for, negative if it is not a single
// one. (FallbackKramaIdx is only set where there is no krama, both are -1 else.)
func (e CompactMapEntry) KramaOfEntry() int {
	return int(e.SingleKrama & e.FallbackKramaIdx)
}

// NextTarget looks up the direct trie transition for `r`, returning -1 if none.
func (e CompactMapEntry) NextTarget(r rune, overflow Overflow) int {
	if e.T0Rune == r {
		return int(e.T0Target)
	}
	if e.T1Rune == r {
		return int(e.T1Target)
	}
	if e.OverflowIdx != CompactNoOverflow {
		return overflow.Get(int(e.OverflowIdx), r)
	}
	return -1
}

// MapTable is a zero-copy view over a script's text_to_krama_map or typing_text_to_krama_map
// in lipi_data.bin.
type MapTable struct {
	Compact  []CompactMapEntry
	textOff  []uint16
	textLen  []uint8
	krama    []uint16
	Overflow Overflow
	pools    *blobPools
}

func (m MapTable) Len() int {
	return len(m.Compact)
}

func (m MapTable) Text(i int) string {
	off := int(m.textOff[i])
	return m.pools.strs[off : off+int(m.textLen[i])]
}

func (m MapTable) Krama(i int) []int16 {
	return m.pools.mapKrama(m.krama[i])
}

func (m MapTable) HasNext(i int) bool {
	return m.Compact[i].HasNext()
}

func (m MapTable) NextTarget(i int, r rune) int {
	return m.Compact[i].NextTarget(r, m.Overflow)
}

// ScriptData holds all read-only data and prebuilt lookup tables of one script from lipi_data.bin.
type ScriptData struct {
	ScriptName string
	ScriptID   uint8
	ScriptType ScriptType

	// KramaMeta holds per-krama text, kind, flags, and linked matra index (same length/order as krama_text_arr).
	KramaMeta            []KramaMeta
	CustomScriptCharsArr []CustomScriptCharItem

	TextToKramaMap       MapTable
	TypingTextToKramaMap MapTable

	// Single-rune lookup of krama entries (`r -> krama index`, -1 if none).
	KramaTextCharLookup CharIndexTableU8
	// Combined single-rune lookup for non-typing transliteration (map entries, direct krama, skip chars).
	CombinedCharLookup CharIndexTable
	// Combined single-rune lookup for typing mode (`Normal -> self`).
	TypingCombinedCharLookup CharIndexTable

	// Hash tables (u8 slots in lipi_data.bin) for multi-rune lookups (and all custom chars).
	kramaHash  []uint8
	mapHash    []uint8
	typingHash []uint8
	customHash []uint8

	// Index in TextToKramaMap of a sign written as consonant + halant (Tamil anusvAra ம்), -1 if none.
	DeadConsonantSignIndex int

	SchwaProperty  bool
	Halant         string
	Nuqta          *string
	SchwaCharacter string

	// see Fast
	fast lazyFastData
}

// KramaIndexOfText returns the first krama index whose text equals `text`, or -1 if not found.
func (s *ScriptData) KramaIndexOfText(text string) int {
	if r, ok := singleRune(text); ok {
		return s.KramaTextCharLookup.Get(r)
	}
	return hashLookup(s.kramaHash, text, func(i int) string {
		return s.KramaMeta[i].Text
	})
}

// TextToKramaMapIndex returns the index of `text` in `TextToKramaMap` (or `TypingTextToKramaMap`),
// or -1 if not found.
func (s *ScriptData) TextToKramaMapIndex(text string, useTypingMap bool) int {
	if r, ok := singleRune(text); ok {
		return s.TextToKramaMapCharIndex(r, useTypingMap)
	}
	if useTypingMap {
		return hashLookup(s.typingHash, text, func(i int) string {
			return s.TypingTextToKramaMap.Text(i)
		})
	}
	return hashLookup(s.mapHash, text, func(i int) string {
		return s.TextToKramaMap.Text(i)
	})
}

// TextToKramaMapCharIndex is TextToKramaMapIndex for a single rune (no string needed).
func (s *ScriptData) TextToKramaMapCharIndex(r rune, useTypingMap bool) int {
	if useTypingMap {
		return s.TypingCombinedCharLookup.GetMapIndex(r)
	}
	return s.CombinedCharLookup.GetMapIndex(r)
}

// CustomScriptCharIndex returns the index of `text` in `CustomScriptCharsArr`, or -1 if not found.
func (s *ScriptData) CustomScriptCharIndex(text string) int {
	return hashLookup(s.customHash, text, func(i int) string {
		return s.CustomScriptCharsArr[i].Text
	})
}

type Rule struct {
	Type string

	UseReplace *bool
	CheckIn    *CheckIn

	Prev        []int16
	Following   []int16
	ToReplace   [][]int16
	ReplaceWith []int16
	ReplaceText *string
}

type CustomOption struct {
	FromScriptName []string
	FromScriptType *ScriptType
	ToScriptName   []string
	ToScriptType   *ScriptType
	CheckIn        CheckIn
	Rules          []Rule
}

type ScriptListData struct {
	Scripts             []string
	Langs               []string
	LangScriptMap       map[string]string
	ScriptAlternatesMap map[string]string

	// set of `Scripts` (for the already normalized fast path)
	scriptSet map[string]struct{}
}
