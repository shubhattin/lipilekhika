package transliterate

import (
	"math/rand"
	"os"
	"strings"
	"testing"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
	"gopkg.in/yaml.v3"
)

func scriptOf(t testing.TB, name string) *scriptdata.ScriptData {
	t.Helper()
	s, err := scriptdata.GetScriptData(name)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func allScripts(t testing.TB) []*scriptdata.ScriptData {
	t.Helper()
	var scripts []*scriptdata.ScriptData
	for _, name := range scriptdata.GetScriptListData().Scripts {
		scripts = append(scripts, scriptOf(t, name))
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

// checkUsualLoop: `text` with and without the loop of the usual characters (which any custom rule turns
// off, this one never applies) is the same, with the options that the loop has
func checkUsualLoop(t *testing.T, text string, from, to *scriptdata.ScriptData) {
	t.Helper()
	for _, options := range []Config{
		{UseNativeNumerals: true}, {}, {UseNativeNumerals: true, IncludeInherentVowel: true},
	} {
		var output [2]string
		for i, rules := range [][]scriptdata.Rule{nil, {{}}} {
			var r Run
			r.Config.Init(from, to, false)
			r.Config.customRules = rules
			r.Config.UseNativeNumerals = options.UseNativeNumerals
			r.Config.IncludeInherentVowel = options.IncludeInherentVowel
			output[i] = r.transliterate(text)
		}
		if output[0] != output[1] {
			t.Fatalf("%s->%s %q native numerals %v, inherent vowel %v\nloop %q\nstep %q", from.ScriptName, to.ScriptName,
				text, options.UseNativeNumerals, options.IncludeInherentVowel, output[0], output[1])
		}
	}
}

func TestJoinWithZWJDisablesUsualLoop(t *testing.T) {
	var r Run
	r.Config.Init(scriptOf(t, "Normal"), scriptOf(t, "Sinhala"), false)
	r.Config.joinWithZWJ()
	// Even without custom rules, readUsual must not use the default halant table.
	if got, want := r.transliterate("kt"), "ක්\u200Dත්\u200D"; got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// Random texts of the characters, the map keys and the signs of the source script, for every script pair
func TestUsualLoopGivesWhatStepGivesForRandomTexts(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	for _, from := range allScripts(t) {
		parts := append([]string{}, from.KramaTexts...)
		for i := range from.Map.Entries {
			parts = append(parts, from.Map.Entries[i].Text)
		}
		for _, custom := range from.TypingMap().Customs {
			parts = append(parts, custom.Text)
		}
		// the signs which change what is around them come up often
		for range 30 {
			parts = append(parts, from.Halant, from.Nuqta)
		}
		for range 4 {
			parts = append(parts, " ", "\n", "~", ".", "-", "1", "0", "q", "\x00", "\u0304", "\u0323", "\u200D",
				"\u200C", "\u0951", "\u0952", "é", "字", "😀", "्", "k", "A", "\xE0\xA4", "\xFF")
		}
		for _, to := range allScripts(t) {
			if from == to {
				continue
			}
			for range 60 {
				checkUsualLoop(t, randomText(rng, parts, 12), from, to)
			}
		}
	}
}

func TestUsualLoopGivesWhatStepGivesOnTestData(t *testing.T) {
	files, err := listYamlFiles(testDataRoot(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var cases []testCase
		if err := yaml.Unmarshal(data, &cases); err != nil {
			t.Fatal(err)
		}
		for _, c := range cases {
			checkUsualLoop(t, c.Input, scriptOf(t, c.From), scriptOf(t, c.To))
		}
	}
}

// Random keys (from the typing map of each script, and marks which change the letter before them): every
// prefix of the keys gives the same from the checkpoints of the one before and from the start
func TestTypingFromTheCheckpointsGivesWhatTheWholeTextGives(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	normal := scriptOf(t, "Normal")
	for _, to := range allScripts(t) {
		var parts []string
		for i := range to.TypingMap().Map.Entries {
			parts = append(parts, to.TypingMap().Map.Entries[i].Text)
		}
		for range 4 {
			parts = append(parts, " ", "a", "k", "x", "1", "~", ".", "_", "'", "\u0304", "\u0323", "\u0951", "AUM", "é", "字")
		}
		for i := range 400 {
			var typed, whole Run
			for _, r := range []*Run{&typed, &whole} {
				r.Config.Init(normal, to, true)
				r.Config.UseNativeNumerals, r.Config.IncludeInherentVowel = i%2 == 0, i%3 == 0
			}
			var checkpoints Checkpoints
			keys, output := "", ""
			for _, key := range randomText(rng, parts, 10) {
				keys += TypingAlias(key, to)
				settled, tail, contextLength := typed.TypeText(keys, false, &checkpoints)
				output = output[:settled] + string(tail)
				_, want, wantLength := whole.TypeText(keys, false, &Checkpoints{})
				if output != string(want) || contextLength != wantLength {
					t.Fatalf("%s %q: typed %q (%d), whole %q (%d)", to.ScriptName, keys, output, contextLength, want, wantLength)
				}
			}
		}
	}
}

// retractToVowel (`kAUM`) is only tried for a match without a single krama and for ॐ: no other entry is
// past a vowel and a text that is not one
func TestRetractedMatchesHaveNoSingleKrama(t *testing.T) {
	for _, s := range allScripts(t) {
		if s.IsBrahmic {
			continue
		}
		for _, m := range []*scriptdata.Map{&s.Map, &s.TypingMap().Map} {
			for i := range m.Entries {
				text, hasVowel := m.Entries[i].Text, false
				for end := 1; end <= len(text); end++ {
					part := entryOf(m, text[:end])
					if part == nil {
						continue // (inside of a character)
					}
					kind := scriptdata.KindOfKrama(part.SingleKrama())
					isVowel := kind == kindSvara || kind == kindMatra
					if hasVowel && !isVowel && part.HasOutput() && m.Entries[i].SingleKrama() > 0 {
						t.Errorf("%s %q", s.ScriptName, text)
					}
					hasVowel = hasVowel || isVowel
				}
			}
		}
	}
}
