package typing

import (
	"strings"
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

func withDefaults(opts *TypingContextOptions) TypingContextOptions {
	out := TypingContextOptions{
		AutoContextClearTimeMs: intPtr(DefaultAutoContextClearTimeMs),
		UseNativeNumerals:      boolPtr(DefaultUseNativeNumerals),
		IncludeInherentVowel:   boolPtr(DefaultIncludeInherentVowel),
	}
	if opts == nil {
		return out
	}
	if opts.AutoContextClearTimeMs != nil {
		out.AutoContextClearTimeMs = intPtr(*opts.AutoContextClearTimeMs)
	}
	if opts.UseNativeNumerals != nil {
		out.UseNativeNumerals = boolPtr(*opts.UseNativeNumerals)
	}
	if opts.IncludeInherentVowel != nil {
		out.IncludeInherentVowel = boolPtr(*opts.IncludeInherentVowel)
	}
	return out
}

func boolPtr(v bool) *bool {
	return &v
}

func intPtr(v int) *int {
	return &v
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
	normalizedTypingLang string

	useNativeNumerals    bool
	includeInherentVowel bool

	// the input of the context and its output (the arrays are used again)
	currInput  []byte
	currOutput []byte
	// context length returned for the last key (0 after a clear)
	currContextLength int
	// currInput length in runes (keys)
	currInputLength int
	// currInputLength at which commitContextStart is tried next
	nextTrimLength int

	autoContextClearTimeMs int64
	// when the last key was typed (see now), 0 if there is none
	lastTime time.Duration

	fromScriptData *scriptdata.ScriptData
	toScriptData   *scriptdata.ScriptData

	// false: the generic core (Normal, which has no typing map)
	isFast bool
	// Where the transliteration of the next key resumes (isFast): currInput before InPos gave
	// currOutput[:OutLen], which the next key does not change, so only the rest is transliterated
	// and diffed (the time of a key does not depend on the length of the context).
	checkpoint transliterate.TypingCheckpoint
	// the output buffer of the transliterations, used again by the next key
	buffer []byte
}

// NewTypingContext creates a new typing context for the given script/language.
//
// typingLang can be a script or language name/alias (normalized via GetNormalizedScriptName).
// options configures timing and inherent vowel / numeral behavior.
func NewTypingContext(typingLang string, options *TypingContextOptions) (*TypingContext, error) {
	opts := withDefaults(options)

	normalized, err := scriptdata.GetNormalizedScriptName(typingLang)
	if err != nil {
		return nil, err
	}

	fromData, err := scriptdata.GetScriptData("Normal")
	if err != nil {
		return nil, err
	}
	toData, err := scriptdata.GetScriptData(normalized)
	if err != nil {
		return nil, err
	}

	return &TypingContext{
		normalizedTypingLang:   normalized,
		useNativeNumerals:      *opts.UseNativeNumerals,
		includeInherentVowel:   *opts.IncludeInherentVowel,
		autoContextClearTimeMs: int64(*opts.AutoContextClearTimeMs),
		nextTrimLength:         contextTrimLength,
		fromScriptData:         fromData,
		toScriptData:           toData,
		isFast:                 transliterate.CanTypeFast(toData),
	}, nil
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
	c.checkpoint = transliterate.TypingCheckpoint{}
	c.currContextLength = 0
	c.currInputLength = 0
	c.nextTrimLength = contextTrimLength
}

// Typing keeps the input of the current context and transliterates it on every key: only from the
// last token (see TypingContext.checkpoint), but the commit below and the generic core read all of
// it. The context is cleared at a space or punctuation, but a long run of letters would keep growing.
// Once the context input is contextTrimLength keys (runes) long, its start is committed,
// keeping about the last contextKeepLength (see commitContextStart). Counted in runes, like the
// TS (code points) and Rust (chars) versions, so all of them commit at the same keys.
const (
	contextTrimLength = 64
	contextKeepLength = 32
	// number of split points tried for one commit
	contextTrimTries = 4
)

// transliterateInput transliterates `input` (the context input or a part of it) in typing mode.
//
// `atTextEnd`: the input is at the end of the typed text. Else (the head of a long context, see
// commitContextStart) the inherent vowel option does not apply, it is only for the last vyanjana
// of the text (`kkk` is क्क्क, its head `kk` on its own would be क्क).
func (c *TypingContext) transliterateInput(input string, atTextEnd bool) (transliterate.TransliterateOutput, error) {
	return transliterate.TransliterateTextCore(
		input,
		"Normal",
		c.normalizedTypingLang,
		c.fromScriptData,
		c.toScriptData,
		nil,
		nil,
		&transliterate.Options{
			TypingMode:           true,
			UseNativeNumerals:    c.useNativeNumerals,
			IncludeInherentVowel: c.includeInherentVowel && atTextEnd,
		},
	)
}

// commitContextStart commits the start of a long context, so that a long run of letters does
// not make each key slower (quadratic time). The input is split into a head and about the last
// contextKeepLength of it, the split is only used when it does not change anything: the head
// and the tail transliterated on their own give the current output, and the tail keeps the
// whole context. The head's output is then final, the context continues with the tail.
func (c *TypingContext) commitContextStart() {
	input, currOutput := string(c.currInput), string(c.currOutput)
	// start of the last contextKeepLength runes, each try moves one rune back
	split := len(input)
	for i := 0; i < contextKeepLength && split > 0; i++ {
		_, size := utf8.DecodeLastRuneInString(input[:split])
		split -= size
	}
	for tries := 0; tries < contextTrimTries && split > 0; tries++ {
		if tries > 0 {
			_, size := utf8.DecodeLastRuneInString(input[:split])
			split -= size
			if split == 0 {
				break
			}
		}
		tail, err := c.transliterateInput(input[split:], true)
		if err != nil || tail.Output == "" || tail.ContextLength != c.currContextLength ||
			!strings.HasSuffix(currOutput, tail.Output) {
			continue
		}
		head, err := c.transliterateInput(input[:split], false)
		if err != nil || len(head.Output)+len(tail.Output) != len(currOutput) ||
			!strings.HasPrefix(currOutput, head.Output) {
			continue
		}
		c.currInput = append(c.currInput[:0], input[split:]...)
		c.currInputLength = contextKeepLength + tries
		c.currOutput = append(c.currOutput[:0], tail.Output...)
		c.nextTrimLength = contextTrimLength
		// the input and output were cut: start over (once) from the tail
		c.checkpoint = transliterate.TypingCheckpoint{}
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
	if c.isFast {
		c.currInput = utf8.AppendRune(c.currInput, transliterate.TypingAlias(ch, c.toScriptData))
	} else {
		c.currInput = utf8.AppendRune(c.currInput, ch)
	}
	c.currInputLength++

	// the output from `settled` on is new, the one before it did not change
	settled, contextLength := 0, 0
	var output []byte
	var next transliterate.TypingCheckpoint
	if c.isFast {
		settled = c.checkpoint.OutLen
		output, c.buffer, contextLength, next = transliterate.TransliterateKeysFast(
			// (the bytes do not change during the call)
			unsafe.String(unsafe.SliceData(c.currInput), len(c.currInput)),
			c.checkpoint, c.fromScriptData, c.toScriptData,
			c.useNativeNumerals, c.includeInherentVowel, c.buffer,
		)
		next.OutLen += settled
	} else {
		result, err := c.transliterateInput(string(c.currInput), true)
		if err != nil {
			return TypingDiff{}, err
		}
		output, contextLength = []byte(result.Output), result.ContextLength
	}

	common, toDeleteCharsCount := computeDiff(c.currOutput[settled:], output)
	diff := TypingDiff{
		ToDeleteCharsCount: toDeleteCharsCount,
		DiffAddText:        string(output[common:]),
		ContextLength:      contextLength,
	}
	if contextLength > 0 {
		c.currOutput = append(c.currOutput[:settled+common], output[common:]...)
		c.currContextLength = contextLength
		c.checkpoint = next
		if c.currInputLength >= c.nextTrimLength {
			c.commitContextStart()
		}
	} else {
		c.ClearContext()
	}

	c.lastTime = now
	return diff, nil
}

// UpdateUseNativeNumerals updates whether native numerals should be used for subsequent typing.
func (c *TypingContext) UpdateUseNativeNumerals(useNativeNumerals bool) {
	if c.useNativeNumerals != useNativeNumerals {
		c.useNativeNumerals = useNativeNumerals
		// the settled output was for the other option
		c.checkpoint = transliterate.TypingCheckpoint{}
	}
}

// UpdateIncludeInherentVowel updates whether inherent vowels should be included for subsequent typing.
func (c *TypingContext) UpdateIncludeInherentVowel(includeInherentVowel bool) {
	if c.includeInherentVowel != includeInherentVowel {
		c.includeInherentVowel = includeInherentVowel
		c.checkpoint = transliterate.TypingCheckpoint{}
	}
}

// GetUseNativeNumerals returns whether native numerals are used for typing.
func (c *TypingContext) GetUseNativeNumerals() bool {
	return c.useNativeNumerals
}

// GetIncludeInherentVowel returns whether inherent vowels are included for typing.
func (c *TypingContext) GetIncludeInherentVowel() bool {
	return c.includeInherentVowel
}

// GetNormalizedScript returns the normalized script name.
func (c *TypingContext) GetNormalizedScript() string {
	return c.normalizedTypingLang
}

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
