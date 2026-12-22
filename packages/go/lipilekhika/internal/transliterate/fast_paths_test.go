package transliterate

import (
	"math/rand"
	"strings"
	"testing"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

func runGenericForTest(
	text string,
	from, to *scriptdata.ScriptData,
	opts *Options,
) TransliterateOutput {
	if opts.TypingMode {
		text = applyTypingInputAliases(text, to.ScriptName)
	}
	return transliterateGeneric(text, from.ScriptName, to.ScriptName, from, to, nil, nil, opts)
}

func TestFastPathsMatchGenericPath(t *testing.T) {
	type pair struct {
		from, to string
		inputs   []string
	}
	pairs := []pair{
		{
			from: "Devanagari", to: "Telugu",
			inputs: []string{
				"नमस्कारः श्रीकृष्णः १२३ 0123",
				"क्‍ष क‍्ष र‍्य क़ ड़ ॐ ~ !@#",
				"क\u093cख\u094dग\u093e",
			},
		},
		{
			from: "Tamil", to: "Devanagari",
			inputs: []string{"ஸாத்ம்ய கம் கௌம் ம் ம்ஹ க॒ம்", "கொம் 123 ~"},
		},
		{
			from: "Devanagari", to: "Brahmi",
			inputs: []string{"नमस्कारः शङ्खः ०१२३"},
		},
		{
			from: "Brahmi", to: "Tamil",
			inputs: []string{"𑀰𑀗𑁆𑀔 𑀓𑀹 𑁇 𑁈"},
		},
		{
			from: "Devanagari", to: "Normal",
			inputs: []string{
				"नमस्कारः क्‍ष क‍्ष र‍्य क़ ड़ 123 ~",
				"क\u094d क\u093c क\u093cा क\u093c\u094d",
			},
		},
		{
			from: "Tamil", to: "IAST",
			inputs: []string{"ஸாத்ம்ய கம் கௌம் ம் க॒ம் 123"},
		},
		{
			from: "Normal", to: "Devanagari",
			inputs: []string{
				"namaskAraH kAUM k.h kqq kc k0 x #x",
				"k\u094d k\u093c ~ !@ 12345",
				"kai\u0304 kh\u0323 shhaShTha",
			},
		},
		{
			from: "IAST", to: "Devanagari",
			inputs: []string{"saṃskṛtam Kṛṣṇa kai\u0304 kh\u0323 oṃ 123"},
		},
		{
			from: "Harvard-Kyoto", to: "Devanagari",
			inputs: []string{"kRSNa ~a 123"},
		},
		{
			from: "Normal", to: "Brahmi",
			inputs: []string{"namaskAraH shaGkhaH k.A1 123"},
		},
	}

	for _, p := range pairs {
		fromData, err := scriptdata.GetScriptData(p.from)
		if err != nil {
			t.Fatal(err)
		}
		toData, err := scriptdata.GetScriptData(p.to)
		if err != nil {
			t.Fatal(err)
		}
		typingModes := []bool{false}
		if p.from == "Normal" {
			typingModes = []bool{false, true}
		}
		for _, input := range p.inputs {
			for _, useNative := range []bool{true, false} {
				for _, incInherent := range []bool{false, true} {
					for _, typingMode := range typingModes {
						opts := &Options{
							TypingMode:           typingMode,
							UseNativeNumerals:    useNative,
							IncludeInherentVowel: incInherent,
						}
						fast, err := TransliterateTextCore(input, p.from, p.to, fromData, toData, nil, nil, opts)
						if err != nil {
							t.Fatal(err)
						}
						generic := runGenericForTest(input, fromData, toData, opts)
						if !typingMode {
							// (only counted in typing mode)
							generic.ContextLength = 0
						}
						if fast != generic {
							t.Fatalf("mismatch %s->%s opts=%+v input=%q: fast=%+v generic=%+v",
								p.from, p.to, *opts, input, fast, generic)
						}
					}
				}
			}
		}
	}
}

func allScripts(t *testing.T) []*scriptdata.ScriptData {
	t.Helper()
	var scripts []*scriptdata.ScriptData
	for _, name := range scriptdata.MustGetScriptListData().Scripts {
		scripts = append(scripts, scriptdata.MustGetScriptData(name))
	}
	return scripts
}

// randomText joins up to `max` random `parts`
func randomText(rng *rand.Rand, parts []string, max int) string {
	var b strings.Builder
	for n := 1 + rng.Intn(max); n > 0; n-- {
		b.WriteString(parts[rng.Intn(len(parts))])
	}
	return b.String()
}

// Random texts of the characters, the map keys and the signs of the source script, for every script
// pair (one-shot)
func TestFastPathsMatchGenericPathFuzz(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	scripts := allScripts(t)
	for _, from := range scripts {
		if isScriptTamilExt(from.ScriptName) {
			continue // always the generic path
		}
		var parts []string
		for i := range from.TextToKramaMap.Len() {
			parts = append(parts, from.TextToKramaMap.Text(i))
		}
		for _, km := range from.KramaMeta {
			parts = append(parts, km.Text)
		}
		for _, c := range from.CustomScriptCharsArr {
			parts = append(parts, c.Text)
		}
		// the signs which change what is around them come up often
		for range 30 {
			parts = append(parts, from.Halant)
			if from.Nuqta != nil {
				parts = append(parts, *from.Nuqta)
			}
		}
		for range 4 {
			parts = append(parts, " ", "\n", "~", ".", "-", "1", "0", "q", "\u0304", "\u0323", "\u200D",
				"\u200C", "\u0951", "\u0952", "é", "字", "😀", "्", "k", "A", "\xE0\xA4", "\xFF")
		}
		for _, to := range scripts {
			if from == to {
				continue
			}
			for range 60 {
				text := randomText(rng, parts, 12)
				for _, opts := range []Options{
					{UseNativeNumerals: true}, {}, {UseNativeNumerals: true, IncludeInherentVowel: true},
				} {
					fast := transliteratePlainFast(text, from, to, opts.UseNativeNumerals, opts.IncludeInherentVowel)
					generic := runGenericForTest(text, from, to, &opts).Output
					if fast != generic {
						t.Fatalf("%s->%s opts=%+v input=%q\nfast    %q\ngeneric %q",
							from.ScriptName, to.ScriptName, opts, text, fast, generic)
					}
				}
			}
		}
	}
}

func typingParts(to *scriptdata.ScriptData) []string {
	parts := []string{" ", "a", "k", "x", "1", "~", ".", "\u0304", "\u0323", "AUM", "_", "'"}
	for i := range to.TypingTextToKramaMap.Len() {
		if text := to.TypingTextToKramaMap.Text(i); text != "" {
			parts = append(parts, text)
		}
	}
	return parts
}

// Random keys (from the typing map of each script) in typing mode: every prefix of the keys gives
// what the generic path gives, also when it is transliterated from the checkpoint of the one before
func TestTypingFastPathsMatchGenericPathFuzz(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	normal := scriptdata.MustGetScriptData("Normal")
	for _, to := range allScripts(t) {
		if !CanTypeFast(to) {
			continue
		}
		parts := typingParts(to)
		for range 300 {
			text := randomText(rng, parts, 6)
			for _, opts := range []Options{
				{TypingMode: true, UseNativeNumerals: true}, {TypingMode: true, IncludeInherentVowel: true},
			} {
				var keys, output []byte
				var checkpoint TypingCheckpoint
				for _, key := range text {
					keys = append(keys, string(TypingAlias(key, to))...)
					tail, _, contextLength, next := TransliterateKeysFast(string(keys), checkpoint, normal, to,
						opts.UseNativeNumerals, opts.IncludeInherentVowel, nil)
					settled := checkpoint.OutLen
					output = append(output[:settled], tail...)
					next.OutLen += settled
					checkpoint = next

					fast := TransliterateOutput{string(output), contextLength}
					generic := runGenericForTest(string(keys), normal, to, &opts)
					if fast != generic {
						t.Fatalf("%s opts=%+v keys=%q\nfast    %+v\ngeneric %+v", to.ScriptName, opts, keys, fast, generic)
					}
				}
			}
		}
	}
}

// longestMatch looks for a vowel to go back to (`kAUM`) only for a match without a single krama and
// for ॐ: no other entry is past a vowel and a text that is not one
func TestRetractedMatchesHaveNoSingleKrama(t *testing.T) {
	vowels := scriptdata.MustGetScriptData("Devanagari")
	isVowel := func(krama []int16) bool {
		if len(krama) != 1 {
			return false
		}
		kind := kramaKind(vowels, int(krama[0]))
		return kind == kindSvara || kind == kindMatra
	}
	for _, s := range allScripts(t) {
		for _, typing := range []bool{false, true} {
			table := s.TextToKramaMap
			if typing {
				table = s.TypingTextToKramaMap
			} else if s.ScriptType == scriptdata.ScriptTypeBrahmic {
				continue
			}
			for i := range table.Len() {
				text, vowel := table.Text(i), false
				for end := 1; end <= len(text); end++ {
					index := s.TextToKramaMapIndex(text[:end], typing)
					if index < 0 {
						continue
					}
					krama := table.Krama(index)
					if isVowel(krama) {
						vowel = true
					} else if vowel && len(krama) > 0 && krama[0] >= 0 && table.Compact[i].SingleKrama > 0 {
						t.Errorf("%s %q", s.ScriptName, text)
					}
				}
			}
		}
	}
}
