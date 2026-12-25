package scriptdata

import (
	"slices"
	"testing"
)

func allScripts(t *testing.T) []*ScriptData {
	t.Helper()
	var scripts []*ScriptData
	for _, name := range GetScriptListData().Scripts {
		s, err := GetScriptData(name)
		if err != nil {
			t.Fatal(err)
		}
		scripts = append(scripts, s)
	}
	return scripts
}

func TestAllScriptsHaveData(t *testing.T) {
	scripts := allScripts(t)
	if len(scripts) == 0 {
		t.Fatal("no scripts in the script list")
	}
	for i, s := range scripts {
		if s.ScriptName != GetScriptListData().Scripts[i] || len(s.KramaTexts) != 117 {
			t.Errorf("%s has %d kramas", s.ScriptName, len(s.KramaTexts))
		}
	}
	for i, option := range CustomOptions() {
		if len(option.from) == 0 || len(option.to) == 0 {
			t.Errorf("the option %d (%s) is for no script", i, option.Key)
		}
	}
}

// The lookups agree with a scan of the texts (first index wins), for every key
func TestLookupsFindTheFirstIndexOfEveryText(t *testing.T) {
	for _, s := range allScripts(t) {
		for _, text := range s.KramaTexts {
			if r, ok := singleRune(text); ok && int(s.KramaOfChar(r)) != slices.Index(s.KramaTexts, text) {
				t.Errorf("%s %q is the krama %d", s.ScriptName, text, s.KramaOfChar(r))
			}
		}
		for _, m := range []*Map{&s.Map, &s.TypingMap().Map} {
			for i := range m.Entries {
				entry := &m.Entries[i]
				if m.IndexOf(entry.Text) != i {
					t.Errorf("%s %q has the index %d, not %d", s.ScriptName, entry.Text, m.IndexOf(entry.Text), i)
				}
				for _, next := range entry.next {
					if longer := m.Entries[next.value].Text; longer != entry.Text+string(next.char) {
						t.Errorf("%s %q continues %q", s.ScriptName, longer, entry.Text)
					}
				}
			}
		}
	}
}

func TestGetNormalizedScriptNameParityCases(t *testing.T) {
	cases := map[string]string{
		"dev":       "Devanagari",
		"TAM-EXT":   "Tamil-Extended",
		"hindi":     "Devanagari",
		"English":   "Normal",
		"oriya":     "Odia",
		"rom":       "Romanized",
		"Gurumukhi": "Gurumukhi",
	}

	for input, want := range cases {
		got, err := GetNormalizedScriptName(input)
		if err != nil {
			t.Fatalf("GetNormalizedScriptName(%q) returned error: %v", input, err)
		}
		if got != want {
			t.Fatalf("GetNormalizedScriptName(%q): got %q, want %q", input, got, want)
		}
	}

	if _, err := GetNormalizedScriptName("unknown-script"); err == nil {
		t.Fatalf("expected error for invalid script name")
	}
}
