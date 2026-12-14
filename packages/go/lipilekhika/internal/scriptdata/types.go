package scriptdata

import (
	"bytes"
	"encoding/gob"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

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

// ListKind is the character kind tag in Brahmic scripts.
type ListKind uint8

const (
	// ListKindNone is the kind of an entry without a Brahmic list kind.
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

type TextToKramaMap struct {
	Next          string
	Krama         []int16
	FallbackKind  ListKind
	CustomBackRef *int16

	// NextChars holds the runes of `Next`, for allocation-free membership checks.
	// Runtime only (set in the ordered entry arrays by `initLookups`, not serialized).
	NextChars []rune
}

type KramaTextItem struct {
	Text          string
	Kind          ListKind
	MatraKramaIdx int16
}

func (k *KramaTextItem) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) > 0 && trimmed[0] == '"' {
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return err
		}
		*k = KramaTextItem{Text: text, Kind: ListKindNone, MatraKramaIdx: -1}
		return nil
	}
	var tuple []json.RawMessage
	if err := json.Unmarshal(trimmed, &tuple); err != nil {
		return err
	}
	if len(tuple) < 2 || len(tuple) > 3 {
		return fmt.Errorf("krama_text_arr tuple must have length 2 or 3, got %d", len(tuple))
	}
	var text string
	if err := json.Unmarshal(tuple[0], &text); err != nil {
		return err
	}
	var kind uint8
	if err := json.Unmarshal(tuple[1], &kind); err != nil {
		return err
	}
	if kind > uint8(ListKindSvara) {
		return fmt.Errorf("invalid krama list kind: %d", kind)
	}
	matraIdx := int16(-1)
	if len(tuple) == 3 {
		if err := json.Unmarshal(tuple[2], &matraIdx); err != nil {
			return err
		}
	}
	*k = KramaTextItem{Text: text, Kind: ListKind(kind), MatraKramaIdx: matraIdx}
	return nil
}

type CustomScriptCharItem struct {
	Text    string
	BackRef *int16
	Kind    ListKind
}

func (c *CustomScriptCharItem) UnmarshalJSON(data []byte) error {
	var tuple []json.RawMessage
	if err := json.Unmarshal(data, &tuple); err != nil {
		return err
	}
	if len(tuple) < 2 || len(tuple) > 3 {
		return fmt.Errorf("custom_script_chars_arr tuple must have length 2 or 3, got %d", len(tuple))
	}
	var text string
	if err := json.Unmarshal(tuple[0], &text); err != nil {
		return err
	}
	var backRef *int16
	if string(bytes.TrimSpace(tuple[1])) != "null" {
		var ref int16
		if err := json.Unmarshal(tuple[1], &ref); err != nil {
			return err
		}
		backRef = &ref
	}
	kind := ListKindNone
	if len(tuple) == 3 && string(bytes.TrimSpace(tuple[2])) != "null" {
		var k uint8
		if err := json.Unmarshal(tuple[2], &k); err != nil {
			return err
		}
		if k > uint8(ListKindSvara) {
			return fmt.Errorf("invalid custom script char kind: %d", k)
		}
		kind = ListKind(k)
	}
	*c = CustomScriptCharItem{Text: text, BackRef: backRef, Kind: kind}
	return nil
}

type TextMapEntry struct {
	Text  string
	Value TextToKramaMap
}

func (t *TextMapEntry) UnmarshalJSON(data []byte) error {
	var tuple []json.RawMessage
	if err := json.Unmarshal(data, &tuple); err != nil {
		return err
	}
	if len(tuple) < 1 || len(tuple) > 5 {
		return fmt.Errorf("text map tuple must have length 1..5, got %d", len(tuple))
	}
	var text string
	if err := json.Unmarshal(tuple[0], &text); err != nil {
		return err
	}
	var val TextToKramaMap
	if len(tuple) >= 2 {
		raw := bytes.TrimSpace(tuple[1])
		if string(raw) != "null" {
			if len(raw) > 0 && raw[0] == '[' {
				if err := json.Unmarshal(raw, &val.Krama); err != nil {
					return err
				}
			} else {
				var single int16
				if err := json.Unmarshal(raw, &single); err != nil {
					return err
				}
				val.Krama = []int16{single}
			}
		}
	}
	if len(tuple) >= 3 {
		raw := bytes.TrimSpace(tuple[2])
		if string(raw) != "null" {
			if err := json.Unmarshal(raw, &val.Next); err != nil {
				return err
			}
		}
	}
	if len(tuple) >= 4 {
		raw := bytes.TrimSpace(tuple[3])
		if string(raw) != "null" {
			var k uint8
			if err := json.Unmarshal(raw, &k); err != nil {
				return err
			}
			if k > uint8(ListKindSvara) {
				return fmt.Errorf("invalid fallback_kind: %d", k)
			}
			val.FallbackKind = ListKind(k)
		}
	}
	if len(tuple) >= 5 {
		raw := bytes.TrimSpace(tuple[4])
		if string(raw) != "null" {
			var ref int16
			if err := json.Unmarshal(raw, &ref); err != nil {
				return err
			}
			val.CustomBackRef = &ref
		}
	}
	*t = TextMapEntry{Text: text, Value: val}
	return nil
}

const (
	KramaFlagHalant uint8 = 1 << 0
	KramaFlagNuqta  uint8 = 1 << 1
)

// KramaKind classifies a TextToKramaMap's Krama slice.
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

// NextTransitions stores overflow trie transitions (>2 entries) for a CompactMapEntry.
type NextTransitions struct {
	Chars   []rune
	Targets []uint16
	Table   *CharIndexTable
}

func newNextTransitions(runes []rune, targets []uint16) NextTransitions {
	if len(runes) <= 4 {
		c := make([]rune, len(runes))
		t := make([]uint16, len(targets))
		copy(c, runes)
		copy(t, targets)
		return NextTransitions{Chars: c, Targets: t}
	}
	entries := make([]charTableEntry, len(runes))
	for i, r := range runes {
		entries[i] = charTableEntry{r: r, raw: targets[i] + 1}
	}
	tbl := newRawCharIndexTable(entries)
	return NextTransitions{Table: &tbl}
}

func (n *NextTransitions) Get(r rune) int {
	if n.Table != nil {
		return n.Table.Get(r)
	}
	for i, c := range n.Chars {
		if c == r {
			return int(n.Targets[i])
		}
	}
	return -1
}

const (
	CompactNoRune      rune   = -1
	CompactNoOverflow  uint16 = 0xFFFF
	CompactFlagHasNext uint8  = 1 << 0
	CompactFlagHasTran uint8  = 1 << 1
)

// CompactMapEntry is a compact value-type mirror of TextMapEntry for L1-friendly trie walks
// and single-krama emission (inline 2 transitions cover >99.9% of transition checks).
type CompactMapEntry struct {
	T0Rune           rune
	T1Rune           rune
	T0Target         uint16
	T1Target         uint16
	OverflowIdx      uint16
	SingleKrama      int16
	FallbackKramaIdx int16
	CustomBackRef    int16
	FallbackKind     ListKind
	Kind             KramaKind
	Flags            uint8
}

// NextTarget looks up the direct trie transition for `r`, returning -1 if none.
func (e CompactMapEntry) NextTarget(r rune, overflow []NextTransitions) int {
	if e.T0Rune == r {
		return int(e.T0Target)
	}
	if e.T1Rune == r {
		return int(e.T1Target)
	}
	if e.OverflowIdx != CompactNoOverflow {
		return overflow[e.OverflowIdx].Get(r)
	}
	return -1
}

// SharedTypingRuntime holds the prebuilt typing-map lookup structures shared across all scripts
// referencing the same `TypingMapRef`.
type SharedTypingRuntime struct {
	Entries             []TextMapEntry
	Map                 map[string]TextToKramaMap
	Lookup              map[string]int
	CharLookup          CharIndexTable
	CombinedCharLookup  CharIndexTable
	CompactMap          []CompactMapEntry
	OverflowTransitions []NextTransitions
}

func buildSharedTypingRuntime(entries []TextMapEntry, normal *ScriptData) *SharedTypingRuntime {
	arr := withNextChars(append([]TextMapEntry(nil), entries...))
	lookup := entriesIndexLookup(arr)
	var overflow []NextTransitions
	var normalLookup map[string]int
	var normalKramas []KramaTextItem
	if normal != nil {
		normalLookup = normal.KramaTextLookup
		normalKramas = normal.KramaTextArr
	}
	compact := buildCompactMap(arr, lookup, normalLookup, &overflow)
	rt := &SharedTypingRuntime{
		Entries:             arr,
		Map:                 textEntriesToMap(arr),
		Lookup:              lookup,
		CharLookup:          newCharIndexTableFromKeys(len(arr), func(i int) string { return arr[i].Text }),
		CompactMap:          compact,
		OverflowTransitions: overflow,
	}
	if normal != nil {
		rt.CombinedCharLookup = buildCombinedCharTable(arr, normalKramas)
	}
	return rt
}

type ScriptData struct {
	ScriptName string     `json:"script_name"`
	ScriptID   uint8      `json:"script_id"`
	ScriptType ScriptType `json:"script_type"`

	KramaTextArr         []KramaTextItem        `json:"krama_text_arr"`
	CustomScriptCharsArr []CustomScriptCharItem `json:"custom_script_chars_arr"`
	TypingMapRef         string                 `json:"typing_map_ref,omitempty"`

	TextMap              map[string]TextToKramaMap `json:"-"`
	TypingTextMap        map[string]TextToKramaMap `json:"-"`
	TypingTextMapEntries []TextMapEntry            `json:"-"` // ordered for index lookup

	KramaTextLookup         map[string]int `json:"-"`
	CustomScriptCharsLookup map[string]int `json:"-"`

	// Runtime lookups built by `initLookups` (mirrors the rust `CommonScriptAttr` lookups)

	// TextToKramaMapArr is `TextMap` as an (ordered) array, indexed by the lookups below
	TextToKramaMapArr []TextMapEntry `json:"-"`
	// TypingTextToKramaMapArr is `typing_text_to_krama_map` in its source order (custom back refs index into it)
	TypingTextToKramaMapArr []TextMapEntry `json:"-"`
	// text -> index in `TextToKramaMapArr`
	TextToKramaLookup map[string]int `json:"-"`
	// text -> index in `TypingTextToKramaMapArr`
	TypingTextToKramaLookup map[string]int `json:"-"`
	// single-rune keys of `KramaTextArr` -> index (first index wins)
	KramaTextCharLookup CharIndexTable `json:"-"`
	// single-rune keys of `TextToKramaMapArr` -> index
	TextToKramaCharLookup CharIndexTable `json:"-"`
	// single-rune keys of `TypingTextToKramaMapArr` -> index
	TypingTextToKramaCharLookup CharIndexTable `json:"-"`
	// Combined single-rune lookup for non-typing transliteration (skip chars, map entries, direct krama)
	CombinedCharLookup CharIndexTable `json:"-"`
	// Combined single-rune lookup for typing mode (`Normal -> self`)
	TypingCombinedCharLookup CharIndexTable `json:"-"`
	// Flat per-krama metadata (text, kind, matra krama index, halant/nuqta flags)
	KramaMeta []KramaMeta `json:"-"`
	// Compact runtime trie/map tables mirroring TextToKramaMapArr / TypingTextToKramaMapArr
	CompactMap                []CompactMapEntry `json:"-"`
	CompactTypingMap          []CompactMapEntry `json:"-"`
	OverflowTransitions       []NextTransitions `json:"-"`
	TypingOverflowTransitions []NextTransitions `json:"-"`
	// index in `TextToKramaMapArr` of a sign written as a consonant + halant (the Tamil anusvAra
	// ம்), -1 if none. Where the sign cannot be it is that consonant + halant.
	DeadConsonantSignIndex int `json:"-"`

	SchwaProperty  bool    `json:"schwa_property,omitempty"`
	Halant         string  `json:"halant,omitempty"`
	Nuqta          *string `json:"nuqta,omitempty"`
	SchwaCharacter string  `json:"schwa_character,omitempty"`
}

func (s *ScriptData) attachSharedTypingRuntime(rt *SharedTypingRuntime) {
	if rt == nil {
		s.TypingTextMapEntries = nil
		s.TypingTextMap = nil
		s.TypingTextToKramaMapArr = nil
		s.TypingTextToKramaLookup = nil
		s.TypingTextToKramaCharLookup = CharIndexTable{}
		s.TypingCombinedCharLookup = CharIndexTable{}
		s.CompactTypingMap = nil
		s.TypingOverflowTransitions = nil
		return
	}
	s.TypingTextMapEntries = rt.Entries
	s.TypingTextMap = rt.Map
	s.TypingTextToKramaMapArr = rt.Entries
	s.TypingTextToKramaLookup = rt.Lookup
	s.TypingTextToKramaCharLookup = rt.CharLookup
	s.TypingCombinedCharLookup = rt.CombinedCharLookup
	s.CompactTypingMap = rt.CompactMap
	s.TypingOverflowTransitions = rt.OverflowTransitions
}

func (s *ScriptData) initLookups() {
	s.KramaTextLookup = make(map[string]int, len(s.KramaTextArr))
	for i, item := range s.KramaTextArr {
		if _, exists := s.KramaTextLookup[item.Text]; !exists {
			s.KramaTextLookup[item.Text] = i
		}
	}
	s.CustomScriptCharsLookup = make(map[string]int, len(s.CustomScriptCharsArr))
	for i, item := range s.CustomScriptCharsArr {
		if _, exists := s.CustomScriptCharsLookup[item.Text]; !exists {
			s.CustomScriptCharsLookup[item.Text] = i
		}
	}

	s.TextToKramaMapArr = withNextChars(textMapToSortedEntries(s.TextMap))
	s.TextToKramaLookup = entriesIndexLookup(s.TextToKramaMapArr)

	s.KramaTextCharLookup = newCharIndexTableFromKeys(len(s.KramaTextArr), func(i int) string {
		return s.KramaTextArr[i].Text
	})
	s.TextToKramaCharLookup = newCharIndexTableFromKeys(len(s.TextToKramaMapArr), func(i int) string {
		return s.TextToKramaMapArr[i].Text
	})

	// Flat KramaMeta table
	s.KramaMeta = make([]KramaMeta, len(s.KramaTextArr))
	hasNuqta := s.ScriptType == ScriptTypeBrahmic && s.Nuqta != nil
	nuqtaStr := ""
	if hasNuqta {
		nuqtaStr = *s.Nuqta
	}
	for i, item := range s.KramaTextArr {
		var flags uint8
		if s.ScriptType == ScriptTypeBrahmic && s.Halant != "" && item.Text == s.Halant {
			flags |= KramaFlagHalant
		}
		if hasNuqta && item.Text == nuqtaStr {
			flags |= KramaFlagNuqta
		}
		s.KramaMeta[i] = KramaMeta{
			Text:          item.Text,
			Kind:          item.Kind,
			Flags:         flags,
			MatraKramaIdx: item.MatraKramaIdx,
		}
	}

	// Combined single-rune table: unconditional skip chars win first, then text_to_krama_map,
	// then tagged direct krama indices, then '~' as skip if not present in either.
	s.CombinedCharLookup = buildCombinedCharTable(s.TextToKramaMapArr, s.KramaTextArr)

	// Compact trie/map table for text_to_krama_map
	var overflow []NextTransitions
	s.CompactMap = buildCompactMap(s.TextToKramaMapArr, s.TextToKramaLookup, s.KramaTextLookup, &overflow)
	s.OverflowTransitions = overflow

	// Build typing lookups inline only if entries are present and not yet attached via shared runtime
	if len(s.TypingTextMapEntries) > 0 || len(s.TypingTextMap) > 0 {
		entries := typingEntriesForGob(*s)
		rt := buildSharedTypingRuntime(entries, nil)
		s.attachSharedTypingRuntime(rt)
	}

	s.DeadConsonantSignIndex = s.deadConsonantSignIndex()
}

// InitTypingLookups finishes typing-mode lookups that depend on Normal's krama table.
func (s *ScriptData) InitTypingLookups(normal *ScriptData) {
	if normal == nil {
		return
	}
	s.TypingCombinedCharLookup = buildCombinedCharTable(s.TypingTextToKramaMapArr, normal.KramaTextArr)
	for i := range s.CompactTypingMap {
		if s.CompactTypingMap[i].Kind == KramaKindNone {
			if idx, ok := normal.KramaTextLookup[s.TypingTextToKramaMapArr[i].Text]; ok {
				s.CompactTypingMap[i].FallbackKramaIdx = int16(idx)
			}
		}
	}
}

var alwaysSkipRunes = [...]rune{' ', '\n', '\r', '\t', ',', '!', '@', '?', '%'}

func buildCombinedCharTable(mapArr []TextMapEntry, kramaArr []KramaTextItem) CharIndexTable {
	entries := make([]charTableEntry, 0, len(alwaysSkipRunes)+len(mapArr)+len(kramaArr)+1)
	for _, r := range alwaysSkipRunes {
		entries = append(entries, charTableEntry{r: r, raw: SkipCharTag})
	}
	for i := range mapArr {
		if r, ok := singleRune(mapArr[i].Text); ok {
			entries = append(entries, charTableEntry{r: r, raw: uint16(i + 1)})
		}
	}
	for i := range kramaArr {
		if r, ok := singleRune(kramaArr[i].Text); ok {
			entries = append(entries, charTableEntry{r: r, raw: uint16(i) | DirectKramaFlag})
		}
	}
	entries = append(entries, charTableEntry{r: '~', raw: SkipCharTag})
	return newRawCharIndexTable(entries)
}

func buildCompactMap(
	entries []TextMapEntry,
	lookup map[string]int,
	kramaLookup map[string]int,
	overflow *[]NextTransitions,
) []CompactMapEntry {
	out := make([]CompactMapEntry, len(entries))
	var tRunes []rune
	var tTargets []uint16
	for i := range entries {
		text := entries[i].Text
		m := &entries[i].Value
		kind := KramaKindNone
		singleKrama := int16(-1)
		if len(m.Krama) == 1 && m.Krama[0] >= 0 {
			kind = KramaKindHasOutput
			singleKrama = m.Krama[0]
		} else if len(m.Krama) > 0 {
			hasOut := false
			hasNeg := false
			for _, k := range m.Krama {
				if k != -1 {
					hasOut = true
				} else {
					hasNeg = true
				}
			}
			if hasOut {
				kind = KramaKindHasOutput
			} else if hasNeg {
				kind = KramaKindPrefixOnly
			}
		}
		customBackRef := int16(-1)
		if m.CustomBackRef != nil {
			customBackRef = *m.CustomBackRef
		}
		fallbackKramaIdx := int16(-1)
		if kind == KramaKindNone && kramaLookup != nil {
			if idx, ok := kramaLookup[text]; ok {
				fallbackKramaIdx = int16(idx)
			}
		}
		tRunes = tRunes[:0]
		tTargets = tTargets[:0]
		for _, r := range m.NextChars {
			if nextIdx, ok := lookup[text+string(r)]; ok {
				tRunes = append(tRunes, r)
				tTargets = append(tTargets, uint16(nextIdx))
			}
		}
		t0Rune, t1Rune := CompactNoRune, CompactNoRune
		var t0Target, t1Target uint16
		overflowIdx := CompactNoOverflow
		if len(tRunes) >= 1 {
			t0Rune, t0Target = tRunes[0], tTargets[0]
		}
		if len(tRunes) >= 2 {
			t1Rune, t1Target = tRunes[1], tTargets[1]
		}
		if len(tRunes) > 2 {
			overflowIdx = uint16(len(*overflow))
			*overflow = append(*overflow, newNextTransitions(tRunes[2:], tTargets[2:]))
		}
		var flags uint8
		if len(m.Next) > 0 {
			flags |= CompactFlagHasNext
		}
		if len(tRunes) > 0 {
			flags |= CompactFlagHasTran
		}
		out[i] = CompactMapEntry{
			T0Rune:           t0Rune,
			T1Rune:           t1Rune,
			T0Target:         t0Target,
			T1Target:         t1Target,
			OverflowIdx:      overflowIdx,
			SingleKrama:      singleKrama,
			FallbackKramaIdx: fallbackKramaIdx,
			CustomBackRef:    customBackRef,
			FallbackKind:     m.FallbackKind,
			Kind:             kind,
			Flags:            flags,
		}
	}
	return out
}

// deadConsonantSignIndex finds the sign written as a consonant + halant (the Tamil anusvAra ம்),
// see `DeadConsonantSignIndex`.
func (s *ScriptData) deadConsonantSignIndex() int {
	if s.ScriptType != ScriptTypeBrahmic || s.Halant == "" {
		return -1
	}
	kindOf := func(kramaIdx int) ListKind {
		if kramaIdx < 0 || kramaIdx >= len(s.KramaTextArr) {
			return ListKindNone
		}
		return s.KramaTextArr[kramaIdx].Kind
	}
	for i, entry := range s.TextToKramaMapArr {
		krama := entry.Value.Krama
		if len(krama) != 1 || kindOf(int(krama[0])) == ListKindVyanjana || !strings.HasSuffix(entry.Text, s.Halant) {
			continue
		}
		consonant := strings.TrimSuffix(entry.Text, s.Halant)
		if _, ok := singleRune(consonant); !ok {
			continue
		}
		if kindOf(s.KramaTextCharLookup.Get([]rune(consonant)[0])) == ListKindVyanjana {
			return i
		}
	}
	return -1
}

// withNextChars fills `NextChars` of each entry from `Next`.
func withNextChars(entries []TextMapEntry) []TextMapEntry {
	for i := range entries {
		next := entries[i].Value.Next
		if len(next) == 0 {
			continue
		}
		entries[i].Value.NextChars = []rune(next)
	}
	return entries
}

// entriesIndexLookup maps each text to its (first) index in `entries`
func entriesIndexLookup(entries []TextMapEntry) map[string]int {
	out := make(map[string]int, len(entries))
	for i, entry := range entries {
		if _, exists := out[entry.Text]; !exists {
			out[entry.Text] = i
		}
	}
	return out
}

// TextToKramaMapIndex returns the index of `text` in `TextToKramaMapArr`
// (or `TypingTextToKramaMapArr` if `useTypingMap`), -1 if not found.
func (s *ScriptData) TextToKramaMapIndex(text string, useTypingMap bool) int {
	var idx int
	var ok bool
	if useTypingMap {
		idx, ok = s.TypingTextToKramaLookup[text]
	} else {
		idx, ok = s.TextToKramaLookup[text]
	}
	if !ok {
		return -1
	}
	return idx
}

// TextToKramaMapCharIndex is TextToKramaMapIndex for a single rune (no string needed).
func (s *ScriptData) TextToKramaMapCharIndex(r rune, useTypingMap bool) int {
	if useTypingMap {
		return s.TypingTextToKramaCharLookup.Get(r)
	}
	return s.TextToKramaCharLookup.Get(r)
}

type scriptDataGob struct {
	ScriptName string
	ScriptID   uint8
	ScriptType ScriptType

	KramaTextArr         []kramaTextItemGob
	CustomScriptCharsArr []customScriptCharItemGob
	TextMapEntries       []textMapEntryGob
	TypingMapRef         string

	SchwaProperty  bool
	Halant         string
	Nuqta          *string
	SchwaCharacter string
}

type kramaTextItemGob struct {
	Text          string
	Kind          ListKind
	MatraKramaIdx int16
}

type customScriptCharItemGob struct {
	Text    string
	BackRef int16
	Kind    ListKind
}

type textToKramaMapGob struct {
	Next          string
	Krama         []int16
	FallbackKind  ListKind
	CustomBackRef int16
}

type textMapEntryGob struct {
	Text  string
	Value textToKramaMapGob
}

// TypingMapBlobEntry holds one deduplicated shared typing map in `script_data.gob`.
type TypingMapBlobEntry struct {
	Ref     string
	Entries []textMapEntryGob
}

const missingRefSentinel int16 = -1

func refToGob(v *int16) int16 {
	if v == nil {
		return missingRefSentinel
	}
	return *v
}

func refFromGob(v int16) *int16 {
	if v == missingRefSentinel {
		return nil
	}
	out := v
	return &out
}

func kramaTextArrToGob(items []KramaTextItem) []kramaTextItemGob {
	out := make([]kramaTextItemGob, 0, len(items))
	for _, item := range items {
		out = append(out, kramaTextItemGob{
			Text:          item.Text,
			Kind:          item.Kind,
			MatraKramaIdx: item.MatraKramaIdx,
		})
	}
	return out
}

func kramaTextArrFromGob(items []kramaTextItemGob) []KramaTextItem {
	out := make([]KramaTextItem, 0, len(items))
	for _, item := range items {
		out = append(out, KramaTextItem{
			Text:          item.Text,
			Kind:          item.Kind,
			MatraKramaIdx: item.MatraKramaIdx,
		})
	}
	return out
}

func customScriptCharsToGob(items []CustomScriptCharItem) []customScriptCharItemGob {
	out := make([]customScriptCharItemGob, 0, len(items))
	for _, item := range items {
		out = append(out, customScriptCharItemGob{
			Text:    item.Text,
			BackRef: refToGob(item.BackRef),
			Kind:    item.Kind,
		})
	}
	return out
}

func customScriptCharsFromGob(items []customScriptCharItemGob) []CustomScriptCharItem {
	out := make([]CustomScriptCharItem, 0, len(items))
	for _, item := range items {
		out = append(out, CustomScriptCharItem{
			Text:    item.Text,
			BackRef: refFromGob(item.BackRef),
			Kind:    item.Kind,
		})
	}
	return out
}

func textEntryToGob(entry TextMapEntry) textMapEntryGob {
	return textMapEntryGob{
		Text: entry.Text,
		Value: textToKramaMapGob{
			Next:          entry.Value.Next,
			Krama:         entry.Value.Krama,
			FallbackKind:  entry.Value.FallbackKind,
			CustomBackRef: refToGob(entry.Value.CustomBackRef),
		},
	}
}

func textEntryFromGob(entry textMapEntryGob) TextMapEntry {
	return TextMapEntry{
		Text: entry.Text,
		Value: TextToKramaMap{
			Next:          entry.Value.Next,
			Krama:         entry.Value.Krama,
			FallbackKind:  entry.Value.FallbackKind,
			CustomBackRef: refFromGob(entry.Value.CustomBackRef),
		},
	}
}

func textEntriesToGob(entries []TextMapEntry) []textMapEntryGob {
	out := make([]textMapEntryGob, 0, len(entries))
	for _, entry := range entries {
		out = append(out, textEntryToGob(entry))
	}
	return out
}

func textEntriesFromGob(entries []textMapEntryGob) []TextMapEntry {
	out := make([]TextMapEntry, 0, len(entries))
	for _, entry := range entries {
		out = append(out, textEntryFromGob(entry))
	}
	return out
}

func typingEntriesForGob(s ScriptData) []TextMapEntry {
	// typing_text_to_krama_map is index-addressed by custom script char back refs.
	// Preserve source order when available; sorting breaks those references.
	if len(s.TypingTextMapEntries) > 0 {
		out := make([]TextMapEntry, len(s.TypingTextMapEntries))
		copy(out, s.TypingTextMapEntries)
		return out
	}
	return textMapToSortedEntries(s.TypingTextMap)
}

func (s ScriptData) GobEncode() ([]byte, error) {
	textEntries := textMapToSortedEntries(s.TextMap)

	wire := scriptDataGob{
		ScriptName:           s.ScriptName,
		ScriptID:             s.ScriptID,
		ScriptType:           s.ScriptType,
		KramaTextArr:         kramaTextArrToGob(s.KramaTextArr),
		CustomScriptCharsArr: customScriptCharsToGob(s.CustomScriptCharsArr),
		TextMapEntries:       textEntriesToGob(textEntries),
		TypingMapRef:         s.TypingMapRef,
		SchwaProperty:        s.SchwaProperty,
		Halant:               s.Halant,
		Nuqta:                s.Nuqta,
		SchwaCharacter:       s.SchwaCharacter,
	}

	var buf bytes.Buffer
	if err := gob.NewEncoder(&buf).Encode(wire); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (s *ScriptData) GobDecode(data []byte) error {
	var wire scriptDataGob
	if err := gob.NewDecoder(bytes.NewReader(data)).Decode(&wire); err != nil {
		return err
	}
	*s = ScriptData{
		ScriptName:           wire.ScriptName,
		ScriptID:             wire.ScriptID,
		ScriptType:           wire.ScriptType,
		KramaTextArr:         kramaTextArrFromGob(wire.KramaTextArr),
		CustomScriptCharsArr: customScriptCharsFromGob(wire.CustomScriptCharsArr),
		TypingMapRef:         wire.TypingMapRef,
		TextMap:              textEntriesToMap(textEntriesFromGob(wire.TextMapEntries)),
		SchwaProperty:        wire.SchwaProperty,
		Halant:               wire.Halant,
		Nuqta:                wire.Nuqta,
		SchwaCharacter:       wire.SchwaCharacter,
	}
	s.initLookups()
	return nil
}

func (s *ScriptData) UnmarshalJSON(data []byte) error {
	type scriptDataWire struct {
		ScriptName string     `json:"script_name"`
		ScriptID   uint8      `json:"script_id"`
		ScriptType ScriptType `json:"script_type"`

		KramaTextArr         []KramaTextItem        `json:"krama_text_arr"`
		TextToKramaMap       []TextMapEntry         `json:"text_to_krama_map"`
		TypingMapRef         string                 `json:"typing_map_ref"`
		CustomScriptCharsArr []CustomScriptCharItem `json:"custom_script_chars_arr"`

		SchwaProperty  bool    `json:"schwa_property"`
		Halant         string  `json:"halant"`
		Nuqta          *string `json:"nuqta"`
		SchwaCharacter string  `json:"schwa_character"`
	}

	var wire scriptDataWire
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	if wire.ScriptType != ScriptTypeBrahmic && wire.ScriptType != ScriptTypeOther {
		return fmt.Errorf("invalid script_type: %q", wire.ScriptType)
	}

	textMap, err := convertTextMap(wire.TextToKramaMap)
	if err != nil {
		return fmt.Errorf("text_to_krama_map: %w", err)
	}

	*s = ScriptData{
		ScriptName:           wire.ScriptName,
		ScriptID:             wire.ScriptID,
		ScriptType:           wire.ScriptType,
		KramaTextArr:         wire.KramaTextArr,
		CustomScriptCharsArr: wire.CustomScriptCharsArr,
		TypingMapRef:         wire.TypingMapRef,
		TextMap:              textMap,
		SchwaProperty:        wire.SchwaProperty,
		Halant:               wire.Halant,
		Nuqta:                wire.Nuqta,
		SchwaCharacter:       wire.SchwaCharacter,
	}
	s.initLookups()
	return nil
}

func convertTextMap(entries []TextMapEntry) (map[string]TextToKramaMap, error) {
	out := make(map[string]TextToKramaMap, len(entries))
	for _, entry := range entries {
		out[entry.Text] = entry.Value
	}
	return out, nil
}

func textMapToSortedEntries(input map[string]TextToKramaMap) []TextMapEntry {
	keys := make([]string, 0, len(input))
	for key := range input {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make([]TextMapEntry, 0, len(keys))
	for _, key := range keys {
		out = append(out, TextMapEntry{Text: key, Value: input[key]})
	}
	return out
}

func textEntriesToMap(entries []TextMapEntry) map[string]TextToKramaMap {
	out := make(map[string]TextToKramaMap, len(entries))
	for _, entry := range entries {
		out[entry.Text] = entry.Value
	}
	return out
}

type Rule struct {
	Type string `json:"type"`

	UseReplace *bool    `json:"use_replace,omitempty"`
	CheckIn    *CheckIn `json:"check_in,omitempty"`

	Prev        []int16   `json:"prev,omitempty"`
	Following   []int16   `json:"following,omitempty"`
	ToReplace   [][]int16 `json:"to_replace,omitempty"`
	ReplaceWith []int16   `json:"replace_with,omitempty"`
	ReplaceText *string   `json:"replace_text,omitempty"`
}

func (r *Rule) UnmarshalJSON(data []byte) error {
	type rawRule struct {
		Type        string    `json:"type"`
		UseReplace  *bool     `json:"use_replace"`
		CheckIn     *CheckIn  `json:"check_in"`
		Prev        []int16   `json:"prev"`
		Following   []int16   `json:"following"`
		ToReplace   [][]int16 `json:"to_replace"`
		ReplaceWith []int16   `json:"replace_with"`
		ReplaceText *string   `json:"replace_text"`
	}

	var raw rawRule
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}

	switch raw.Type {
	case "replace_prev_krama_keys":
		if len(raw.Prev) == 0 || len(raw.Following) == 0 {
			return fmt.Errorf("replace_prev_krama_keys requires prev/following")
		}
	case "direct_replace":
		if len(raw.ToReplace) == 0 {
			return fmt.Errorf("direct_replace requires to_replace")
		}
	default:
		return fmt.Errorf("unknown rule type: %q", raw.Type)
	}

	*r = Rule{
		Type:        raw.Type,
		UseReplace:  raw.UseReplace,
		CheckIn:     raw.CheckIn,
		Prev:        raw.Prev,
		Following:   raw.Following,
		ToReplace:   raw.ToReplace,
		ReplaceWith: raw.ReplaceWith,
		ReplaceText: raw.ReplaceText,
	}
	return nil
}

type CustomOption struct {
	FromScriptName []string    `json:"from_script_name,omitempty"`
	FromScriptType *ScriptType `json:"from_script_type,omitempty"`
	ToScriptName   []string    `json:"to_script_name,omitempty"`
	ToScriptType   *ScriptType `json:"to_script_type,omitempty"`
	CheckIn        CheckIn     `json:"check_in"`
	Rules          []Rule      `json:"rules"`
}

type ScriptListJSON struct {
	Scripts             map[string]uint8  `json:"scripts"`
	Langs               map[string]uint8  `json:"langs"`
	LangScriptMap       map[string]string `json:"lang_script_map"`
	ScriptAlternatesMap map[string]string `json:"script_alternates_map"`
}

type ScriptListData struct {
	Scripts             []string
	Langs               []string
	LangScriptMap       map[string]string
	ScriptAlternatesMap map[string]string

	// set of `Scripts` (for the already normalized fast path)
	scriptSet map[string]struct{}
}

type ScriptDataEntry struct {
	Name string
	Data ScriptData
}

type ScriptDataBlob struct {
	Entries    []ScriptDataEntry
	TypingMaps []TypingMapBlobEntry
}

type CustomOptionEntry struct {
	Key   string
	Value CustomOption
}

type CustomOptionsBlob struct {
	Entries []CustomOptionEntry
}

type Uint8KV struct {
	Key   string
	Value uint8
}

type StringKV struct {
	Key   string
	Value string
}

type ScriptListBlob struct {
	Scripts             []Uint8KV
	Langs               []Uint8KV
	LangScriptMap       []StringKV
	ScriptAlternatesMap []StringKV
}

func NewScriptDataBlob(input map[string]ScriptData, typingMaps map[string][]TextMapEntry) ScriptDataBlob {
	keys := make([]string, 0, len(input))
	for key := range input {
		keys = append(keys, key)
	}
	sort.Strings(keys)

	entries := make([]ScriptDataEntry, 0, len(keys))
	for _, key := range keys {
		data := input[key]
		data.initLookups()
		entries = append(entries, ScriptDataEntry{Name: key, Data: data})
	}

	tKeys := make([]string, 0, len(typingMaps))
	for ref := range typingMaps {
		tKeys = append(tKeys, ref)
	}
	sort.Strings(tKeys)

	tEntries := make([]TypingMapBlobEntry, 0, len(tKeys))
	for _, ref := range tKeys {
		tEntries = append(tEntries, TypingMapBlobEntry{
			Ref:     ref,
			Entries: textEntriesToGob(typingMaps[ref]),
		})
	}
	return ScriptDataBlob{Entries: entries, TypingMaps: tEntries}
}

func (b *ScriptDataBlob) BuildRuntimeMap() map[string]*ScriptData {
	out := make(map[string]*ScriptData, len(b.Entries))
	for i := range b.Entries {
		out[b.Entries[i].Name] = &b.Entries[i].Data
	}
	normal := out["Normal"]
	shared := make(map[string]*SharedTypingRuntime, len(b.TypingMaps))
	for _, tm := range b.TypingMaps {
		shared[tm.Ref] = buildSharedTypingRuntime(textEntriesFromGob(tm.Entries), normal)
	}
	for _, data := range out {
		if data.TypingMapRef != "" {
			if rt, ok := shared[data.TypingMapRef]; ok {
				data.attachSharedTypingRuntime(rt)
			}
		} else if normal != nil {
			data.InitTypingLookups(normal)
		}
	}
	return out
}

func (b ScriptDataBlob) ToMap() map[string]ScriptData {
	ptrMap := b.BuildRuntimeMap()
	out := make(map[string]ScriptData, len(ptrMap))
	for name, data := range ptrMap {
		out[name] = *data
	}
	return out
}

func NewCustomOptionsBlob(input map[string]CustomOption) CustomOptionsBlob {
	keys := make([]string, 0, len(input))
	for key := range input {
		keys = append(keys, key)
	}
	sort.Strings(keys)

	entries := make([]CustomOptionEntry, 0, len(keys))
	for _, key := range keys {
		entries = append(entries, CustomOptionEntry{Key: key, Value: input[key]})
	}
	return CustomOptionsBlob{Entries: entries}
}

func (b CustomOptionsBlob) ToMap() map[string]CustomOption {
	out := make(map[string]CustomOption, len(b.Entries))
	for _, entry := range b.Entries {
		out[entry.Key] = entry.Value
	}
	return out
}

func NewScriptListBlob(input ScriptListJSON) ScriptListBlob {
	return ScriptListBlob{
		Scripts:             sortU8Map(input.Scripts),
		Langs:               sortU8Map(input.Langs),
		LangScriptMap:       sortStringMap(input.LangScriptMap),
		ScriptAlternatesMap: sortStringMap(input.ScriptAlternatesMap),
	}
}

func (b ScriptListBlob) ToJSON() ScriptListJSON {
	return ScriptListJSON{
		Scripts:             u8SliceToMap(b.Scripts),
		Langs:               u8SliceToMap(b.Langs),
		LangScriptMap:       stringSliceToMap(b.LangScriptMap),
		ScriptAlternatesMap: stringSliceToMap(b.ScriptAlternatesMap),
	}
}

func sortU8Map(input map[string]uint8) []Uint8KV {
	keys := make([]string, 0, len(input))
	for key := range input {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make([]Uint8KV, 0, len(keys))
	for _, key := range keys {
		out = append(out, Uint8KV{Key: key, Value: input[key]})
	}
	return out
}

func sortStringMap(input map[string]string) []StringKV {
	keys := make([]string, 0, len(input))
	for key := range input {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make([]StringKV, 0, len(keys))
	for _, key := range keys {
		out = append(out, StringKV{Key: key, Value: input[key]})
	}
	return out
}

func u8SliceToMap(entries []Uint8KV) map[string]uint8 {
	out := make(map[string]uint8, len(entries))
	for _, entry := range entries {
		out[entry.Key] = entry.Value
	}
	return out
}

func stringSliceToMap(entries []StringKV) map[string]string {
	out := make(map[string]string, len(entries))
	for _, entry := range entries {
		out[entry.Key] = entry.Value
	}
	return out
}
