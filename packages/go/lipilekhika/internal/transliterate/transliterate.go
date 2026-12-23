// Package transliterate converts text between scripts.
package transliterate

import (
	"fmt"
	"slices"

	"github.com/shubhattin/lipilekhika/packages/go/lipilekhika/internal/scriptdata"
)

// Transliterate transliterates text from fromScript to toScript. transOptions (option name -> enabled) can
// be nil.
func Transliterate(text string, fromScript, toScript string, transOptions map[string]bool) (string, error) {
	from, err := scriptdata.GetScriptData(fromScript)
	if err != nil {
		return "", err
	}
	to, err := scriptdata.GetScriptData(toScript)
	if err != nil {
		return "", err
	}
	// unknown keys are rejected, like in the Rust based bindings (WASM, N-API, Python, Dart)
	for key := range transOptions {
		isKey := func(option scriptdata.CustomOption) bool { return option.Key == key }
		if !slices.ContainsFunc(scriptdata.CustomOptions(), isKey) {
			return "", fmt.Errorf("unknown trans_options key: %s", key)
		}
	}
	if from == to {
		return text, nil
	}
	var r Run
	r.Config.Init(from, to, false)
	if len(transOptions) > 0 {
		r.Config.setOptions(transOptions)
	}
	return r.transliterate(text), nil
}

// setOptions sets what the options change. Only the enabled ones which are for this script pair are used.
func (c *Config) setOptions(transOptions map[string]bool) {
	for _, option := range scriptdata.CustomOptions() {
		if !transOptions[option.Key] || !option.IsFor(c.from, c.to) {
			continue
		}
		c.customRules = append(c.customRules, option.Rules...)
		switch option.Key {
		case "normal_to_all:use_typing_chars":
			c.readTypingChars()
		case "all_to_normal:preserve_specific_chars":
			c.preservedChars = c.from.TypingMap()
		case "all_to_sinhala:use_conjunct_enabling_halant":
			joiner := scriptdata.NewKrama(c.to.Halant + string(zwj))
			c.joiner = &joiner
		case "normal_to_brahmic:include_inherent_vowel":
			c.IncludeInherentVowel = true
		case "normal_to_brahmic:keep_ascii_numerals":
			c.UseNativeNumerals = false
		}
	}
}

// GetAllOptions returns the custom option keys that have an effect from fromScript to toScript.
func GetAllOptions(fromScript, toScript string) ([]string, error) {
	from, err := scriptdata.GetScriptData(fromScript)
	if err != nil {
		return nil, err
	}
	to, err := scriptdata.GetScriptData(toScript)
	if err != nil {
		return nil, err
	}
	keys := []string{}
	for _, option := range scriptdata.CustomOptions() {
		// (the same script: the text is returned as it is, no option has an effect, Hindi -> Sanskrit)
		if from != to && option.IsFor(from, to) {
			keys = append(keys, option.Key)
		}
	}
	return keys, nil
}
