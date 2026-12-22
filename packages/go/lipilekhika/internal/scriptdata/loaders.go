package scriptdata

import (
	"fmt"
	"sync"

	embedded "github.com/shubhattin/lipilekhika/packages/go/lipilekhika/data"
)

var (
	lipiDataOnce sync.Once
	lipiData     *loadedLipiData
	lipiDataErr  error

	scriptListOnce sync.Once
	scriptListData ScriptListData
)

func loadLipiData() (*loadedLipiData, error) {
	lipiDataOnce.Do(func() {
		lipiData, lipiDataErr = loadLipiDataBin(embedded.LipiDataBin)
	})
	return lipiData, lipiDataErr
}

// GetScriptData returns the (shared, read-only) script data for a script/lang name.
func GetScriptData(name string) (*ScriptData, error) {
	loaded, err := loadLipiData()
	if err != nil {
		return nil, err
	}
	// (a script name, the usual case)
	if data, ok := loaded.scripts[name]; ok {
		return data, nil
	}
	normalized, err := GetNormalizedScriptName(name)
	if err != nil {
		return nil, err
	}
	data, ok := loaded.scripts[normalized]
	if !ok {
		return nil, fmt.Errorf("script %q not found after normalization", normalized)
	}
	return data, nil
}

func MustGetScriptData(name string) *ScriptData {
	out, err := GetScriptData(name)
	if err != nil {
		panic(err)
	}
	return out
}

func GetScriptListData() (ScriptListData, error) {
	scriptListOnce.Do(func() {
		scriptListData = generatedScriptListData()
	})
	return scriptListData, nil
}

func MustGetScriptListData() ScriptListData {
	out, _ := GetScriptListData()
	return out
}

func GetCustomOptionsMap() (map[string]CustomOption, error) {
	loaded, err := loadLipiData()
	if err != nil {
		return nil, err
	}
	return loaded.customOptions, nil
}

func MustGetCustomOptionsMap() map[string]CustomOption {
	out, err := GetCustomOptionsMap()
	if err != nil {
		panic(err)
	}
	return out
}
