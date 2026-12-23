package scriptdata

import "sync"

// ScriptListData are the names of the scripts and languages.
type ScriptListData struct {
	Scripts             []string
	Langs               []string
	LangScriptMap       map[string]string
	ScriptAlternatesMap map[string]string
}

var (
	scriptList = generatedScriptListData()
	// script name -> index in scriptList.Scripts
	scriptIndexes = func() map[string]int {
		indexes := make(map[string]int, len(scriptList.Scripts))
		for i, name := range scriptList.Scripts {
			indexes[name] = i
		}
		return indexes
	}()
	scripts = make([]struct {
		once sync.Once
		data *ScriptData
	}, len(scriptList.Scripts))
	typingMaps [typingMapCount + 1]struct {
		once sync.Once
		data *TypingMap
	}
)

func scriptOf(index int) *ScriptData {
	script := &scripts[index]
	script.once.Do(func() { script.data = readScript(index) })
	return script.data
}

// GetScriptData returns the (shared, read-only) data of a script by its name, or the name of a language
// or an alias. It is decoded on its first use.
func GetScriptData(name string) (*ScriptData, error) {
	// (a script name, the usual case)
	index, ok := scriptIndexes[name]
	if !ok {
		normalized, err := GetNormalizedScriptName(name)
		if err != nil {
			return nil, err
		}
		index = scriptIndexes[normalized]
	}
	return scriptOf(index), nil
}

// TypingMap returns the typing map of the script (with no keys for Normal), built on its first use: only
// typing and the options with the typing characters read it.
func (s *ScriptData) TypingMap() *TypingMap {
	typingMap := &typingMaps[s.typingMap+1]
	typingMap.once.Do(func() { typingMap.data = readTypingMap(s.typingMap) })
	return typingMap.data
}

func GetScriptListData() ScriptListData { return scriptList }
