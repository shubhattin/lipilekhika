package typing_test

import (
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika"
	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/typing"
	"gopkg.in/yaml.v3"
)

// ── shared types ─────────────────────────────────────────────────────────────

type typingTestCase struct {
	Index         int                    `yaml:"index"`
	Text          string                 `yaml:"text"`
	Output        string                 `yaml:"output"`
	Script        string                 `yaml:"script"`
	PreserveCheck bool                   `yaml:"preserve_check"`
	Options       map[string]interface{} `yaml:"options"`
	Todo          bool                   `yaml:"todo"`
	// File is the name of the yaml file the case is from (without the extension)
	File string `yaml:"-"`
}

type transTestCase struct {
	Index   int             `yaml:"index"`
	From    string          `yaml:"from"`
	To      string          `yaml:"to"`
	Input   string          `yaml:"input"`
	Output  string          `yaml:"output"`
	Todo    bool            `yaml:"todo"`
	Options map[string]bool `yaml:"options"`
}

// ── helpers ───────────────────────────────────────────────────────────────────

func optionsFromMap(m map[string]interface{}) *typing.TypingContextOptions {
	if m == nil {
		return nil
	}
	opts := &typing.TypingContextOptions{}
	if v, ok := m["useNativeNumerals"]; ok {
		if b, ok := v.(bool); ok {
			opts.UseNativeNumerals = ptrBool(b)
		}
	}
	if v, ok := m["includeInherentVowel"]; ok {
		if b, ok := v.(bool); ok {
			opts.IncludeInherentVowel = ptrBool(b)
		}
	}
	if v, ok := m["autoContextClearTimeMs"]; ok {
		switch t := v.(type) {
		case int:
			opts.AutoContextClearTimeMs = ptrInt(t)
		case int64:
			opts.AutoContextClearTimeMs = ptrInt(int(t))
		case float64:
			opts.AutoContextClearTimeMs = ptrInt(int(t))
		}
	}
	return opts
}

func ptrBool(v bool) *bool { return &v }
func ptrInt(v int) *int    { return &v }

func emulateTyping(text, script string, options *typing.TypingContextOptions) (string, error) {
	ctx, err := typing.NewTypingContext(script, options)
	if err != nil {
		return "", err
	}
	result := ""
	for _, ch := range text {
		diff, err := ctx.TakeKeyInput(string(ch))
		if err != nil {
			return "", err
		}
		if diff.ToDeleteCharsCount > 0 {
			rs := []rune(result)
			if diff.ToDeleteCharsCount <= len(rs) {
				result = string(rs[:len(rs)-diff.ToDeleteCharsCount])
			} else {
				result = ""
			}
		}
		result += diff.DiffAddText
	}
	return result, nil
}

// packageRoot walks up from the working directory to find go.mod.
func packageRoot() (string, error) {
	wd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for d := wd; d != "" && d != "/"; d = filepath.Dir(d) {
		if _, err := os.Stat(filepath.Join(d, "go.mod")); err == nil {
			return d, nil
		}
	}
	return "", fmt.Errorf("go.mod not found from %q", wd)
}

func writeTestLog(filename, content string) {
	root, err := packageRoot()
	if err != nil {
		return
	}
	dir := filepath.Join(root, "test_log")
	_ = os.MkdirAll(dir, 0o755)
	_ = os.WriteFile(filepath.Join(dir, filename), []byte(content+"\n"), 0o644)
}

// loadTypingTests loads every typing case under test_data/typing (all `.yaml` files, recursively,
// except the `context` folder which has its own schema), same as the JS/Rust/Python tests.
func loadTypingTests(t *testing.T) []typingTestCase {
	t.Helper()
	root := filepath.Join("..", "..", "..", "..", "test_data", "typing")
	var tests []typingTestCase
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if path != root && d.Name() == "context" {
				return filepath.SkipDir
			}
			return nil
		}
		if filepath.Ext(path) != ".yaml" {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return fmt.Errorf("read %s: %w", path, err)
		}
		var cases []typingTestCase
		if err := yaml.Unmarshal(data, &cases); err != nil {
			return fmt.Errorf("parse %s: %w", path, err)
		}
		file := strings.TrimSuffix(filepath.Base(path), ".yaml")
		for i := range cases {
			cases[i].File = file
		}
		tests = append(tests, cases...)
		return nil
	})
	if err != nil {
		t.Fatalf("load typing test data: %v", err)
	}
	return tests
}

// loadAutoEmulateTests loads all Normal→Brahmic/Other transliteration cases
// from the auto-nor-brahmic and auto-nor-other folders (same source as JS).
func loadAutoEmulateTests(t *testing.T) []transTestCase {
	t.Helper()
	root, err := packageRoot()
	if err != nil {
		t.Fatalf("find package root: %v", err)
	}
	transRoot := filepath.Join(root, "..", "..", "..", "test_data", "transliteration")
	folders := []string{
		filepath.Join(transRoot, "auto-nor-brahmic"),
		filepath.Join(transRoot, "auto-nor-other"),
	}
	var out []transTestCase
	for _, folder := range folders {
		entries, err := os.ReadDir(folder)
		if err != nil {
			// folder may not exist; skip silently
			continue
		}
		for _, e := range entries {
			if e.IsDir() || filepath.Ext(e.Name()) != ".yaml" {
				continue
			}
			data, err := os.ReadFile(filepath.Join(folder, e.Name()))
			if err != nil {
				t.Fatalf("read %s: %v", e.Name(), err)
			}
			var cases []transTestCase
			if err := yaml.Unmarshal(data, &cases); err != nil {
				t.Fatalf("parse %s: %v", e.Name(), err)
			}
			out = append(out, cases...)
		}
	}
	return out
}

// containsVedicSvara reports whether s contains any Vedic svara character.
// Mirrors the JS skip logic for Tamil-Extended auto-emulate vedic edge cases.
func containsVedicSvara(s string) bool {
	for _, r := range s {
		if r == '॒' || r == '॑' || r == '᳚' || r == '᳛' {
			return true
		}
	}
	return false
}

// ── tests ─────────────────────────────────────────────────────────────────────

func TestTypingMode(t *testing.T) {
	tests := loadTypingTests(t)
	total := 0
	passed := 0
	failed := 0
	todoSkipped := 0
	preserveChecks := 0
	for _, tc := range tests {
		tc := tc
		// indexes restart in each file, so the file name keeps the subtest names unique
		name := fmt.Sprintf("%s/%d-%s", tc.File, tc.Index, tc.Script)
		if tc.Todo {
			todoSkipped++
			t.Run(name, func(t *testing.T) { t.Skip("todo") })
			continue
		}
		total++
		ok := t.Run(name, func(t *testing.T) {
			opts := optionsFromMap(tc.Options)
			got, err := emulateTyping(tc.Text, tc.Script, opts)
			if err != nil {
				t.Fatalf("emulate typing: %v", err)
			}
			if got != tc.Output {
				t.Fatalf("typing mismatch for input %q: got %q want %q", tc.Text, got, tc.Output)
			}
			if tc.PreserveCheck {
				preserveChecks++
				back, err := lipilekhika.Transliterate(
					got,
					tc.Script,
					"Normal",
					map[string]bool{"all_to_normal:preserve_specific_chars": true},
				)
				if err != nil {
					t.Fatalf("preserve check transliterate: %v", err)
				}
				if back != tc.Text {
					t.Fatalf("preserve check mismatch: got %q want %q", back, tc.Text)
				}
			}
		})
		if ok {
			passed++
		} else {
			failed++
		}
	}
	writeTestLog("typing_mode_log.txt", fmt.Sprintf(
		"Typing Mode: total_emulations=%d, preserve_checks=%d, passed=%d, failed=%d, todo_skipped=%d",
		total, preserveChecks, passed, failed, todoSkipped,
	))
}

func TestAutoEmulateTyping(t *testing.T) {
	cases := loadAutoEmulateTests(t)
	total := 0
	passed := 0
	failed := 0
	skipped := 0 // auto vedic skipped (Tamil-Extended + vedic svara edge case)

	for _, tc := range cases {
		tc := tc
		if tc.From != "Normal" || tc.To == "Normal" {
			continue
		}
		if tc.Todo {
			continue
		}
		total++
		name := fmt.Sprintf("%d-%s", tc.Index, tc.To)
		skippedThisCase := false
		ok := t.Run(name, func(t *testing.T) {
			result, err := emulateTyping(tc.Input, tc.To, nil)
			if err != nil {
				t.Fatalf("emulate typing: %v", err)
			}
			// Mirror JS skip: auto files, Tamil-Extended, result has vedic svara
			if tc.To == "Tamil-Extended" && containsVedicSvara(result) {
				skippedThisCase = true
				t.Skip("auto vedic Tamil-Extended edge case")
				return
			}
			if result != tc.Output {
				t.Errorf("auto emulate mismatch %s→%s index %d:\n  input:    %q\n  expected: %q\n  got:      %q",
					tc.From, tc.To, tc.Index, tc.Input, tc.Output, result)
			}
		})
		if skippedThisCase {
			skipped++
			continue
		}
		if ok {
			passed++
		} else {
			failed++
		}
	}
	writeTestLog("typing_auto_emulate_log.txt", fmt.Sprintf(
		"Emulate Typing (auto transliteration): total_emulations=%d, auto_vedic_skipped=%d, passed=%d, failed=%d",
		total, skipped, passed, failed,
	))
}

// typeKeys types the keys, a "pause:<ms>" key sleeps instead
func typeKeys(t *testing.T, ctx *typing.TypingContext, keys []string) (string, []typing.TypingDiff) {
	t.Helper()
	result := []rune{}
	diffs := []typing.TypingDiff{}
	for _, key := range keys {
		if ms, ok := strings.CutPrefix(key, "pause:"); ok {
			var d int
			fmt.Sscanf(ms, "%d", &d)
			time.Sleep(time.Duration(d) * time.Millisecond)
			continue
		}
		diff, err := ctx.TakeKeyInput(key)
		if err != nil {
			t.Fatal(err)
		}
		diffs = append(diffs, diff)
		result = result[:len(result)-diff.ToDeleteCharsCount]
		result = append(result, []rune(diff.DiffAddText)...)
	}
	return string(result), diffs
}

func TestAutoContextClearTime(t *testing.T) {
	cases := []struct {
		name    string
		clearMs int
		keys    []string
		want    string
	}{
		{"pause longer than the clear time", 30, []string{"k", "pause:100", "a"}, "क्अ"},
		{"pause shorter than the clear time", 1000, []string{"k", "pause:5", "a"}, "क"},
		// like TS and Rust, 0 clears the context after any pause (it was replaced by the default)
		{"zero clears after any pause", 0, []string{"k", "pause:5", "a"}, "क्अ"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ctx, err := typing.NewTypingContext("Devanagari", &typing.TypingContextOptions{AutoContextClearTimeMs: ptrInt(c.clearMs)})
			if err != nil {
				t.Fatal(err)
			}
			if got, _ := typeKeys(t, ctx, c.keys); got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

func TestEmptyKeyDoesNotChangeContext(t *testing.T) {
	ctx, err := typing.NewTypingContext("Devanagari", nil)
	if err != nil {
		t.Fatal(err)
	}
	typeKeys(t, ctx, []string{"k"})
	ctx.UpdateIncludeInherentVowel(true)
	// the option change applies to the next key, the empty key does not re-render
	got, diffs := typeKeys(t, ctx, []string{""})
	want := typing.TypingDiff{ToDeleteCharsCount: 0, DiffAddText: "", ContextLength: 1}
	if diffs[0] != want {
		t.Errorf("empty key diff = %+v, want %+v", diffs[0], want)
	}
	if got != "" {
		t.Errorf("empty key added %q", got)
	}
}

// Typing a text gives what transliterating it gives. (Into the romanization schemes `lAUM` was typed as
// l + ॐ: the context is cleared after `l`, as no longer key starts with it (#267).)
func TestTypedWordsMatchTheirTransliteration(t *testing.T) {
	// the keys of Normal. (Without two vowels in a row: `aa` is a key for आ when typing.)
	consonants := strings.Fields("k kz kh khz g gz gh G ch Ch j jz jh J t th d dh n nz T Th D Dz Dh Dhz N " +
		"p ph phz b bh m y yz v r rz l L Lz h s sh Sh")
	vowels := append(strings.Fields("a A i I u U R RR LR E ai O au aM aH AU AUM AUMM"), "", "")
	rng := rand.New(rand.NewPCG(1, 2))
	for _, script := range lipilekhika.ScriptList {
		check := func(text string) {
			t.Helper()
			ctx, err := typing.NewTypingContext(script, nil)
			if err != nil {
				t.Fatal(err)
			}
			got, _ := typeKeys(t, ctx, strings.Split(text, ""))
			want, err := lipilekhika.Transliterate(text, "Normal", script, nil)
			if err != nil {
				t.Fatal(err)
			}
			if got != want {
				t.Errorf("%s %s: typed %q, want %q", script, text, got, want)
			}
		}
		for _, consonant := range consonants {
			for _, vowel := range []string{"AUM", "AUMM", "AU", "aM"} {
				check(consonant + vowel)
			}
		}
		for range 500 {
			text := ""
			for range 2 {
				text += []string{"", "a", "AUM", "E"}[rng.IntN(4)]
				for range 1 + rng.IntN(4) {
					text += consonants[rng.IntN(len(consonants))] + vowels[rng.IntN(len(vowels))]
				}
				text += " "
			}
			check(text)
		}
	}
}

// A cleared context is not inside a word: the caret may be somewhere else
func TestOmIsReadAfterTheContextIsCleared(t *testing.T) {
	ctx, err := typing.NewTypingContext("Harvard-Kyoto", nil)
	if err != nil {
		t.Fatal(err)
	}
	typeKeys(t, ctx, []string{"l"})
	if got, _ := typeKeys(t, ctx, []string{"A", "U", "M"}); got != "AUM" {
		t.Errorf("AUM after l typed as %q", got)
	}
	ctx.ClearContext()
	typeKeys(t, ctx, []string{"l"})
	ctx.ClearContext()
	if got, _ := typeKeys(t, ctx, []string{"A", "U", "M"}); got != "OM" {
		t.Errorf("AUM after a clear typed as %q", got)
	}
}

func TestLongTextWithoutContextBreak(t *testing.T) {
	ctx, err := typing.NewTypingContext("Devanagari", nil)
	if err != nil {
		t.Fatal(err)
	}
	keys := strings.Split(strings.Repeat("ka", 10_000), "")
	start := time.Now()
	got, _ := typeKeys(t, ctx, keys)
	if want := strings.Repeat("क", 10_000); got != want {
		t.Errorf("long text typed wrong")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Errorf("typing 20000 keys took %v, it should be linear", elapsed)
	}
}

// With the inherent vowel, the start of a run of consonants (क्क्क) on its own lost its last
// halant (क्क), so the context was never committed and each key took longer
func TestLongConsonantRunWithInherentVowel(t *testing.T) {
	ctx, err := typing.NewTypingContext("Devanagari", &typing.TypingContextOptions{
		IncludeInherentVowel: ptrBool(true),
	})
	if err != nil {
		t.Fatal(err)
	}
	keys := strings.Split(strings.Repeat("k", 20_000), "")
	start := time.Now()
	got, _ := typeKeys(t, ctx, keys)
	if want := strings.Repeat("क्", 19_999) + "क"; got != want {
		t.Errorf("long consonant run typed wrong")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Errorf("typing 20000 keys took %v, it should be linear", elapsed)
	}
}

func TestInvalidUTF8KeyMapsToReplacementChar(t *testing.T) {
	ctx, err := typing.NewTypingContext("Devanagari", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"\xff", "\xe0\xa4"} {
		ctx.ClearContext()
		diff, err := ctx.TakeKeyInput(bad)
		if err != nil {
			t.Fatalf("TakeKeyInput(%q) error: %v", bad, err)
		}
		if diff.DiffAddText != "\ufffd" {
			t.Errorf("TakeKeyInput(%q) DiffAddText = %q, want %q", bad, diff.DiffAddText, "\ufffd")
		}
	}
}
