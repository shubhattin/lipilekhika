package typing

import (
	"bytes"
	"time"
	"unicode/utf8"
	"unsafe"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/transliterate"
)

// Default time in milliseconds after which the context will be cleared automatically.
const DefaultAutoContextClearTimeMs = 4500

// Default value for using native numerals while typing.
const DefaultUseNativeNumerals = true

// Default value for including inherent vowels while typing.
// By default avoids schwa deletion.
const DefaultIncludeInherentVowel = false

// TypingContextOptions configures a typing context.
type TypingContextOptions struct {
	// The time in milliseconds after which the context will be cleared automatically.
	// 0 clears it after any pause. Defaults to DefaultAutoContextClearTimeMs (when nil).
	AutoContextClearTimeMs *int
	// Use native numerals in transliteration/typing. Defaults to DefaultUseNativeNumerals.
	UseNativeNumerals *bool
	// Include inherent vowels (schwa character) in transliteration/typing.
	//
	// true:  k -> क  (Eg. Hindi, Bengali, Gujarati, etc.)
	// false: k -> क् (Default behavior in transliteration. Eg. Sanskrit, Telugu, Tamil, Kannada, etc.)
	//
	// Defaults to DefaultIncludeInherentVowel.
	IncludeInherentVowel *bool
}

// TypingDiff is the result of processing a single key input.
type TypingDiff struct {
	// Number of characters that should be deleted from the current "app" input state.
	ToDeleteCharsCount int
	// Text that should be inserted into the current "app" input state.
	DiffAddText string
	// Can be used to determine if the context should be cleared.
	ContextLength int
}

// TypingContext is a stateful isolated context for character-by-character input typing.
// It is synchronous and uses the Go script data cache.
type TypingContext struct {
	run    transliterate.Run
	script *scriptdata.ScriptData

	// the input of the context and its output (the arrays are used again)
	currInput  []byte
	currOutput []byte
	// The key before currInput is a letter of the same word: its context was cleared as no key changes it
	// any more, or committed. (Between two romanizations ॐ is read only at the start of a word.)
	startsInWord bool
	// context length returned for the last key (0 after a clear)
	currContextLength int
	// currInput length in runes (keys)
	currInputLength int
	// currInputLength at which commitContextStart is tried next
	nextTrimLength int

	autoContextClearTimeMs int64
	// when the last key was typed (see now), 0 if there is none
	lastTime time.Duration

	// Where the transliteration of the next key resumes: only the rest of currInput is transliterated and
	// diffed (the time of a key does not depend on the length of the context).
	checkpoints transliterate.Checkpoints
}

// NewTypingContext creates a new typing context for the given script/language.
//
// typingLang can be a script or language name/alias (normalized via GetNormalizedScriptName).
// options configures timing and inherent vowel / numeral behavior.
func NewTypingContext(typingLang string, options *TypingContextOptions) (*TypingContext, error) {
	normal, err := scriptdata.GetScriptData("Normal")
	if err != nil {
		return nil, err
	}
	script, err := scriptdata.GetScriptData(typingLang)
	if err != nil {
		return nil, err
	}
	if options == nil {
		options = &TypingContextOptions{}
	}
	c := &TypingContext{
		script:                 script,
		autoContextClearTimeMs: int64(valueOr(options.AutoContextClearTimeMs, DefaultAutoContextClearTimeMs)),
		nextTrimLength:         contextTrimLength,
	}
	c.run.Config.Init(normal, script, true)
	c.run.Config.UseNativeNumerals = valueOr(options.UseNativeNumerals, DefaultUseNativeNumerals)
	c.run.Config.IncludeInherentVowel = valueOr(options.IncludeInherentVowel, DefaultIncludeInherentVowel)
	return c, nil
}

func valueOr[T any](value *T, defaultValue T) T {
	if value == nil {
		return defaultValue
	}
	return *value
}

var clockStart = time.Now()

// now is the time on the monotonic clock. (time.Now also reads the wall clock, which takes about as
// long as the rest of a key.)
func now() time.Duration {
	return time.Since(clockStart) + 1
}

// ClearContext clears all internal state and contexts.
func (c *TypingContext) ClearContext() {
	c.lastTime = 0
	c.currInput = c.currInput[:0]
	c.currOutput = c.currOutput[:0]
	c.startsInWord = false
	c.checkpoints = transliterate.Checkpoints{}
	c.currContextLength = 0
	c.currInputLength = 0
	c.nextTrimLength = contextTrimLength
}

// Typing keeps the input of the current context: a key transliterates it from the last token on (see
// TypingContext.checkpoints), an option change all of it. The context is cleared at a space or
// punctuation, but a long run of letters would keep growing.
// Once the context input is contextTrimLength keys (runes) long, its start is committed,
// keeping about the last contextKeepLength (see commitContextStart). Counted in runes, like the
// TS (code points) and Rust (chars) versions, so all of them commit at the same keys.
const (
	contextTrimLength = 64
	contextKeepLength = 32
	// number of split points tried for one commit
	contextTrimTries = 4
)

// commitContextStart commits the start of a long context, so that a long run of letters does
// not make each key slower (quadratic time). The input is split into a head and about the last
// contextKeepLength of it, the split is only used when it does not change anything: the head
// and the tail transliterated on their own give the current output, and the tail keeps the
// whole context. The head's output is then final, the context continues with the tail.
func (c *TypingContext) commitContextStart() {
	// start of the last contextKeepLength runes, each try moves one rune back
	split := len(c.currInput)
	for keys := 1; keys < contextKeepLength+contextTrimTries; keys++ {
		_, size := utf8.DecodeLastRune(c.currInput[:split])
		split -= size
		if split == 0 {
			break
		}
		if keys < contextKeepLength {
			continue
		}
		tailStartsInWord := c.run.EndsInWord(string(c.currInput[:split]))
		_, output, contextLength := c.run.TypeText(
			string(c.currInput[split:]), tailStartsInWord, &transliterate.Checkpoints{})
		tail := bytes.Clone(output)
		settled, isTail := bytes.CutSuffix(c.currOutput, tail)
		if !isTail || len(tail) == 0 || contextLength != c.currContextLength {
			continue
		}
		// The inherent vowel option is only for the last vyanjana of the text, not for the one of the
		// head (`kkk` is क्क्क, its head `kk` on its own would be क्क)
		includeInherentVowel := c.run.Config.IncludeInherentVowel
		c.run.Config.IncludeInherentVowel = false
		_, head, _ := c.run.TypeText(string(c.currInput[:split]), c.startsInWord, &transliterate.Checkpoints{})
		c.run.Config.IncludeInherentVowel = includeInherentVowel
		if !bytes.Equal(head, settled) {
			continue
		}
		c.currInput = append(c.currInput[:0], c.currInput[split:]...)
		c.currInputLength = keys
		c.startsInWord = tailStartsInWord
		c.currOutput = append(c.currOutput[:0], tail...)
		c.nextTrimLength = contextTrimLength
		// the input and output were cut: start over (once) from the tail
		c.checkpoints = transliterate.Checkpoints{}
		return
	}
	// no split point found, try again after some more keys
	c.nextTrimLength = c.currInputLength + contextKeepLength
}

// TakeKeyInput accepts character-by-character input and returns the diff relative to the previous output.
func (c *TypingContext) TakeKeyInput(key string) (TypingDiff, error) {
	if key == "" {
		// an empty key changes nothing (not even the idle timer)
		return TypingDiff{
			ToDeleteCharsCount: 0,
			DiffAddText:        "",
			ContextLength:      c.currContextLength,
		}, nil
	}
	// (U+FFFD if it is not valid UTF-8)
	ch, _ := utf8.DecodeRuneInString(key)
	now := now()
	// whole milliseconds, like JS `Date.now()`, so that 0 behaves the same
	if c.lastTime != 0 && (now-c.lastTime).Milliseconds() > c.autoContextClearTimeMs {
		c.ClearContext()
	}
	c.currInput = append(c.currInput, transliterate.TypingAlias(ch, c.script)...)
	c.currInputLength++

	// (the bytes do not change while it is used)
	input := unsafe.String(unsafe.SliceData(c.currInput), len(c.currInput))
	// the output from `settled` on is new, the one before it did not change
	settled, output, contextLength := c.run.TypeText(input, c.startsInWord, &c.checkpoints)
	common, toDeleteCharsCount := computeDiff(c.currOutput[settled:], output)
	diff := TypingDiff{
		ToDeleteCharsCount: toDeleteCharsCount,
		DiffAddText:        string(output[common:]),
		ContextLength:      contextLength,
	}
	if contextLength > 0 {
		c.currOutput = append(c.currOutput[:settled+common], output[common:]...)
		c.currContextLength = contextLength
		if c.currInputLength >= c.nextTrimLength {
			c.commitContextStart()
		}
	} else {
		startsInWord := c.run.EndsInWord(input)
		c.ClearContext()
		c.startsInWord = startsInWord
	}

	c.lastTime = now
	return diff, nil
}

// UpdateUseNativeNumerals updates whether native numerals should be used for subsequent typing.
func (c *TypingContext) UpdateUseNativeNumerals(useNativeNumerals bool) {
	if c.run.Config.UseNativeNumerals != useNativeNumerals {
		c.run.Config.UseNativeNumerals = useNativeNumerals
		// the settled output was for the other option
		c.checkpoints = transliterate.Checkpoints{}
	}
}

// UpdateIncludeInherentVowel updates whether inherent vowels should be included for subsequent typing.
func (c *TypingContext) UpdateIncludeInherentVowel(includeInherentVowel bool) {
	if c.run.Config.IncludeInherentVowel != includeInherentVowel {
		c.run.Config.IncludeInherentVowel = includeInherentVowel
		c.checkpoints = transliterate.Checkpoints{}
	}
}

// GetUseNativeNumerals returns whether native numerals are used for typing.
func (c *TypingContext) GetUseNativeNumerals() bool { return c.run.Config.UseNativeNumerals }

// GetIncludeInherentVowel returns whether inherent vowels are included for typing.
func (c *TypingContext) GetIncludeInherentVowel() bool { return c.run.Config.IncludeInherentVowel }

// GetNormalizedScript returns the normalized script name.
func (c *TypingContext) GetNormalizedScript() string { return c.script.ScriptName }

// computeDiff returns the bytes that the previous and the current output have in common (whole runes),
// and the number of runes of the previous one after them.
func computeDiff(prevOutput, output []byte) (common, toDeleteCharsCount int) {
	n := min(len(prevOutput), len(output))
	for common < n && prevOutput[common] == output[common] {
		common++
	}
	// two multi-byte runes can share leading bytes
	for common > 0 && common < len(prevOutput) && !utf8.RuneStart(prevOutput[common]) {
		common--
	}
	return common, utf8.RuneCount(prevOutput[common:])
}
