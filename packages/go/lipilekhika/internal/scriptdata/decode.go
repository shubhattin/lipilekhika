package scriptdata

// Reading the script data: data/script_data.txt, written by `bun run make-script-data`
// (`write_js_script_data` of `make_output_script_data.ts`) in the encoding that the JS package embeds
// too.
//
// A script is decoded and its lookup tables are built on its first use. The lines are, in this order:
// the alphabet and its two lists of offsets, a script each, a typing map each and a custom option
// each.

import (
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	embedded "github.com/shubhattin/lipilekhika/packages/go/lipilekhika/data"
)

const (
	firstScriptLine = 3
	typingMapCount  = 7
)

var lines = sync.OnceValue(func() []string { return strings.Split(embedded.ScriptData, "\n") })

func scriptLine(i int) string    { return lines()[firstScriptLine+i] }
func typingMapLine(i int) string { return scriptLine(len(scriptList.Scripts) + i) }
func optionLine(i int) string    { return typingMapLine(typingMapCount + i) }

// items are the items of a list, none for an empty text
func items(text, separator string) []string {
	if text == "" {
		return nil
	}
	return strings.Split(text, separator)
}

// fields are the first `n` fields of a record, a missing one is empty
func fields(text, separator string, n int) []string {
	out := strings.SplitN(text, separator, n)
	return append(out, make([]string, n-len(out))...)
}

// number is -1 for an empty text
func number(text string) int {
	n, err := strconv.Atoi(text)
	if err != nil {
		return -1
	}
	return n
}

func readKramas(text string) []int16 {
	var kramas []int16
	for _, item := range items(text, "/") {
		kramas = append(kramas, int16(number(item)))
	}
	return kramas
}

// kindOfNumber: the kinds are numbered as in the data
func kindOfNumber(text string) ListKind { return ListKind(max(number(text), 0)) }

// kindOfKramas is the kind of a text which is read as `kramas`
func kindOfKramas(kramas []int16) ListKind {
	var kinds []ListKind
	for _, krama := range kramas {
		if krama != -1 {
			kinds = append(kinds, KindOfKrama(krama))
		}
	}
	switch {
	case len(kinds) == 0:
		return ListKindNone
	case slices.Contains(kinds, ListKindMatra) && slices.Contains(kinds, ListKindVyanjana):
		return ListKindAnya
	case slices.Contains(kinds, ListKindNone):
		return kinds[len(kinds)-1]
	}
	return kinds[0]
}

func singleRune(text string) (rune, bool) {
	r, size := utf8.DecodeRuneInString(text)
	return r, size > 0 && size == len(text)
}

// withoutLast is `text` without its last character, and that character
func withoutLast(text string) (string, rune) {
	last, size := utf8.DecodeLastRuneInString(text)
	return text[:len(text)-size], last
}

// blockOffsets has the offsets of the characters of the alphabet in the block of a script, -1 for the
// others
var blockOffsets = sync.OnceValue(func() (offsets [2][blockSize]rune) {
	alphabet := lines()[0]
	for list := range offsets {
		for i := range offsets[list] {
			offsets[list][i] = -1
		}
		for i, offset := range items(lines()[1+list], ",") {
			offsets[list][alphabet[i]] = rune(number(offset))
		}
	}
	return offsets
})

// decode decodes a text of a script whose block starts at `block` (0: it is not encoded): a character
// of the block is one of the alphabet, or `~` and one, and "`" is before a character which is not
func decode(text string, block rune) string {
	if block == 0 {
		return text
	}
	offsets := blockOffsets()
	var b strings.Builder
	list, isEscaped := 0, false
	for _, r := range text {
		switch {
		case !isEscaped && list == 0 && r == '`':
			isEscaped = true
			continue
		case !isEscaped && list == 0 && r == '~':
			list = 1
			continue
		case !isEscaped && r < blockSize && offsets[list][r] >= 0:
			r = block + offsets[list][r]
		}
		b.WriteRune(r)
		list, isEscaped = 0, false
	}
	return b.String()
}

// addEntries adds `text:krama/krama:kind:custom,...` (the parts after the text may be missing or
// empty). An entry takes the place of one with the same text.
func addEntries(entries map[string]Entry, text string, block rune) {
	for _, item := range items(text, ",") {
		f := fields(item, ":", 4)
		text := decode(f[0], block)
		entries[text] = Entry{
			Text: text, Krama: readKramas(f[1]), HasKrama: f[1] != "", Kind: kindOfNumber(f[2]), Custom: number(f[3]),
		}
	}
}

// firstIndexes has the kramas of a script by their texts (first index wins)
func firstIndexes(kramaTexts []string) map[string]int16 {
	indexes := make(map[string]int16, len(kramaTexts))
	for i, text := range kramaTexts {
		if _, ok := indexes[text]; !ok {
			indexes[text] = int16(i)
		}
	}
	return indexes
}

// newMap makes the map of the entries. `kramaTexts` are of the script that the texts are in (Normal for
// the keys of a typing map).
func newMap(byText map[string]Entry, kramaTexts []string, block uint32) Map {
	kramas := firstIndexes(kramaTexts)
	entries := make([]Entry, 0, len(byText))
	for _, entry := range byText {
		entries = append(entries, entry)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Text < entries[j].Text })
	chars := newCharIndexTable(block)
	// blank spaces and punctuation
	for _, r := range " \n\r\t,!@?%" {
		chars.add(r, SkipCharTag)
	}
	indexes := make(map[string]int, len(entries))
	for i := range entries {
		entry := &entries[i]
		if entry.Text == "" {
			continue
		}
		indexes[entry.Text] = i
		if krama, ok := kramas[entry.Text]; ok && !entry.HasKrama {
			entry.Krama = []int16{krama}
		}
		if entry.Kind == ListKindNone {
			entry.Kind = kindOfKramas(entry.Krama)
		}
		head, last := withoutLast(entry.Text)
		if head == "" {
			chars.add(last, uint16(i))
		} else if parent, ok := indexes[head]; ok {
			entries[parent].next = append(entries[parent].next, charValue{last, uint16(i)})
		}
	}
	for i, text := range kramaTexts {
		if r, ok := singleRune(text); ok {
			chars.add(r, uint16(i)|DirectKramaFlag)
		}
	}
	// (a letter in some romanization schemes)
	chars.add('~', SkipCharTag)
	return Map{Entries: entries, Chars: chars}
}

// defaultBlock is the block of the characters of a script without one of its own: Latin Extended
// Additional, of the romanizations (ṛ ṭ ḍ ṇ ṣ ...)
const defaultBlock = 0x1e00

// readScript reads `flags block typing_map kramas entries` (flags: `0` not a brahmic script, `1`, `2`
// with the schwa property, `3` and `4` the same without letters for the vocalic r and l)
func readScript(index int) *ScriptData {
	f := fields(scriptLine(index), " ", 5)
	flags := f[0]
	blockStart, _ := strconv.ParseUint(f[1], 16, 32)
	block := rune(blockStart)
	s := &ScriptData{
		ScriptName:        scriptList.Scripts[index],
		IsBrahmic:         flags != "0",
		DeadConsonantSign: -1,
		KramaTexts:        strings.Split(decode(f[3], block), ","),
		Kramas:            &[KramasLen]Krama{},
		typingMap:         number(f[2]),
	}
	s.IsTamilExt = s.ScriptName == "Tamil-Extended"
	if s.IsBrahmic {
		s.Halant, s.Nuqta = s.KramaTexts[KramaHalant], s.KramaTexts[kramaNuqta]
	}

	entries := map[string]Entry{}
	addEntries(entries, f[4], block)
	// The entries which are what their text is in the krama texts are left out in the data: the kramas
	// of more than one character...
	kramas := firstIndexes(s.KramaTexts)
	add := func(text string) {
		if _, ok := entries[text]; !ok {
			entry := Entry{Text: text, Custom: -1}
			if krama, ok := kramas[text]; ok {
				entry.Krama, entry.HasKrama = []int16{krama}, true
			}
			entries[text] = entry
		}
	}
	for i, text := range s.KramaTexts {
		// (Tamil ரு is ர + ு, not the vocalic r)
		isVocalic := i >= 37 && i <= 44
		if utf8.RuneCountInString(text) > 1 && !(isVocalic && (flags == "3" || flags == "4")) {
			add(text)
		}
	}
	// ...and the starts of longer texts
	for _, text := range sortedKeys(entries) {
		for head, _ := withoutLast(text); head != ""; head, _ = withoutLast(head) {
			add(head)
		}
	}

	if block == 0 {
		block = defaultBlock
	}
	s.Map = newMap(entries, s.KramaTexts, uint32(block))
	s.kramaChars = newCharIndexTable(uint32(block))
	for i, text := range s.KramaTexts {
		if r, ok := singleRune(text); ok {
			s.kramaChars.add(r, uint16(i))
		}
	}
	if s.IsBrahmic {
		s.DeadConsonantSign = slices.IndexFunc(s.Map.Entries, s.isDeadConsonantSign)
	}
	for i := range s.Kramas {
		krama := NewKrama(s.KramaText(int16(i)))
		krama.AfterVyanjana = uint8(i)
		if s.KramaKind(int16(i)) == ListKindSvara {
			krama.AfterVyanjana++
			// (a short and a long vowel written the same have the mAtrA of the short one)
			if i >= 3 && s.KramaTexts[i] == s.KramaTexts[i-2] {
				krama.AfterVyanjana -= 2
			}
		}
		s.Kramas[i] = krama
	}
	return s
}

func sortedKeys(entries map[string]Entry) []string {
	keys := make([]string, 0, len(entries))
	for text := range entries {
		keys = append(keys, text)
	}
	sort.Strings(keys)
	return keys
}

func (s *ScriptData) isDeadConsonantSign(e Entry) bool {
	head, hasHalant := strings.CutSuffix(e.Text, s.Halant)
	consonant, isChar := singleRune(head)
	return hasHalant && isChar && e.HasKrama && e.SingleKrama() >= 0 &&
		KindOfKrama(e.Krama[0]) != ListKindVyanjana && KindOfKrama(s.KramaOfChar(consonant)) == ListKindVyanjana
}

// addTypingEntries reads `parent entries customs`: the entries are the ones that differ from the typing
// map `parent`
func addTypingEntries(entries map[string]Entry, index int) {
	f := fields(typingMapLine(index), " ", 3)
	if parent := number(f[0]); parent >= 0 {
		addTypingEntries(entries, parent)
	}
	addEntries(entries, f[1], 0)
}

func readTypingMap(index int) *TypingMap {
	entries := map[string]Entry{}
	t := &TypingMap{}
	if index >= 0 {
		addTypingEntries(entries, index)
		for _, item := range items(fields(typingMapLine(index), " ", 3)[2], ",") {
			f := fields(item, ":", 3)
			t.Customs = append(t.Customs, CustomChar{Text: f[0], Key: number(f[1]), Kind: kindOfNumber(f[2])})
		}
	}
	t.Map = newMap(entries, scriptOf(slices.Index(scriptList.Scripts, "Normal")).KramaTexts, defaultBlock)
	return t
}

// Rule is a rule of a custom option, on kramas.
type Rule struct {
	// Prev and Following: checked in the input, `Prev` that comes before any one of `Following`.
	Prev, Following []int16
	// ToReplace (without a Prev): checked in the output, after every krama that is written, any one of
	// them. ReplaceText (if it is not empty) is written instead of ReplaceWith.
	ToReplace   []int16
	ReplaceWith []int16
	ReplaceText string
}

// CustomOption is a custom option: the scripts it applies to and its rules.
type CustomOption struct {
	Key      string
	Rules    []Rule
	from, to []string
}

// CustomOptions are all of the custom options.
var CustomOptions = sync.OnceValue(func() []CustomOption {
	options := make([]CustomOption, len(customOptionKeys))
	for i, key := range customOptionKeys {
		// `from to rules`
		f := fields(optionLine(i), " ", 3)
		options[i] = CustomOption{Key: key, from: items(f[0], "/"), to: items(f[1], "/")}
		for _, rule := range items(f[2], ";") {
			f := fields(rule, ":", 4)
			if f[0] == "prev" {
				options[i].Rules = append(options[i].Rules, Rule{
					Prev: readKramas(f[1]), Following: readKramas(f[2]), ReplaceWith: readKramas(f[3]),
				})
			} else {
				options[i].Rules = append(options[i].Rules, Rule{
					ToReplace: readKramas(f[1]), ReplaceWith: readKramas(f[2]), ReplaceText: f[3],
				})
			}
		}
	}
	return options
})

// IsFor reports that the option applies from the script `from` to the script `to`.
func (o *CustomOption) IsFor(from, to *ScriptData) bool {
	// (a list has names and types of scripts)
	isIn := func(s *ScriptData, list []string) bool {
		scriptType := "other"
		if s.IsBrahmic {
			scriptType = "brahmic"
		}
		return slices.Contains(list, "all") || slices.Contains(list, scriptType) || slices.Contains(list, s.ScriptName)
	}
	return isIn(from, o.from) && isIn(to, o.to)
}
