package scriptdata

import (
	"fmt"
	"strings"
)

// GetNormalizedScriptName returns the script that a script name, language name or alias refers to.
func GetNormalizedScriptName(input string) (string, error) {
	// (already the name of a script, the usual case)
	if _, ok := scriptIndexes[input]; ok {
		return input, nil
	}
	name := capitalizeFirstAndAfterDash(input)
	if _, ok := scriptIndexes[name]; ok {
		return name, nil
	}
	if script, ok := scriptList.LangScriptMap[name]; ok {
		return script, nil
	}
	if script, ok := scriptList.ScriptAlternatesMap[strings.ToLower(input)]; ok {
		return script, nil
	}
	return "", fmt.Errorf("invalid script/lang name: %q", input)
}

// capitalizeFirstAndAfterDash is `tamil-EXTENDED` -> `Tamil-Extended`
func capitalizeFirstAndAfterDash(input string) string {
	isStart := true
	return strings.Map(func(r rune) rune {
		isLetter := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')
		switch {
		case !isLetter:
			isStart = r == '-'
			return r
		case isStart:
			isStart = false
			return r &^ 0x20
		}
		return r | 0x20
	}, input)
}
