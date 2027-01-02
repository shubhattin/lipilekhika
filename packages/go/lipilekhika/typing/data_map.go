package typing

import (
	"slices"
	"unicode/utf8"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

// ListType is the type of a character of a script.
type ListType string

const (
	// ListTypeAnya is any other character: signs (anusvAra, visarga, ...), digits, punctuation.
	ListTypeAnya ListType = "anya"
	// ListTypeVyanjana is a consonant.
	ListTypeVyanjana ListType = "vyanjana"
	// ListTypeMatra is a vowel sign (mAtrA).
	ListTypeMatra ListType = "matra"
	// ListTypeSvara is an independent vowel.
	ListTypeSvara ListType = "svara"
)

// TypingDataMapItem is a character of a script with the keys that type it.
type TypingDataMapItem struct {
	// Text is the character (or characters) the keys type.
	Text string
	// Type is the type of the character.
	Type ListType
	// Mappings are the keys (typed in Normal) that type Text.
	Mappings []string
}

// ScriptTypingDataMap is the typing data of a script, see [GetScriptTypingDataMap].
type ScriptTypingDataMap struct {
	// CommonKramaMap are the characters common to the scripts (from the krama of the script).
	CommonKramaMap []TypingDataMapItem
	// ScriptSpecificKramaMap are the characters specific to the script.
	// A key that types a common character is listed in CommonKramaMap.
	ScriptSpecificKramaMap []TypingDataMapItem
}

// KramaDataItem is a character of a script's krama with its type, see [GetScriptKramaData].
type KramaDataItem struct {
	Text string
	Type ListType
}

func listTypeOfKind(kind scriptdata.ListKind) ListType {
	switch kind {
	case scriptdata.ListKindVyanjana:
		return ListTypeVyanjana
	case scriptdata.ListKindMatra:
		return ListTypeMatra
	case scriptdata.ListKindSvara:
		return ListTypeSvara
	}
	return ListTypeAnya
}

// GetScriptKramaData returns the krama of a script: its characters with their types.
//
// The krama of every script has the same length, and the characters at the same index
// correspond to each other, so the krama of two scripts can be compared side by side.
// script can be a script or language name (e.g. "Devanagari", "Hindi", "tel").
func GetScriptKramaData(script string) ([]KramaDataItem, error) {
	data, err := scriptdata.GetScriptData(script)
	if err != nil {
		return nil, err
	}
	out := make([]KramaDataItem, len(data.KramaTexts))
	for i, text := range data.KramaTexts {
		out[i] = KramaDataItem{Text: text, Type: listTypeOfKind(data.KramaKind(int16(i)))}
	}
	return out, nil
}

// GetScriptInputTexts returns every text a script reads when converting from it, sorted by
// text: the main text of each character and its other spellings (`R^i` beside `RRi` in ITRANS,
// `x` for क्ष). The texts which are only a step towards a longer one are included too (`O` of
// ITRANS, on the way to `OM`), so to get the other spellings of a text keep the ones which
// convert to the same text as it.
//
// script can be a script or language name (e.g. "Devanagari", "Hindi", "tel").
func GetScriptInputTexts(script string) ([]string, error) {
	data, err := scriptdata.GetScriptData(script)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(data.Map.Entries))
	for i := range data.Map.Entries {
		if entry := &data.Map.Entries[i]; entry.Text != "" && entry.IsFullyRead() {
			out = append(out, entry.Text)
		}
	}
	return out, nil
}

// GetScriptTypingDataMap returns the characters of a script with the keys that type them,
// e.g. to show a typing reference for the script.
//
// script can be a script or language name (e.g. "Devanagari", "Hindi", "tel").
func GetScriptTypingDataMap(script string) (ScriptTypingDataMap, error) {
	data, err := scriptdata.GetScriptData(script)
	if err != nil {
		return ScriptTypingDataMap{}, err
	}
	normal, err := scriptdata.GetScriptData("Normal")
	if err != nil {
		return ScriptTypingDataMap{}, err
	}

	typingMap := data.TypingMap()
	common := make([]TypingDataMapItem, len(data.KramaTexts))
	for i, text := range data.KramaTexts {
		common[i] = TypingDataMapItem{Text: text, Type: listTypeOfKind(data.KramaKind(int16(i)))}
	}
	scriptSpecific := make([]TypingDataMapItem, len(typingMap.Customs))
	for i, custom := range typingMap.Customs {
		scriptSpecific[i] = TypingDataMapItem{Text: custom.Text, Type: listTypeOfKind(custom.Kind)}
	}
	var multiKramaKeys []TypingDataMapItem
	addKey := func(item *TypingDataMapItem, key string) { item.Mappings = append(item.Mappings, key) }

	for i := range typingMap.Map.Entries {
		entry := &typingMap.Map.Entries[i]
		switch {
		case entry.Text == "":
		case entry.Custom >= 0:
			addKey(&scriptSpecific[entry.Custom], entry.Text)
		case len(entry.Krama) == 1:
			// (one without a krama of its own is a prefix of longer keys which is a character too: `sh` ->
			// श, the start of `shh`)
			if krama := entry.Krama[0]; krama >= 0 {
				addKey(&common[krama], entry.Text)
			}
		case !entry.HasNext() && entry.IsFullyRead():
			// A key of several krama (`x` -> क्ष). An intermediate typing state (`AU` of `AUM`) is not a
			// key of its own
			item := TypingDataMapItem{Mappings: []string{entry.Text}}
			for _, krama := range entry.Krama {
				item.Text += data.KramaText(krama)
				item.Type = listTypeOfKind(data.KramaKind(krama))
			}
			multiKramaKeys = append(multiKramaKeys, item)
		}
	}
	// the keys which are not in the typing map at all (`m` -> म), read by their code point
	for i, text := range normal.KramaTexts {
		ch, size := utf8.DecodeRuneInString(text)
		if size > 0 && size == len(text) && normal.KramaOfChar(ch) == int16(i) && typingMap.Map.IndexOf(text) < 0 {
			addKey(&common[i], text)
		}
	}
	return ScriptTypingDataMap{
		CommonKramaMap:         mergeItems(append(common, multiKramaKeys...)),
		ScriptSpecificKramaMap: mergeItems(scriptSpecific),
	}, nil
}

// mergeItems gives the items with the same text (and type) as one. A key whose character the script lacks
// falls back to an empty text (`.a1` to the a1 mAtrA, which is the empty a mAtrA in Devanagari), nothing
// to show for it. The context clearing `q` has no text either.
func mergeItems(items []TypingDataMapItem) []TypingDataMapItem {
	merged := []TypingDataMapItem{}
	for _, item := range items {
		if item.Text == "" || len(item.Mappings) == 0 {
			continue
		}
		i := slices.IndexFunc(merged, func(m TypingDataMapItem) bool { return m.Text == item.Text && m.Type == item.Type })
		if i < 0 {
			i = len(merged)
			merged = append(merged, TypingDataMapItem{Text: item.Text, Type: item.Type})
		}
		for _, key := range item.Mappings {
			if !slices.Contains(merged[i].Mappings, key) {
				merged[i].Mappings = append(merged[i].Mappings, key)
			}
		}
	}
	return merged
}
